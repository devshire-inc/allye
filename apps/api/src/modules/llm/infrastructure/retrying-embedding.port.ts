/**
 * Embedding decorators (ALY-37 AC-10, AC-15):
 *
 *  - LimitedEmbeddingPort: per-tenant fair quota -> neutral limiter (waits
 *    within the deadline) -> inner port. One slot per call (embedDocuments is
 *    one call). Process-local budget.
 *  - RetryingEmbeddingPort: AT MOST TWO retries (three attempts) with full
 *    jitter, all inside ONE bound (opts.timeoutMs, else `boundMs`, 8 s by
 *    default per D-37) and the caller's AbortSignal. Only transient kinds are
 *    retried: Unavailable, Timeout and RateLimited (waiting
 *    max(retryAfterMs, jitter) only if it fits in the remaining bound).
 *    InvalidVector/NotConfigured/Aborted are never retried. After exhaustion
 *    the underlying EmbeddingError is rethrown untouched; mapping it to the s1
 *    503 EMBEDDING_UNAVAILABLE stays in the callers' catch-all.
 *
 * Compose as Retrying(Limited(adapter)): each attempt re-acquires a slot, so
 * no slot is held while backing off. The limiter's OWN overload rejections
 * (reason queue_full / tenant_quota) are never retried. A call whose
 * timeoutMs is 0/NaN/negative/Infinity counts as "none": the configured bound
 * applies (boundMs for single texts, batchBoundMs, default 120 s, for
 * embedDocuments batches).
 */
import { HttpException, HttpStatus, Logger } from "@nestjs/common";
import {
  EmbeddingError,
  type EmbeddingOptions,
  type EmbeddingPort,
  type EmbeddingResult,
} from "../ports/embedding.port.js";
import { abortableSleep } from "./limited-llm.port.js";
import { LimiterError, type RateLimiter } from "./rate-limiter.js";
import type { DailySpendCap, TenantQuota } from "./tenant-quota.js";

export const EMBEDDING_LIMITER_KEY = "embedding";
export const EMBEDDING_MAX_RETRIES = 2;
const BACKOFF_BASE_MS = 250;
const BACKOFF_CAP_MS = 2000;

function toEmbeddingError(e: LimiterError): EmbeddingError {
  if (e.kind !== "RateLimited") return new EmbeddingError(e.kind);
  // The origin travels in the closed `reason`, so the retry decorator (and
  // the HTTP layer) can tell OUR overload from a provider 429.
  return new EmbeddingError("RateLimited", {
    retryAfterMs: e.retryAfterMs,
    reason: e.reason === "queue_full" || e.reason === "tenant_quota" ? e.reason : undefined,
  });
}

const isBound = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0;

export type EmbeddingTenantCapMode = "log" | "enforce";

/**
 * Per-tenant daily embeddings cap (ALY-223.5, BR-03, D-03). The DailySpendCap
 * is used in estimated TOKENS (the port reports no usage, so characters / 4).
 * `log` processes everything and only logs would-be rejections; `enforce`
 * rejects interactive callers with 429 and defers background ones.
 */
export interface EmbeddingTenantCapDeps {
  cap: DailySpendCap;
  capTokens: number;
  mode: EmbeddingTenantCapMode;
  logger?: { warn(message: string): void };
}

/**
 * 429 of the enforced per-tenant daily cap (AC-05). A distinct class so the
 * service layer and the save helpers pass exactly this one through unmapped.
 */
export class TenantEmbeddingCapHttpException extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

const DEFAULT_CAP_LOGGER = new Logger("EmbeddingTenantCap");

const estimateTokens = (texts: string[]): number =>
  Math.ceil(texts.reduce((n, t) => n + t.length, 0) / 4);

