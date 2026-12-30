import { Inject, Injectable } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { LoggerService } from "../../common/logging/logger.service.js";
import { KbSweeperLock } from "../kb/sweepers/sweeper-lock.js";
import { AGENT_RUNS_CLOCK, AgentRunsClock } from "./agent-runs-clock.js";
import { MAX_HISTORY_ROWS_PER_RUN } from "./agent-runs.service.js";
import { AgentRunsSweeperRepository, EndedRunRef } from "./infrastructure/agent-runs-sweeper.repository.js";
import { LIVE_CHANGE_SINK, LiveChangeSink } from "./live-change-sink.js";

/** D-13: the lock is `kb:sweeper:live:expiry` (KbSweeperLock adds the prefix). */
export const AGENT_RUNS_SWEEPER_LOCK = "live:expiry";
/** Retention runs in its own transaction under its own lock (`kb:sweeper:live:retention`), so it never blocks or discards expiry. */
export const AGENT_RUNS_RETENTION_LOCK = "live:retention";
/** Every minute: BR-09 wants a revoked credential to end within one tick. */
export const AGENT_RUNS_SWEEPER_CRON = "* * * * *";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** BR-06: `working` / `started` runs with no received event for this long end `expired`. Boundary: silence >= 30 min ends. */
export const AGENT_RUN_ACTIVE_SILENCE_MS = 30 * MINUTE_MS;
/** BR-06: `waiting_input` / `error` runs. Boundary: silence >= 12 h ends. */
export const AGENT_RUN_QUIET_SILENCE_MS = 12 * HOUR_MS;
/** ALY-216 BR-05, D-10: `idle` runs (a closed chat usually sits in `idle`). Boundary: silence >= 2 h ends. */
export const AGENT_RUN_IDLE_SILENCE_MS = 2 * HOUR_MS;
/** BR-11: a running subagent with no event for this long becomes `lost`. */
export const AGENT_SUBAGENT_SILENCE_MS = 30 * MINUTE_MS;
/** ALY-257 D-09, BR-08: ended runs are deleted this long after `ended_at` (age >= 30 days). Texts and chips die with the run (cascade). */
export const AGENT_RUN_RETENTION_MS = 30 * DAY_MS;
/** ALY-257 D-09: history rows of ENDED runs are deleted this long after `received_at` (age >= 30 days). An open run is never swept. */
export const AGENT_HISTORY_RETENTION_MS = 30 * DAY_MS;
/**
 * ALY-257 D-09: history rows kept per run (1000, the same cap the ingest trim applies, defined once in the service). Counts
 * non-`task` rows only: task rows have their own sub-cap (MAX_TASK_ROWS_PER_RUN), so a task flood never evicts state/sub rows.
 * Applies to ended runs only. There is no per-user cap.
 */
export const AGENT_HISTORY_KEEP_PER_RUN = MAX_HISTORY_ROWS_PER_RUN;
/** Rows per statement and the cap of statements per step, so one tick touches at most 2,000 rows per step. */
export const AGENT_RUNS_SWEEPER_BATCH = 200;
export const AGENT_RUNS_SWEEPER_MAX_ITERATIONS = 10;
const SWEEPER_TIMEOUT_MS = 60_000;

export interface AgentRunsSweepSummary {
  /** Another instance holds the lock: this one did nothing. */
  lockHeld: boolean;
  endedExpired: number;
  endedRevoked: number;
  lostSubagents: number;
  deletedRuns: number;
  deletedHistory: number;
}

const EMPTY: AgentRunsSweepSummary = { lockHeld: false, endedExpired: 0, endedRevoked: 0, lostSubagents: 0, deletedRuns: 0, deletedHistory: 0 };

/**
 * Expiry, lost-subagent and retention sweeper of agent runs (ALY-201 BR-06, BR-08, BR-09, BR-11, D-06, D-07, D-09, D-13).
 * One exclusive transaction per tick (`KbSweeperLock`, transaction-scoped advisory lock, safe behind the pooler); steps
 * run in order: revoked credentials, silent runs, lost subagents (so those of runs just ended are caught), retention.
 * All time comes from the injected clock; silence is the server's `received_at`. Idempotent. Logs counts only.
 * Ended runs are published as `ended` through LIVE_CHANGE_SINK after the commit (best effort).
 */
@Injectable()
export class AgentRunsSweeper {
  constructor(
    private readonly lock: KbSweeperLock,
    private readonly repository: AgentRunsSweeperRepository,
    @Inject(AGENT_RUNS_CLOCK) private readonly clock: AgentRunsClock,
    @Inject(LIVE_CHANGE_SINK) private readonly sink: LiveChangeSink,
  ) {}

  @Cron(AGENT_RUNS_SWEEPER_CRON)
  async tick(): Promise<void> {
    try {
      const summary = await this.runOnce();
      const total = summary.endedExpired + summary.endedRevoked + summary.lostSubagents + summary.deletedRuns + summary.deletedHistory;
      if (total > 0) {
        LoggerService.logInfo("agent runs sweeper run", { service: "AgentRunsSweeper", method: "tick", data: { ...summary } });
      }
    } catch (error) {
      this.logError("agent runs sweeper failed", error);
    }
  }

