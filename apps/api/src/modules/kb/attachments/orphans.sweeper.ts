import { Injectable } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { KbContentValidationGate } from "../content/content-validation-gate.js";
import { KbSweeperLock } from "../sweepers/sweeper-lock.js";
import { KB_STAGING_TOKEN_MAX_LIFETIME_MS } from "./attachment-config.js";
import { KbAttachmentsRepository, KbOrphanCandidate, KbSweepCandidate } from "./attachments.repository.js";
import { KbObjectStorage, kbObjectKey, KbStorageScope } from "./kb-object-storage.js";

export const KB_ORPHAN_SWEEPER_LOCK = "kb-attachment-orphans";
/** Rows handled per exclusive transaction. */
export const KB_ORPHAN_BATCH = 200;
/** Full batches per phase per tick, so one run stays bounded (a backlog drains over ticks). */
export const KB_ORPHAN_MAX_BATCHES_PER_PHASE = 10;
const SWEEPER_TIMEOUT_MS = 30_000;
/** Orphan candidates picked per batch and scanned per tick (the keyset cursor resumes on the next tick). */
export const KB_ORPHAN_SCAN_BATCH = 100;
export const KB_ORPHAN_SCAN_PER_TICK = 500;
/** Documents (current content and versions) sent to the extractor per tick. */
export const KB_ORPHAN_DOCUMENTS_PER_TICK = 300;
/** Version contents loaded per query, and versions of one page past which the page is left alone. */
export const KB_ORPHAN_VERSION_CHUNK = 20;
export const KB_ORPHAN_MAX_VERSIONS_PER_PAGE = 200;

/** AC-33: an upload still pending after one hour loses its objects. */
export const KB_PENDING_OBJECT_AGE_SECONDS = 60 * 60;
/** The ROW of a pending upload is deleted only past the staging token lifetime (tombstone semantics). */
export const KB_PENDING_ROW_AGE_SECONDS = KB_STAGING_TOKEN_MAX_LIFETIME_MS / 1000;
/** Ready rows whose derived staging key is re-removed: created between 1 h and token lifetime + 1 h ago. */
export const KB_READY_STAGING_MIN_AGE_SECONDS = 60 * 60;
export const KB_READY_STAGING_MAX_AGE_SECONDS = KB_PENDING_ROW_AGE_SECONDS + 60 * 60;
/** AC-33: unreferenced for 30 days. */
export const KB_ORPHAN_AGE_SECONDS = 30 * 24 * 60 * 60;

export interface OrphanScope {
  /** Restricts the sweep to some tenants. Undefined (production) is the global sweep; for tests and operators only. */
  tenantIds?: readonly string[];
}

export interface OrphanRunSummary {
  /** The sweeper lock was held by another instance (the run stopped there). */
  lockHeld: boolean;
  /** Pending rows whose derived objects were removed (1 h). */
  pendingObjects: number;
  /** Pending rows deleted (older than the token lifetime). */
  pendingRows: number;
  /** Ready rows whose derived staging key was removed again. */
  stagingRechecked: number;
  /** Unreferenced ready rows deleted (30 days). */
  orphans: number;
  /** Rows whose object removal failed (the pending row is then kept; an orphan row is already gone). */
  failedRemovals: number;
}

