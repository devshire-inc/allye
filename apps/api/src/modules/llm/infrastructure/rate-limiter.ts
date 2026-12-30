/**
 * Neutral, provider-neutral concurrency limiter (ALY-37 AC-10, D-39).
 *
 * Fronts the LlmPort/EmbeddingPort as a decorator dependency. Unlike the
 * legacy GeminiRateLimiterService (which throws when the budget is spent) it
 * WAITS for a slot, but only within the caller's remaining deadline:
 *  - the wait is abortable and frees its queue place on abort/deadline;
 *  - the waiter queue is bounded; beyond the bound it rejects immediately with
 *    kind "RateLimited" and retryAfterMs, so an HTTP layer can answer 429 +
 *    Retry-After;
 *  - release() is idempotent, so a slot cannot leak or be freed twice.
 *
 * PROCESS-LOCAL: the budget is per API instance, not cluster-wide. N instances
 * allow N x maxConcurrent in flight. State is per `key` (e.g. "llm",
 * "embedding"); every key gets the same limits.
 */

import { HttpException, HttpStatus } from "@nestjs/common";

export type LimiterRejectionKind = "RateLimited" | "Timeout" | "Aborted";
export type LimiterRejectionReason =
  | "queue_full"
  | "tenant_quota"
  | "deadline"
  | "aborted";

/** Normalized rejection; decorators map it to LlmError / EmbeddingError. */
export class LimiterError extends Error {
  constructor(
    readonly kind: LimiterRejectionKind,
    readonly reason: LimiterRejectionReason,
    readonly retryAfterMs?: number,
  ) {
    super(`LimiterError:${kind} reason=${reason}`);
    this.name = "LimiterError";
  }
}

export interface LimiterHandle {
  release(): void;
}

export interface LimiterAcquireOptions {
  signal?: AbortSignal;
  /**
   * Absolute epoch ms by which the slot must be obtained. A non-finite value
   * (NaN, +/-Infinity) is treated as "no deadline": the wait is then bounded
   * only by the queue bound and the signal.
   */
  deadlineAt?: number;
}

export interface RateLimiterConfig {
  maxConcurrent: number;
  maxQueue: number;
  /** Hint returned on queue overflow. */
  retryAfterMs: number;
}

interface Waiter {
  resolve: (h: LimiterHandle) => void;
  reject: (e: LimiterError) => void;
  cleanup: () => void;
}

interface KeyState {
  inFlight: number;
  queue: Waiter[];
}

export class RateLimiter {
  private readonly keys = new Map<string, KeyState>();

  constructor(
    private readonly config: RateLimiterConfig,
    private readonly now: () => number = Date.now,
  ) {}

  /** Observability/tests: slots currently held for `key`. */
  inFlight(key: string): number {
    return this.keys.get(key)?.inFlight ?? 0;
  }

  /** Observability/tests: waiters currently queued for `key`. */
  queued(key: string): number {
    return this.keys.get(key)?.queue.length ?? 0;
  }

  acquire(key: string, opts: LimiterAcquireOptions = {}): Promise<LimiterHandle> {
    const { signal } = opts;
    const deadlineAt =
      typeof opts.deadlineAt === "number" && Number.isFinite(opts.deadlineAt)
        ? opts.deadlineAt
        : undefined;
    if (signal?.aborted) {
      return Promise.reject(new LimiterError("Aborted", "aborted"));
    }
    if (deadlineAt !== undefined && this.now() >= deadlineAt) {
      return Promise.reject(new LimiterError("Timeout", "deadline"));
    }
    const state = this.state(key);
    if (state.inFlight < this.config.maxConcurrent && state.queue.length === 0) {
      state.inFlight++;
      return Promise.resolve(this.handle(state, key));
    }
    if (state.queue.length >= this.config.maxQueue) {
      return Promise.reject(
        new LimiterError("RateLimited", "queue_full", this.config.retryAfterMs),
      );
    }
    return new Promise<LimiterHandle>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => fail(new LimiterError("Aborted", "aborted"));
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = { resolve, reject, cleanup };
      const fail = (e: LimiterError) => {
        const i = state.queue.indexOf(waiter);
        if (i === -1) return; // already granted
        state.queue.splice(i, 1);
        cleanup();
        reject(e);
      };
      if (deadlineAt !== undefined) {
        timer = setTimeout(
          () => fail(new LimiterError("Timeout", "deadline")),
          Math.max(0, deadlineAt - this.now()),
        );
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      state.queue.push(waiter);
    });
  }

  private state(key: string): KeyState {
    let s = this.keys.get(key);
    if (!s) {
      s = { inFlight: 0, queue: [] };
      this.keys.set(key, s);
    }
    return s;
  }

  private handle(state: KeyState, key: string): LimiterHandle {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        state.inFlight--;
        this.drain(state, key);
      },
    };
  }

  private drain(state: KeyState, key: string): void {
    while (state.inFlight < this.config.maxConcurrent && state.queue.length > 0) {
      const next = state.queue.shift()!;
      next.cleanup();
      state.inFlight++;
      next.resolve(this.handle(state, key));
    }
  }
}

/**
 * HTTP 429 carrying Retry-After. The global exception filter (src/common) does
 * not render headers from a thrown error today, so `headers` and
 * `retryAfterSeconds` are exposed for it (or a controller) to apply:
 * res.set("Retry-After", String(e.retryAfterSeconds)). Message is a constant.
 */
export class RateLimitedHttpException extends HttpException {
  readonly retryAfterSeconds: number;
  readonly headers: Record<string, string>;

  constructor(retryAfterMs: number | undefined) {
    super("llm.rate_limited", HttpStatus.TOO_MANY_REQUESTS);
    // From the limiter config, never from other tenants' load.
    const ms = typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) ? retryAfterMs : 1000;
    this.retryAfterSeconds = Math.min(3600, Math.max(1, Math.ceil(ms / 1000)));
    this.headers = { "Retry-After": String(this.retryAfterSeconds) };
  }
}
