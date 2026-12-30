import { Inject, Injectable, OnModuleDestroy, Optional } from "@nestjs/common";
import { runOutsideRequest } from "../../common/logging/request-context.js";
import { LoggerService } from "../../common/logging/logger.service.js";
import { AGENT_LIMITS, AGENT_PATTERNS, isAgentActivity } from "../agent-runs/agent-run-vocabulary.js";
import { AGENT_RUN_TEXTS, scrubActivityPhrase, type AgentRunTextsPort } from "../agent-runs/agent-runs.service.js";
import type { LiveChange, LiveChangeSink } from "../agent-runs/live-change-sink.js";
import { LiveBus } from "./live-bus.js";
import type { LiveEventName } from "./live-envelope.js";
import { LiveReadService, type LivePrincipal } from "./live-read.service.js";

/**
 * Implements the ingest change port (ALY-202.6, D-11; BR-06, AC-12).
 *
 * `publish` is non-blocking and bounded: it validates the shape, enqueues and returns. One worker drains the queue
 * in order. A full queue drops the oldest job (counted); each job has a timeout; nothing ever throws or rejects.
 * Ids in a change are never trusted: rows are re-read scoped by tenant, user and run through LiveReadService, which
 * re-authorizes spec and task readability now (a hidden binding yields the hidden shape and a null taskKey).
 * Delivery goes only through LiveBus to the run owner's user channel: nothing is persisted and the team channel is never used.
 * Counters are log lines with counts only: never ids, payloads or errors.
 *
 * ALY-216 D-11: a `tool` change is ephemeral and never displaces other work. A queued tool job of the same
 * (run, subagent) is replaced in place; on a full queue a tool job only evicts another tool job or is itself
 * dropped (`toolDropped`), and no tool job ever causes `live.resync`.
 */

export const LIVE_SINK_MAX_QUEUE = 1000;
export const LIVE_SINK_JOB_TIMEOUT_MS = 5000;

const KINDS: ReadonlySet<string> = new Set(["run", "subagent", "event", "ended", "tool"]);
/** ALY-262 AC-05: most phrases of one pushed `tool` change, and the JSON bytes they may take (the envelope limit is 7500). */
const MAX_PHRASES = 50;
const PHRASES_MAX_BYTES = 5500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LiveSinkStats {
  enqueued: number;
  published: number;
  /** Invalid change, run not owned or gone, row missing, ended without an end. */
  dropped: number;
  /** Non-tool jobs discarded because the queue was full. */
  queueDropped: number;
  /** Tool jobs discarded because the queue was full: an evicted queued one or the incoming one (never resynced). */
  toolDropped: number;
  failed: number;
  timedOut: number;
}

/** `abandoned` is set when the job timed out: a late result then publishes nothing. */
type Job = LiveChange & { abandoned?: boolean };

const RESYNC_DEDUPE_MS = 1000;

@Injectable()
export class LiveSink implements LiveChangeSink, OnModuleDestroy {
  private readonly queue: Job[] = [];
  private running = false;
  private stopped = false;
  private waiters: Array<() => void> = [];
  private readonly lastResync = new Map<string, number>();
  private readonly counters: LiveSinkStats = {
    enqueued: 0,
    published: 0,
    dropped: 0,
    queueDropped: 0,
    toolDropped: 0,
    failed: 0,
    timedOut: 0,
  };

  constructor(
    private readonly read: LiveReadService,
    private readonly bus: LiveBus,
    @Optional() @Inject(AGENT_RUN_TEXTS) private readonly texts?: AgentRunTextsPort,
  ) {}

  /** ALY-257 D-23: the single gate before any text leaves; a failing lookup fails closed. Without a provider texts are allowed. */
  private async textsAllowed(userId: string): Promise<boolean> {
    if (!this.texts) return true;
    try {
      return await this.texts.textsAllowed(userId);
    } catch {
      return false;
    }
  }

  stats(): LiveSinkStats {
    return { ...this.counters };
  }