const nextUtcMidnight = (nowMs: number): number => {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

export interface LimitedEmbeddingDeps {
  limiter: RateLimiter;
  quota: TenantQuota;
  retryAfterMs: number;
  /**
   * Limiter and quota key. Default "embedding" (v1, unchanged); the v2 chain
   * passes its own so one version cannot starve the other (ALY-38.7).
   */
  key?: string;
  now?: () => number;
  /** Absent = no per-tenant daily cap (unchanged behaviour). */
  tenantCap?: EmbeddingTenantCapDeps;
}

export class LimitedEmbeddingPort implements EmbeddingPort {
  private readonly now: () => number;

  constructor(
    readonly inner: EmbeddingPort,
    private readonly deps: LimitedEmbeddingDeps,
  ) {
    this.now = deps.now ?? Date.now;
  }

  embedDocument(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.run(o, [text], (opts) => this.inner.embedDocument(text, opts));
  }

  embedQuery(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.run(o, [text], (opts) => this.inner.embedQuery(text, opts));
  }

  embedDocuments(texts: string[], o?: EmbeddingOptions): Promise<EmbeddingResult[]> {
    return this.run(o, texts, (opts) => this.inner.embedDocuments(texts, opts));
  }

  /**
   * Cap check before the call. Returns the tenant to charge after a success,
   * or undefined when this call is not metered (cap off, or no tenant in a
   * mode that tolerates it). Throws only in `enforce`.
   */
  private checkTenantCap(o: EmbeddingOptions | undefined): string | undefined {
    const tc = this.deps.tenantCap;
    if (!tc || !(tc.capTokens > 0)) return undefined;
    const log = tc.logger ?? DEFAULT_CAP_LOGGER;
    const ctx = o?.context;
    const tenantId = ctx?.tenantId;
    const caller = ctx?.caller ?? `intent=${o?.intent ?? "none"}`;
    if (!tenantId) {
      log.warn(`embeddings tenant cap: missing tenantId, call not metered (caller=${caller})`);
      if (tc.mode === "enforce" && ctx?.background !== true) {
        // Programming error: never fall back to a shared bucket.
        throw new Error(`embeddings tenant cap: context.tenantId is required (caller=${caller})`);
      }
      return undefined;
    }
    if (!tc.cap.isExceeded(tenantId)) return tenantId;
    const usage = tc.cap.usage(tenantId);
    if (tc.mode === "log") {
      log.warn(
        `embeddings tenant cap would reject: tenant=${tenantId} usage=${usage} cap=${tc.capTokens} caller=${caller}`,
      );
      return tenantId;
    }
    const resetAt = nextUtcMidnight(this.now());
    if (ctx?.background === true) {
      throw new EmbeddingError("RateLimited", {
        retryAfterMs: resetAt - this.now(),
        reason: "tenant_daily_cap",
      });
    }
    const when = new Date(resetAt).toISOString().slice(0, 16).replace("T", " ");
    throw new TenantEmbeddingCapHttpException(
      `Your organization reached its daily embeddings limit (${tc.capTokens} tokens). It resets at ${when} UTC. Contact your admin to raise it.`,
    );
  }

  private async run<T>(
    o: EmbeddingOptions | undefined,
    texts: string[],
    call: (opts: EmbeddingOptions | undefined) => Promise<T>,
  ): Promise<T> {
    const meteredTenant = this.checkTenantCap(o);
    const result = await this.runLimited(o, call);
    if (meteredTenant !== undefined) {
      this.deps.tenantCap?.cap.record(meteredTenant, estimateTokens(texts));
    }
    return result;
  }

  private async runLimited<T>(
    o: EmbeddingOptions | undefined,
    call: (opts: EmbeddingOptions | undefined) => Promise<T>,
  ): Promise<T> {
    const { limiter, quota, retryAfterMs } = this.deps;
    const key = this.deps.key ?? EMBEDDING_LIMITER_KEY;
    // An unbounded call (0/NaN/negative/Infinity) has no deadline and its
    // options are forwarded unchanged; the wait is bounded by the queue only.
    const timeoutMs = isBound(o?.timeoutMs) ? o.timeoutMs : undefined;
    const deadlineAt = timeoutMs !== undefined ? this.now() + timeoutMs : undefined;
    let q;
    let slot;
    try {
      q = quota.enter(key, o?.context?.tenantId, retryAfterMs);
      try {
        slot = await limiter.acquire(key, {
          signal: o?.signal,
          deadlineAt,
        });
      } catch (e) {
        q.release();
        throw e;
      }
    } catch (e) {
      throw e instanceof LimiterError ? toEmbeddingError(e) : e;
    }
    try {
      const opts =
        deadlineAt !== undefined
          ? { ...o, timeoutMs: Math.max(1, deadlineAt - this.now()) }
          : o;
      if (o?.signal?.aborted) throw new EmbeddingError("Aborted");
      return await call(opts);
    } finally {
      slot.release();
      q.release();
    }
  }
}

export interface RetryingEmbeddingConfig {
  /** Total bound when the caller passes no timeoutMs (D-37: 8000), single texts. */
  boundMs: number;
  /** Total bound for embedDocuments when the caller sets none. */
  batchBoundMs?: number;
  now?: () => number;
  /** Jitter source in [0,1). Injectable for tests. */
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Optional extra veto on top of the transient kinds: return false to throw
   * the error without retrying. Absent = unchanged behaviour (v1).
   */
  isRetryable?: (e: EmbeddingError) => boolean;
}

const RETRYABLE: ReadonlySet<string> = new Set(["Unavailable", "Timeout", "RateLimited"]);

export class RetryingEmbeddingPort implements EmbeddingPort {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    readonly inner: EmbeddingPort,
    private readonly config: RetryingEmbeddingConfig,
  ) {
    this.now = config.now ?? Date.now;
    this.random = config.random ?? Math.random;
    this.sleep = config.sleep ?? abortableSleep;
  }

  embedDocument(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.run(o, (opts) => this.inner.embedDocument(text, opts));
  }

  embedQuery(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.run(o, (opts) => this.inner.embedQuery(text, opts));
  }

  embedDocuments(texts: string[], o?: EmbeddingOptions): Promise<EmbeddingResult[]> {
    return this.run(o, (opts) => this.inner.embedDocuments(texts, opts), true);
  }

  private async run<T>(
    o: EmbeddingOptions | undefined,
    call: (opts: EmbeddingOptions) => Promise<T>,
    batch = false,
  ): Promise<T> {
    // Caller bound if it is a sane positive number, else the configured one:
    // batches (up to 50 texts) get the larger batch bound (A3).
    const configured =
      batch && isBound(this.config.batchBoundMs) ? this.config.batchBoundMs : this.config.boundMs;
    const bound = isBound(o?.timeoutMs) ? o.timeoutMs : configured;
    const deadlineAt = this.now() + bound;
    for (let attempt = 0; ; attempt++) {
      try {
        return await call({
          ...o,
          timeoutMs: Math.max(1, deadlineAt - this.now()),
        });
      } catch (e) {
        if (
          attempt >= EMBEDDING_MAX_RETRIES ||
          !(e instanceof EmbeddingError) ||
          !RETRYABLE.has(e.kind) ||
          // Our own overload (limiter queue / tenant quota): retrying it would
          // triple the arrival rate into a saturated gateway.
          e.opts.reason === "queue_full" ||
          e.opts.reason === "tenant_quota" ||
          // Daily tenant cap (enforce): retrying inside the call cannot succeed.
          e.opts.reason === "tenant_daily_cap" ||
          // Fail-closed canary state (ALY-37.9): retrying cannot succeed.
          e.opts.reason === "canary_failed" ||
          (this.config.isRetryable !== undefined && !this.config.isRetryable(e)) ||
          o?.signal?.aborted
        ) {
          throw e;
        }
        const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);
        const jitter = Math.floor(this.random() * ceiling);
        const delay = Math.max(jitter, e.kind === "RateLimited" ? (e.retryAfterMs ?? 0) : 0);
        // Must leave time for the retry itself: never sleep past the bound.
        if (deadlineAt - this.now() - delay <= 0) throw e;
        try {
          await this.sleep(delay, o?.signal);
        } catch (se) {
          throw se instanceof LimiterError ? toEmbeddingError(se) : se;
        }
      }
    }
  }
}
