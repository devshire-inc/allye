import { Injectable, OnApplicationShutdown } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { PrismaService } from "../../../database/prisma.service.js";
import type { KbPagesDb } from "../pages/kb-pages.repository.js";
import { KbChunksRepository } from "./infrastructure/kb-chunks.repository.js";
import type { EmbeddingTarget, HeldSpec, MarkBatch, StoredEmbedding } from "./infrastructure/kb-chunks.repository.js";
import { KbEmbeddingStateRepository } from "./infrastructure/kb-embedding-state.repository.js";
import type { KbEmbeddingStateRow } from "./infrastructure/kb-embedding-state.repository.js";
import { KbTenantSettingsRepository } from "./infrastructure/kb-tenant-settings.repository.js";
import { KbEmbedder, KbEmbedError } from "./kb-embedder.js";
import type { KbEmbedding, KbEmbeddingVersion } from "./kb-embedder.js";
import { KbEmbeddingConfig } from "./kb-embedding-config.js";
import { KB_MODEL_CHANGE_CONFIRMATIONS, KbModelChangeDetector, KbModelStateError } from "./model-change.js";
import { PAGE_LOCK_TIMEOUT_MS, PAGE_STATEMENT_TIMEOUT_MS, PAGE_TX_TIMEOUT_MS } from "./page-lock-bounds.js";
import { isQueryVector, KB_QUERY_VECTOR_DIMENSIONS } from "./vector-search.js";

/** Chunks a tenant may embed per UTC day (ALY-48 AC-03, D-113). */
export const KB_EMBED_DAILY_BUDGET = 5_000;
/** Wall-clock bound of the embed work of one tick: after it no new page starts embedding. */
export const KB_EMBED_TICK_BUDGET_MS = 45_000;
/**
 * A version reported unavailable pauses embedding this long; then naturally dirty pages retry it. The
 * marking sweep runs again only after the first successful store.
 */
export const KB_EMBED_VERSION_RETRY_MS = 15 * 60_000;
/**
 * The tick probe (C8) waits this long after a probe call that failed, was rate limited,
 * was rejected or hit an unavailable version: while the port keeps failing, at most one probe call per
 * KB_EMBED_PROBE_BACKOFF_MS per instance.
 */
export const KB_EMBED_PROBE_BACKOFF_MS = KB_EMBED_VERSION_RETRY_MS;
/** Probe calls answered with a candidate (no confirmation) before the probe backs off. */
export const KB_EMBED_PROBE_CANDIDATE_CAP = 2 * KB_MODEL_CHANGE_CONFIRMATIONS;
/** Wall-clock bound of the re-enable marking inside the request; the sweeper finishes the rest. */
export const KB_REENABLE_MARK_BUDGET_MS = 20_000;
/**
 * Re-embed backlog count: every tick while it is useful (marking sweep due, a candidate
 * counted, or within KB_BACKLOG_RECENT_CHANGE_MS of `changed_at`), otherwise every KB_BACKLOG_EVERY_TICKS ticks.
 */
export const KB_BACKLOG_RECENT_CHANGE_MS = 60 * 60_000;
export const KB_BACKLOG_EVERY_TICKS = 15;
/** The sweeper runs every minute: a refusal that lasts longer keeps its tenant paused across ticks. */
export const KB_EMBED_TICK_MS = 60_000;
/** Longest pause of a tenant across ticks; then one page asks again (the budget can change meanwhile). */
export const KB_EMBED_PAUSE_MAX_MS = 15 * 60_000;
/** Failure code of a port call that failed (not rate limited, not an unavailable version). */
const PORT_FAILURE_CODE = "KB_EMBED_UNAVAILABLE";
/** Upper bound of one port call; a timeout is a failure (attempt counted). */
const EMBED_CALL_TIMEOUT_MS = 30_000;
/** Short read transactions of the probe chunk and the backlog count (statement time bounded in the repository). */
const READ_TX_TIMEOUT_MS = 10_000;

/**
 * The one classification of a port result (C4). `reject_dimension`: not 768 dimensions or not a valid
 * float4 vector, never counted. `pending`: another model or dims than the persisted current,
 * counted by the model-change detector (ALY-48.3, C8) and never stored, including the result that
 * confirms the change.
 */