  /** Never throws, never blocks. */
  publish(change: LiveChange): void {
    try {
      if (this.stopped) return;
      if (!isChange(change)) {
        this.count("dropped");
        return;
      }
      const job = toJob(change);
      if (job.kind === "tool") {
        // At most one queued tool job per (tenant, user, run, subagent): the latest replaces it in place (D-11).
        const at = this.queue.findIndex((queued) => queued.kind === "tool" && toolKey(queued) === toolKey(job));
        if (at !== -1) {
          // ALY-262 AC-05: the newer job replaces the label, but the phrases of the one it replaces still go out, in order.
          this.queue[at] = { ...job, phrases: [...(this.queue[at].phrases ?? []), ...(job.phrases ?? [])].slice(-MAX_PHRASES) };
          this.count("enqueued");
          this.schedule();
          return;
        }
      }
      if (this.queue.length >= LIVE_SINK_MAX_QUEUE && !this.dropForRoom(job)) {
        this.count("toolDropped");
        return;
      }
      this.queue.push(job);
      this.count("enqueued");
      this.schedule();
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
    this.queue.length = 0;
  }

  /**
   * Full queue (BR-07, ALY-216 D-11): a `run` job is superseded by any later run job of the same run, so the oldest
   * one goes first and costs nothing; then the oldest tool job (a missed label is harmless, no resync). Otherwise an
   * incoming tool job is refused (returns false: it never evicts a non-tool job); only for an incoming non-tool job
   * the oldest job goes and the owner is told to re-fetch.
   */
  private dropForRoom(incoming: Job): boolean {
    const runAt = this.queue.findIndex((job) => job.kind === "run");
    if (runAt !== -1) {
      this.queue.splice(runAt, 1);
      this.count("queueDropped");
      return true;
    }
    const toolAt = this.queue.findIndex((job) => job.kind === "tool");
    if (toolAt !== -1) {
      this.queue.splice(toolAt, 1);
      this.count("toolDropped");
      return true;
    }
    if (incoming.kind === "tool") return false;
    const [dropped] = this.queue.splice(0, 1);
    this.count("queueDropped");
    if (dropped) this.resync(dropped);
    return true;
  }

  /** Best-effort `live.resync {}` for the job's owner, at most once per second per user. Never throws or waits. */
  private resync(job: Pick<LiveChange, "tenantId" | "userId">): void {
    try {
      const key = `${job.tenantId}:${job.userId}`;
      const now = Date.now();
      const last = this.lastResync.get(key);
      if (last !== undefined && now - last < RESYNC_DEDUPE_MS) return;
      this.lastResync.set(key, now);
      if (this.lastResync.size > 1000) this.lastResync.clear();
      void Promise.resolve(this.bus.publish(job.tenantId, job.userId, "live.resync", {})).catch(() => undefined);
    } catch {
      // best effort
    }
  }

  private schedule(): void {
    if (this.running) return;
    this.running = true;
    runOutsideRequest(() => {
      const timer = setImmediate(() => void this.drain().catch(() => undefined));
      timer.unref?.();
    });
  }

  private async drain(): Promise<void> {
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const job = this.queue.shift() as Job;
        await this.runJob(job);
      }
    } finally {
      this.running = false;
      const waiters = this.waiters;
      this.waiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async runJob(job: Job): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), LIVE_SINK_JOB_TIMEOUT_MS);
        timer.unref?.();
      });
      const outcome = await Promise.race([this.process(job), timeout]);
      if (outcome === "timeout") {
        job.abandoned = true;
        this.count("timedOut");
        if (resyncs(job)) this.resync(job);
      } else if (outcome === "published") this.count("published");
      else this.count("dropped");
    } catch {
      this.count("failed");
      if (resyncs(job)) this.resync(job);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async process(job: Job): Promise<"published" | "dropped"> {
    // D-26: pushes go to the owner's user channel; each stream (events controller) strips texts again unless it is an interactive session with the setting on. Here the read model gates on the setting.
    const principal: LivePrincipal = { tenantId: job.tenantId, userId: job.userId, interactive: true };
    switch (job.kind) {
      case "run": {
        const run = await this.read.readRun(principal, job.runId);
        return run ? this.send(job, "live.run.updated", { ...run, ...(run.activity && { activity: fitPhrases(run.activity) }) }) : "dropped";
      }
      case "ended": {
        const run = await this.read.readRun(principal, job.runId);
        if (!run || run.endedAt === null) return "dropped";
        return this.send(job, "live.run.ended", { id: run.id, endReason: run.endReason ?? "other", endedAt: run.endedAt });
      }
      case "subagent": {
        if (!job.subagentId) return "dropped";
        const subagent = await this.read.readSubagent(principal, job.runId, job.subagentId);
        return subagent
          ? this.send(job, "live.subagent.updated", {
              runId: job.runId,
              subagent: { ...subagent, ...(subagent.activity && { activity: fitPhrases(subagent.activity) }) },
            })
          : "dropped";
      }
      case "event": {
        if (!job.eventId) return "dropped";
        const event = await this.read.readEvent(principal, job.runId, job.eventId);
        return event ? this.send(job, "live.event", { event: { ...event } }) : "dropped";
      }
      case "tool": {
        // One query scoped by tenant, user and run: the run open and, when given, the subagent in that run.
        if (typeof job.tool !== "string" || typeof job.at !== "string") return "dropped";
        const subagentId = job.subagentId ?? null;
        if (!(await this.read.readToolTarget(principal, job.runId, subagentId))) return "dropped";
        // D-01: built only from the validated fields; an absent activity is published as null (ALY-216 AC-20).
        // ALY-257 AC-07: scrubbed again here and only while the owner's Detailed Live is on; never stored or logged.
        // ALY-262: the same gate and scrub for the ordered phrases; scrubActivityPhrase keeps the valid 2-word template
        // phrases the service stored (the shared text scrub alone would drop them).
        const allowed = job.activity || (job.phrases?.length ?? 0) > 0 ? await this.textsAllowed(job.userId) : false;
        const activity = job.activity && allowed ? scrubActivityPhrase(job.activity) : null;
        const phrases = allowed ? fitPhrases(job.phrases ?? []) : [];
        // ALY-262.7: `subagentId` is the segment row receiving the phrases; `agentKey` and `segment` join it to the snapshot item
        // and to the agent's other segments (absent for the main session and for a change without them; additive, old clients ignore them).
        return this.send(job, "live.tool", {
          runId: job.runId,
          subagentId,
          ...(job.agentKey !== undefined && job.segment !== undefined && { agentKey: job.agentKey, segment: job.segment }),
          tool: job.tool,
          activity,
          phrases,
          at: job.at,
        });
      }
      default:
        return "dropped";
    }
  }

  private async send(job: Job, event: LiveEventName, data: Record<string, unknown>): Promise<"published" | "dropped"> {
    if (job.abandoned) return "dropped";
    await this.bus.publish(job.tenantId, job.userId, event, data);
    return "published";
  }

  private count(name: keyof LiveSinkStats): void {
    this.counters[name]++;
    try {
      this.log(name, this.counters[name]);
    } catch {
      // logging must never break the worker
    }
  }

  private log(name: keyof LiveSinkStats, total: number): void {
    if (name === "published" || name === "enqueued") {
      LoggerService.logDebug("live.sink.counter", { data: { counter: name, count: total } });
    } else if (total === 1 || total % 100 === 0) {
      // first occurrence, then every 100th: counts only
      LoggerService.logWarn("live.sink.counter", { data: { counter: name, count: total } });
    }
  }
}

