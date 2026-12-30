import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { GoogleGenerativeAI, TaskType } from "@google/generative-ai";
import {
  GeminiRateLimiterService,
  GeminiRateLimitError,
} from "../../gemini-rate-limiter/gemini-rate-limiter.service.js";
import {
  EmbeddingError,
  type EmbeddingIntent,
  type EmbeddingOptions,
  type EmbeddingPort,
  type EmbeddingResult,
} from "../ports/embedding.port.js";

// Updated to gemini-embedding-001 (text-embedding-004 was deprecated).
// Same value as EMBEDDING_MODEL in embeddings.repository.ts (kept there by AC-20;
// importing it here would invert the layering). A unit test fails on drift.
const MODEL = "gemini-embedding-001";
// The model returns 3072 dims; the first 768 are kept (Matryoshka) for the DB
// schema. NOT renormalised: that is today's stored vector space.
const DIMENSIONS = 768;

/**
 * ALY-37 D-04: memory search embeds its query with the DOCUMENT task type
 * today (MEMORY_QUERY_TASK_TYPE). Changing either constant is a vector-space
 * change that needs a re-measured benchmark, not a refactor.
 */
export const GEMINI_DOCUMENT_TASK_TYPE = TaskType.RETRIEVAL_DOCUMENT;
export const GEMINI_QUERY_TASK_TYPE = TaskType.RETRIEVAL_DOCUMENT;

/** Provider limit of requests per batchEmbedContents call. */
const BATCH_SIZE = 50;

function taskTypeFor(intent: EmbeddingIntent | undefined, fallback: TaskType): TaskType {
  switch (intent) {
    case "document":
      return TaskType.RETRIEVAL_DOCUMENT;
    case "search_query":
      return TaskType.RETRIEVAL_QUERY;
    case "semantic_similarity":
      return TaskType.SEMANTIC_SIMILARITY;
    case "classification":
      return TaskType.CLASSIFICATION;
    case "clustering":
      return TaskType.CLUSTERING;
    default:
      return fallback;
  }
}

function toVector(values: unknown): number[] {
  if (
    !Array.isArray(values) ||
    values.length < DIMENSIONS ||
    !values.slice(0, DIMENSIONS).every((v) => typeof v === "number" && Number.isFinite(v))
  ) {
    throw new EmbeddingError("InvalidVector");
  }
  return values.slice(0, DIMENSIONS);
}

function statusOf(error: unknown): number | undefined {
  const e = error as { status?: unknown; statusCode?: unknown } | null;
  const s = typeof e?.status === "number" ? e.status : e?.statusCode;
  return typeof s === "number" && Number.isInteger(s) ? s : undefined;
}

/**
 * Direct Gemini embedding adapter (ALY-37.2, AC-04/AC-05). One call, one
 * vector. Batching, caching and per-user limits stay in EmbeddingsService.
 * `options.version` is accepted and changes nothing yet (D-40).
 */