/**
 * Attachment cleanup (ALY-42 AC-33, BR-09). One `@Cron` tick runs three bounded phases, each batch
 * inside `KbSweeperLock` (a held lock stops the run: another instance is sweeping), tenant scoped per
 * row, rows another transaction holds skipped (`FOR UPDATE SKIP LOCKED`), logs with counts and codes
 * only. Storage I/O never happens inside a transaction.
 *
 *  1. PENDING rows (tombstones included) older than 1 h: the derived staging and ready keys
 *     (`kb/{tenant}/{page}/{staging|ready}/{id}`, built from the row's OWN tenant and page, prefix
 *     asserted by the port) are removed; the ROW is deleted only when it is older than the staging
 *     token lifetime (2 h), and only after its objects were removed. RECORDED DEVIATION from the
 *     literal AC-33 ("delete object and row at one hour") pending human spec amendment: a Supabase
 *     upload token lives up to 2 h, so an earlier row delete would let a stray upload escape the
 *     quota accounting; the object goes at 1 h as the AC says, the row at 2 h.
 *  2. READY rows created between 1 h and 3 h ago: the derived staging key is removed again (a
 *     re-upload with a still-valid token after the complete recreates it; the ready object is never
 *     rewritten).
 *  3. READY rows older than 30 days that the CURRENT content and EVERY version of their OWN page do
 *     not reference. The decision is NOT made in SQL: SQL only PREFILTERS candidates (ready rows older
 *     than 30 days on a live page that was not edited, and has no version saved, within 30 days; an open
 *     coalesced session counts). For each candidate page the sweeper loads the current content and the
 *     version contents in chunks of 20 (a page with more than 200 versions is left alone) and extracts
 *     the referenced ids with the guard's own extractor (`extractAttachmentIds`: link and image
 *     targets judged by the guard's normalization, so `kb%2Dattachment:`, embedded blanks or upper
 *     case are references too) in the isolated pool, through one background slot of
 *     `KbContentValidationGate`. ANY failure (extraction, busy pool, vanished page, too many ids or
 *     versions) keeps the attachment. A candidate absent from every content is deleted by a statement
 *     that re-checks the prefilter and locks the rows (`FOR UPDATE OF a / FOR SHARE OF p SKIP LOCKED`):
 *     a save or version since the decision moves `updated_at` / `last_save_at` past the cutoff and
 *     keeps the row. Objects are removed after the commit.
 *     There is no "unreferenced since" column: age is `created_at`. Attachments of trashed pages are
 *     left alone (the page is restorable; the purge contributor deletes them with the page). Rows are
 *     never assumed shared: a copy owns duplicated rows with their own ids, and only the page's own
 *     content and versions are consulted.
 *
 * COST MODEL of phase 3 (bounded, resumable): candidates are scanned by keyset (created_at, id) with an
 * in-process cursor that survives ticks (reset at the end of a pass or on a restart); at most 100 per
 * batch and 500 per tick; references are computed once per page of a batch; at most 300 documents
 * (current content plus versions, each at most 500,000 characters, one at a time, each bounded by the
 * isolated timeout) per tick; `statement_timeout` 15 s set by every sweeper query of the repository; nothing is `lower()`ed or
 * scanned with `strpos` in SQL. A backlog drains over ticks (15 min each).
 *
 * Row-less objects (for example a failed removal after a row delete) are not swept here: the port has no
 * list operation. Failed removals are logged (`ATTACHMENT_OBJECTS_ORPHANED`) with the
 * attachment id so they can be found.
 */
@Injectable()
export class KbAttachmentOrphanSweeper {
  constructor(
    private readonly lock: KbSweeperLock,
    private readonly repo: KbAttachmentsRepository,
    private readonly storage: KbObjectStorage,
    private readonly gate: KbContentValidationGate,
  ) {}

  async runOnce(scope: OrphanScope = {}): Promise<OrphanRunSummary> {
    const summary: OrphanRunSummary = {
      lockHeld: false,
      pendingObjects: 0,
      pendingRows: 0,
      stagingRechecked: 0,
      orphans: 0,
      failedRemovals: 0,
    };
    for (const phase of [this.sweepPending, this.sweepReadyStaging, this.sweepOrphans]) {
      if (summary.lockHeld) break;
      try {
        await phase.call(this, scope, summary);
      } catch (error) {
        this.logFailure(errorCode(error));
      }
    }
    return summary;
  }

  private async sweepPending(scope: OrphanScope, summary: OrphanRunSummary): Promise<void> {
    let after = "";
    for (let i = 0; i < KB_ORPHAN_MAX_BATCHES_PER_PHASE; i += 1) {
      const picked = await this.lock.runExclusive(
        KB_ORPHAN_SWEEPER_LOCK,
        (tx) =>
          this.repo.pickPendingForSweep(tx, {
            after,
            limit: KB_ORPHAN_BATCH,
            objectAgeSeconds: KB_PENDING_OBJECT_AGE_SECONDS,
            rowAgeSeconds: KB_PENDING_ROW_AGE_SECONDS,
            ...(scope.tenantIds ? { tenantIds: scope.tenantIds } : {}),
          }),
        { timeoutMs: SWEEPER_TIMEOUT_MS },
      );
      if (picked === null) {
        summary.lockHeld = true;
        return;
      }
      if (picked.length === 0) return;
      after = picked[picked.length - 1].id;
      const removable: KbSweepCandidate[] = [];
      for (const row of picked) {
        if (await this.removeObjects(row, ["staging", "ready"], summary)) {
          summary.pendingObjects += 1;
          if (row.rowExpired) removable.push(row);
        }
      }
      if (removable.length > 0) {
        const deleted = await this.lock.runExclusive(
          KB_ORPHAN_SWEEPER_LOCK,
          (tx) => this.repo.deleteExpiredPending(tx, { rows: removable, rowAgeSeconds: KB_PENDING_ROW_AGE_SECONDS }),
          { timeoutMs: SWEEPER_TIMEOUT_MS },
        );
        if (deleted === null) {
          summary.lockHeld = true;
          return;
        }
        summary.pendingRows += deleted.length;
      }
      if (picked.length < KB_ORPHAN_BATCH) return;
    }
  }

