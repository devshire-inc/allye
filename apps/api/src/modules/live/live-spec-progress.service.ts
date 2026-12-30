import { randomUUID } from "node:crypto";
import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { runOutsideRequest } from "../../common/logging/request-context.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import type { TaskProgressNotification, TaskProgressNotifier } from "../projects/shared/project-events.publisher.js";
import { buildHistoryPayload } from "../agent-runs/agent-run-state-machine.js";
import { LiveRepository } from "./infrastructure/live.repository.js";
import { LiveBus } from "./live-bus.js";
import { LiveReadService } from "./live-read.service.js";

/**
 * Re-emits task progress to the users whose open runs are bound to the spec (ALY-202.7, D-06; BR-09, AC-11).
 *
 * Triggered by ProjectEventsPublisher after a committed task.status_changed through an optional notifier. The ids
 * come from that trusted call, never from client input. `onTaskStatusChanged` only validates and enqueues; one
 * worker (same approach as LiveSink) drains a bounded queue. Recipients are users with an OPEN run bound to the
 * spec, any team of the tenant; each is re-authorized at emit time (BR-02) and receives, in order,
 * `live.spec.progress` and then a fresh `live.run.updated` per bound open run (read through
 * LiveReadService.readRun, which re-checks readability again).
 *
 * Cache vs AC-11 (reconciled): BR-09 allows a cache of at most 30 s, but AC-11 forbids sending to a user who lost
 * access inside that window. A cached "allowed" would break AC-11, so POSITIVE results are never cached: the
 * authorization (membership + permissions) is read fresh at every emit, and readRun re-reads it for every run.
 * Only the NEGATIVE result is cached (fail closed, 30 s max, size-bounded): a denied user costs no repeated
 * authorization reads, and the worst case is that a user who just regained access misses events for <= 30 s.
 *
 * ALY-257.6 (D-07, BR-05, AC-09, AC-20) revises "nothing persisted" and "bound spec": recipients are the owners of
 * open runs whose SPEC SET (bound spec or agent_run_specs) contains the spec, and after the commit one `task` history
 * row {task, from, to} is written to each such run (best effort: a failed write is counted/logged and the pushes still
 * go out). Per recipient the order is `live.spec.progress`, one `live.event` per row (readEvent re-checks the task
 * is in a spec the owner may read), then `live.run.updated`. Repeated moves of one task collapse to one row inside a
 * pass and, within TASK_ROW_COALESCE_WINDOW_MS, update the same row; at most TASK_ROWS_PER_PASS rows per run per pass
 * (the rest are not written and the user gets a resync). Rows are trimmed to the task sub-cap by the repository. The
 * team channel is never used (BR-06): delivery is LiveBus only.
 * Bounds never drop silently: recipients are chosen by DISTINCT user (deterministic, capped) and then each user's own
 * runs (capped), so one user cannot starve others; overflow, recipient truncation and run truncation are counted and
 * the affected users get a best-effort `live.resync {}` (at most once per second per user) so clients re-fetch.
 * Jobs of the same spec in one drain share one recipient/authorization pass; every from/to is still delivered, in order.
 * Counters are log lines with counts only: never ids, keys or payloads.
 */

export const LIVE_SPEC_PROGRESS_DENY_TTL_MS = 30_000;
export const LIVE_SPEC_PROGRESS_DENY_MAX_ENTRIES = 1000;
export const LIVE_SPEC_PROGRESS_MAX_QUEUE = 200;
export const LIVE_SPEC_PROGRESS_MAX_RECIPIENTS = 100;
export const LIVE_SPEC_PROGRESS_MAX_RUNS_PER_RECIPIENT = 20;
/** Extra users beyond the recipient cap that are told to re-fetch. */
/** AC-20, D-31: repeated moves of one task on one run inside this window update one row instead of adding one. */
export const TASK_ROW_COALESCE_WINDOW_MS = 1000;
/** AC-20, D-31: task rows written (and pushed) per run per drain pass; a bulk move of 50 fits, a flood is capped. */
export const LIVE_SPEC_PROGRESS_TASK_ROWS_PER_PASS = 50;
const MAX_RECENT_ROWS = 1000;
const MAX_RESYNC_EXTRA = 100;
const MAX_PENDING_OVERFLOW = 100;
const RESYNC_DEDUPE_MS = 1000;

