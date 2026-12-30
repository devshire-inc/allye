import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { PrismaService } from "../../../database/prisma.service.js";
import { isLockTimeout, sqlStateOf } from "../pages/tx-retry.js";
import { chunkPage } from "./chunker.js";
import { EmbedStep } from "./embed.step.js";
import type { EmbedGate } from "./embed.step.js";
import type { ChunkDraft } from "./chunker.js";
import { KbChunksRepository } from "./infrastructure/kb-chunks.repository.js";
import type { ChunkRowUpdate, DirtyStats, ExistingChunk, IndexCandidate, IndexPage, MarkBatch } from "./infrastructure/kb-chunks.repository.js";
import { PAGE_LOCK_TIMEOUT_MS, PAGE_STATEMENT_TIMEOUT_MS, PAGE_TX_TIMEOUT_MS } from "./page-lock-bounds.js";

/** D-40 / D-42: attempts cap, fairness bounds and backoff of the dirty-page sweeper. */
export const REINDEX_LIMITS = {
  perTenant: 5,
  perTick: 20,
  maxAttempts: 8,
  backoffBaseSeconds: 30,
  backoffCapSeconds: 3600,
} as const;

/** A page that would produce more chunks than this is not indexable: fail closed, no retry. */
const MAX_CHUNKS_PER_PAGE = 5_000;
/** Cumulative `chunkPage` time per tick; the remaining pages wait for the next tick. */
const CPU_BUDGET_MS = 1_500;
/** Consecutive "superseded" results of one page that count as a failed attempt (no hot loop). */
const MAX_CONSECUTIVE_SUPERSEDED = 5;
const SUPERSEDED_MAP_MAX = 1_000;

/** Display names of spaces that have none of their own (the project name is used for project spaces). */
const COMPANY_SPACE_NAME = "Company";
const PERSONAL_SPACE_NAME = "Personal";

type ReindexPageStatus =
  /** Chunks match the current revision and the flag was cleared. */
  | "indexed"
  /** The page is in the trash: its chunks were deleted and the flag cleared (restore marks it again). */
  | "trashed"
  /** The page no longer exists (purged): nothing to do, nothing to retry. */
  | "gone"
  /** The flag was already clear. */
  | "clean"
  /** A newer mark or revision won; nothing written, no attempt counted (until the consecutive cap). */
  | "superseded"
  /** A lock timeout, deadlock or pool wait: skipped, no attempt counted. */
  | "busy"
  /** Not indexable (chunk count above the cap, tsvector limit): chunks deleted, attempts set to the cap. */
  | "unindexable"
  /** Chunking or writing failed: the page stays dirty and one attempt was recorded. */
  | "failed"
  /**
   * Chunks written (full text current) but embeddings still missing: the page stays dirty and NO attempt
   * was counted (tenant paused by a 429, held by the daily budget, pending model, shutdown, ALY-48).
   */
  | "embed_deferred";

export interface ReindexPageResult {
  status: ReindexPageStatus;
  /** New chunk rows inserted. */
  inserted: number;
  /** Vanished chunk rows deleted. */
  deleted: number;
  /** Kept rows left untouched. */
  unchanged: number;
  /** Kept rows whose ordinal changed. */
  moved: number;
  /** Kept rows re-stamped with a new page_revision at the same ordinal. */
  revisionTouched: number;
  /**
   * Kept rows at the same ordinal and revision whose heading path or index changed (ALY-54 D-04): the
   * backfill of rows indexed before `heading_index` existed, or an outline change that kept their hash.
   */
  headingTouched: number;
  /** Chunk vectors stored by the embed step (ALY-48). */
  embedded: number;
}

export interface ReindexTickResult {
  selected: number;
  indexed: number;
  failed: number;
  busy: number;
  skipped: number;
  unindexable: number;
  /** Selected pages not started because the per-tick CPU budget was spent. */
  deferred: number;
  chunksInserted: number;
  chunksDeleted: number;
  chunksUnchanged: number;
  /** Chunk vectors stored this tick (ALY-48). */
  chunksEmbedded: number;
  /** Pages left dirty for their embeddings without an attempt (paused, held, pending, shutdown). */
  embedDeferred: number;
}

