import { APIConnectionTimeoutError, APIUserAbortError, OpenAI } from "openai";
import type { EmbeddingCreateParams } from "openai/resources/embeddings";
import { OPENROUTER_BASE_URL, normalizeProvider } from "../llm.config.js";
import {
  EmbeddingError,
  type EmbeddingErrorReason,
  type EmbeddingIntent,
  type EmbeddingOptions,
  type EmbeddingPort,
  type EmbeddingResult,
} from "../ports/embedding.port.js";
import {
  BATCH_SIZE,
  DEFAULT_TIMEOUT_MS,
  ResponseTooLargeError,
  boundedFetch,
  isRecord,
  retryAfterMs,
} from "./openrouter-embedding.adapter.js";

/**
 * v2 embedding adapter (ALY-38.7; AC-12, BR-03, D-04, D-09): Qwen3-Embedding-8B
 * at 768 dimensions through OpenRouter. It is deliberately NOT a mode of
 * OpenRouterEmbeddingAdapter: that one is Gemini-shaped and coupled to the
 * ALY-37 attestation (canary, task-type field). This one has no task type and
 * no attestation.
 *
 * The model and dimensions are code constants, never environment. The query
 * instruction lives here and only here: embedQuery prefixes, embedDocument(s)
 * never do. There is no fallback to any other model (D-04).
 */
export const EMBEDDING_V2_MODEL = "qwen/qwen3-embedding-8b";
export const EMBEDDING_V2_DIMENSIONS = 768;
/** What gets stored in embedding_model (VarChar(50)); distinguishable from v1 labels. */
export const EMBEDDING_V2_MODEL_LABEL = "openrouter:qwen/qwen3-embedding-8b@768";

/** Same text the retrieval benchmark used. */
export const QWEN_QUERY_INSTRUCTION =
  "Instruct: Given a question about a project setting, retrieve the memory that states it\nQuery: ";

/**
 * Served-model allowlist (never a skip). Compared trimmed and lowercased on
 * both sides: PROD echoes the capitalised "Qwen/Qwen3-Embedding-8B" for the
 * request id "qwen/qwen3-embedding-8b". Any other id still fails closed; if a
 * dated or suffixed id is observed, add it here deliberately (lowercase).
 */
export const EMBEDDING_V2_SERVED_MODELS: readonly string[] = [EMBEDDING_V2_MODEL];

const SERVED_MODELS_NORMALIZED: readonly string[] = EMBEDDING_V2_SERVED_MODELS.map(
  (m) => m.trim().toLowerCase(),
);

export interface OpenRouterQwenEmbeddingConfig {
  apiKey: string;
  /** provider.only: pinned slugs, sent on EVERY request. */
  providerOnly: string[];
}

function norm(v: readonly number[]): number {
  let s = 0;
  for (const x of v) s += x * x;
  return Math.sqrt(s);
}

export class OpenRouterQwenEmbeddingAdapter implements EmbeddingPort {
  private readonly client: OpenAI;
  private readonly providerOnly: string[];
  private readonly pinned: string[];