@Injectable()
export class GeminiEmbeddingAdapter implements EmbeddingPort {
  private client: GoogleGenerativeAI | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly rateLimiter: GeminiRateLimiterService,
  ) {}

  embedDocument(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.embed(text, taskTypeFor(o?.intent, GEMINI_DOCUMENT_TASK_TYPE), o);
  }

  embedQuery(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.embed(text, taskTypeFor(o?.intent, GEMINI_QUERY_TASK_TYPE), o);
  }

  async embedDocuments(
    texts: string[],
    o?: EmbeddingOptions,
  ): Promise<EmbeddingResult[]> {
    if (texts.length === 0) return [];
    const taskType = taskTypeFor(o?.intent, GEMINI_DOCUMENT_TASK_TYPE);
    const out: EmbeddingResult[] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const chunk = texts.slice(i, i + BATCH_SIZE);
      const vectors = await this.guarded(
        o,
        async (client, signal) => {
          const model = client.getGenerativeModel({ model: MODEL });
          return model.batchEmbedContents(
            {
              requests: chunk.map((text) => ({
                content: { role: "user" as const, parts: [{ text }] },
                taskType,
              })),
            },
            { signal },
          );
        },
        (response) => {
          const embeddings = response?.embeddings;
          if (!Array.isArray(embeddings) || embeddings.length !== chunk.length) {
            throw new EmbeddingError("InvalidVector");
          }
          return embeddings.map((e) => toVector(e?.values));
        },
      );
      for (const vector of vectors) {
        out.push({ vector, model: MODEL, dimensions: DIMENSIONS });
      }
    }
    return out;
  }

  private async embed(
    text: string,
    taskType: TaskType,
    o?: EmbeddingOptions,
  ): Promise<EmbeddingResult> {
    const vector = await this.guarded(
      o,
      async (client, signal) => {
        const model = client.getGenerativeModel({ model: MODEL });
        return model.embedContent(
          { content: { role: "user", parts: [{ text }] }, taskType },
          { signal },
        );
      },
      (result) => toVector(result?.embedding?.values),
    );
    return { vector, model: MODEL, dimensions: DIMENSIONS };
  }

  /**
   * One provider request under the limiter, the caller's signal and timeout.
   * `call` is the single SDK request; acquire/record bracket it here and
   * `parse` validates the response after the request was counted.
   */
  private async guarded<R, T>(
    o: EmbeddingOptions | undefined,
    call: (client: GoogleGenerativeAI, signal: AbortSignal) => Promise<R>,
    parse: (raw: R) => T,
  ): Promise<T> {
    if (o?.signal?.aborted) throw new EmbeddingError("Aborted");

    const client = this.getClient();
    const controller = new AbortController();
    let cause: "abort" | "timeout" | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let issued = false;

    const guard = new Promise<never>((_, reject) => {
      onAbort = () => {
        cause = "abort";
        controller.abort();
        reject(new EmbeddingError("Aborted"));
      };
      o?.signal?.addEventListener("abort", onAbort, { once: true });
      if (o?.timeoutMs !== undefined && o.timeoutMs > 0) {
        timer = setTimeout(() => {
          cause = "timeout";
          controller.abort();
          reject(new EmbeddingError("Timeout"));
        }, o.timeoutMs);
      }
    });
    guard.catch(() => undefined);

    const work = (async (): Promise<T> => {
      await this.rateLimiter.acquire("embedding");
      // SDK 0.24.1 only listens for abort, it never checks signal.aborted:
      // an abort that landed while acquire() waited must stop the call here.
      if (cause !== null) throw new Error("discarded");
      issued = true;
      const raw = await call(client, controller.signal);
      // Late result after abort/timeout: already recorded, discard it.
      if (cause !== null) throw new Error("discarded");
      this.rateLimiter.record("embedding");
      return parse(raw);
    })();
    // A late settle after abort/timeout must never surface or be logged.
    work.catch(() => undefined);

    try {
      return await Promise.race([work, guard]);
    } catch (error) {
      if (cause === "abort" || cause === "timeout") {
        if (issued) this.rateLimiter.record("embedding");
        throw new EmbeddingError(cause === "abort" ? "Aborted" : "Timeout");
      }
      throw this.normalize(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) o?.signal?.removeEventListener("abort", onAbort);
    }
  }

  private getClient(): GoogleGenerativeAI {
    if (this.client) return this.client;
    const key =
      this.config.get<string>("GOOGLE_AI_API_KEY") ??
      process.env.GOOGLE_AI_API_KEY;
    if (!key) throw new EmbeddingError("NotConfigured", { reason: "missing_api_key" });
    this.client = new GoogleGenerativeAI(key);
    return this.client;
  }

  private normalize(error: unknown): EmbeddingError {
    if (error instanceof EmbeddingError) return error;
    if (error instanceof GeminiRateLimitError) {
      // Raised locally by acquire() (cooldown/RPM/RPD): the limiter is
      // already blocking, re-arming would let blocked traffic extend the
      // cooldown forever. Deliberate improvement over legacy, which re-armed.
      return new EmbeddingError("RateLimited", { retryAfterMs: error.retryAfterMs });
    }
    // Rate limit = numeric status 429 or a locally
    // raised GeminiRateLimitError ONLY (deliberate narrowing vs legacy
    // isGemini429Error; ALY-37.3 callers must switch on kind). The SDK wraps
    // every network failure as a status-less GoogleGenerativeAIError whose
    // message embeds transport text (IPs, "quota"...), so no message or name
    // heuristic is safe: a real HTTP 429 always carries a numeric status.
    const status = statusOf(error);
    if (status === 429) {
      this.rateLimiter.handleRateLimitHit("embedding");
      return new EmbeddingError("RateLimited", { httpStatus: status ?? 429 });
    }
    if ((error as { name?: unknown } | null)?.name === "AbortError") {
      return new EmbeddingError("Aborted");
    }
    // Class and status only: the SDK message can quote the embedded text.
    return new EmbeddingError("Unavailable", { httpStatus: status });
  }
}