export interface LiveSpecProgressStats {
  enqueued: number;
  /** Invalid notification or unknown spec. */
  dropped: number;
  /** Oldest queued notifications discarded because the queue was full (affected users are resynced). */
  queueDropped: number;
  failed: number;
  /** Recipients that received live.spec.progress. */
  delivered: number;
  /** Recipients skipped because they may not read the spec. */
  denied: number;
  /** Events with more recipients than the cap. */
  recipientsTruncated: number;
  /** Recipients with more bound open runs than the cap. */
  runsTruncated: number;
  resyncs: number;
  /** Failed `task` row writes (the pushes still went out). */
  rowFailures: number;
}

type Spec = Parameters<LiveReadService["canReadSpec"]>[1];

@Injectable()
export class LiveSpecProgressService implements TaskProgressNotifier, OnModuleDestroy {
  private queue: TaskProgressNotification[] = [];
  private running = false;
  private stopped = false;
  private waiters: Array<() => void> = [];
  /** `tenant:user:spec` -> expiry (ms). Negative results only. */
  private readonly denied = new Map<string, number>();
  /** Specs whose notifications were discarded by queue overflow: their users get a resync. `tenant:spec` -> ids. */
  private readonly overflowed = new Map<string, { tenantId: string; specId: string }>();
  private readonly lastResync = new Map<string, number>();
  private readonly counters: LiveSpecProgressStats = {
    enqueued: 0,
    dropped: 0,
    queueDropped: 0,
    failed: 0,
    delivered: 0,
    denied: 0,
    recipientsTruncated: 0,
    runsTruncated: 0,
    resyncs: 0,
    rowFailures: 0,
  };
  /** `runId:taskKey` -> the row written in the last window (in memory; losing it only costs one extra row). */
  private readonly recentRows = new Map<string, { id: string; from: string; at: number }>();

  constructor(
    private readonly repository: LiveRepository,
    private readonly read: LiveReadService,
    private readonly bus: LiveBus,
  ) {}

  stats(): LiveSpecProgressStats {
    return { ...this.counters };
  }

  /** Never throws, never blocks. */
  onTaskStatusChanged(notification: TaskProgressNotification): void {
    try {
      if (this.stopped) return;
      if (!isNotification(notification)) {
        this.count("dropped");
        return;
      }
      if (this.queue.length >= LIVE_SPEC_PROGRESS_MAX_QUEUE) {
        const dropped = this.queue.shift() as TaskProgressNotification;
        this.count("queueDropped");
        if (this.overflowed.size < MAX_PENDING_OVERFLOW) {
          this.overflowed.set(`${dropped.tenantId}:${dropped.specId}`, { tenantId: dropped.tenantId, specId: dropped.specId });
        }
      }
      const { tenantId, specId, taskKey, from, to } = notification;
      this.queue.push({ tenantId, specId, taskKey, from, to });
      this.count("enqueued");
      if (this.running) return;
      this.running = true;
      // not unref'd: an immediate fires on the next loop turn, and an unref'd one can wait on an idle loop
      runOutsideRequest(() => void setImmediate(() => void this.drain().catch(() => undefined)));
    } catch {
      this.counters.failed++;
    }
  }