  private async sweepReadyStaging(scope: OrphanScope, summary: OrphanRunSummary): Promise<void> {
    let after = "";
    for (let i = 0; i < KB_ORPHAN_MAX_BATCHES_PER_PHASE; i += 1) {
      const picked = await this.lock.runExclusive(
        KB_ORPHAN_SWEEPER_LOCK,
        (tx) =>
          this.repo.pickReadyForStagingSweep(tx, {
            after,
            limit: KB_ORPHAN_BATCH,
            minAgeSeconds: KB_READY_STAGING_MIN_AGE_SECONDS,
            maxAgeSeconds: KB_READY_STAGING_MAX_AGE_SECONDS,
            ...(scope.tenantIds ? { tenantIds: scope.tenantIds } : {}),
          }),
        { timeoutMs: SWEEPER_TIMEOUT_MS },
      );
      if (picked === null) {
        summary.lockHeld = true;
        return;
      }
      if (picked.length === 0) return;
      after = picked[picked.length - 1].id;
      for (const row of picked) {
        if (await this.removeObjects(row, ["staging"], summary)) summary.stagingRechecked += 1;
      }
      if (picked.length < KB_ORPHAN_BATCH) return;
    }
  }

  private cursor: { key: string; createdAt: string; id: string } | null = null;

  private async sweepOrphans(scope: OrphanScope, summary: OrphanRunSummary): Promise<void> {
    const key = scope.tenantIds ? [...scope.tenantIds].sort().join(",") : "*";
    const budget = { documents: 0 };
    let scanned = 0;
    while (scanned < KB_ORPHAN_SCAN_PER_TICK) {
      const after = this.cursor && this.cursor.key === key ? { createdAt: this.cursor.createdAt, id: this.cursor.id } : null;
      const picked = await this.lock.runExclusive(
        KB_ORPHAN_SWEEPER_LOCK,
        (tx) =>
          this.repo.pickOrphanCandidates(tx, {
            after,
            limit: KB_ORPHAN_SCAN_BATCH,
            ageSeconds: KB_ORPHAN_AGE_SECONDS,
            ...(scope.tenantIds ? { tenantIds: scope.tenantIds } : {}),
          }),
        { timeoutMs: SWEEPER_TIMEOUT_MS },
      );
      if (picked === null) {
        summary.lockHeld = true;
        return;
      }
      if (picked.length === 0) {
        this.cursor = null; // end of the pass: the next tick starts over
        return;
      }
      scanned += picked.length;
      // The references of each page are computed ONCE per batch, from the guard's own extractor.
      const decided = await this.decide(picked, budget);
      const orphans = decided.orphans;
      if (orphans.length > 0) {
        const deleted = await this.lock.runExclusive(
          KB_ORPHAN_SWEEPER_LOCK,
          (tx) => this.repo.deleteOrphanRows(tx, { rows: orphans, ageSeconds: KB_ORPHAN_AGE_SECONDS }),
          { timeoutMs: SWEEPER_TIMEOUT_MS },
        );
        if (deleted === null) {
          summary.lockHeld = true;
          return;
        }
        for (const row of deleted) {
          summary.orphans += 1;
          await this.removeObjects(row, ["ready", "staging"], summary);
        }
      }
      // The cursor moves past what was decided; an exhausted document budget leaves the rest for the next tick.
      const last = decided.lastDecided;
      if (last) this.cursor = { key, createdAt: last.createdAtText, id: last.id };
      if (decided.stoppedEarly) return;
      if (picked.length < KB_ORPHAN_SCAN_BATCH) {
        this.cursor = null;
        return;
      }
    }
  }

