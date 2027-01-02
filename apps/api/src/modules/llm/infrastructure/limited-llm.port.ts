/**
 * LimitedLlmPort (ALY-37 AC-10, AC-21, BR-06): decorator over any LlmPort that
 * owns, in ONE place, everything a caller must not re-implement:
 *   per-tenant fair quota -> neutral limiter (waits within the deadline) ->
 *   daily AI budget -> inner adapter, with ONE retry.
 *
 * Retry (D-38): a single extra attempt for UpstreamError with a 5xx status (or
 * a transport failure with no status/reason) and for Timeout, only while
 * enough of the caller's deadline remains. Never for RateLimited,
 * QuotaExceeded, NoEndpoints, ServedModelMismatch, InvalidOutput, ConfigError,
 * Aborted or 4xx. The adapter owns the request body, so the retry is
 * byte-for-byte the same pinned request. Each attempt re-acquires a slot, so
 * a slot is never held while backing off.
 *
 * Unbounded calls (timeoutMs 0/NaN/negative/Infinity: the 37.3 "no timeout"
 * contract) derive no deadline and are forwarded UNCHANGED; they can still be
 * retried once.
 *
 * Budget (ALY-377): each attempt reserves its estimate first and is corrected
 * with the tokens the provider reports. Everything else is process-local.
 */
import {
  LlmError,
  type LlmGenerateOptions,
  type LlmJsonResult,
  type LlmPort,
  type LlmPrompt,
  type LlmTask,
  type LlmUsage,
} from "../ports/llm.port.js";
import { AiBudgetReachedError, AiBudgetUnavailableError, estimateTokens, type AiBudgetPort, type AiReservation } from "./ai-budget.js";
import { LimiterError, type RateLimiter } from "./rate-limiter.js";
import type { TenantQuota } from "./tenant-quota.js";

export const LLM_LIMITER_KEY = "llm";
/** Below this much remaining deadline a retry is not attempted. */
export const MIN_RETRY_REMAINING_MS = 500;
const RETRY_BACKOFF_MAX_MS = 200;

