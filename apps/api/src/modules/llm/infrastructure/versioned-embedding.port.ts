/**
 * Version router for the embedding port (ALY-38.7; AC-12, D-04).
 *
 * options.version "v1" or omitted -> the existing v1 port, unchanged; "v2" ->
 * the v2 port; v2 not configured, or any other value -> EmbeddingVersionUnavailableError.
 * Vector spaces are never mixed: there is no fallback in either direction, and
 * an error from one version is never answered by the other.
 */
import type { LlmConfig } from "../llm.config.js";
import {
  EmbeddingError,
  EmbeddingVersionUnavailableError,
  type EmbeddingOptions,
  type EmbeddingPort,
  type EmbeddingResult,
} from "../ports/embedding.port.js";
import { OpenRouterQwenEmbeddingAdapter } from "./openrouter-qwen-embedding.adapter.js";
import {
  LimitedEmbeddingPort,
  RetryingEmbeddingPort,
  type EmbeddingTenantCapDeps,
  type RetryingEmbeddingConfig,
} from "./retrying-embedding.port.js";
import { RateLimiter } from "./rate-limiter.js";
import { TenantQuota } from "./tenant-quota.js";

export class VersionedEmbeddingPort implements EmbeddingPort {
  constructor(
    readonly v1: EmbeddingPort,
    readonly v2: EmbeddingPort | null,
  ) {}

  async embedDocument(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return await this.route(o).embedDocument(text, o);
  }

  async embedQuery(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return await this.route(o).embedQuery(text, o);
  }

  async embedDocuments(texts: string[], o?: EmbeddingOptions): Promise<EmbeddingResult[]> {
    return await this.route(o).embedDocuments(texts, o);
  }

  private route(o?: EmbeddingOptions): EmbeddingPort {
    const version: unknown = o?.version;
    if (version === undefined || version === "v1") return this.v1;
    if (version === "v2" && this.v2) return this.v2;
    throw new EmbeddingVersionUnavailableError(typeof version === "string" ? version : "unknown");
  }
}

export interface EmbeddingV2Deps {
  /** Shared instances are fine: state is per key ("embedding-v2" here). */
  limiter?: RateLimiter;
  quota?: TenantQuota;
  fetch?: typeof fetch;
  /** Per-tenant daily cap shared with v1 (ALY-223.5); absent = not metered (e.g. the backfill CLI). */
  tenantCap?: EmbeddingTenantCapDeps;
  /** Clock, jitter and sleep of the retry decorator (tests). */
  retry?: Pick<RetryingEmbeddingConfig, "now" | "random" | "sleep">;
}

/** Limiter and quota key of the v2 chain, separate from v1's "embedding". */
export const EMBEDDING_V2_LIMITER_KEY = "embedding-v2";

/**
 * Deterministic 4xx (bad key, unknown model, malformed request) cannot succeed
 * on a retry; 408 and 429 stay retryable. Everything else keeps the default.
 */
export function isRetryableV2(e: EmbeddingError): boolean {
  const s = e.httpStatus;
  if (s === undefined) return true;
  return !(s >= 400 && s < 500 && s !== 408 && s !== 429);
}

/**
 * Retrying(Limited(qwen adapter)) from config, or null when v2 is off. Pure:
 * no Nest DI (the backfill script builds the same port). There is no
 * attestation check on this path; the Gemini-via-OpenRouter guard is untouched.
 */
export function buildEmbeddingV2Port(
  config: LlmConfig,
  deps: EmbeddingV2Deps = {},
): EmbeddingPort | null {
  const v2 = config.embeddingV2;
  if (!v2) return null;
  const { limits } = config;
  const limiter =
    deps.limiter ??
    new RateLimiter({
      maxConcurrent: limits.maxConcurrent,
      maxQueue: limits.maxQueue,
      retryAfterMs: limits.retryAfterMs,
    });
  const quota =
    deps.quota ??
    new TenantQuota({
      maxPerTenant: TenantQuota.maxPerTenant(
        limits.maxConcurrent + limits.maxQueue,
        limits.tenantMaxShare,
      ),
    });
  const adapter = new OpenRouterQwenEmbeddingAdapter(
    { apiKey: v2.apiKey, providerOnly: v2.providerOnly },
    { fetch: deps.fetch },
  );
  return new RetryingEmbeddingPort(
    new LimitedEmbeddingPort(adapter, {
      limiter,
      quota,
      retryAfterMs: limits.retryAfterMs,
      key: EMBEDDING_V2_LIMITER_KEY,
      tenantCap: deps.tenantCap,
    }),
    {
      boundMs: limits.embeddingBoundMs,
      batchBoundMs: limits.embeddingBatchBoundMs,
      isRetryable: isRetryableV2,
      ...deps.retry,
    },
  );
}