interface ChunkPlan {
  deleteIds: string[];
  /** Kept rows whose ordinal changes: parked first, then written. */
  moveIds: string[];
  /** Final ordinal, revision, heading path and index of every kept row that needs a write. */
  updates: ChunkRowUpdate[];
  inserts: ChunkDraft[];
  revisionTouched: number;
  headingTouched: number;
}

const samePath = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Pure diff between the stored rows and the new drafts. Hashes are NOT unique per page, so rows are
 * matched as a multiset: a draft takes an unused row with its hash, preferring the same ordinal.
 * Kept rows keep their id (and their embedding); only a differing ordinal, revision, heading path or
 * heading index is written. The heading path and index are not part of the content hash (ALY-54 D-04):
 * a kept row takes them from its draft (two rows of one hash may swap places; each gets its draft's
 * values), so an outline change or the backfill of a NULL index never re-inserts or re-embeds a row.
 */
function planChunkChanges(existing: readonly ExistingChunk[], drafts: readonly ChunkDraft[], revision: number): ChunkPlan {
  const pool = new Map<string, ExistingChunk[]>();
  for (const row of [...existing].sort((a, b) => a.ordinal - b.ordinal)) {
    const list = pool.get(row.contentHash);
    if (list) list.push(row);
    else pool.set(row.contentHash, [row]);
  }
  const plan: ChunkPlan = { deleteIds: [], moveIds: [], updates: [], inserts: [], revisionTouched: 0, headingTouched: 0 };
  for (const draft of drafts) {
    const list = pool.get(draft.contentHash);
    if (!list || list.length === 0) {
      plan.inserts.push(draft);
      continue;
    }
    const sameOrdinal = list.findIndex((r) => r.ordinal === draft.ordinal);
    const [row] = list.splice(sameOrdinal >= 0 ? sameOrdinal : 0, 1);
    const update = { id: row.id, ordinal: draft.ordinal, pageRevision: revision, headingPath: draft.headingPath, headingIndex: draft.headingIndex };
    if (row.ordinal !== draft.ordinal) {
      plan.moveIds.push(row.id);
      plan.updates.push(update);
    } else if (row.pageRevision !== revision) {
      plan.updates.push(update);
      plan.revisionTouched += 1;
    } else if (row.headingIndex !== draft.headingIndex || !samePath(row.headingPath, draft.headingPath)) {
      plan.updates.push(update);
      plan.headingTouched += 1;
    }
  }
  for (const list of pool.values()) for (const row of list) plan.deleteIds.push(row.id);
  return plan;
}

/** Thrown inside the page transaction to roll it back without counting a failed attempt. */
class ReindexSuperseded extends Error {
  constructor() {
    super("kb reindex superseded");
  }
}

/**
 * Wraps an error thrown by the embed step (after the chunk write succeeded) so the failure is recorded
 * as an EMBED failure (`recordFailure(..., embed = true)`); busy/unindexable are judged on
 * the original error.
 */
class EmbedStepFailure extends Error {
  constructor(readonly original: unknown) {
    super("kb embed step failed");
  }
}

function spaceNameOf(page: IndexPage): string {
  if (page.spaceKind === "project") return page.projectName ?? "Project";
  return page.spaceKind === "personal" ? PERSONAL_SPACE_NAME : COMPANY_SPACE_NAME;
}

/**
 * Contention, not a fault of the page: lock timeout, deadlock, pool wait, a transaction that could not
 * start. An expired transaction (P2028 "already closed") is NOT busy: a page that keeps exceeding its transaction timeout must be backed off (soft failure).
 */
function isBusy(error: unknown): boolean {
  if (isLockTimeout(error)) return true;
  // P2028 is raised both for an expired transaction (soft failure) and when a transaction could not
  // START within maxWait (pool pressure: the page did nothing wrong).
  const e = error as { code?: unknown; message?: unknown } | null;
  if (e?.code === "P2028" && typeof e.message === "string" && /unable to start a transaction/i.test(e.message)) return true;
  if (sqlStateOf(error) === "40P01") return true;
  const code = (error as { code?: unknown } | null)?.code;
  return code === "P2024";
}