export type EmbedClassification = "store" | "reject_dimension" | "pending";

/** Embeddings are on for this tenant in this tick: the target every chunk is compared with. */
export interface EmbedGate {
  target: EmbeddingTarget;
  version: KbEmbeddingVersion;
}

export interface EmbedPageRef {
  tenantId: string;
  pageId: string;
  revision: number;
  dirtyAt: string;
}

/**
 * complete: the flag was cleared (every live chunk has a current embedding, or the version is
 *   unavailable and the page is handled as disabled).
 * failed: one attempt must be counted (port failure, timeout, rejected dimensions).
 * deferred: left dirty, no attempt (rate limited, held, pending model, tick bound, shutdown, tenant
 *   disabled meanwhile, a newer mark, a remaining chunk).
 * superseded: a new revision while the port was called; nothing stored.
 */
export type EmbedPageOutcome =
  | { kind: "complete" | "deferred" | "superseded"; embedded: number }
  | { kind: "failed"; embedded: number; code: string };

type StopReason = "failed" | "paused" | "pending" | "unavailable_version" | "aborted" | "deadline" | null;

/** One port call and its verdict, side effects already applied (OPT-02: shared by pages and the probe). */
type EmbedOne =
  | { kind: "store"; result: KbEmbedding }
  | { kind: "stop"; stop: "failed"; code: string }
  | { kind: "stop"; stop: "pending"; stateBusy?: boolean }
  | { kind: "stop"; stop: "paused" | "unavailable_version" | "aborted" };

/**
 * The embed step of the chunk sweeper (ALY-48 AC-01..04, AC-09, BR-01..03, D-110, D-112..D-114).
 * Runs AFTER the chunk write (tx1) and outside every transaction: lists the chunks needing embedding,
 * reserves budget, calls `KbEmbedder.embedDocument` per chunk pinned to `KB_EMBEDDING_VERSION`, then
 * writes the results in a short tx2: page lock, then the tenant settings row FOR SHARE (no vector after
 * a disable), then the persisted model FOR SHARE (no vector of a model that is no longer
 * current), then the chunk rows (content hash re-checked). Lock order: page -> settings ->
 * state -> chunks; the model-change transaction holds only the state row, so there is no cycle.
 *
 * Per tick: tenants paused by a 429, tenants held by the budget, a pending model (stops all embedding
 * for the tick: the mismatch is global), and a wall-clock bound checked per page and per chunk. Per
 * process: tenants refused for longer than a tick (their held pages leave the selection, so they take no
 * slot from other tenants); a version reported unavailable (sticky for a TTL; the marking sweep runs again once, after
 * the first successful store) and our own shutdown abort. Logs ids, counts and codes only, never chunk text.
 */