  /** Resolves when the queue is drained and the worker is idle. */
  idle(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  onModuleDestroy(): void {
    this.stopped = true;
    this.queue = [];
    this.overflowed.clear();
  }

  private async drain(): Promise<void> {
    try {
      while ((this.queue.length > 0 || this.overflowed.size > 0) && !this.stopped) {
        if (this.queue.length === 0) {
          await this.resyncOverflowed();
          continue;
        }
        const first = this.queue.shift() as TaskProgressNotification;
        // Same-spec jobs share one recipient/authorization pass; each keeps its own from/to and the queue order.
        const jobs = [first];
        this.queue = this.queue.filter((job) => {
          const same = job.tenantId === first.tenantId && job.specId === first.specId;
          if (same) jobs.push(job);
          return !same;
        });
        try {
          await this.process(jobs);
        } catch {
          this.count("failed");
        }
      }
    } finally {
      this.running = false;
      const waiters = this.waiters;
      this.waiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async resyncOverflowed(): Promise<void> {
    const pending = [...this.overflowed.values()];
    this.overflowed.clear();
    for (const { tenantId, specId } of pending) {
      try {
        const users = await this.repository.findOpenRunUserIds(tenantId, specId, LIVE_SPEC_PROGRESS_MAX_RECIPIENTS);
        for (const userId of users) this.resync(tenantId, userId);
      } catch {
        this.count("failed");
      }
    }
  }

  private async process(jobs: TaskProgressNotification[]): Promise<void> {
    const { tenantId, specId } = jobs[0];
    // Cheapest read first: no open run, nothing else to do.
    const found = await this.repository.findOpenRunUserIds(
      tenantId,
      specId,
      LIVE_SPEC_PROGRESS_MAX_RECIPIENTS + MAX_RESYNC_EXTRA,
    );
    if (found.length === 0) return;
    const [spec] = await this.repository.findSpecs(tenantId, [specId]);
    if (!spec || spec.tenant_id !== tenantId) {
      this.count("dropped");
      return;
    }
    const users = found.slice(0, LIVE_SPEC_PROGRESS_MAX_RECIPIENTS);
    if (found.length > users.length) {
      this.count("recipientsTruncated");
      for (const userId of found.slice(users.length)) this.resync(tenantId, userId);
    }
    for (const userId of users) {
      if (this.stopped) return;
      try {
        await this.notifyUser(jobs, spec, userId);
      } catch {
        this.count("failed"); // one recipient never stops the others
      }
    }
    try {
      LoggerService.logDebug("live.spec_progress.processed", { data: { recipients: users.length, jobs: jobs.length, ...this.counters } });
    } catch {
      // logging must never break the worker
    }
  }

  private async notifyUser(jobs: TaskProgressNotification[], spec: Spec, userId: string): Promise<void> {
    const { tenantId, specId } = jobs[0];
    const principal = { tenantId, userId };
    const key = `${tenantId}:${userId}:${specId}`;
    const found = await this.repository.findOpenRunIdsOfUser(tenantId, specId, userId, LIVE_SPEC_PROGRESS_MAX_RUNS_PER_RECIPIENT + 1);
    const runIds = found.slice(0, LIVE_SPEC_PROGRESS_MAX_RUNS_PER_RECIPIENT);
    // BR-05: the move is recorded on every open run of the spec set, whoever may read it now; readability gates the push.
    const moves = collapseMoves(jobs);
    const recorded = new Map<string, string[]>();
    for (const runId of runIds) {
      recorded.set(runId, await this.recordTaskRows(tenantId, userId, runId, moves.slice(0, LIVE_SPEC_PROGRESS_TASK_ROWS_PER_PASS)));
    }
    // Fresh authorization at every emit (never a cached "allowed"): see the class comment.
    if (this.isDenied(key) || !(await this.read.canReadSpec(principal, spec))) {
      this.deny(key);
      this.count("denied");
      return;
    }
    for (const job of jobs) {
      await this.bus.publish(tenantId, userId, "live.spec.progress", {
        specKey: spec.key,
        taskKey: job.taskKey,
        from: job.from,
        to: job.to,
      });
    }
    this.count("delivered");
    for (const runId of runIds) {
      for (const eventId of recorded.get(runId) ?? []) {
        // readEvent re-reads membership and permissions and drops a row whose task is not in a readable spec.
        const event = await this.read.readEvent(principal, runId, eventId);
        if (event) await this.bus.publish(tenantId, userId, "live.event", { event: { ...event } });
      }
    }
    if (moves.length > LIVE_SPEC_PROGRESS_TASK_ROWS_PER_PASS) this.resync(tenantId, userId);
    for (const runId of runIds) {
      // readRun re-reads membership and permissions: a binding that turned hidden since is not sent.
      const run = await this.read.readRun(principal, runId);
      if (!run || (run.binding !== null && "hidden" in run.binding)) continue;
      await this.bus.publish(tenantId, userId, "live.run.updated", { ...run });
    }
    if (found.length > runIds.length) {
      this.count("runsTruncated");
      this.resync(tenantId, userId);
    }
  }

  /**
   * Writes (or coalesces into the last window's row) the task rows of one run. Never throws: a failure is counted
   * (counts only in the log) and the rows are simply not pushed; the app refetches after `live.spec.progress`.
   * Returns the ids of the rows to push.
   */
  private async recordTaskRows(tenantId: string, userId: string, runId: string, moves: TaskMove[]): Promise<string[]> {
    try {
      const now = Date.now();
      const ids: string[] = [];
      const inserts: Array<{ id: string; payload: Record<string, string>; slot: string; from: string }> = [];
      for (const move of moves) {
        const slot = `${runId}:${move.taskKey}`;
        const prev = this.recentRows.get(slot);
        if (prev && now - prev.at < TASK_ROW_COALESCE_WINDOW_MS) {
          const payload = taskPayload(move.taskKey, prev.from, move.to);
          if (payload && (await this.repository.updateTaskRow(tenantId, userId, runId, prev.id, payload, new Date(now))) > 0) {
            ids.push(prev.id);
            continue;
          }
          const fresh = taskPayload(move.taskKey, prev.from, move.to);
          if (fresh) inserts.push({ id: randomUUID(), payload: fresh, slot, from: prev.from });
          continue;
        }
        const payload = taskPayload(move.taskKey, move.from, move.to);
        if (payload) inserts.push({ id: randomUUID(), payload, slot, from: move.from });
      }
      if (inserts.length > 0) {
        await this.repository.insertTaskRows(tenantId, userId, runId, inserts.map(({ id, payload }) => ({ id, payload })), new Date(now));
        for (const row of inserts) {
          if (this.recentRows.size >= MAX_RECENT_ROWS) this.recentRows.clear();
          this.recentRows.set(row.slot, { id: row.id, from: row.from, at: now });
          ids.push(row.id);
        }
      }
      return ids;
    } catch {
      this.count("rowFailures");
      return [];
    }
  }

  /** Best-effort `live.resync {}`, at most once per second per user. Never throws or waits. */
  private resync(tenantId: string, userId: string): void {
    try {
      const key = `${tenantId}:${userId}`;
      const now = Date.now();
      const last = this.lastResync.get(key);
      if (last !== undefined && now - last < RESYNC_DEDUPE_MS) return;
      this.lastResync.set(key, now);
      if (this.lastResync.size > 1000) this.lastResync.clear();
      this.count("resyncs");
      void Promise.resolve(this.bus.publish(tenantId, userId, "live.resync", {})).catch(() => undefined);
    } catch {
      // best effort
    }
  }

  private isDenied(key: string): boolean {
    const until = this.denied.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.denied.delete(key);
    return false;
  }

  private deny(key: string): void {
    const now = Date.now();
    if (this.denied.size >= LIVE_SPEC_PROGRESS_DENY_MAX_ENTRIES) {
      for (const [k, until] of this.denied) if (until <= now) this.denied.delete(k);
      if (this.denied.size >= LIVE_SPEC_PROGRESS_DENY_MAX_ENTRIES) this.denied.clear();
    }
    this.denied.set(key, now + LIVE_SPEC_PROGRESS_DENY_TTL_MS);
  }

  private count(name: keyof LiveSpecProgressStats): void {
    this.counters[name]++;
    try {
      const total = this.counters[name];
      // first occurrence, then every 100th: counts only (hot counters stay in stats() and the per-event summary)
      const noisy = name === "rowFailures" || name === "failed" || name === "dropped" || name === "queueDropped" || name === "recipientsTruncated" || name === "runsTruncated";
      if (noisy && (total === 1 || total % 100 === 0)) {
        LoggerService.logWarn("live.spec_progress.counter", { data: { counter: name, count: total } });
      }
    } catch {
      // logging must never break the worker
    }
  }
}

function isNotification(value: unknown): value is TaskProgressNotification {
  if (typeof value !== "object" || value === null) return false;
  const n = value as Record<string, unknown>;
  return ["tenantId", "specId", "taskKey", "from", "to"].every((k) => typeof n[k] === "string" && n[k] !== "");
}

interface TaskMove {
  taskKey: string;
  from: string;
  to: string;
}

/** One move per task, in first-seen order: the first `from` and the last `to` of the pass (AC-20). */
function collapseMoves(jobs: TaskProgressNotification[]): TaskMove[] {
  const byTask = new Map<string, TaskMove>();
  for (const job of jobs) {
    const prev = byTask.get(job.taskKey);
    if (prev) prev.to = job.to;
    else byTask.set(job.taskKey, { taskKey: job.taskKey, from: job.from, to: job.to });
  }
  return [...byTask.values()];
}

/** The allowlisted three-scalar payload, or null when a value does not fit (strings over 64 characters). */
function taskPayload(task: string, from: string, to: string): Record<string, string> | null {
  const payload = buildHistoryPayload("task", { task, from, to });
  return typeof payload.task === "string" && typeof payload.from === "string" && typeof payload.to === "string"
    ? (payload as Record<string, string>)
    : null;
}