/** SQLSTATE 54000 program_limit_exceeded (a tsvector above its size limit): retrying cannot help. */
function isUnindexableError(error: unknown): boolean {
  return sqlStateOf(error) === "54000";
}

const emptyResult = (status: ReindexPageStatus): ReindexPageResult => ({
  status,
  inserted: 0,
  deleted: 0,
  unchanged: 0,
  moved: 0,
  revisionTouched: 0,
  headingTouched: 0,
  embedded: 0,
});

/**
 * Dirty-page chunk writer (ALY-43 AC-02, AC-03, AC-04, D-32, D-40, D-42). New rows get a null
 * embedding; when embeddings are on for the tenant (ALY-48) the flag is kept by the chunk write and the
 * embed step (`embed.step.ts`) fills the vectors after it, outside every transaction, then clears it.
 *
 * AC-02 reads "the latest content under the page lock". It is realized as read-before-lock plus a
 * revision and dirty-mark re-check under the lock: if either changed the page is "superseded" and
 * nothing is written, so only content of the current revision is ever written (same effect, and the
 * synchronous chunker never runs while a lock is held).
 *
 * Per page: (1) read the page, its ancestors and (outside every lock) run `chunkPage`, which is
 * synchronous CPU work; (2) ONE transaction: advisory key `kb:page:<id>` (the key restore and purge
 * use), then the row `FOR NO KEY UPDATE` (the lock every save and redaction takes), with a local
 * `statement_timeout`. Under the lock the revision and the dirty mark are compared with what was read:
 * different means "superseded" (nothing written, no attempt counted). Otherwise the chunks are written
 * (binding obligation of versions/redact.service.ts: only for the current revision, under the lock) and
 * the flag is cleared by compare-and-clear in the same transaction. A failure rolls everything back,
 * then a separate transaction records the attempt.
 *
 * Trashed pages: chunks are deleted and the flag cleared (search reads live rows only; restore marks the
 * page dirty again, ALY-42 AC-56). Unknown pages are skipped; selection only returns existing dirty rows.
 *
 * Unindexable pages (more than MAX_CHUNKS_PER_PAGE chunks, or a tsvector above its limit): fail closed,
 * the chunks are deleted (no stale text keeps serving), attempts jump to the cap, no retry.
 *
 * CPU: stored content passed the content guard; the cumulative `chunkPage` time of a tick is capped
 * (CPU_BUDGET_MS) and the remaining pages wait for the next tick.
 */