  constructor(config: OpenRouterQwenEmbeddingConfig, deps: { fetch?: typeof fetch } = {}) {
    if (!config.apiKey) throw new EmbeddingError("NotConfigured", { reason: "missing_api_key" });
    if (config.providerOnly.length === 0) {
      throw new EmbeddingError("NotConfigured", { reason: "invalid_config" });
    }
    this.providerOnly = [...config.providerOnly];
    this.pinned = config.providerOnly.map(normalizeProvider);
    // Explicit options only: OPENAI_* env is never consulted, no SDK retry,
    // redirects are errors, bounded body.
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: OPENROUTER_BASE_URL,
      organization: null,
      project: null,
      webhookSecret: null,
      maxRetries: 0,
      logLevel: "off",
      defaultHeaders: {},
      fetchOptions: { redirect: "error" },
      fetch: boundedFetch(deps.fetch ?? globalThis.fetch),
    });
  }

  embedDocument(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.single(text, o?.intent ?? "document", o);
  }

  // A query is always the search_query space; a document intent is a contradiction.
  embedQuery(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    if (o?.intent !== undefined && o.intent !== "search_query") {
      return Promise.reject(new EmbeddingError("NotConfigured", { reason: "unsupported_intent" }));
    }
    return this.single(text, "search_query", o);
  }

  async embedDocuments(texts: string[], o?: EmbeddingOptions): Promise<EmbeddingResult[]> {
    const prefix = this.prefixFor(o?.intent ?? "document");
    if (texts.length === 0) return [];
    const budget = o?.timeoutMs !== undefined && o.timeoutMs > 0 ? o.timeoutMs : undefined;
    const deadline = budget !== undefined ? Date.now() + budget : undefined;
    const out: EmbeddingResult[] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
      if (remaining !== undefined && remaining <= 0) throw new EmbeddingError("Timeout");
      if (o?.signal?.aborted) throw new EmbeddingError("Aborted");
      out.push(
        ...(await this.run(
          texts.slice(i, i + BATCH_SIZE).map((t) => prefix + t),
          { signal: o?.signal, timeoutMs: remaining },
        )),
      );
    }
    return out;
  }

  private async single(
    text: string,
    intent: EmbeddingIntent,
    o?: EmbeddingOptions,
  ): Promise<EmbeddingResult> {
    const [r] = await this.run([this.prefixFor(intent) + text], {
      signal: o?.signal,
      timeoutMs: o?.timeoutMs,
    });
    return r;
  }

  /** Prefix iff the effective intent is search_query; other intents are refused. */
  private prefixFor(intent: EmbeddingIntent): string {
    if (intent === "document") return "";
    if (intent === "search_query") return QWEN_QUERY_INSTRUCTION;
    throw new EmbeddingError("NotConfigured", { reason: "unsupported_intent" });
  }

  private async run(
    inputs: string[],
    o: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<EmbeddingResult[]> {
    if (o.signal?.aborted) throw new EmbeddingError("Aborted");
    const timeoutMs = o.timeoutMs !== undefined && o.timeoutMs > 0 ? o.timeoutMs : DEFAULT_TIMEOUT_MS;
    const body = {
      model: EMBEDDING_V2_MODEL,
      input: inputs.length === 1 ? inputs[0] : inputs,
      dimensions: EMBEDDING_V2_DIMENSIONS,
      encoding_format: "float",
      provider: {
        only: [...this.providerOnly],
        allow_fallbacks: false,
        data_collection: "deny",
        zdr: true,
        require_parameters: true,
      },
    };

    const controller = new AbortController();
    let cause: "abort" | "timeout" | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_, reject) => {
      onAbort = () => {
        cause = "abort";
        controller.abort();
        reject(new EmbeddingError("Aborted"));
      };
      o.signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        cause = "timeout";
        controller.abort();
        reject(new EmbeddingError("Timeout"));
      }, timeoutMs);
    });
    guard.catch(() => undefined);

    const work = (async (): Promise<EmbeddingResult[]> => {
      const response: unknown = await this.client.embeddings.create(
        body as unknown as EmbeddingCreateParams,
        { signal: controller.signal, timeout: timeoutMs, maxRetries: 0 },
      );
      if (cause !== null) throw new Error("discarded");
      return this.validate(response, inputs.length);
    })();
    work.catch(() => undefined);

    try {
      return await Promise.race([work, guard]);
    } catch (error) {
      if (cause === "abort") throw new EmbeddingError("Aborted");
      if (cause === "timeout") throw new EmbeddingError("Timeout");
      throw this.normalize(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) o.signal?.removeEventListener("abort", onAbort);
    }
  }

  private bad(reason: EmbeddingErrorReason): EmbeddingError {
    return new EmbeddingError("InvalidVector", { reason });
  }

  /** All-or-nothing per request: any violation returns nothing. */
  private validate(response: unknown, count: number): EmbeddingResult[] {
    if (!isRecord(response)) throw new EmbeddingError("Unavailable", { reason: "invalid_response" });
    // HTTP 200 carrying an error body: a provider failure, never a vector.
    if (isRecord(response.error) && !Array.isArray(response.data)) {
      const code = Number(response.error.code);
      const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined;
      if (status === 429) throw new EmbeddingError("RateLimited", { httpStatus: 429 });
      throw new EmbeddingError("Unavailable", { httpStatus: status });
    }
    const data = Array.isArray(response.data) ? (response.data as unknown[]) : [];
    if (data.length !== count) throw this.bad("invalid_response");
    // Fail closed: a response that does not name an allowed model is refused.
    if (
      typeof response.model !== "string" ||
      !SERVED_MODELS_NORMALIZED.includes(response.model.trim().toLowerCase())
    ) {
      throw this.bad("served_model_mismatch");
    }
    // The provider field is optional (it is not always echoed): when present it
    // must be one of the pinned providers, compared slug-style like v1.
    if (response.provider !== undefined && response.provider !== null) {
      if (
        typeof response.provider !== "string" ||
        !this.pinned.includes(normalizeProvider(response.provider))
      ) {
        throw this.bad("provider_mismatch");
      }
    }
    const ordered: unknown[] = new Array<unknown>(count);
    for (const d of data) {
      const index = isRecord(d) ? d.index : undefined;
      if (
        typeof index !== "number" ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= count ||
        ordered[index] !== undefined
      ) {
        throw this.bad("invalid_response");
      }
      ordered[index] = (d as Record<string, unknown>).embedding;
    }
    return ordered.map((v) => {
      if (!Array.isArray(v) || v.length !== EMBEDDING_V2_DIMENSIONS) {
        throw this.bad("dimension_mismatch");
      }
      if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) {
        throw this.bad("non_finite");
      }
      const vector = v as number[];
      const n = norm(vector);
      if (!Number.isFinite(n) || n === 0) throw this.bad("norm_out_of_tolerance");
      return { vector, model: EMBEDDING_V2_MODEL_LABEL, dimensions: EMBEDDING_V2_DIMENSIONS };
    });
  }

  /** Class and status only: SDK messages quote the response body or the input. */
  private normalize(error: unknown): EmbeddingError {
    if (error instanceof EmbeddingError) return error;
    if (error instanceof APIConnectionTimeoutError) return new EmbeddingError("Timeout");
    if (
      error instanceof ResponseTooLargeError ||
      (error as { cause?: unknown } | null)?.cause instanceof ResponseTooLargeError
    ) {
      return new EmbeddingError("Unavailable", { reason: "response_too_large" });
    }
    if (error instanceof APIUserAbortError) return new EmbeddingError("Aborted");
    if ((error as { name?: unknown } | null)?.name === "AbortError") {
      return new EmbeddingError("Aborted");
    }
    const e = error as { status?: unknown; headers?: unknown } | null;
    const status = typeof e?.status === "number" && Number.isInteger(e.status) ? e.status : undefined;
    if (status === 429) {
      return new EmbeddingError("RateLimited", {
        httpStatus: 429,
        retryAfterMs: retryAfterMs(e?.headers),
      });
    }
    return new EmbeddingError("Unavailable", { httpStatus: status });
  }
}
