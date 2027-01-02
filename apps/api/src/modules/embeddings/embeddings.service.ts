import { BadRequestException, Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { RateLimitedHttpException } from "../llm/infrastructure/rate-limiter.js";
import { TenantEmbeddingCapHttpException } from "../llm/infrastructure/retrying-embedding.port.js";
import { createHash } from "crypto";
import { EmbeddingTaskType } from "./dto/generate-embedding.dto.js";
import {
  EmbeddingsRepository,
  SimilarityResult,
} from "./infrastructure/embeddings.repository.js";
import { SearchableTable } from "./dto/search-similar.dto.js";
import { GeminiRateLimitError } from "../gemini-rate-limiter/gemini-rate-limiter.service.js";
import {
  EMBEDDING_PORT,
  EmbeddingError,
  EmbeddingVersionUnavailableError,
  type EmbeddingIntent,
  type EmbeddingVersion,
  type EmbeddingOptions,
  type EmbeddingPort,
} from "../llm/ports/embedding.port.js";
import {
  DEFAULT_GATEWAY_LIMITS,
  LLM_CONFIG,
  type LlmConfig,
} from "../llm/llm.config.js";
import {
  SafeUpstreamError,
  describeErrorSafely,
} from "../memories/domain/safe-error.js";
import {
  defaultThresholdForTables,
  resolveEmbeddingVersion,
} from "./embedding-thresholds.js";

export interface EmbeddingResult {
  embedding: number[];
  model: string;
  dimensions: number;
}

interface CachedEmbedding {
  result: EmbeddingResult;
  timestamp: number;
  key: string;
}

interface RateLimitEntry {
  timestamps: number[];
}

export interface SearchSimilarOptions {
  query: string;
  limit?: number;
  threshold?: number;
  tables?: string[];
}

/**
 * AC-24 / D-27: task type used to embed a memory-search query. It stays the
 * DOCUMENT type (the current behaviour) because the recall benchmark has NOT
 * been measured. Switching it to EmbeddingTaskType.RETRIEVAL_QUERY is a
 * one-line change allowed only after a benchmark records recall@k and MRR not below the document baseline within the
 * margin, and the search thresholds are re-measured.
 */
export const MEMORY_QUERY_TASK_TYPE: EmbeddingTaskType =
  EmbeddingTaskType.RETRIEVAL_DOCUMENT;

/**
 * Per-call options the save and search paths may pass through to the port
 * (ALY-37.6/37.7 consume them). The vector-space intent is NOT a caller
 * option: it is derived from the task type the method represents (D-04).
 */
export type EmbeddingCallOptions = Pick<
  EmbeddingOptions,
  "signal" | "timeoutMs" | "context"
> & {
  /** Vector space (ALY-38). Omitted = "v1": the port then receives no version key. */
  version?: EmbeddingVersion;
};

export interface DualEmbedOptions extends Omit<EmbeddingCallOptions, "version"> {
  /** true: a v2 failure/unavailable throws like v1 (ALY-38.5 wires it after the flip). Default false. */
  v2Required?: boolean;
}

/** Closed class name of a v2 failure: never a message, text or id. */
export type EmbeddingFailureClass = string;

export interface DualEmbeddingResult {
  v1: EmbeddingResult;
  v2: EmbeddingResult | null;
}

/** Internal marker: the pre-flip v2 sub-bound elapsed. Never leaves the service. */
class V2PreflipTimeout extends Error {
  constructor() {
    super("v2 pre-flip sub-bound elapsed");
    this.name = "V2PreflipTimeout";
  }
}

function failureClass(error: unknown): EmbeddingFailureClass {
  if (error instanceof EmbeddingVersionUnavailableError) return "VersionUnavailable";
  if (error instanceof EmbeddingError) return `EmbeddingError:${error.kind}`;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" && /^[A-Za-z0-9_]{1,60}$/.test(name) ? name : "Error";
}

/** The closed EmbeddingErrorReason of a failure, when it carries one. */
function failureReason(error: unknown): string | undefined {
  return error instanceof EmbeddingError ? error.opts.reason : undefined;
}

const INTENT_BY_TASK_TYPE: Record<EmbeddingTaskType, EmbeddingIntent> = {
  [EmbeddingTaskType.RETRIEVAL_QUERY]: "search_query",
  [EmbeddingTaskType.RETRIEVAL_DOCUMENT]: "document",
  [EmbeddingTaskType.SEMANTIC_SIMILARITY]: "semantic_similarity",
  [EmbeddingTaskType.CLASSIFICATION]: "classification",
  [EmbeddingTaskType.CLUSTERING]: "clustering",
};

let missingKeyWarned = false;

/**
 * What may be described/propagated of a failure: for an EmbeddingError only
 * its closed `kind` and integer `httpStatus` (never message, cause or stack);
 * anything else is described by describeErrorSafely as before (AC-32).
 */
function safeSource(error: unknown): unknown {
  if (error instanceof EmbeddingError) {
    return { name: "EmbeddingError", status: error.httpStatus, code: error.kind };
  }
  return error;
}

/** Log description: closed kind and integer status for EmbeddingError. */
function describeFailure(error: unknown): string {
  if (error instanceof EmbeddingError) {
    return `EmbeddingError kind=${error.kind}${
      error.httpStatus !== undefined ? ` status=${error.httpStatus}` : ""
    }`;
  }
  return describeErrorSafely(error);
}

/** True when the daily AI budget refused the call (ALY-377): waiting a few minutes does not help, the next day does. */
export function isAiBudgetRefusal(error: unknown): boolean {
  return (
    error instanceof TenantEmbeddingCapHttpException ||
    (error instanceof GeminiRateLimitError && (error as { reason?: unknown }).reason === "tenant_daily_cap")
  );
}

/**
 * Facade over the EmbeddingPort: keeps the LRU cache, the per-user rate limit
 * and the batch pacing; the provider call itself lives behind the port (the
 * adapter also arms the limiter cooldown and counts the request).
 */
@Injectable()
export class EmbeddingsService {
  private readonly logger = new Logger(EmbeddingsService.name);
  // Read from the single named constant; an instance field so a unit test can
  // prove that switching the type changes only what embedQuery sends.
  private readonly queryTaskType: EmbeddingTaskType = MEMORY_QUERY_TASK_TYPE;

  // In-memory LRU cache for embeddings (avoids redundant provider calls)
  private readonly embeddingCache = new Map<string, CachedEmbedding>();
  private readonly CACHE_MAX_SIZE = 500;
  private readonly CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

  // Per-user rate limiting for embedding operations (sliding window)
  private readonly rateLimitMap = new Map<string, RateLimitEntry>();
  private readonly RATE_LIMIT_MAX_REQUESTS = 60; // max requests per window
  private readonly RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute window
  constructor(
    private readonly repository: EmbeddingsRepository,
    @Inject(EMBEDDING_PORT) private readonly embeddingPort: EmbeddingPort,
    // Absent in specs that build the facade directly: gateway defaults apply.
    @Optional() @Inject(LLM_CONFIG) llmConfig?: LlmConfig,
  ) {
    this.activeVersionValue = resolveEmbeddingVersion(
      llmConfig?.embeddingActiveVersion,
    );
    const full =
      llmConfig?.limits?.embeddingBoundMs ?? DEFAULT_GATEWAY_LIMITS.embeddingBoundMs;
    const sub =
      llmConfig?.limits?.embeddingV2PreflipBoundMs ??
      DEFAULT_GATEWAY_LIMITS.embeddingV2PreflipBoundMs;
    this.fullBoundMs = full;
    this.v2PreflipBoundMs = Math.min(sub, full);
  }

  private readonly fullBoundMs: number;
  private readonly v2PreflipBoundMs: number;
  private readonly activeVersionValue: EmbeddingVersion;

  /**
   * The embedding version search reads and a save must write (ALY-38.5,
   * AC-08/AC-10). From EMBEDDING_ACTIVE_VERSION via the LLM config, "v1" when
   * absent. Callers use this single accessor (never the env) for thresholds,
   * the v2Required flag of a save and explicit query versions.
   */
  get activeVersion(): EmbeddingVersion {
    return this.activeVersionValue;
  }

  /**
   * Query-side options: the active version applies unless the caller names
   * one. With v1 active nothing is added (the port call is byte-identical).
   */
  private withQueryVersion(opts?: EmbeddingCallOptions): EmbeddingCallOptions | undefined {
    if (opts?.version !== undefined || this.activeVersionValue !== "v2") return opts;
    return { ...opts, version: "v2" };
  }

  async generateEmbedding(
    text: string,
    taskType: EmbeddingTaskType = EmbeddingTaskType.RETRIEVAL_DOCUMENT,
    opts?: EmbeddingCallOptions,
  ): Promise<EmbeddingResult> {
    return this.embedCached(text, taskType, "document", opts);
  }

  private v2WriteFailures = 0;

  /** Number of real v2 failures swallowed by embedDocumentDual since start. */
  getV2WriteFailureCount(): number {
    return this.v2WriteFailures;
  }

  /**
   * Counts one v2 write failure and logs `embedding.v2.write_failed` with the
   * closed class and, when the failure carries one, the closed reason enum
   * (never text, ids, labels or vectors). Public so callers
   * that discard an unusable v2 result count it the same way.
   */
  recordV2WriteFailure(failureClassName: string, reason?: string): void {
    this.v2WriteFailures += 1;
    const cls = /^[A-Za-z0-9_:]{1,60}$/.test(failureClassName)
      ? failureClassName
      : "Error";
    // The closed EmbeddingErrorReason enum only (snake_case token), so a
    // guard violation is diagnosable; anything else is dropped, never echoed.
    const why =
      typeof reason === "string" && /^[a-z0-9_]{1,40}$/.test(reason)
        ? ` reason=${reason}`
        : "";
    this.logger.warn(`embedding.v2.write_failed class=${cls}${why}`);
  }

  /**
   * Dual document embedding (ALY-38, AC-14). The v1 and v2 provider calls start
   * together and run in PARALLEL inside the single bound (the budget is the
   * larger of the two, never the sum). v1 gets the caller options untouched;
   * v2 gets a derived signal that aborts with the caller's signal, on a v1
   * failure, and at its own bound.
   *
   * - v1 failure: thrown IMMEDIATELY with the usual mapping; the v2 leg is
   *   aborted and its outcome neither waited for nor counted.
   * - Before the flip (`v2Required` false, D-62): the v2 leg is bounded by
   *   min(caller timeout, EMBEDDING_V2_PREFLIP_BOUND_MS); past it the v2 result
   *   is dropped as class `Timeout`, counted, and the row keeps NULL v2 for
   *   the backfill. Any other v2 failure is counted too; "version not
   *   configured" is silent.
   * - After the flip (`v2Required` true) the v2 leg keeps the caller's full
   *   bound, and a v2 failure throws like v1 (AC-09).
   */
  async embedDocumentDual(
    text: string,
    opts: DualEmbedOptions = {},
  ): Promise<DualEmbeddingResult> {
    const { v2Required = false, ...callOpts } = opts;
    const taskType = EmbeddingTaskType.RETRIEVAL_DOCUMENT;

    const v2Abort = new AbortController();
    const callerSignal = callOpts.signal;
    const onCallerAbort = () => v2Abort.abort();
    if (callerSignal?.aborted) v2Abort.abort();
    else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    const subBoundMs = Math.min(
      callOpts.timeoutMs ?? this.fullBoundMs,
      this.v2PreflipBoundMs,
    );
    const v2Opts: EmbeddingCallOptions = {
      ...callOpts,
      signal: v2Abort.signal,
      version: "v2",
    };
    if (!v2Required) v2Opts.timeoutMs = subBoundMs;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const v2Call = this.embedCachedRaw(text, taskType, "document", v2Opts);
    const v2Leg: Promise<EmbeddingResult> = v2Required
      ? v2Call
      : new Promise<EmbeddingResult>((resolve, reject) => {
          timer = setTimeout(() => {
            v2Abort.abort();
            reject(new V2PreflipTimeout());
          }, subBoundMs);
          // Settling first frees the timer at once (it must not linger until v1 ends).
          v2Call.then(
            (value) => {
              clearTimeout(timer);
              resolve(value);
            },
            (reason: unknown) => {
              clearTimeout(timer);
              reject(reason);
            },
          );
        });
    // Settled eagerly so an early v2 rejection is never unhandled while v1 runs.
    const v2Settled = v2Leg.then(
      (value) => ({ ok: true as const, value }),
      (reason: unknown) => ({ ok: false as const, reason }),
    );

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    };

    // The v1 leg carries NO version key: its port call is byte-identical to
    // the pre-dual one.
    let v1: EmbeddingResult;
    try {
      v1 = await this.embedCached(text, taskType, "document", callOpts);
    } catch (error) {
      v2Abort.abort();
      cleanup();
      throw error;
    }

    const r2 = await v2Settled;
    cleanup();
    if (r2.ok) return { v1, v2: r2.value };

    const reason = r2.reason;
    const unavailable = reason instanceof EmbeddingVersionUnavailableError;
    if (v2Required) {
      // Required: not configured is an alarm too. Count and log (class only)
      // before rethrowing, like the best-effort branch does for real failures.
      this.recordV2WriteFailure(failureClass(reason), failureReason(reason));
      if (unavailable) throw reason;
      this.warnIfNotConfigured(reason);
      throw this.toServiceError("Embedding generation", reason);
    }
    const timedOut =
      reason instanceof V2PreflipTimeout ||
      (reason instanceof EmbeddingError && reason.kind === "Timeout");
    const cls = timedOut ? "Timeout" : failureClass(reason);
    if (!unavailable) this.recordV2WriteFailure(cls, failureReason(reason));
    return { v1, v2: null };
  }

  /**
   * One cached single-text embedding. `method` picks the port entry point:
   * "query" is the memory-search seam (embedQuery), everything else goes
   * through embedDocument with the intent of the requested task type.
   */
  private async embedCached(
    text: string,
    taskType: EmbeddingTaskType,
    method: "document" | "query",
    opts?: EmbeddingCallOptions,
  ): Promise<EmbeddingResult> {
    try {
      return await this.embedCachedRaw(text, taskType, method, opts);
    } catch (error) {
      // "Version not configured" is not a provider failure: no alarm, no
      // mapping; the caller (dual helper / backfill) decides.
      if (error instanceof EmbeddingVersionUnavailableError) throw error;
      // AC-32: the upstream message/body can quote the embedded memory text.
      // Log and propagate only the class/kind/status; our own limiter error is safe.
      this.warnIfNotConfigured(error);
      this.logger.error(
        `Failed to generate embedding: ${describeFailure(error)}`,
      );
      throw this.toServiceError("Embedding generation", error);
    }
  }

  /** Cache + port call; throws the raw error (no logging, no mapping). */
  private async embedCachedRaw(
    text: string,
    taskType: EmbeddingTaskType,
    method: "document" | "query",
    opts?: EmbeddingCallOptions,
  ): Promise<EmbeddingResult> {
    const cacheKey = this.buildCacheKey(text, taskType, opts?.version ?? "v1");
    const cached = this.getCachedEmbedding(cacheKey);
    if (cached) {
      return cached;
    }

    const portOpts: EmbeddingOptions = {
      ...opts,
      intent: INTENT_BY_TASK_TYPE[taskType],
    };

    const result =
      method === "query"
        ? await this.embeddingPort.embedQuery(text, portOpts)
        : await this.embeddingPort.embedDocument(text, portOpts);

    // The label is the one the port returned for this vector (D-04).
    const embeddingResult: EmbeddingResult = {
      embedding: result.vector,
      model: result.model,
      dimensions: result.dimensions,
    };
    this.setCachedEmbedding(cacheKey, embeddingResult);
    return embeddingResult;
  }

  /**
   * Rate limit stays recognisable as GeminiRateLimitError for callers that
   * check it (api-catalog); everything else becomes a safe, fixed-message
   * error. The adapter already armed the limiter cooldown.
   */
  private toServiceError(operation: string, error: unknown): Error {
    if (error instanceof GeminiRateLimitError) return error;
    // ALY-223.5 (AC-05): the enforced tenant cap 429 reaches the client as is.
    if (error instanceof TenantEmbeddingCapHttpException) return error;
    // Our own overload (limiter queue / tenant quota, no provider status) is a
    // 429 with Retry-After (AC-10), distinct from a provider failure (AC-15).
    if (
      error instanceof EmbeddingError &&
      error.kind === "RateLimited" &&
      error.httpStatus === undefined &&
      (error.opts.reason === "queue_full" || error.opts.reason === "tenant_quota")
    ) {
      return new RateLimitedHttpException(error.retryAfterMs);
    }
    if (error instanceof EmbeddingError && error.kind === "RateLimited") {
      const limited = new GeminiRateLimitError("embedding", error.retryAfterMs);
      // The api-catalog batch loop waits 60/120/180 s on `err.status === 429`
      // (SafeUpstreamError carried it at base). A local limiter rejection has
      // no HTTP status and stays status-less, as before.
      if (error.httpStatus !== undefined) {
        Object.assign(limited, { status: error.httpStatus });
      }
      if (error.opts.reason === "tenant_daily_cap") {
        Object.assign(limited, { reason: error.opts.reason });
      }
      return limited;
    }
    // SafeUpstreamError copies a numeric `status` from its source.
    return new SafeUpstreamError(operation, safeSource(error));
  }

  /** One warning per process, naming only the variable (never a value). */
  private warnIfNotConfigured(error: unknown): void {
    if (
      !missingKeyWarned &&
      error instanceof EmbeddingError &&
      error.kind === "NotConfigured"
    ) {
      missingKeyWarned = true;
      this.logger.warn(
        "GOOGLE_AI_API_KEY not configured. Embeddings will not work.",
      );
    }
  }

  async batchGenerateEmbeddings(
    texts: string[],
    taskType: EmbeddingTaskType = EmbeddingTaskType.RETRIEVAL_DOCUMENT,
    opts?: EmbeddingCallOptions,
  ): Promise<EmbeddingResult[]> {
    if (texts.length === 0) {
      return [];
    }

    const results: EmbeddingResult[] = [];

    // Paced to stay below the request limit of the provider (each text of a batch counts as one request).
    const batchSize = 50;
    const delayBetweenBatches = 35000;

    this.logger.log(
      `Generating embeddings for ${texts.length} texts in batches (batch size: ${batchSize})`,
    );

    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const batchNumber = Math.floor(i / batchSize) + 1;
      const totalBatches = Math.ceil(texts.length / batchSize);

      this.logger.debug(
        `Processing batch ${batchNumber}/${totalBatches} (${batch.length} texts in single API call)`,
      );

      try {
        const batchResults = await this.embeddingPort.embedDocuments(batch, {
          ...opts,
          intent: INTENT_BY_TASK_TYPE[taskType],
        });
        results.push(
          ...batchResults.map((r) => ({
            embedding: r.vector,
            model: r.model,
            dimensions: r.dimensions,
          })),
        );
      } catch (error) {
        this.warnIfNotConfigured(error);
        this.logger.error(
          `Failed to generate batch ${batchNumber}/${totalBatches}: ${describeFailure(error)}`,
        );
        throw this.toServiceError("Batch embedding generation", error);
      }

      // Small delay between batches for safety (each batch is 1 API call)
      if (i + batchSize < texts.length) {
        await this.delay(delayBetweenBatches);
      }
    }

    this.logger.log(`Successfully generated ${results.length} embeddings`);
    return results;
  }

  /**
   * Pre-flip v2 leg of a document BATCH (ALY-38.10, D-62). Same contract as the
   * single-text embedDocumentDual v2 leg: bounded by min(caller timeout, full
   * bound, EMBEDDING_V2_PREFLIP_BOUND_MS) with a service-level timer and an
   * AbortController (also aborted by the caller's signal); every timer and
   * listener is cleared on every path. It NEVER rejects and never throws: any
   * failure, "not configured" or timeout yields `null`. "Not configured" is
   * silent; a timeout is counted once as `Timeout`; any other failure once as
   * its closed class. Texts go out in chunks of 50 (one port call each).
   */
  async batchGenerateEmbeddingsV2Preflip(
    texts: string[],
    taskType: EmbeddingTaskType = EmbeddingTaskType.RETRIEVAL_DOCUMENT,
    opts?: Omit<EmbeddingCallOptions, "version">,
  ): Promise<EmbeddingResult[] | null> {
    if (texts.length === 0) return [];

    const subBoundMs = Math.min(
      opts?.timeoutMs ?? this.fullBoundMs,
      this.v2PreflipBoundMs,
    );
    const abort = new AbortController();
    const callerSignal = opts?.signal;
    const onCallerAbort = () => abort.abort();
    if (callerSignal?.aborted) abort.abort();
    else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async (): Promise<EmbeddingResult[]> => {
      const results: EmbeddingResult[] = [];
      const chunk = 50;
      for (let i = 0; i < texts.length; i += chunk) {
        const rows = await this.embeddingPort.embedDocuments(
          texts.slice(i, i + chunk),
          {
            ...opts,
            signal: abort.signal,
            timeoutMs: subBoundMs,
            version: "v2",
            intent: INTENT_BY_TASK_TYPE[taskType],
          },
        );
        results.push(
          ...rows.map((r) => ({
            embedding: r.vector,
            model: r.model,
            dimensions: r.dimensions,
          })),
        );
      }
      return results;
    })();
    // Settled eagerly: a late rejection after the timeout is never unhandled.
    const settled = work.then(
      (value) => ({ ok: true as const, value }),
      (reason: unknown) => ({ ok: false as const, reason }),
    );
    const timeout = new Promise<{ ok: false; reason: V2PreflipTimeout }>(
      (resolve) => {
        timer = setTimeout(() => {
          abort.abort();
          resolve({ ok: false, reason: new V2PreflipTimeout() });
        }, subBoundMs);
      },
    );

    try {
      const r = await Promise.race([settled, timeout]);
      if (r.ok) return r.value;
      const reason = r.reason;
      if (reason instanceof EmbeddingVersionUnavailableError) return null;
      const timedOut =
        reason instanceof V2PreflipTimeout ||
        (reason instanceof EmbeddingError && reason.kind === "Timeout");
      this.recordV2WriteFailure(
        timedOut ? "Timeout" : failureClass(reason),
        failureReason(reason),
      );
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  /**
   * AC-24 / D-27: the ONE seam for embedding a memory-search query. Callers
   * that search memories use this method. It goes through EmbeddingPort
   * .embedQuery with the single constant MEMORY_QUERY_TASK_TYPE (document
   * space today, D-04). Save-time dedupe and document embedding stay on
   * generateDocumentEmbedding (document-to-document).
   */
  async embedQuery(
    text: string,
    opts?: EmbeddingCallOptions,
  ): Promise<number[]> {
    const queryOpts = this.withQueryVersion(opts);
    // v1 stays in the document space (D-27). v2 has no document-space query:
    // its adapter prefixes the retrieval instruction for intent search_query
    // and refuses embedQuery with any other intent.
    const taskType =
      queryOpts?.version === "v2"
        ? EmbeddingTaskType.RETRIEVAL_QUERY
        : this.queryTaskType;
    const result = await this.embedCached(text, taskType, "query", queryOpts);
    return result.embedding;
  }

  /**
   * Query vector for a vector search. Embedded with the ACTIVE version unless
   * the caller names one, so it always matches the column the repository
   * reads (AC-10, D-04). generateEmbedding/generateDocumentEmbedding are the
   * WRITE seams and keep v1 unless asked.
   */
  async generateQueryEmbedding(
    query: string,
    opts?: EmbeddingCallOptions,
  ): Promise<number[]> {
    const result = await this.generateEmbedding(
      query,
      EmbeddingTaskType.RETRIEVAL_QUERY,
      this.withQueryVersion(opts),
    );
    return result.embedding;
  }

  async generateDocumentEmbedding(
    content: string,
    opts?: EmbeddingCallOptions,
  ): Promise<number[]> {
    const result = await this.generateEmbedding(
      content,
      EmbeddingTaskType.RETRIEVAL_DOCUMENT,
      opts,
    );
    return result.embedding;
  }

  formatEmbeddingForPg(embedding: number[]): string {
    return `[${embedding.join(",")}]`;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Build a cache key from version + task type + content hash. The version
   * selects the vector space (and therefore the model label), so a v1 and a
   * v2 vector of the same text never collide. Uses SHA-256 to avoid storing
   * large text as keys.
   */
  private buildCacheKey(
    text: string,
    taskType: EmbeddingTaskType,
    version: EmbeddingVersion = "v1",
  ): string {
    const hash = createHash("sha256").update(text).digest("hex");
    return `${version}:${taskType}:${hash}`;
  }

  /**
   * Get a cached embedding if it exists and hasn't expired.
   */
  private getCachedEmbedding(key: string): EmbeddingResult | null {
    const entry = this.embeddingCache.get(key);
    if (!entry) return null;

    // Check TTL
    if (Date.now() - entry.timestamp > this.CACHE_TTL_MS) {
      this.embeddingCache.delete(key);
      return null;
    }

    // Move to end for LRU ordering (Map preserves insertion order)
    this.embeddingCache.delete(key);
    this.embeddingCache.set(key, entry);

    return entry.result;
  }

  /**
   * Store an embedding in the cache, evicting oldest entries if at capacity.
   */
  private setCachedEmbedding(key: string, result: EmbeddingResult): void {
    // Evict oldest entries if cache is full
    while (this.embeddingCache.size >= this.CACHE_MAX_SIZE) {
      const oldestKey = this.embeddingCache.keys().next().value;
      if (oldestKey) this.embeddingCache.delete(oldestKey);
    }

    this.embeddingCache.set(key, {
      result,
      timestamp: Date.now(),
      key,
    });
  }

  /**
   * Check if a user has exceeded the embedding rate limit.
   * Throws an error if the user has made too many requests in the current window.
   */
  checkRateLimit(userId: string): void {
    const now = Date.now();
    const entry = this.rateLimitMap.get(userId);

    if (!entry) {
      this.rateLimitMap.set(userId, { timestamps: [now] });
      return;
    }

    // Remove timestamps outside the window
    entry.timestamps = entry.timestamps.filter(
      (ts) => now - ts < this.RATE_LIMIT_WINDOW_MS,
    );

    if (entry.timestamps.length >= this.RATE_LIMIT_MAX_REQUESTS) {
      this.logger.warn(
        `Rate limit exceeded for user ${userId}: ${entry.timestamps.length} requests in ${this.RATE_LIMIT_WINDOW_MS / 1000}s window`,
      );
      throw new Error(
        `Embedding rate limit exceeded. Maximum ${this.RATE_LIMIT_MAX_REQUESTS} requests per minute.`,
      );
    }

    entry.timestamps.push(now);
  }

  async searchSimilar(
    userId: string,
    tenantId: string,
    options: SearchSimilarOptions,
    authorizedTeamIds: readonly string[] = [],
  ): Promise<SimilarityResult[]> {
    const { query, limit = 5, tables = ["memories"] } = options;
    // Map string tables to SearchableTable enum. An unknown table throws before
    // any rate-limit or embedding cost; it never falls back to memories (ALY-62 AC-07).
    const allowed = Object.values(SearchableTable) as string[];
    const searchableTables = tables.map((t) => {
      if (!allowed.includes(t)) {
        // The caller's value is never echoed (it is untrusted input); only the allowed list is.
        throw new BadRequestException(
          `Unknown embeddings search table. Allowed tables: ${allowed.join(", ")}`,
        );
      }
      return t as SearchableTable;
    });
    // Caller threshold wins; the default is the active version's (AC-07).
    const threshold =
      options.threshold ??
      defaultThresholdForTables(this.activeVersionValue, tables);

    // Check per-user rate limit
    this.checkRateLimit(userId);

    // Generate embedding for the query
    const queryEmbedding = await this.generateQueryEmbedding(query);
    const embeddingVector = this.formatEmbeddingForPg(queryEmbedding);

    // The user and the tenant are separate values (ALY-223.2, AC-04); the
    // repository filters on both and on the caller's authorized teams.
    return this.repository.searchSimilar(
      userId,
      tenantId,
      embeddingVector,
      searchableTables,
      limit,
      threshold,
      // The query above was embedded with this same version (AC-10, D-04).
      this.activeVersionValue,
      authorizedTeamIds,
    );
  }
}