@Injectable()
export class ReindexService {
  private readonly consecutiveSuperseded = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly chunks: KbChunksRepository,
    /** ALY-48 embed step; absent (no embeddings at all) when the service is built by hand. */
    private readonly embed?: EmbedStep,
  ) {}

  /** Candidate selection; the sweeper calls it inside its exclusive lock and releases the lock right after. */
  async selectBatch(tx: Prisma.TransactionClient): Promise<IndexCandidate[]> {
    const held = this.embed ? await this.embed.heldSpec(tx) : null;
    return this.chunks.listCandidates(tx, REINDEX_LIMITS, held);
  }

  /** The sweeper runs the marking sweep on this tick: process start or after the version retry (ALY-48 AC-04, C6). */
  sweepPending(): boolean {
    return this.embed?.sweepPending() ?? false;
  }

  sweepCompleted(): void {
    this.embed?.sweepCompleted();
  }

  /** One bounded batch of the marking pass (C6), inside the sweeper lock transaction. */
  async markSweepBatch(tx: Prisma.TransactionClient): Promise<MarkBatch> {
    return this.embed ? this.embed.markSweepBatch(tx) : { marked: 0, last: null, done: true };
  }

  /** After the batch's lock transaction committed. */
  sweepBatchCommitted(batch: MarkBatch): void {
    this.embed?.sweepBatchCommitted(batch);
  }

  /** Processes the selected pages one at a time, outside any sweeper lock. Never throws per page. */
  async processBatch(candidates: readonly IndexCandidate[]): Promise<ReindexTickResult> {
    const result: ReindexTickResult = {
      selected: candidates.length,
      indexed: 0,
      failed: 0,
      busy: 0,
      skipped: 0,
      unindexable: 0,
      deferred: 0,
      chunksInserted: 0,
      chunksDeleted: 0,
      chunksUnchanged: 0,
      chunksEmbedded: 0,
      embedDeferred: 0,
    };
    this.embed?.beginTick();
    let cpuMs = 0;
    for (let i = 0; i < candidates.length; i += 1) {
      if (cpuMs >= CPU_BUDGET_MS) {
        result.deferred = candidates.length - i;
        break;
      }
      const { result: page, cpuMs: spent } = await this.process(candidates[i].tenantId, candidates[i].pageId);
      cpuMs += spent;
      if (page.status === "indexed" || page.status === "trashed") result.indexed += 1;
      else if (page.status === "failed") result.failed += 1;
      else if (page.status === "busy") result.busy += 1;
      else if (page.status === "unindexable") result.unindexable += 1;
      else if (page.status === "embed_deferred") result.embedDeferred += 1;
      else result.skipped += 1;
      result.chunksEmbedded += page.embedded;
      result.chunksInserted += page.inserted;
      result.chunksDeleted += page.deleted;
      result.chunksUnchanged += page.unchanged;
    }
    // One probe chunk when the model-change state or a recovered version needs a result (C8).
    await this.embed?.probeIfDue();
    return result;
  }

  /** Reindexes one page now. Never throws. */
  async reindexPage(tenantId: string, pageId: string): Promise<ReindexPageResult> {
    return (await this.process(tenantId, pageId)).result;
  }

  async dirtyStats(): Promise<DirtyStats> {
    const held = this.embed ? await this.embed.heldSpec() : null;
    const stats = await this.chunks.dirtyStats(this.prisma, REINDEX_LIMITS.maxAttempts, held);
    // Re-embed backlog (D-114): only when embeddings are on; a failed bounded count is just absent.
    const backlog = this.embed ? await this.embed.reembedBacklog() : null;
    return backlog === null ? stats : { ...stats, reembedBacklog: backlog };
  }

  private async process(tenantId: string, pageId: string): Promise<{ result: ReindexPageResult; cpuMs: number }> {
    let cpuMs = 0;
    let read: IndexPage | null = null;
    try {
      read = await this.chunks.readPage(this.prisma, tenantId, pageId);
      if (!read) return { result: await this.settle(tenantId, pageId, emptyResult("gone")), cpuMs };
      if (!read.indexDirtyAt) return { result: await this.settle(tenantId, pageId, emptyResult("clean")), cpuMs };

      let drafts: ChunkDraft[] | null = null;
      if (!read.deletedAt) {
        const ancestorTitles = await this.chunks.ancestorTitles(this.prisma, tenantId, pageId);
        const startedAt = Date.now();
        try {
          drafts = chunkPage({ spaceName: spaceNameOf(read), ancestorTitles, pageTitle: read.title, contentMarkdown: read.contentMd });
        } finally {
          cpuMs = Date.now() - startedAt;
        }
        if (drafts.length > MAX_CHUNKS_PER_PAGE) {
          return { result: await this.failClosed(read), cpuMs };
        }
      }
      const snapshot = read;
      const planned = drafts;
      // Tenant from the page row, never from the caller.
      const gate = this.embed && !read.deletedAt ? await this.embed.gateFor(read.tenantId) : null;
      const written = await this.prisma.$transaction((tx) => this.writeLocked(tx, snapshot, planned, gate), { timeout: PAGE_TX_TIMEOUT_MS });
      if (!written.embedPending || !gate || !this.embed) return { result: await this.settle(tenantId, pageId, written.result), cpuMs };
      return { result: await this.embedAfterWrite(snapshot, gate, written.result), cpuMs };
    } catch (thrown) {
      if (thrown instanceof ReindexSuperseded) return { result: await this.settle(tenantId, pageId, emptyResult("superseded")), cpuMs };
      const embedFailure = thrown instanceof EmbedStepFailure;
      const error = embedFailure ? thrown.original : thrown;
      if (isBusy(error)) return { result: emptyResult("busy"), cpuMs };
      if (read && !embedFailure && isUnindexableError(error)) return { result: await this.failClosed(read), cpuMs };
      await this.recordFailure(tenantId, pageId, error, embedFailure);
      return { result: emptyResult("failed"), cpuMs };
    }
  }

  /** Counts consecutive "superseded" results of a page; the fifth is recorded as a failed attempt. */
  private async settle(tenantId: string, pageId: string, result: ReindexPageResult): Promise<ReindexPageResult> {
    if (result.status !== "superseded") {
      this.consecutiveSuperseded.delete(pageId);
      return result;
    }
    const count = (this.consecutiveSuperseded.get(pageId) ?? 0) + 1;
    if (count < MAX_CONSECUTIVE_SUPERSEDED) {
      if (this.consecutiveSuperseded.size >= SUPERSEDED_MAP_MAX) this.consecutiveSuperseded.clear();
      this.consecutiveSuperseded.set(pageId, count);
      return result;
    }
    this.consecutiveSuperseded.delete(pageId);
    await this.recordFailure(tenantId, pageId, { code: "KB_INDEX_SUPERSEDED_LOOP" });
    return { ...result, status: "failed" };
  }

  /**
   * After tx1 kept the flag (C4): the embed step runs outside every transaction, then maps its outcome.
   * A failure counts one attempt; paused, held, pending and shutdown count none.
   */
  private async embedAfterWrite(read: IndexPage, gate: EmbedGate, written: ReindexPageResult): Promise<ReindexPageResult> {
    let outcome: Awaited<ReturnType<EmbedStep["embedPage"]>>;
    try {
      outcome = await this.embed!.embedPage(
        { tenantId: read.tenantId, pageId: read.id, revision: read.revision, dirtyAt: read.indexDirtyAt as string },
        gate,
      );
    } catch (error) {
      throw new EmbedStepFailure(error);
    }
    const result = { ...written, embedded: outcome.embedded };
    if (outcome.kind === "complete") return this.settle(read.tenantId, read.id, result);
    if (outcome.kind === "superseded") return this.settle(read.tenantId, read.id, { ...result, status: "superseded" });
    this.consecutiveSuperseded.delete(read.id);
    if (outcome.kind === "failed") {
      await this.recordFailure(read.tenantId, read.id, { code: outcome.code }, true);
      return { ...result, status: "failed" };
    }
    return { ...result, status: "embed_deferred" };
  }

  private async writeLocked(
    tx: Prisma.TransactionClient,
    read: IndexPage,
    drafts: ChunkDraft[] | null,
    gate: EmbedGate | null = null,
  ): Promise<{ result: ReindexPageResult; embedPending: boolean }> {
    const done = (result: ReindexPageResult) => ({ result, embedPending: false });
    const page = await this.chunks.lockAndLoadPage(tx, read.tenantId, read.id, {
      lockTimeoutMs: PAGE_LOCK_TIMEOUT_MS,
      statementTimeoutMs: PAGE_STATEMENT_TIMEOUT_MS,
    });
    if (!page) return done(emptyResult("gone"));
    if (page.revision !== read.revision || page.indexDirtyAt !== read.indexDirtyAt) return done(emptyResult("superseded"));

    if (page.deletedAt) {
      const deleted = await this.chunks.deleteAllChunks(tx, page.tenantId, page.id);
      await this.clearOrSupersede(tx, page);
      return done({ ...emptyResult("trashed"), deleted });
    }
    if (drafts === null) return done(emptyResult("superseded"));

    const existing = await this.chunks.listChunks(tx, page.tenantId, page.id);
    const plan = planChunkChanges(existing, drafts, page.revision);

    // Order matters (UNIQUE(page_id, ordinal) is not deferrable): free the ordinals of vanished rows,
    // park the rows that move on negative ordinals, write final ordinals, then insert.
    // An unchanged page issues no chunk statement at all (AC-02: a rerun changes no row).
    if (plan.deleteIds.length > 0) await this.chunks.deleteChunks(tx, page.tenantId, page.id, plan.deleteIds);
    if (plan.moveIds.length > 0) await this.chunks.parkChunks(tx, page.tenantId, page.id, plan.moveIds);
    if (plan.updates.length > 0) await this.chunks.updateChunks(tx, page.tenantId, page.id, plan.updates);
    if (plan.inserts.length > 0) {
      await this.chunks.insertChunks(tx, { tenantId: page.tenantId, spaceId: page.spaceId, pageId: page.id }, plan.inserts, page.revision);
    }
    // Embeddings on for the tenant and a chunk still needs one (ALY-48 C4): keep the flag, the embed
    // step clears it. Otherwise (off, or nothing to embed) clear exactly as before (AC-04).
    const embedPending = gate !== null && (await this.chunks.countChunksNeedingEmbedding(tx, page.tenantId, page.id, gate.target)) > 0;
    if (embedPending) {
      await this.chunks.markChunksWritten(tx, { tenantId: page.tenantId, pageId: page.id, dirtyAt: page.indexDirtyAt as string });
    } else {
      await this.clearOrSupersede(tx, page);
    }

    const kept = existing.length - plan.deleteIds.length;
    return {
      result: {
        status: "indexed",
        inserted: plan.inserts.length,
        deleted: plan.deleteIds.length,
        unchanged: kept - plan.updates.length,
        moved: plan.moveIds.length,
        revisionTouched: plan.revisionTouched,
        headingTouched: plan.headingTouched,
        embedded: 0,
      },
      embedPending,
    };
  }

  private async clearOrSupersede(tx: Prisma.TransactionClient, page: IndexPage): Promise<void> {
    const cleared = await this.chunks.clearDirty(tx, {
      tenantId: page.tenantId,
      pageId: page.id,
      dirtyAt: page.indexDirtyAt as string,
      revision: page.revision,
    });
    if (!cleared) throw new ReindexSuperseded();
  }

  /** Non-retryable: under the page lock delete the chunks and set attempts to the cap. */
  private async failClosed(read: IndexPage): Promise<ReindexPageResult> {
    try {
      const outcome = await this.prisma.$transaction(
        async (tx) => {
          const page = await this.chunks.lockAndLoadPage(tx, read.tenantId, read.id, {
            lockTimeoutMs: PAGE_LOCK_TIMEOUT_MS,
            statementTimeoutMs: PAGE_STATEMENT_TIMEOUT_MS,
          });
          if (!page) return emptyResult("gone");
          if (page.revision !== read.revision || page.indexDirtyAt !== read.indexDirtyAt) return emptyResult("superseded");
          const deleted = await this.chunks.deleteAllChunks(tx, page.tenantId, page.id);
          await this.chunks.failClosed(tx, { tenantId: page.tenantId, pageId: page.id, maxAttempts: REINDEX_LIMITS.maxAttempts });
          return { ...emptyResult("unindexable"), deleted };
        },
        { timeout: PAGE_TX_TIMEOUT_MS },
      );
      if (outcome.status === "unindexable") {
        this.logWarn("kb reindex page unindexable", "KB_INDEX_UNINDEXABLE", read.tenantId, read.id);
      }
      return this.settle(read.tenantId, read.id, outcome);
    } catch (error) {
      if (isBusy(error)) return emptyResult("busy");
      await this.recordFailure(read.tenantId, read.id, error);
      return emptyResult("failed");
    }
  }

  /** After the rollback: one more attempt in its own transaction. Logs ids and a code, never content. */
  /** `embed`: the failure came from the embed step (the chunk write had succeeded), see KbChunksRepository.heldPage. */
  private async recordFailure(tenantId: string, pageId: string, error: unknown, embed = false): Promise<void> {
    const code = (error as { code?: unknown } | null)?.code;
    let attempts: number | null = null;
    try {
      attempts = await this.prisma.$transaction((tx) => this.chunks.recordFailure(tx, { tenantId, pageId, embed }), { timeout: 10_000 });
    } catch {
      /* the page stays dirty; the next tick tries again */
    }
    this.logWarn("kb reindex page failed", typeof code === "string" ? code : "KB_REINDEX_PAGE_FAILED", tenantId, pageId);
    if (attempts !== null && attempts >= REINDEX_LIMITS.maxAttempts) {
      this.logWarn("kb reindex page exhausted", "KB_INDEX_EXHAUSTED", tenantId, pageId);
    }
  }

  private logWarn(message: string, code: string, tenantId: string, pageId: string): void {
    try {
      LoggerService.logWarn(message, {
        service: "ReindexService",
        method: "reindexPage",
        data: { code, tenant_id: tenantId, page_id: pageId },
      });
    } catch {
      /* logging never throws out of the sweeper */
    }
  }
}