  /**
   * Keeps every candidate whose id is referenced by the page's current content or by ANY of its
   * versions; a page that cannot be decided (extraction failure, more versions than the cap, a vanished
   * page) keeps all its candidates. Returns the orphans and where the batch stopped.
   */
  private async decide(
    picked: KbOrphanCandidate[],
    budget: { documents: number },
  ): Promise<{ orphans: KbOrphanCandidate[]; lastDecided: KbOrphanCandidate | null; stoppedEarly: boolean }> {
    const referencedByPage = new Map<string, Set<string> | null>();
    const orphans: KbOrphanCandidate[] = [];
    let lastDecided: KbOrphanCandidate | null = null;
    for (const candidate of picked) {
      const pageKey = `${candidate.tenantId}:${candidate.pageId}`;
      if (!referencedByPage.has(pageKey)) {
        if (budget.documents >= KB_ORPHAN_DOCUMENTS_PER_TICK) return { orphans, lastDecided, stoppedEarly: true };
        referencedByPage.set(pageKey, await this.referencedIds(candidate.tenantId, candidate.pageId, budget));
      }
      const referenced = referencedByPage.get(pageKey);
      if (referenced !== null && referenced !== undefined && !referenced.has(candidate.id.toLowerCase())) orphans.push(candidate);
      lastDecided = candidate;
    }
    return { orphans, lastDecided, stoppedEarly: false };
  }

  /** Referenced attachment ids of one page (current content and every version), or `null` when undecidable. */
  private async referencedIds(tenantId: string, pageId: string, budget: { documents: number }): Promise<Set<string> | null> {
    try {
      const found = new Set<string>();
      const current = await this.repo.loadPageContent(tenantId, pageId);
      if (current === null) return null;
      const add = async (text: string) => {
        budget.documents += 1;
        for (const id of await this.gate.extractAttachmentIdsBackground(text)) found.add(id);
      };
      await add(current);
      let afterVersion = 0;
      let seen = 0;
      for (;;) {
        const chunk = await this.repo.listVersionContents(tenantId, pageId, { afterVersion, limit: KB_ORPHAN_VERSION_CHUNK });
        for (const version of chunk) await add(version.contentMd);
        seen += chunk.length;
        if (chunk.length < KB_ORPHAN_VERSION_CHUNK) return found;
        if (seen >= KB_ORPHAN_MAX_VERSIONS_PER_PAGE) return null; // too many to read in one go: keep
        afterVersion = chunk[chunk.length - 1].version;
      }
    } catch (error) {
      this.logFailure(`REFERENCE_SCAN_${errorCode(error)}`);
      return null; // fail closed: never delete what could not be checked
    }
  }

  /** Removes the derived keys of the row (its OWN tenant and page); `false` (logged) when the storage failed. */
  private async removeObjects(
    row: { id: string; tenantId: string; pageId: string },
    areas: Array<"staging" | "ready">,
    summary: OrphanRunSummary,
  ): Promise<boolean> {
    try {
      const scope: KbStorageScope = { tenantId: row.tenantId, pageId: row.pageId };
      await this.storage.remove(scope, areas.map((area) => kbObjectKey(scope, area, row.id)));
      return true;
    } catch {
      summary.failedRemovals += 1;
      try {
        LoggerService.logWarn("kb attachment objects left by the sweeper", {
          service: "KbAttachmentOrphanSweeper",
          method: "sweep",
          data: { code: "ATTACHMENT_OBJECTS_ORPHANED", attachment_id: row.id, page_id: row.pageId },
        });
      } catch {
        /* logging never changes the outcome */
      }
      return false;
    }
  }

  /** Every 15 minutes. Never throws out of the timer; logs counts and codes only. */
  @Cron("*/15 * * * *")
  async tick(): Promise<void> {
    try {
      const summary = await this.runOnce();
      if (summary.pendingObjects > 0 || summary.pendingRows > 0 || summary.orphans > 0 || summary.failedRemovals > 0) {
        LoggerService.logInfo("kb attachment sweeper run", {
          service: "KbAttachmentOrphanSweeper",
          method: "tick",
          data: { ...summary },
        });
      }
    } catch (error) {
      this.logFailure(errorCode(error));
    }
  }

  private logFailure(code: string): void {
    try {
      LoggerService.logError("kb attachment sweeper failed", {
        service: "KbAttachmentOrphanSweeper",
        method: "sweep",
        data: { code },
      });
    } catch {
      /* logging must never throw out of the timer */
    }
  }
}

function errorCode(error: unknown): string {
  const e = error as { code?: unknown; meta?: { code?: unknown } } | null;
  if (typeof e?.meta?.code === "string") return e.meta.code;
  return typeof e?.code === "string" ? e.code : "KB_ATTACHMENT_SWEEP_FAILED";
}