/** A copy holding only the known fields of the change (never the caller's object). */
function toJob(change: LiveChange): Job {
  return {
    kind: change.kind,
    tenantId: change.tenantId,
    userId: change.userId,
    runId: change.runId,
    ...(typeof change.subagentId === "string" && { subagentId: change.subagentId }),
    ...(change.kind === "tool" && typeof change.subagentId === "string" && typeof change.agentKey === "string" && Number.isInteger(change.segment) && { agentKey: change.agentKey, segment: change.segment }),
    ...(change.kind !== "tool" && typeof change.eventId === "string" && { eventId: change.eventId }),
    ...(change.kind === "tool" && {
      tool: change.tool,
      at: change.at,
      activity: change.activity ?? null,
      phrases: (change.phrases ?? []).slice(-MAX_PHRASES).map(({ at, text, tu }) => ({ at, text, ...(typeof tu === "string" && { tu }) })),
    }),
  };
}

/** Ids are untrusted (BR-03): the key holds tenant and user too, so a change naming another owner never replaces this one. */
function toolKey(job: Job): string {
  return `${job.tenantId}:${job.userId}:${job.runId}:${job.subagentId ?? "-"}`;
}

/** A lost tool label is harmless (the next one replaces it): only non-run, non-tool jobs resync their owner. */
function resyncs(job: Job): boolean {
  return job.kind !== "run" && job.kind !== "tool";
}

