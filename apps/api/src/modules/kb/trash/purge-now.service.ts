import { Inject, Injectable, Optional } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { Prisma } from "@prisma/client";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { AuditService } from "../../audit/audit.service.js";
import { AuditAction, AuditEntity } from "../../audit/types/audit.types.js";
import type { SourceContext } from "../context/source-context.js";
import type { KbPurgeResult } from "../kb.contract.js";
import { kbForbidden, kbNotFound } from "../kb.errors.js";
import { KB_RATE_WEIGHTS, KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import { KbPagesRepository } from "../pages/kb-pages.repository.js";
import { spaceWriteContention, withSpaceTransactionRetry } from "../pages/tx-retry.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import { KbPrincipalService } from "../policy/kb-principal.service.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { PurgeContributorRegistry } from "../purge/purge-contributor.js";
import { KbTrashRepository } from "./kb-trash.repository.js";
import { PurgeCountMismatch, purgeErrorCode, purgeRows, runAfterCommit } from "./purge-rows.js";
import { KB_PURGE_PAGES_PER_BATCH } from "./purge.sweeper.js";
import { KbTrashService } from "./trash.service.js";

/** Injection token of the optional slice settings (tests and the real-database suites shrink them). */
export const KB_PURGE_NOW_OPTIONS = Symbol("KB_PURGE_NOW_OPTIONS");

export interface KbPurgeNowOptions {
  /** Rows per slice transaction (default `KB_PURGE_PAGES_PER_BATCH`, the sweeper's slice). */
  sliceSize?: number;
  /** Slices per request (default `KB_PURGE_MAX_SLICES_PER_REQUEST`). */
  maxSlices?: number;
}

/** At most this many slice transactions per request; the answer says whether rows remain (D-04). */
export const KB_PURGE_MAX_SLICES_PER_REQUEST = 4;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A slice runs every purge contributor under the space lock: more room than a plain write (as restore). */
const PURGE_TX_TIMEOUT_MS = 30_000;
/** `resource` of the audit entry: the route template, never a page reference from the request. */
const PURGE_AUDIT_RESOURCE = "/api/kb/pages/:page/purge";
/** Code on the log line when the best-effort audit entry was not written. */
const AUDIT_FAILED = "KB_PURGE_AUDIT_FAILED";
/** Code on the log line when a restore (or another purge) changed the root between two slices. */
const ROOT_CHANGED = "STOPPED_ROOT_CHANGED";

/** The page a request purges, fixed by the snapshot checks; everything is re-checked under the locks. */
interface PurgeTarget {
  pageId: string;
  spaceId: string;
  /** Lowercased request value. */
  batchId: string;
}

/** One committed slice transaction. */
interface SliceRows {
  /** Rows deleted by the slice, deepest first (the root, when there, last). */
  ids: string[];
  /** The slice held the root: nothing of the batch is left. */
  rootPurged: boolean;
}

/** What a request did so far; the audit entry and the log line are written from it on every exit. */
interface PurgeProgress {
  purged: number;
  /** Committed slices. */
  slices: number;
  /** Rows of the batch are still in the trash (the root is purged last, so: the root is still there). */
  remaining: boolean;
  /** Counts and codes only: `AFTER_COMMIT_<code>`, `STOPPED_<code>`. */
  codes: string[];
}

/**
 * "Delete forever" of a trashed batch root (ALY-158 BR-01..BR-03, BR-06, BR-10, D-06..D-08).
 *
 * Check order (BR-02), fixed: resolve the page (unknown, malformed, other tenant and unreadable are one
 * `KB_NOT_FOUND`); no write gives `KB_NOT_FOUND` (a trashed page exists only for a writer); no delete gives
 * `KB_FORBIDDEN`; then the state (not trashed, batch mismatch, not a batch root) is the SAME `KB_NOT_FOUND`.
 * The `deletes` budget (weight 4) is spent only after the snapshot state check, then the purge takes the
 * trash in-flight slot it shares with delete and restore (`KbTrashService.withSlot`).
 *
 * The batch goes in up to `maxSlices` (4) slices of `sliceSize` (500) rows (BR-05, D-04, NFR-02), each its
 * own transaction (30 s) with the lock order of restore: `lock_timeout`, the space-tree lock, the per-page
 * lock, the page row. Under the locks of EVERY slice the space policy is read again for a FRESH principal
 * (`KbPrincipalService.refresh`: active, read, write and delete), then the state; only rows of the root's
 * delete batch are purged (`collectBatchSlice`, deepest first, so the root goes in the last slice) with
 * the sweeper's rules (`purge-rows.ts`: `kb.purge` flag, every contributor, `deletePages` of trashed rows
 * only). Trashed rows of OTHER batches below a slice's rows are re-parented to the root's parent first and
 * stay restorable as their own roots (D-09). A short delete count rolls the slice back: 429
 * `space_write_contention`.
 *
 * Between two slices (R9): a lost right or a gone/archived space answers as the first check (404/403); a
 * restore that won (root live, re-trashed in another batch or gone) stops the request with 200 and what
 * was purged, `remaining: false`; a contention answers its 429. Committed slices always stay purged, and
 * a request that purged rows writes its ONE audit entry and ONE log line before it answers or throws
 * (BR-06). `remaining: true` means the root is still in the trash: a repeated call continues.
 */
@Injectable()
export class KbPurgeNowService {
  private readonly sliceSize: number;
  private readonly maxSlices: number;

  constructor(
    private readonly pages: KbPagesRepository,
    private readonly trash: KbTrashRepository,
    private readonly resolver: KbPageResolver,
    private readonly trashService: KbTrashService,
    private readonly contributors: PurgeContributorRegistry,
    private readonly principals: KbPrincipalService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
    @Optional() @Inject(KB_PURGE_NOW_OPTIONS) options: KbPurgeNowOptions = {},
  ) {
    this.sliceSize = options.sliceSize ?? KB_PURGE_PAGES_PER_BATCH;
    this.maxSlices = options.maxSlices ?? KB_PURGE_MAX_SLICES_PER_REQUEST;
  }

  async purge(principal: KbPrincipal, source: SourceContext, pageRef: unknown, deleteBatchId: string): Promise<KbPurgeResult> {
    // (1) resolve and read: unknown, malformed, other tenant and unreadable are one KB_NOT_FOUND.
    const page = await this.resolver.resolveReadable(principal, pageRef);
    // (2) a trashed page exists only for a caller who can write; a live one is not purgeable either way.
    if (!page.capabilities.write) throw kbNotFound();
    // (3) the right to delete.
    if (!page.capabilities.delete) throw kbForbidden();
    // (4) state on the snapshot (re-checked under the locks): only a trashed page of a batch.
    const batchId = normalizeBatchId(deleteBatchId);
    if (page.page.deletedAt === null || batchId === null) throw kbNotFound();
    // The deletes bucket (BR-10), after every authorization step: irreversible and heavier than a delete.
    await this.rates.consume(principal, "deletes", {
      source: source.source,
      weight: KB_RATE_WEIGHTS.purge,
      hint: "Too many deletes. Retry shortly.",
    });
    const target: PurgeTarget = { pageId: page.page.id, spaceId: page.page.spaceId, batchId };
    const progress: PurgeProgress = { purged: 0, slices: 0, remaining: true, codes: [] };

    // The trash slot is shared with delete and restore (R4): one counter per caller, held for the whole
    // request (the budget and the slot are taken once, not per slice).
    try {
      await this.trashService.withSlot(principal, () => this.purgeSlices(principal, target, progress));
    } catch (error) {
      // Nothing purged: the plain answer of the check that refused. Otherwise the committed slices stand
      // and are recorded first (BR-06), then the request answers as the refusing check would (R9).
      if (progress.purged === 0) throw error;
      progress.codes.push(`STOPPED_${purgeErrorCode(error)}`);
      await this.record(principal, source, target, progress);
      throw error;
    }
    await this.record(principal, source, target, progress);
    return { id: target.pageId, delete_batch_id: batchId, purged_count: progress.purged, remaining: progress.remaining };
  }

  /** Up to `maxSlices` slices; stops at the root's slice or when a restore won between two slices. */
  private async purgeSlices(principal: KbPrincipal, target: PurgeTarget, progress: PurgeProgress): Promise<void> {
    for (let slice = 1; slice <= this.maxSlices; slice++) {
      const rows = await this.purgeSlice(principal, target, slice === 1, progress);
      if (rows === null) {
        // A restore (or another purge) changed the root since the previous slice: what went stays gone,
        // nothing of this batch is left in the trash (R9).
        progress.remaining = false;
        progress.codes.push(ROOT_CHANGED);
        return;
      }
      if (rows.rootPurged) {
        progress.remaining = false;
        return;
      }
    }
  }

  /**
   * One slice transaction, then the contributors' `afterCommit` hooks for exactly its rows (their failure
   * never undoes it). Null when the root is no longer this batch's trashed root at a later slice.
   */
  private async purgeSlice(
    principal: KbPrincipal,
    target: PurgeTarget,
    first: boolean,
    progress: PurgeProgress,
  ): Promise<SliceRows | null> {
    let rows: SliceRows | null;
    try {
      rows = await withSpaceTransactionRetry(() =>
        this.pages.transaction((tx) => this.purgeUnderLock(tx, principal, target, first), { timeout: PURGE_TX_TIMEOUT_MS }),
      );
    } catch (error) {
      // A short delete count: a row changed under the locks and the slice rolled back. Contention, a
      // retry is safe (R5), never a 500.
      if (error instanceof PurgeCountMismatch) throw spaceWriteContention();
      throw error;
    }
    if (rows === null) return null;
    progress.purged += rows.ids.length;
    progress.slices += 1;
    await runAfterCommit(this.contributors, rows.ids, (code) => progress.codes.push(code));
    return rows;
  }

  private async purgeUnderLock(
    tx: Prisma.TransactionClient,
    principal: KbPrincipal,
    target: PurgeTarget,
    first: boolean,
  ): Promise<SliceRows | null> {
    const { pageId, spaceId, batchId } = target;
    const tenantId = principal.tenantId;

    // Lock order of restore (README of 202610111900_kb_core): a restore holding either lock wins.
    await this.pages.setLockTimeout(tx);
    await this.pages.lockSpaceTree(tx, spaceId);
    await this.trash.lockPage(tx, pageId);
    const locked = await this.trash.lockPageRow(tx, tenantId, pageId);

    // Policy again under the locks, for the identity as it is NOW (R2): a revoked role, an archive or an
    // orphaning wins over the snapshot, with the answers of the first check.
    const fresh = await this.principals.refresh(principal);
    const space = await this.pages.findSpaceById(tx, tenantId, spaceId);
    if (!space || !fresh.active) throw kbNotFound();
    const caps = capabilitiesOf(fresh, space.descriptor);
    if (!caps.read || !caps.write) throw kbNotFound();
    if (!caps.delete) throw kbForbidden();

    // State: still trashed in this space, the batch the caller saw (BR-03), still a root of the trash list.
    // In the first slice anything else is the one KB_NOT_FOUND; at a later slice a restore won (R9).
    const notRoot = (): null => {
      if (first) throw kbNotFound();
      return null;
    };
    if (!locked || locked.spaceId !== spaceId || locked.deletedAt === null || locked.deleteBatchId === null) return notRoot();
    const storedBatchId = locked.deleteBatchId;
    if (storedBatchId.toLowerCase() !== batchId) return notRoot();
    if (!(await this.trash.isBatchRoot(tx, { tenantId, spaceId, pageId, batchId: storedBatchId }))) return notRoot();

    // The next rows of THIS batch only, deepest first (the root comes in the last slice); rows of other
    // batches below them move to the root's parent first and stay in the trash as their own roots (BR-01,
    // D-09; NO ACTION parent key). Same-batch rows never sit below another batch's row (a delete stops at
    // trashed rows), so a slice that cuts a level leaves no batch row under a deleted parent.
    const slice = await this.trash.collectBatchSlice(tx, {
      tenantId,
      spaceId,
      rootId: pageId,
      batchId: storedBatchId,
      limit: this.sliceSize,
    });
    const ids = slice.map((m) => m.id);
    await this.trash.reparentOtherBatchChildren(tx, {
      tenantId,
      spaceId,
      batchId: storedBatchId,
      parentIds: ids,
      newParentId: locked.parentId,
    });
    await purgeRows(this.trash, this.contributors, tx, { tenantId, spaceId, ids, trashedOnly: true });
    return { ids, rootPurged: ids.includes(pageId) };
  }

  /**
   * BR-06, D-07: one audit entry and one log line for a request that purged rows, ids, counts and codes
   * only (never a title, content or request text). The audit is best effort: `AuditService` is resolved
   * lazily (KbModule imports no module; AuditModule reaches SkillsModule through a forward reference),
   * it can be disabled per tenant and its failure never fails the purge. The log line always is written.
   */
  private async record(principal: KbPrincipal, source: SourceContext, target: PurgeTarget, progress: PurgeProgress): Promise<void> {
    const codes = [...progress.codes];
    try {
      const audit = this.moduleRef.get(AuditService, { strict: false });
      await audit.createAuditLog({
        action: AuditAction.KB_PAGE_PURGE,
        entity: AuditEntity.KB_PAGE,
        entity_id: target.pageId,
        resource: PURGE_AUDIT_RESOURCE,
        user_id: source.actorUserId,
        tenant_id: principal.tenantId,
        metadata: JSON.stringify({ space_id: target.spaceId, delete_batch_id: target.batchId, purged_count: progress.purged }),
      });
    } catch {
      codes.push(AUDIT_FAILED);
    }
    try {
      LoggerService.logInfo("kb page purged", {
        service: "KbPurgeNowService",
        method: "purge",
        tenant: { id: principal.tenantId },
        data: {
          page_id: target.pageId,
          space_id: target.spaceId,
          delete_batch_id: target.batchId,
          purged_count: progress.purged,
          slices: progress.slices,
          remaining: progress.remaining,
          codes,
        },
      });
    } catch {
      /* logging never changes the outcome */
    }
  }
}

/** The batch id as compared and answered: a lowercased UUID, or null for anything else (never purges). */
function normalizeBatchId(value: unknown): string | null {
  return typeof value === "string" && UUID_PATTERN.test(value) ? value.toLowerCase() : null;
}