  /**
   * Two transactions. Phase A (expiry: dead credentials, silent runs, lost subagents) under `live:expiry`;
   * its `ended` changes are published right after its commit. Phase B (retention) is a separate exclusive call under
   * `live:retention`, so a slow or failing delete never discards phase A. If phase A's lock is held by another instance
   * the whole tick is skipped; if phase B's lock is held, or phase B fails (logged with the error type only), the
   * expiry result stands and retention simply runs again next tick.
   */
  async runOnce(): Promise<AgentRunsSweepSummary> {
    const now = this.clock.now();
    const ended: EndedRunRef[] = [];
    const expiry = await this.lock.runExclusive<Pick<AgentRunsSweepSummary, "endedExpired" | "endedRevoked" | "lostSubagents">>(
      AGENT_RUNS_SWEEPER_LOCK,
      async (tx) => {
        const limit = AGENT_RUNS_SWEEPER_BATCH;
        const endedRevoked = await drain(() => this.repository.endRunsWithDeadCredential(tx, { now, limit }), ended);
        const endedExpired = await drain(
          () =>
            this.repository.endSilentRuns(tx, {
              now,
              workingCutoff: new Date(now.getTime() - AGENT_RUN_ACTIVE_SILENCE_MS),
              quietCutoff: new Date(now.getTime() - AGENT_RUN_QUIET_SILENCE_MS),
              idleCutoff: new Date(now.getTime() - AGENT_RUN_IDLE_SILENCE_MS),
              limit,
            }),
          ended,
        );
        const lostSubagents = await drainCount(() =>
          this.repository.markLostSubagents(tx, { now, silenceCutoff: new Date(now.getTime() - AGENT_SUBAGENT_SILENCE_MS), limit }),
        );
        return { endedRevoked, endedExpired, lostSubagents };
      },
      { timeoutMs: SWEEPER_TIMEOUT_MS },
    );
    if (expiry === null) return { ...EMPTY, lockHeld: true };
    await this.publishEnded(ended);

    const summary: AgentRunsSweepSummary = { ...EMPTY, ...expiry };
    try {
      const retention = await this.lock.runExclusive<Pick<AgentRunsSweepSummary, "deletedRuns" | "deletedHistory">>(
        AGENT_RUNS_RETENTION_LOCK,
        async (tx) => {
          const limit = AGENT_RUNS_SWEEPER_BATCH;
          const deletedRuns = await drainCount(() =>
            this.repository.deleteExpiredRuns(tx, { endedCutoff: new Date(now.getTime() - AGENT_RUN_RETENTION_MS), limit }),
          );
          const oldHistory = await drainCount(() =>
            this.repository.deleteOldHistory(tx, { cutoff: new Date(now.getTime() - AGENT_HISTORY_RETENTION_MS), limit }),
          );
          const surplusHistory = await drainCount(() =>
            this.repository.deleteHistoryBeyondPerRun(tx, { keep: AGENT_HISTORY_KEEP_PER_RUN, limit }),
          );
          return { deletedRuns, deletedHistory: oldHistory + surplusHistory };
        },
        { timeoutMs: SWEEPER_TIMEOUT_MS },
      );
      if (retention !== null) Object.assign(summary, retention);
    } catch (error) {
      this.logError("agent runs sweeper retention failed", error);
    }
    return summary;
  }

  /** After the commit; one failing publish never fails the tick nor stops the others. */
  private async publishEnded(runs: readonly EndedRunRef[]): Promise<void> {
    for (const run of runs) {
      try {
        await this.sink.publish({ kind: "ended", tenantId: run.tenantId, userId: run.userId, runId: run.id });
      } catch (error) {
        this.logError("agent runs sweeper publish failed", error);
      }
    }
  }

  private logError(message: string, error: unknown): void {
    try {
      LoggerService.logError(message, {
        service: "AgentRunsSweeper",
        method: "runOnce",
        data: { errorType: error instanceof Error ? error.constructor.name : typeof error },
      });
    } catch {
      // logging must never throw out of the timer
    }
  }
}

/** Runs a batch step until it returns fewer rows than a full batch, or the iteration cap; collects the rows. */
async function drain(step: () => Promise<EndedRunRef[]>, into: EndedRunRef[]): Promise<number> {
  let total = 0;
  for (let i = 0; i < AGENT_RUNS_SWEEPER_MAX_ITERATIONS; i++) {
    const rows = await step();
    into.push(...rows);
    total += rows.length;
    if (rows.length < AGENT_RUNS_SWEEPER_BATCH) break;
  }
  return total;
}

async function drainCount(step: () => Promise<number>): Promise<number> {
  let total = 0;
  for (let i = 0; i < AGENT_RUNS_SWEEPER_MAX_ITERATIONS; i++) {
    const count = await step();
    total += count;
    if (count < AGENT_RUNS_SWEEPER_BATCH) break;
  }
  return total;
}