function isChange(value: unknown): value is LiveChange {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  const base =
    typeof c.kind === "string" &&
    KINDS.has(c.kind) &&
    typeof c.tenantId === "string" &&
    c.tenantId !== "" &&
    typeof c.userId === "string" &&
    c.userId !== "" &&
    typeof c.runId === "string" &&
    c.runId !== "";
  return base && (c.kind !== "tool" || isToolChange(c));
}

/**
 * ALY-216 BR-03: every field is type-checked before any pattern runs; ids are UUIDs, the label and time strict, the
 * activity phrase absent, null or valid.
 */
function isToolChange(c: Record<string, unknown>): boolean {
  if (typeof c.runId !== "string" || typeof c.tool !== "string" || typeof c.at !== "string") return false;
  if (c.subagentId !== undefined && typeof c.subagentId !== "string") return false;
  if (!UUID.test(c.runId)) return false;
  if (typeof c.subagentId === "string" && !UUID.test(c.subagentId)) return false;
  // ALY-262.7: the agent key (closed alphabet) and segment (0..7) ride together with a subagent id; a bad pair drops the change.
  if (c.agentKey !== undefined && (typeof c.agentKey !== "string" || !AGENT_PATTERNS.subId.test(c.agentKey))) return false;
  if (c.segment !== undefined && (typeof c.segment !== "number" || !Number.isInteger(c.segment) || c.segment < 0 || c.segment > 7)) return false;
  // ALY-216 D-13, AC-20: second check of the activity phrase: absent, null or valid per D-04, else the change is dropped.
  if (c.activity !== undefined && c.activity !== null && !isAgentActivity(c.activity)) return false;
  if (c.phrases !== undefined && !isPhraseList(c.phrases)) return false;
  return AGENT_PATTERNS.tool.test(c.tool) && isStrictIsoUtc(c.at);
}

/** ALY-262 AC-05: absent or an array of at most 50 `{at, text}` with a strict time and a string text (scrubbed again before it leaves). */
function isPhraseList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MAX_PHRASES) return false;
  return value.every((item) => {
    if (typeof item !== "object" || item === null) return false;
    const { at, text, tu } = item as Record<string, unknown>;
    // ALY-268: `tu` is optional metadata; a malformed one drops the change like any other bad field.
    if (tu !== undefined && (typeof tu !== "string" || !AGENT_PATTERNS.toolUse.test(tu))) return false;
    return typeof at === "string" && isStrictIsoUtc(at) && typeof text === "string" && text.length > 0 && [...text].length <= AGENT_LIMITS.maxActivityLength;
  });
}

/**
 * The newest phrases, in order, that fit the bus envelope with room for the other fields (an oversize envelope would
 * become a `live.resync`). Each phrase is scrubbed again; one that the scrub drops is skipped.
 */
function fitPhrases<T extends { at: string; text: string }>(phrases: T[]): T[] {
  const clean: T[] = [];
  for (const phrase of phrases) {
    // ALY-268: the other fields of an item (tu, end, ok) are validated by the read model and ride along unchanged.
    const scrubbed = scrubActivityPhrase(phrase.text);
    if (scrubbed !== null) clean.push({ ...phrase, text: scrubbed });
  }
  let budget = PHRASES_MAX_BYTES;
  const kept: T[] = [];
  for (let i = clean.length - 1; i >= 0; i--) {
    const bytes = Buffer.byteLength(JSON.stringify(clean[i]), "utf8") + 1;
    if (bytes > budget) break;
    budget -= bytes;
    kept.unshift(clean[i]);
  }
  return kept;
}

/** Strict ISO-8601 UTC with a real calendar date and time (same rule as the ingest DTO). */
function isStrictIsoUtc(value: string): boolean {
  if (value.length > AGENT_LIMITS.maxIsoLength) return false;
  const m = AGENT_PATTERNS.isoUtc.exec(value);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (h > 23 || mi > 59 || s > 59) return false;
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}
