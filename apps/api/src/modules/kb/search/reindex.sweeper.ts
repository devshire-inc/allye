import { Injectable } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { KbSweeperLock } from "../sweepers/sweeper-lock.js";
import type { IndexCandidate } from "./infrastructure/kb-chunks.repository.js";
import { logIndexSnapshot } from "./reindex.metric.js";
import { ReindexService } from "./reindex.service.js";
import type { ReindexTickResult } from "./reindex.service.js";

export const REINDEX_SWEEPER_LOCK = "kb-reindex";
/** The lock transaction only selects the batch (one short statement). */
const SELECT_TIMEOUT_MS = 15_000;
/** One marking batch (KB_MARK_BATCH_PAGES pages) per lock transaction (ALY-48 C6). */
const MARK_BATCH_TIMEOUT_MS = 20_000;
/** Wall-clock bound of the marking batches of one tick; the pass resumes on the next tick (cursor kept). */
export const KB_MARK_SWEEP_TICK_BUDGET_MS = 20_000;
/** The exhausted-pages WARN repeats at most this often per instance. */
const EXHAUSTED_WARN_INTERVAL_MS = 15 * 60_000;

/**
 * The dirty-page sweeper (ALY-43 D-40): the single path that writes chunks. The shared sweeper lock is
 * held ONLY while the batch is selected and is released before any page work, so no connection is idle
 * behind it and the pool is used by one page transaction at a time. Two instances can therefore overlap
 * on a batch; that is safe: each page runs under its own advisory and row lock and clears its flag by
 * compare-and-clear, and the second run finds the page clean or unchanged.
 *
 * Marking sweep (ALY-48 AC-04, AC-08, C6): when due (first tick of the process with
 * embeddings configured, after a version reported unavailable works again, after a confirmed model
 * change) the tick first marks, before the selection, the pages of enabled tenants whose chunks need
 * embedding (idempotent: only clean pages). It runs in bounded batches of KB_MARK_BATCH_PAGES pages,
 * each in its own sweeper-lock transaction with the page lock wait and the statement time bounded,
 * until a batch is not full (pass complete) or KB_MARK_SWEEP_TICK_BUDGET_MS is spent; the keyset
 * cursor advances only after a batch committed, so a failure (logged, the selection still runs) or a
 * lock held elsewhere resumes on the next tick and the sweep stays due until a pass completes.
 */
@Injectable()
export class KbReindexSweeper {
  /** In-process re-entrancy guard: a slow tick must not overlap the next timer fire. */
  private running = false;
  private lastExhaustedWarnAt: number | null = null;

  constructor(
    private readonly lock: KbSweeperLock,
    private readonly reindex: ReindexService,
  ) {}

  /** `null` when another instance holds the lock (skipped). */
  async runOnce(): Promise<ReindexTickResult | null> {
    if (this.reindex.sweepPending()) {
      // A failed batch is logged; the cursor stays at the last committed batch, the sweep
      // stays due (resumed next tick) and the selection still runs.
      try {
        await this.runMarkingSweep();
      } catch (error) {
        this.logFailure("mark", error);
      }
    }
    const batch: IndexCandidate[] | null = await this.lock.runExclusive(REINDEX_SWEEPER_LOCK, (tx) => this.reindex.selectBatch(tx), {
      timeoutMs: SELECT_TIMEOUT_MS,
    });
    if (batch === null) return null;
    return this.reindex.processBatch(batch);
  }

  /** Bounded batches of the marking pass; errors propagate to `runOnce` (logged there, resumed next tick). */
  private async runMarkingSweep(): Promise<void> {
    const startedAt = Date.now();
    let marked = 0;
    let done = false;
    for (;;) {
      const batch = await this.lock.runExclusive(REINDEX_SWEEPER_LOCK, (tx) => this.reindex.markSweepBatch(tx), {
        timeoutMs: MARK_BATCH_TIMEOUT_MS,
      });
      if (batch === null) break; // another instance holds the lock: try again next tick
      this.reindex.sweepBatchCommitted(batch);
      marked += batch.marked;
      done = batch.done;
      if (done || Date.now() - startedAt >= KB_MARK_SWEEP_TICK_BUDGET_MS) break;
    }
    try {
      LoggerService.logInfo("kb_embed_mark_sweep", {
        service: "KbReindexSweeper",
        method: "tick",
        data: { pages_marked: marked, pass_complete: done },
      });
    } catch {
      /* logging must never throw out of the timer */
    }
  }

  /** Every minute. Never throws out of the timer; logs counts and codes only. */
  @Cron("*/1 * * * *")
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.tickOnce();
    } finally {
      this.running = false;
    }
  }

  private async tickOnce(): Promise<void> {
    try {
      const result = await this.runOnce();
      if (result) {
        LoggerService.logInfo("kb_reindex_tick", {
          service: "KbReindexSweeper",
          method: "tick",
          data: {
            selected: result.selected,
            indexed: result.indexed,
            failed: result.failed,
            busy: result.busy,
            skipped: result.skipped,
            unindexable: result.unindexable,
            deferred: result.deferred,
            chunks_inserted: result.chunksInserted,
            chunks_deleted: result.chunksDeleted,
            chunks_unchanged: result.chunksUnchanged,
            chunks_embedded: result.chunksEmbedded,
            embed_deferred: result.embedDeferred,
          },
        });
      }
    } catch (error) {
      this.logFailure("tick", error);
    }
    try {
      const stats = await this.reindex.dirtyStats();
      const now = Date.now();
      const due = this.lastExhaustedWarnAt === null || now - this.lastExhaustedWarnAt >= EXHAUSTED_WARN_INTERVAL_MS;
      logIndexSnapshot(stats, { warnExhausted: due });
      if (due && stats.exhaustedPages > 0) this.lastExhaustedWarnAt = now;
    } catch (error) {
      this.logFailure("metric", error);
    }
  }

  private logFailure(method: string, error: unknown): void {
    const code = (error as { code?: unknown } | null)?.code;
    try {
      LoggerService.logError("kb reindex sweeper failed", {
        service: "KbReindexSweeper",
        method,
        data: { code: typeof code === "string" ? code : "KB_REINDEX_SWEEPER_FAILED" },
      });
    } catch {
      /* logging must never throw out of the timer */
    }
  }
}