export interface LimitedLlmDeps {
  limiter: RateLimiter;
  quota: TenantQuota;
  /** Absent = no budget (a self-hosted server). */
  budget?: AiBudgetPort;
  retryAfterMs: number;
  /** Max time an UNBOUNDED call may hold a slot / wait for one. */
  holdBoundMs?: number;
  now?: () => number;
  random?: () => number;
  /** Test seam: abortable sleep; default uses setTimeout. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LimiterError("Aborted", "aborted"));
    const onAbort = () => {
      clearTimeout(t);
      reject(new LimiterError("Aborted", "aborted"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function toLlmError(e: LimiterError, unbounded = false): LlmError {
  // An unbounded caller's wait expired at OUR hold bound, not at a deadline it set.
  if (e.kind === "Timeout" && unbounded) return new LlmError("Timeout", { reason: "hold_bound" });
  if (e.kind !== "RateLimited") return new LlmError(e.kind);
  return new LlmError("RateLimited", {
    retryAfterMs: e.retryAfterMs,
    reason: e.reason === "queue_full" || e.reason === "tenant_quota" ? e.reason : undefined,
  });
}

function isRetryable(e: unknown): boolean {
  if (!(e instanceof LlmError)) return false;
  if (e.kind === "Timeout") return e.opts.reason !== "hold_bound";
  if (e.kind !== "UpstreamError") return false;
  const status = e.httpStatus;
  if (status !== undefined) return status >= 500;
  return e.opts.reason === undefined;
}

/**
 * Deliberate AC-05 behaviour change: legacy callers that pass timeoutMs 0
 * (resolver, relations) on the DIRECT Gemini adapter used to run with no
 * timeout; they now end at this bound with Timeout/hold_bound. Worst case with
 * the single retry is about 2 x (hold-bounded wait + hold) = ~480 s at the
 * 120 s default.
 */
const DEFAULT_HOLD_BOUND_MS = 120_000;

/**
 * Hold guard for UNBOUNDED calls (timeoutMs <= 0): an internal AbortController
 * linked to the caller's signal, aborted at the hold bound. `expired` rejects
 * with Timeout/hold_bound so the slot is freed even if the adapter never
 * settles. The adapters' own timeouts are not overridden.
 */
function startHold(signal: AbortSignal | undefined, holdBoundMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Reject FIRST: an adapter that rejects synchronously inside its abort
      // listener (even with a 503) must not win the race or be retried.
      reject(new LlmError("Timeout", { reason: "hold_bound" }));
      controller.abort();
    }, holdBoundMs);
  });
  if (signal) {
    if (signal.aborted) controller.abort();
    else {
      onAbort = () => controller.abort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    expired,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** What the provider counted, or null when it did not say. */
function reportedTokens(usage: LlmUsage): number | null {
  if (typeof usage.totalTokens === "number") return usage.totalTokens;
  return typeof usage.inputTokens === "number" && typeof usage.outputTokens === "number" ? usage.inputTokens + usage.outputTokens : null;
}

export class LimitedLlmPort implements LlmPort {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    readonly inner: LlmPort,
    private readonly deps: LimitedLlmDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.sleep = deps.sleep ?? abortableSleep;
  }

  private async reserve(budget: AiBudgetPort, tenantId: string | undefined, tokens: number): Promise<AiReservation> {
    try {
      return await budget.reserve(tenantId, tokens);
    } catch (e) {
      // Callers go on without AI
      if (e instanceof AiBudgetReachedError || e instanceof AiBudgetUnavailableError) throw new LlmError("QuotaExceeded", { reason: "daily_cap" });
      throw e;
    }
  }

  async generateJson(
    task: LlmTask,
    prompt: LlmPrompt,
    opts: LlmGenerateOptions,
  ): Promise<LlmJsonResult> {
    const tenantId = opts.context?.tenantId;
    const { budget, quota, limiter, retryAfterMs } = this.deps;

    const estimate = budget ? estimateTokens([prompt.system ?? "", prompt.user, JSON.stringify(opts.schema.jsonSchema)]) : 0;
    // timeoutMs 0 (or NaN/negative/Infinity) is the "no timeout" contract: no
    // deadline is derived, the options are forwarded as given, and the wait is
    // bounded only by the queue bound and the caller's signal.
    const bounded = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
    const deadlineAt = bounded ? this.now() + opts.timeoutMs : undefined;
    // Unbounded callers still get a HOLD bound: for the limiter wait here, and
    // for the slot hold below. opts.timeoutMs is never rewritten.
    const holdBoundMs = this.deps.holdBoundMs ?? DEFAULT_HOLD_BOUND_MS;

    let quotaHandle;
    try {
      quotaHandle = quota.enter(LLM_LIMITER_KEY, tenantId, retryAfterMs);
    } catch (e) {
      throw e instanceof LimiterError ? toLlmError(e) : e;
    }
    try {
      for (let attempt = 0; ; attempt++) {
        let slot;
        try {
          slot = await limiter.acquire(LLM_LIMITER_KEY, {
            signal: opts.signal,
            // Per attempt: a retry gets a fresh hold-bounded wait.
            deadlineAt: bounded ? deadlineAt : this.now() + holdBoundMs,
          });
        } catch (e) {
          throw e instanceof LimiterError ? toLlmError(e, !bounded) : e;
        }
        let hold: ReturnType<typeof startHold> | undefined;
        try {
          if (opts.signal?.aborted) throw new LlmError("Aborted");
          const reservation = budget && (await this.reserve(budget, tenantId, estimate));
          let callOpts: LlmGenerateOptions;
          if (deadlineAt === undefined) {
            hold = startHold(opts.signal, holdBoundMs);
            callOpts = { ...opts, signal: hold.signal };
          } else {
            callOpts = { ...opts, timeoutMs: Math.max(1, deadlineAt - this.now()) };
          }
          const call = this.inner.generateJson(task, prompt, callOpts);
          const result = hold ? await Promise.race([call, hold.expired]) : await call;
          const tokens = reportedTokens(result.usage);
          if (tokens !== null) void reservation?.settle(tokens);
          return result;
        } catch (e) {
          if (attempt >= 1 || !isRetryable(e) || opts.signal?.aborted) throw e;
          const backoff = Math.floor(this.random() * RETRY_BACKOFF_MAX_MS);
          if (
            deadlineAt !== undefined &&
            deadlineAt - this.now() - backoff < MIN_RETRY_REMAINING_MS
          ) {
            throw e;
          }
          slot.release();
          try {
            await this.sleep(backoff, opts.signal);
          } catch (se) {
            throw se instanceof LimiterError ? toLlmError(se, !bounded) : se;
          }
          continue;
        } finally {
          hold?.dispose();
          slot.release();
        }
      }
    } finally {
      quotaHandle.release();
    }
  }
}
