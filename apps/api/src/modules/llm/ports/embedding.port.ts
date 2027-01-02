import type { LlmCallContext } from "./llm.port.js";

/** Embedding calls always attribute the tenant (ALY-223.5, BR-03): no shared bucket. */
export type EmbeddingCallContext = LlmCallContext & { tenantId: string };

/**
 * EmbeddingPort (ALY-37 AC-04, D-40). Vectors are 768-dimensional so they
 * stay in the existing pgvector columns. `version` selects the vector space
 * explicitly ("v1" = the current one, omitted = "v1"; "v2" = ALY-38). Spaces
 * are never mixed: a version that is not configured fails with
 * EmbeddingVersionUnavailableError and never falls back (D-04).
 */
export const EMBEDDING_PORT = Symbol("EMBEDDING_PORT");

/**
 * Neutral purpose of an embedding. Optional and additive: when absent,
 * embedDocument/embedDocuments use the document space and embedQuery keeps
 * the current memory-search space (D-04). "search_query" asks the provider's
 * query space explicitly (api-catalog and the embeddings controller do).
 */
export type EmbeddingIntent =
  | "document"
  | "search_query"
  | "semantic_similarity"
  | "classification"
  | "clustering";

export type EmbeddingVersion = "v1" | "v2";

export interface EmbeddingOptions {
  intent?: EmbeddingIntent;
  version?: EmbeddingVersion;
  signal?: AbortSignal;
  timeoutMs?: number;
  context?: EmbeddingCallContext;
}

export interface EmbeddingResult {
  vector: number[];
  model: string;
  dimensions: number;
}

export interface EmbeddingPort {
  embedDocument(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult>;
  embedQuery(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult>;
  /**
   * Batch variant of embedDocument: one result per input, in order. The
   * adapter keeps the provider's per-request cap internally; pacing between
   * large batches stays with the caller.
   */
  embedDocuments(texts: string[], o?: EmbeddingOptions): Promise<EmbeddingResult[]>;
}

export type EmbeddingErrorKind =
  | "Unavailable"
  | "RateLimited"
  | "Timeout"
  | "Aborted"
  | "InvalidVector"
  | "NotConfigured";

/**
 * Closed set. queue_full / tenant_quota mark OUR OWN overload rejection (the
 * limiter or the tenant quota), so callers can tell it from a provider 429.
 */
export type EmbeddingErrorReason =
  | "missing_api_key"
  | "queue_full"
  | "tenant_quota"
  // No AI budget left today, or it cannot be read (ALY-377): background callers defer and retry next run.
  | "tenant_daily_cap"
  // ALY-37.9 (OpenRouter path): guard violations and fail-closed state.
  | "invalid_config"
  | "unsupported_intent"
  | "task_type_unsupported"
  | "dimension_mismatch"
  | "non_finite"
  | "norm_out_of_tolerance"
  | "served_model_mismatch"
  | "provider_mismatch"
  | "invalid_response"
  | "response_too_large"
  | "canary_failed";

/** embedding_model columns are VarChar(50). */
export const EMBEDDING_LABEL_MAX_LENGTH = 50;

/**
 * The label returned with a vector is what gets stored (D-04). Only a
 * non-blank string of at most 50 chars is usable; anything else must not be
 * written.
 */
export function isUsableEmbeddingLabel(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "" && v.length <= EMBEDDING_LABEL_MAX_LENGTH;
}

const SAFE_REASON = /^[a-z0-9_]{1,40}$/;

/** Normalized embedding failure: class and status only, never the text. */
export class EmbeddingError extends Error {
  readonly opts: {
    httpStatus?: number;
    retryAfterMs?: number;
    reason?: EmbeddingErrorReason;
  };

  constructor(
    readonly kind: EmbeddingErrorKind,
    opts?: { httpStatus?: number; retryAfterMs?: number; reason?: EmbeddingErrorReason },
  ) {
    const reason =
      typeof opts?.reason === "string" && SAFE_REASON.test(opts.reason)
        ? opts.reason
        : undefined;
    super(
      `EmbeddingError:${kind}` +
        (opts?.httpStatus !== undefined ? ` status=${opts.httpStatus}` : "") +
        (reason ? ` reason=${reason}` : ""),
    );
    // Pick explicitly: extra runtime keys must never ride along.
    this.opts = {
      httpStatus: opts?.httpStatus,
      retryAfterMs: opts?.retryAfterMs,
      reason,
    };
    this.name = "EmbeddingError";
  }

  get httpStatus(): number | undefined {
    return this.opts?.httpStatus;
  }

  get retryAfterMs(): number | undefined {
    return this.opts?.retryAfterMs;
  }
}

/**
 * The requested embedding version is not configured on this instance. Never
 * retried and never answered by another version's vector space (D-04).
 *
 * NOT an EmbeddingError: it is thrown by the router, outside the limiter and
 * retry chain, so callers' `instanceof EmbeddingError` catch-alls do not see
 * it. Callers (EmbeddingsService, the ALY-38.3 backfill) must map it
 * explicitly. There is no fallback to another version.
 */
export class EmbeddingVersionUnavailableError extends Error {
  constructor(readonly version: string) {
    super(
      `EmbeddingVersionUnavailableError: version=${
        /^[a-z0-9]{1,8}$/.test(version) ? version : "unknown"
      }`,
    );
    this.name = "EmbeddingVersionUnavailableError";
  }
}
