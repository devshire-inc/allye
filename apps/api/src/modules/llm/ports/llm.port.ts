/**
 * LlmPort (ALY-37 AC-05, D-40): the only seam through which application code
 * asks a model for structured JSON. Providers live behind it in
 * src/modules/llm/infrastructure; callers never import a provider SDK.
 *
 * The contract is additive-only: new optional fields may appear, existing
 * ones keep their meaning.
 */
/*
 * Note for ALY-37.3 callers: rate limit = numeric status 429 or a local
 * GeminiRateLimitError only (deliberate narrowing vs legacy isGemini429Error), so code that still uses isGemini429Error sees a
 * different RateLimited set. Switch on LlmError.kind / EmbeddingError.kind.
 */
export const LLM_PORT = Symbol("LLM_PORT");

export type LlmTask =
  | "conflict_resolution"
  | "relation_classification"
  | "sector_classification"
  | "merged_decision";

/**
 * Caller attribution for logs/usage only. Keep it free of free-text fields:
 * ids, never prompts, titles or memory content (AC-32).
 */
export interface LlmCallContext {
  tenantId?: string;
  userId?: string;
  requestId?: string;
  /**
   * true for system work that can wait (backfill, relocation): when the
   * per-tenant embeddings cap is enforced it is deferred, not answered with 429.
   */
  background?: boolean;
  /** Short label of the calling feature, used only to name it in cap logs and errors. */
  caller?: string;
}

/**
 * Notes on the DIRECT Gemini adapter: `schema` is NOT sent to the provider
 * (JSON is requested via responseMimeType only) and `data` is returned
 * unvalidated: validating it against the schema is the caller's job (AC-12).
 * `reasoning` is accepted and ignored. `maxOutputTokens` is sent as-is, and
 * gemini-2.5-flash thinking tokens count against it, so callers must leave
 * headroom above the visible answer size.
 */
export interface LlmGenerateOptions {
  schema: { jsonSchema: object; name: string };
  timeoutMs: number;
  maxOutputTokens: number;
  reasoning?: "none" | "low";
  signal?: AbortSignal;
  context?: LlmCallContext;
}

export interface LlmUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
}

export type LlmFinishReason =
  | "stop"
  | "length"
  | "refusal"
  | "content_filter"
  | "other";

export interface LlmJsonResult {
  data: unknown;
  usage: LlmUsage;
  costUsd: number | null;
  requestedModel: string;
  servedModel: string;
  servedProvider: string | null;
  finishReason: LlmFinishReason;
  durationMs: number;
}

export interface LlmPrompt {
  system?: string;
  user: string;
}

export interface LlmPort {
  /** `task` is reserved for routing/usage attribution; direct adapters ignore it. */
  generateJson(
    task: LlmTask,
    prompt: LlmPrompt,
    opts: LlmGenerateOptions,
  ): Promise<LlmJsonResult>;
}

export type LlmErrorKind =
  | "RateLimited"
  | "QuotaExceeded"
  | "UpstreamError"
  | "Timeout"
  | "Aborted"
  | "InvalidOutput"
  | "NoEndpoints"
  | "ServedModelMismatch"
  | "ConfigError";

/** Closed set of constants: nothing provider- or user-derived can be a reason. */
export type LlmErrorReason =
  | "missing_api_key"
  | "empty"
  | "not_json"
  | "finish_length"
  | "finish_refusal"
  | "finish_content_filter"
  | "prompt_blocked"
  | "schema_violation"
  | "error_body"
  | "invalid_base_url"
  | "invalid_config"
  | "response_too_large"
  | "daily_cap"
  | "queue_full"
  | "tenant_quota"
  | "hold_bound";

const SAFE_REASON = /^[a-z0-9_]{1,40}$/;

/**
 * Normalized provider failure. Carries the class and an optional HTTP status
 * only: never a prompt, a response body or an upstream message (AC-32).
 * `reason` must be a short constant chosen by our own code.
 */
export class LlmError extends Error {
  readonly opts: { httpStatus?: number; retryAfterMs?: number; reason?: LlmErrorReason };

  constructor(
    readonly kind: LlmErrorKind,
    opts?: { httpStatus?: number; retryAfterMs?: number; reason?: LlmErrorReason },
  ) {
    // Defence in depth: a reason outside [a-z0-9_]{1,40} is dropped, not echoed.
    const reason =
      typeof opts?.reason === "string" && SAFE_REASON.test(opts.reason)
        ? opts.reason
        : undefined;
    super(
      `LlmError:${kind}` +
        (opts?.httpStatus !== undefined ? ` status=${opts.httpStatus}` : "") +
        (reason ? ` reason=${reason}` : ""),
    );
    // Pick explicitly: extra runtime keys must never ride along.
    this.opts = {
      httpStatus: opts?.httpStatus,
      retryAfterMs: opts?.retryAfterMs,
      reason,
    };
    this.name = "LlmError";
  }

  get httpStatus(): number | undefined {
    return this.opts?.httpStatus;
  }

  get retryAfterMs(): number | undefined {
    return this.opts?.retryAfterMs;
  }
}