@Injectable()
export class EmbedStep implements OnApplicationShutdown {
  private readonly shutdown = new AbortController();
  private paused = new Set<string>();
  /** Tenants refused for longer than a tick, until when (epoch ms); bounded by KB_EMBED_PAUSE_MAX_MS. */
  private readonly pausedUntil = new Map<string, number>();
  private held = new Set<string>();
  private tenantEnabled = new Map<string, boolean>();
  private pendingThisTick = false;
  private tickStartedAt: number | null = null;
  private tickState: Promise<KbEmbeddingStateRow | null> | null = null;
  /** A port result reached `classify` in this tick: the tick probe is not needed. */
  private classifiedThisTick = false;
  /** The first tick of the process probes the port once (a new version is only ever set by a restart). */
  private startProbeDue = true;
  /** No probe before this instant (after a failed, rate limited, rejected or unavailable probe call). */
  private probeNotBefore: number | null = null;
  /** Probe calls answered with a candidate since the last confirmation or stored-model answer. */
  private probeCandidateCalls = 0;
  /** Keyset cursor of the marking pass in progress (`kb_pages.id`); `null` = start of a pass. */
  private sweepCursor: string | null = null;
  /**
   * `changed_at` (epoch ms) of the persisted model the current or last marking pass covers; a newer
   * `changed_at` in a tick snapshot (a change confirmed by another instance) makes the sweep due.
   */
  private sweptChangedAtMs: number | null = null;
  /** What the detector answered last (the probe's candidate cap resets on a confirmation). */
  private lastObservation: "current" | "candidate" | "confirmed" | "missing" | null = null;
  /** Calls of `reembedBacklog` since the last count. */
  private backlogSkips = 0;
  /** When the pinned version was reported unavailable; embeddings stay off until KB_EMBED_VERSION_RETRY_MS later. */
  private versionUnavailableAt: number | null = null;
  /**
   * The set-based marking sweep is due: at process start, once after an unavailable version recovered,
   * and after a confirmed model change. It stays due until a pass completes (batches across ticks).
   */
  private sweepDue = true;
  /** The TTL of an unavailable version expired: the first successful store makes the sweep due again. */
  private rearmPending = false;
  private missingStateLogged = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly chunks: KbChunksRepository,
    private readonly settings: KbTenantSettingsRepository,
    private readonly state: KbEmbeddingStateRepository,
    private readonly config: KbEmbeddingConfig,
    private readonly embedder: KbEmbedder,
    private readonly detector: KbModelChangeDetector,
  ) {}

  /** Our own abort (shutdown) never counts an attempt. */
  onApplicationShutdown(): void {
    this.shutdown.abort();
  }

  /** Resets the per-tick state; the sweeper calls it at the start of every batch. */
  beginTick(): void {
    this.paused = new Set(this.pausedTenants());
    this.held = new Set();
    this.tenantEnabled = new Map();
    this.pendingThisTick = false;
    this.classifiedThisTick = false;
    this.tickState = null;
    this.tickStartedAt = Date.now();
  }

  /** Version configured and the global flag on (AC-04, AC-09). */
  configActive(): boolean {
    return this.config.embeddingsActive();
  }

  /** The sweeper runs the marking sweep under its lock on this tick (start of process, or after the version TTL). */
  sweepPending(): boolean {
    // versionUnavailable() first: it is what notices an expired TTL and re-arms the sweep.
    const unavailable = this.versionUnavailable();
    return this.sweepDue && this.config.embeddingsActive() && !unavailable;
  }

  /**
   * One bounded batch of the marking pass (C6), inside the caller's sweeper-lock
   * transaction; the cursor advances only in `sweepBatchCommitted`. Embeddings off: an empty, done batch.
   */
  async markSweepBatch(tx: KbPagesDb): Promise<MarkBatch> {
    const done: MarkBatch = { marked: 0, last: null, done: true };
    if (!this.config.embeddingsActive() || this.versionUnavailable()) return done;
    const row = await this.state.readCurrent(tx);
    if (!row) return done;
    if (this.sweepCursor === null) this.sweptChangedAtMs = row.changedAtMs ?? null; // a pass starts for this model
    return this.chunks.markPagesNeedingEmbedding(tx, { model: row.model, dimensions: row.dimensions, after: this.sweepCursor });
  }

  /** After the batch's transaction committed: advance the cursor; a done batch completes the pass. */
  sweepBatchCommitted(batch: MarkBatch): void {
    if (batch.done) {
      this.sweepCompleted();
      return;
    }
    this.sweepCursor = batch.last;
  }

  sweepCompleted(): void {
    this.sweepDue = false;
    this.sweepCursor = null;
  }

  /**
   * `null` = embeddings are off for this tenant (config, version unavailable in this process, missing
   * state, tenant setting; a missing settings row means enabled): the chunk write clears the flag as
   * before. Otherwise the target the page's chunks must match.
   */
  async gateFor(tenantId: string): Promise<EmbedGate | null> {
    const version = this.config.version();
    if (!this.config.embeddingsActive() || version === null || this.versionUnavailable()) return null;
    const target = await this.currentTarget();
    if (!target) return null;
    let enabled = this.tenantEnabled.get(tenantId);
    if (enabled === undefined) {
      enabled = (await this.settings.findEmbeddingsEnabled(tenantId)) ?? true;
      this.tenantEnabled.set(tenantId, enabled);
    }
    return enabled ? { target, version } : null;
  }

  /** What selection and the metric treat as held; `null` when embeddings are off (nothing is held). */
  async heldSpec(db?: KbPagesDb): Promise<HeldSpec | null> {
    if (!this.config.embeddingsActive() || this.versionUnavailable()) return null;
    const target = await this.targetOf(db);
    if (!target) return null;
    const pausedTenants = this.pausedTenants();
    return { ...target, budget: KB_EMBED_DAILY_BUDGET, ...(pausedTenants.length > 0 ? { pausedTenants } : {}) };
  }

  /** The tenants still paused across ticks; forgets the ones whose pause ended. */
  private pausedTenants(): string[] {
    const now = Date.now();
    for (const [tenantId, until] of this.pausedUntil) if (until <= now) this.pausedUntil.delete(tenantId);
    return [...this.pausedUntil.keys()];
  }

  private pause(tenantId: string, error: unknown): void {
    this.paused.add(tenantId);
    const retryAfterMs = error instanceof KbEmbedError ? (error.retryAfterMs ?? 0) : 0;
    if (retryAfterMs > KB_EMBED_TICK_MS) this.pausedUntil.set(tenantId, Date.now() + Math.min(retryAfterMs, KB_EMBED_PAUSE_MAX_MS));
  }

  /**
   * The single seam between port results and the model-change detector (C8). Invalid vectors are
   * rejected before it (never counted). A result of the persisted model with no candidate makes no
   * database call; anything else is decided by the detector on the locked state row.
   */
  async classify(result: KbEmbedding): Promise<EmbedClassification> {
    if (result.dimensions !== KB_QUERY_VECTOR_DIMENSIONS || !isQueryVector(result.vector)) return "reject_dimension";
    let out: Awaited<ReturnType<KbModelChangeDetector["observe"]>>;
    try {
      const state = await this.currentState();
      if (!state) return "pending";
      this.classifiedThisTick = true;
      out = await this.detector.observe(state, { model: result.model, dimensions: result.dimensions });
    } catch (error) {
      throw error instanceof KbModelStateError ? error : new KbModelStateError(error);
    }
    this.lastObservation = out.kind;
    if (out.kind === "missing") return "pending";
    this.tickState = Promise.resolve(out.state);
    if (out.kind === "confirmed") this.restartSweep(); // the bounded, batched sweep under the sweeper lock
    return out.kind === "current" ? "store" : "pending";
  }

  /**
   * Tick probe (ALY-48.3 C8), run by the sweeper after the batch. Embeds ONE chunk (the first live
   * chunk by id of an enabled tenant: any chunk serves) only when no port result was classified
   * in this tick and one of these holds:
   * - first tick of the process: a new `KB_EMBEDDING_VERSION` only takes effect on a restart, so the
   *   first candidate is counted on the first tick even when nothing is dirty;
   * - a candidate is counted (`candidate_count > 0`): one more counted result per tick, so a change is
   *   confirmed (or reset) within the next 2 ticks even for quiet tenants. With the pending stop, at
   *   most one result is counted per tick and instance; a change is thus confirmed after 3 ticks;
   * - the TTL of an unavailable version expired (`rearmPending`): a stored-model answer re-arms the
   *   marking sweep without waiting for a naturally dirty page.
   * The answer is only classified (never written); the unit is taken from that tenant's daily budget.
   * Bounds: at most one probe call per tick; the start probe is spent by any sent call; after a call
   * that failed, was rate limited, rejected or hit an unavailable version no probe runs for
   * KB_EMBED_PROBE_BACKOFF_MS, as after a failed probe read or a busy model state and after
   * KB_EMBED_PROBE_CANDIDATE_CAP candidate answers without a confirmation. The probe chunk is the first match (not rotated across tenants): each
   * probe charges one unit to that tenant. Never throws.
   */
  async probeIfDue(): Promise<void> {
    try {
      await this.probe();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      this.log("warn", "kb embed probe failed", typeof code === "string" ? code : "KB_EMBED_PROBE_FAILED");
    }
  }

  /**
   * Marking of ONE tenant's pages whose chunks need embedding after a re-enable (C6), in bounded
   * batches, each its own short transaction. `null` when embeddings are off. The
   * all-tenant pass is the sweeper's (`markSweepBatch`). `_db` is kept for the caller's signature.
   */
  async markPagesNeedingEmbedding(_db?: KbPagesDb, tenantId?: string): Promise<number | null> {
    if (!this.config.embeddingsActive() || this.versionUnavailable()) return null;
    const target = await this.targetOf();
    if (!target) return null;
    const startedAt = Date.now();
    let total = 0;
    let after: string | null = null;
    for (;;) {
      const batch: MarkBatch = await this.prisma.$transaction((tx) => this.chunks.markPagesNeedingEmbedding(tx, { ...target, tenantId, after }), {
        timeout: PAGE_TX_TIMEOUT_MS,
      });
      total += batch.marked;
      if (batch.done) return total;
      after = batch.last;
      if (Date.now() - startedAt >= KB_REENABLE_MARK_BUDGET_MS) {
        // The request stops here; the sweeper's all-tenant pass (from the start) finishes it.
        this.restartSweep();
        return total;
      }
    }
  }

  /** Re-embed backlog for the metric (D-114); `null` when embeddings are off or the bounded count failed. */
  async reembedBacklog(): Promise<number | null> {
    if (!this.config.embeddingsActive() || this.versionUnavailable()) return null;
    try {
      const state = await this.currentState();
      if (!state) return null;
      const recentChange = typeof state.changedAtMs === "number" && Date.now() - state.changedAtMs < KB_BACKLOG_RECENT_CHANGE_MS;
      const useful = this.sweepDue || state.candidateCount > 0 || recentChange;
      if (!useful && this.backlogSkips > 0 && this.backlogSkips < KB_BACKLOG_EVERY_TICKS) {
        this.backlogSkips += 1;
        return null;
      }
      this.backlogSkips = 1;
      const target = { model: state.model, dimensions: state.dimensions };
      return await this.prisma.$transaction((tx) => this.chunks.countReembedBacklog(tx, target), { timeout: READ_TX_TIMEOUT_MS });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      this.log("warn", "kb re-embed backlog unavailable", "KB_EMBED_BACKLOG_UNAVAILABLE", undefined, undefined, typeof code === "string" ? { cause: code } : {});
      return null;
    }
  }

  /**
   * Embeds the chunks of one page after tx1 kept its flag. Never inside a transaction while the port
   * is called. Database errors propagate (the caller classifies busy vs failed).
   */
  async embedPage(page: EmbedPageRef, gate: EmbedGate): Promise<EmbedPageOutcome> {
    const { tenantId, pageId } = page;
    if (!this.mayStart(tenantId)) return { kind: "deferred", embedded: 0 };
    // Uncached per page: a disable during the tick stops port calls for the next page.
    if (((await this.settings.findEmbeddingsEnabled(tenantId)) ?? true) === false) return { kind: "deferred", embedded: 0 };

    const todo = await this.chunks.listChunksNeedingEmbedding(this.prisma, tenantId, pageId, gate.target);
    let reserved: { granted: number; day: string | null } = { granted: 0, day: null };
    if (todo.length > 0) {
      reserved = await this.settings.reserveEmbedBudget(tenantId, todo.length, KB_EMBED_DAILY_BUDGET);
      if (reserved.granted === 0) {
        this.held.add(tenantId);
        return { kind: "deferred", embedded: 0 };
      }
    }

    const results: StoredEmbedding[] = [];
    let used = 0;
    let stop: StopReason = null;
    let failCode = PORT_FAILURE_CODE;
    for (const chunk of todo.slice(0, reserved.granted)) {
      if (this.shutdown.signal.aborted) {
        stop = "aborted";
        break;
      }
      if (this.tickExpired()) {
        stop = "deadline"; // the rest waits for the next tick: dirty, no attempt
        break;
      }
      used += 1;
      const one = await this.embedOne(`${chunk.breadcrumb}\n\n${chunk.text}`, gate.version, tenantId, pageId);
      if (one.kind === "store") {
        const { vector, model, dimensions } = one.result;
        results.push({ id: chunk.id, contentHash: chunk.contentHash, vector, model, dimensions });
        continue;
      }
      stop = one.stop;
      if (one.stop === "failed") failCode = one.code;
      if (one.stop === "unavailable_version") used -= 1; // the version was not served: the unit is given back
      break;
    }
    if (reserved.day !== null && reserved.granted > used) await this.releaseQuietly(tenantId, reserved.granted - used, reserved.day);
    if (reserved.granted < todo.length && stop === null) this.held.add(tenantId);
    if (stop === "aborted") return { kind: "deferred", embedded: 0 };

    const tx2 = await this.prisma.$transaction(
      async (tx) => {
        const locked = await this.chunks.lockAndLoadPage(tx, tenantId, pageId, {
          lockTimeoutMs: PAGE_LOCK_TIMEOUT_MS,
          statementTimeoutMs: PAGE_STATEMENT_TIMEOUT_MS,
        });
        if (!locked || locked.revision !== page.revision) return { superseded: true, stored: 0, cleared: false };
        await this.settings.ensureSettingsRow(tx, tenantId);
        if (!(await this.settings.shareLockEmbeddingsEnabled(tx, tenantId))) return { superseded: false, stored: 0, cleared: false };
        // Another instance may have confirmed a model change after this tick's snapshot.
        const current = await this.state.shareLockCurrent(tx);
        if (!current || current.model !== gate.target.model || current.dimensions !== gate.target.dimensions) {
          return { superseded: false, stored: 0, cleared: false, staleModel: true };
        }
        // A newer mark with the same revision (rename, move): hash-matched vectors are still valid; only the clear is skipped.
        const stored = await this.chunks.storeEmbeddings(tx, tenantId, pageId, results);
        const sameMark = locked.indexDirtyAt === page.dirtyAt;
        const clear =
          sameMark &&
          (stop === "unavailable_version" || (await this.chunks.countChunksNeedingEmbedding(tx, tenantId, pageId, gate.target)) === 0);
        const cleared = clear ? await this.chunks.clearDirty(tx, { tenantId, pageId, dirtyAt: page.dirtyAt, revision: page.revision }) : false;
        return { superseded: false, stored, cleared };
      },
      { timeout: PAGE_TX_TIMEOUT_MS },
    );

    if (tx2.superseded) return { kind: "superseded", embedded: 0 };
    if ("staleModel" in tx2) {
      this.tickState = null; // re-read the persisted model for the next pages
      return { kind: "deferred", embedded: 0 }; // nothing stored, still dirty, no attempt
    }
    if (stop === "failed") return { kind: "failed", embedded: tx2.stored, code: failCode };
    return { kind: tx2.cleared ? "complete" : "deferred", embedded: tx2.stored };
  }

  private async probe(): Promise<void> {
    if (this.classifiedThisTick) {
      this.startProbeDue = false;
      return;
    }
    if (this.pendingThisTick || this.shutdown.signal.aborted || this.tickExpired()) return;
    if (this.probeNotBefore !== null && Date.now() < this.probeNotBefore) return;
    const version = this.config.version();
    // versionUnavailable() first: it is what notices an expired TTL and sets rearmPending.
    if (this.versionUnavailable() || !this.config.embeddingsActive() || version === null) return;
    const state = await this.currentState();
    if (!state || !(this.startProbeDue || this.rearmPending || state.candidateCount > 0)) return;
    let chunk: Awaited<ReturnType<KbChunksRepository["findProbeChunk"]>>;
    try {
      chunk = await this.prisma.$transaction((tx) => this.chunks.findProbeChunk(tx), { timeout: READ_TX_TIMEOUT_MS });
    } catch (error) {
      // A failing probe read is not retried every tick.
      this.startProbeDue = false;
      this.probeNotBefore = Date.now() + KB_EMBED_PROBE_BACKOFF_MS;
      throw error;
    }
    if (!chunk) {
      this.startProbeDue = false;
      return;
    }
    const { tenantId } = chunk;
    if (this.paused.has(tenantId) || this.held.has(tenantId)) return;
    const reserved = await this.settings.reserveEmbedBudget(tenantId, 1, KB_EMBED_DAILY_BUDGET);
    if (reserved.granted === 0) {
      this.held.add(tenantId);
      return;
    }
    this.startProbeDue = false; // spent by any sent call, whatever its outcome
    const one = await this.embedOne(`${chunk.breadcrumb}\n\n${chunk.text}`, version, tenantId);
    if (one.kind === "store") {
      this.probeCandidateCalls = 0;
      return;
    }
    if (one.stop === "pending" && !one.stateBusy) {
      // a counted candidate wants the next tick, up to the cap; a confirmation resets it
      if (this.lastObservation === "confirmed") {
        this.probeCandidateCalls = 0;
        return;
      }
      this.probeCandidateCalls += 1;
      if (this.probeCandidateCalls < KB_EMBED_PROBE_CANDIDATE_CAP) return;
      this.probeCandidateCalls = 0;
    }
    if (one.stop === "unavailable_version" && reserved.day !== null) await this.releaseQuietly(tenantId, 1, reserved.day);
    if (one.stop === "failed" && one.code === PORT_FAILURE_CODE) this.log("warn", "kb embed probe failed", "KB_EMBED_PROBE_FAILED", tenantId);
    this.probeNotBefore = Date.now() + KB_EMBED_PROBE_BACKOFF_MS;
  }

  /**
   * One port call pinned to the version, then its single classification, with every side effect of the
   * verdict (OPT-02): rate limit pauses the tenant; an unavailable version starts its TTL; a stored-model
   * result may re-arm the sweep; a rejected result is logged; another model (or a busy model state)
   * stops the tick. Never inside a transaction.
   */
  private async embedOne(text: string, version: KbEmbeddingVersion, tenantId: string, pageId?: string): Promise<EmbedOne> {
    let result: KbEmbedding;
    try {
      result = await this.embedder.embedDocument(text, {
        version,
        tenantId,
        signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(EMBED_CALL_TIMEOUT_MS)]),
      });
    } catch (error) {
      const stop = this.stopReasonOf(error);
      if (stop === "paused") this.pause(tenantId, error);
      if (stop === "unavailable_version") this.markVersionUnavailable(tenantId, pageId);
      return stop === "failed" ? { kind: "stop", stop, code: PORT_FAILURE_CODE } : { kind: "stop", stop };
    }
    let verdict: EmbedClassification;
    try {
      verdict = await this.classify(result);
    } catch (error) {
      if (!(error instanceof KbModelStateError)) throw error;
      // The model state is busy or unreadable: not the page's fault. Dirty, no attempt, tick stops.
      this.pendingThisTick = true;
      this.log("warn", "kb embedding state busy; embedding paused for this tick", error.code, tenantId, pageId);
      return { kind: "stop", stop: "pending", stateBusy: true };
    }
    if (verdict === "store") {
      this.noteStored();
      return { kind: "store", result };
    }
    if (verdict === "reject_dimension") return { kind: "stop", stop: "failed", code: this.logRejected(result, tenantId, pageId) };
    this.markPending(tenantId, pageId);
    return { kind: "stop", stop: "pending" };
  }

  /** A new marking pass from the start (a confirmed change here or elsewhere, a re-enable over its budget). */
  private restartSweep(): void {
    this.sweepDue = true;
    this.sweepCursor = null;
  }

  /** A result of the persisted model: after an unavailable version, the version works again. */
  private noteStored(): void {
    if (!this.rearmPending) return;
    this.rearmPending = false;
    this.sweepDue = true; // re-mark what was cleared meanwhile, once (under the sweeper lock)
  }

  /** Logs a rejected result (codes and sizes only); returns the failure code. */
  private logRejected(result: KbEmbedding, tenantId?: string, pageId?: string): string {
    const sized =
      result.dimensions === KB_QUERY_VECTOR_DIMENSIONS && Array.isArray(result.vector) && result.vector.length === KB_QUERY_VECTOR_DIMENSIONS;
    const code = sized ? "KB_EMBED_VECTOR_INVALID" : "KB_EMBED_DIMENSION_REJECTED";
    const message = sized ? "kb embed result rejected (invalid vector)" : "kb embed result rejected (dimensions)";
    this.log("error", message, code, tenantId, pageId, { dimensions: Number(result.dimensions) || 0 });
    return code;
  }

  private mayStart(tenantId: string): boolean {
    if (this.shutdown.signal.aborted || this.versionUnavailable() || this.pendingThisTick) return false;
    if (this.paused.has(tenantId) || this.held.has(tenantId)) return false;
    return !this.tickExpired();
  }

  private tickExpired(): boolean {
    return this.tickStartedAt !== null && Date.now() - this.tickStartedAt >= KB_EMBED_TICK_BUDGET_MS;
  }

  /**
   * Sticky for KB_EMBED_VERSION_RETRY_MS. On expiry only the pause ends (naturally dirty pages try the
   * version again); the sweep waits for a successful store (`rearmPending`), so a persistently bad
   * version never re-marks pages. A repeat failure restarts the TTL.
   */
  private versionUnavailable(): boolean {
    if (this.versionUnavailableAt === null) return false;
    if (Date.now() - this.versionUnavailableAt < KB_EMBED_VERSION_RETRY_MS) return true;
    this.versionUnavailableAt = null;
    this.rearmPending = true;
    return false;
  }

  private stopReasonOf(error: unknown): "failed" | "paused" | "unavailable_version" | "aborted" {
    if (this.shutdown.signal.aborted) return "aborted";
    if (error instanceof KbEmbedError) {
      if (error.kind === "rate_limited") return "paused";
      if (error.kind === "version_unavailable") return "unavailable_version";
    }
    return "failed";
  }

  /**
   * The pinned version is not served on this instance: for KB_EMBED_VERSION_RETRY_MS embeddings behave
   * as disabled (flags cleared, chunks written without vectors, no attempt, no port call, no budget).
   * The chunks keep needing embedding; after the TTL naturally dirty pages retry, and the first
   * successful store makes the marking sweep due again (under the sweeper lock). Logged once per occurrence.
   */
  private markVersionUnavailable(tenantId: string, pageId?: string): void {
    if (this.versionUnavailableAt !== null) return;
    this.versionUnavailableAt = Date.now();
    this.log("error", "kb embedding version unavailable; embeddings off until the retry", "KB_EMBED_VERSION_UNAVAILABLE", tenantId, pageId);
  }

  /** A result of another model or dims than the persisted current: global, so the tick stops embedding (logged once per tick). */
  private markPending(tenantId: string, pageId?: string): void {
    if (this.pendingThisTick) return;
    this.pendingThisTick = true;
    this.log("warn", "kb embedding model differs from the persisted current; embedding paused for this tick", "KB_EMBED_MODEL_PENDING", tenantId, pageId);
  }

  private async targetOf(db?: KbPagesDb): Promise<EmbeddingTarget | null> {
    const row = await this.state.readCurrent(db);
    if (!row) return null;
    this.noteChangedAt(row);
    return { model: row.model, dimensions: row.dimensions };
  }

  /**
   * A model change confirmed by ANOTHER instance after the marking pass this instance ran
   * (or runs) makes the pass due again here. Fed by the state reads every tick already does (the
   * selection's held spec, the tick snapshot): no extra query.
   */
  private noteChangedAt(row: KbEmbeddingStateRow): void {
    if (typeof row.changedAtMs !== "number" || this.sweptChangedAtMs === null || row.changedAtMs <= this.sweptChangedAtMs) return;
    this.sweptChangedAtMs = null;
    this.restartSweep();
  }

  private async currentTarget(): Promise<EmbeddingTarget | null> {
    const state = await this.currentState();
    return state ? { model: state.model, dimensions: state.dimensions } : null;
  }

  /** The state row read once per tick (refreshed by the detector's answers). */
  private async currentState(): Promise<KbEmbeddingStateRow | null> {
    if (!this.tickState) {
      const read = this.state.readCurrent();
      this.tickState = read;
      read.catch(() => {
        if (this.tickState === read) this.tickState = null;
      });
    }
    const state = await this.tickState;
    if (state) this.noteChangedAt(state);
    if (!state && !this.missingStateLogged) {
      this.missingStateLogged = true;
      this.log("error", "kb embedding state row missing; embeddings off", "KB_EMBED_STATE_MISSING");
    }
    return state;
  }

  private async releaseQuietly(tenantId: string, count: number, day: string): Promise<void> {
    try {
      await this.settings.releaseEmbedBudget(tenantId, count, day);
    } catch {
      /* the budget stays conservative (counted, not used) */
    }
  }

  private log(level: "error" | "warn", message: string, code: string, tenantId?: string, pageId?: string, extra: Record<string, number | string> = {}): void {
    try {
      const context = { service: "EmbedStep", method: "embedPage", data: { code, tenant_id: tenantId, page_id: pageId, ...extra } };
      if (level === "error") LoggerService.logError(message, context);
      else LoggerService.logWarn(message, context);
    } catch {
      /* logging never throws out of the sweeper */
    }
  }
}
