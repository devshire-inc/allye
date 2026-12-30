import { Injectable } from "@nestjs/common";
import {
  extractAttachmentIdsIsolated,
  extractLinksIsolated,
  getValidationPoolConfig,
  splitBlocksIsolated,
  validateContentIsolated,
} from "../content-guard/index.js";
import type { KbBlockSpan, KbExtractedLinks, ValidationPoolConfig } from "../content-guard/index.js";
import { fromContentViolation } from "../kb.errors.js";
import { KB_LIMITS } from "../limits/kb-limits.js";
import { KB_MERGE_BUDGET_MS } from "../merge/block-merge.js";

/** The part of a principal the gate needs (the per-user key). */
export interface KbGatePrincipal {
  tenantId: string;
  userId: string;
}

/**
 * Upper bound of what the holder of a merge slot may legitimately take: each of its isolated round trips at the
 * pool bounds (queue wait, cold-worker boot and wall-clock timeout) plus the merge CPU budget (38,250 ms with
 * the default pool bounds).
 */
export function mergeWaitBoundMs(pool: ValidationPoolConfig = getValidationPoolConfig()): number {
  return KB_LIMITS.isolatedOpsPerMerge * (pool.queueWaitMs + pool.bootTimeoutMs + pool.timeoutMs) + KB_MERGE_BUDGET_MS;
}

/**
 * Longest a merge waits for its caller's merge slot (ALY-54 D-01 safety cap): `mergeWaitBoundMs`, never more
 * than `KB_LIMITS.mergeWaitMaxMs` (10 s). The wait itself is capped at 10 s, so it stays well inside the MCP
 * client's 30 s HTTP timeout, and a typical merge adds well under 1 s. Past it the waiter answers
 * `limit.content_busy` (429, retry); normally the holder hands the slot over long before.
 */
export function mergeWaitCapMs(pool: ValidationPoolConfig = getValidationPoolConfig()): number {
  return Math.min(mergeWaitBoundMs(pool), KB_LIMITS.mergeWaitMaxMs);
}

/** A merge waiting for its caller's merge slot. */
interface MergeWaiter {
  grant: () => void;
}

const slotKey = (principal: KbGatePrincipal): string => `${principal.tenantId}:${principal.userId}`;

/**
 * The ONE per-user in-flight cap on isolated content work (ALY-42 OPT-02). The isolated pool and its
 * queue are global and FIFO; without a per-caller cap one user could fill the queue and starve the
 * others. Every route that sends text to the pool (create, restore, diff, later save, merge,
 * sections) goes through this single injectable, so the cap is really per user and per instance.
 * More than `validationsInFlightPerUser` concurrent calls of one caller answer
 * `limit.content_busy` (429). Violations are mapped with `fromContentViolation` (busy -> 429,
 * unavailable -> 503, complexity -> KB_LIMIT_EXCEEDED, others -> KB_INVALID_CONTENT).
 */
@Injectable()
export class KbContentValidationGate {
  private readonly inFlight = new Map<string, number>();
  private readonly merging = new Map<string, number>();
  private readonly mergeWaiters = new Map<string, MergeWaiter[]>();
  private readonly saving = new Map<string, number>();
  private mergingNow = 0;

  private async slot<T>(
    counters: Map<string, number>,
    cap: number,
    principal: KbGatePrincipal,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = slotKey(principal);
    const current = counters.get(key) ?? 0;
    if (current >= cap) throw fromContentViolation("limit.content_busy");
    counters.set(key, current + 1);
    try {
      return await fn();
    } finally {
      const left = (counters.get(key) ?? 1) - 1;
      if (left <= 0) counters.delete(key);
      else counters.set(key, left);
    }
  }

  async run<T>(principal: KbGatePrincipal, fn: () => Promise<T>): Promise<T> {
    return this.slot(this.inFlight, KB_LIMITS.validationsInFlightPerUser, principal, fn);
  }

  /**
   * A stale save being merged: one per user (the merge is the heaviest request of the module). ALY-54 D-01: a
   * second merge of the same user WAITS for the slot (FIFO, at most `mergeWaitersPerUser`, bounded by
   * `mergeWaitCapMs`) instead of answering 429, so two legitimate concurrent stale saves both land. Call it
   * OUTSIDE any transaction: a waiter must hold no database connection and no lock.
   */
  async withMergeSlot<T>(principal: KbGatePrincipal, fn: () => Promise<T>): Promise<T> {
    const key = slotKey(principal);
    await this.acquireMergeSlot(key);
    try {
      // Instance-wide, once the user's own slot is held: the CPU sections of a merge run on the
      // request thread; rejected with 429, never queued.
      if (this.mergingNow >= KB_LIMITS.mergesInFlightInstance) throw fromContentViolation("limit.content_busy");
      this.mergingNow += 1;
      try {
        return await fn();
      } finally {
        this.mergingNow -= 1;
      }
    } finally {
      this.releaseMergeSlot(key);
    }
  }

  private acquireMergeSlot(key: string): Promise<void> {
    const held = this.merging.get(key) ?? 0;
    if (held < KB_LIMITS.mergesInFlightPerUser) {
      this.merging.set(key, held + 1);
      return Promise.resolve();
    }
    const waiters = this.mergeWaiters.get(key) ?? [];
    if (waiters.length >= KB_LIMITS.mergeWaitersPerUser) return Promise.reject(fromContentViolation("limit.content_busy"));
    return new Promise<void>((resolve, reject) => {
      const waiter: MergeWaiter = {
        grant: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        const queue = this.mergeWaiters.get(key) ?? [];
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        if (queue.length === 0) this.mergeWaiters.delete(key);
        reject(fromContentViolation("limit.content_busy"));
      }, mergeWaitCapMs());
      timer.unref(); // a waiting merge never keeps the process alive on its own
      waiters.push(waiter);
      this.mergeWaiters.set(key, waiters);
    });
  }

  /** Hands the user's merge slot to its oldest waiter (the count stays), else frees it. */
  private releaseMergeSlot(key: string): void {
    const waiters = this.mergeWaiters.get(key);
    const next = waiters?.shift();
    if (waiters && waiters.length === 0) this.mergeWaiters.delete(key);
    if (next) {
      next.grant();
      return;
    }
    const left = (this.merging.get(key) ?? 1) - 1;
    if (left <= 0) this.merging.delete(key);
    else this.merging.set(key, left);
  }

  /** A whole `savePage` call: bounds the connections one user can hold while waiting for page locks. */
  async withSaveSlot<T>(principal: KbGatePrincipal, fn: () => Promise<T>): Promise<T> {
    return this.slot(this.saving, KB_LIMITS.savesInFlightPerUser, principal, fn);
  }

  /** Content guard in the isolated pool; throws the mapped HTTP error on a violation. */
  async validate(principal: KbGatePrincipal, contentMd: string): Promise<void> {
    await this.run(principal, async () => {
      const violation = await validateContentIsolated(contentMd);
      if (violation) throw fromContentViolation(violation.rule);
    });
  }

  /** Top-level block offsets in the isolated pool (offsets only); throws the mapped HTTP error on a violation. */
  async split(principal: KbGatePrincipal, contentMd: string): Promise<KbBlockSpan[]> {
    return this.run(principal, async () => {
      const out = await splitBlocksIsolated(contentMd);
      if ("rule" in out) throw fromContentViolation(out.rule);
      return out.blocks;
    });
  }

  /**
   * Page-link targets and spec mentions of a document in the isolated pool (ALY-42.11): targets only,
   * under the same per-user cap. Call OUTSIDE any transaction; throws the mapped HTTP error.
   */
  async extractLinks(principal: KbGatePrincipal, contentMd: string): Promise<KbExtractedLinks> {
    return this.run(principal, async () => {
      const out = await extractLinksIsolated(contentMd);
      if ("rule" in out) throw fromContentViolation(out.rule);
      return out.links;
    });
  }

  /**
   * Attachment ids referenced by a document, on the REQUEST path (copy to another space, ALY-42.21):
   * the same isolated op as the background variant, under the per-user in-flight cap like every other
   * request-path call. Ids are lower case, deduplicated, judged like the guard judges targets. Throws
   * the mapped HTTP error on a violation, a busy or unavailable pool (fail closed: a copy that cannot
   * list its references creates nothing). Call OUTSIDE any transaction.
   */
  async extractAttachmentIds(principal: KbGatePrincipal, contentMd: string): Promise<string[]> {
    return this.run(principal, async () => {
      const out = await extractAttachmentIdsIsolated(contentMd);
      if ("rule" in out) throw fromContentViolation(out.rule);
      return out.attachmentIds;
    });
  }

  private backgroundRunning = false;

  /**
   * Attachment ids referenced by a document (`kb-attachment:<uuid>` of links and images, judged like
   * the guard judges targets), for the BACKGROUND orphan sweeper (ALY-42.13). One call at a time per
   * process on a dedicated slot that no request can take, so a sweep never counts against, or is
   * counted as, a user's validations. The reply is ids only. THROWS on any violation, a busy pool or a
   * second concurrent call: the caller treats a throw as "cannot decide" and keeps the attachment.
   * Call OUTSIDE any transaction.
   */
  async extractAttachmentIdsBackground(contentMd: string): Promise<string[]> {
    if (this.backgroundRunning) throw new Error("background extraction busy");
    this.backgroundRunning = true;
    try {
      const out = await extractAttachmentIdsIsolated(contentMd);
      if ("rule" in out) throw fromContentViolation(out.rule);
      return out.attachmentIds;
    } finally {
      this.backgroundRunning = false;
    }
  }
}
