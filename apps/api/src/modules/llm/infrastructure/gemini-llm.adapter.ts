import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { GoogleGenerativeAI } from "@google/generative-ai";
import {
  GeminiRateLimiterService,
  GeminiRateLimitError,
} from "../../gemini-rate-limiter/gemini-rate-limiter.service.js";
import {
  LlmError,
  type LlmErrorReason,
  type LlmFinishReason,
  type LlmGenerateOptions,
  type LlmJsonResult,
  type LlmPort,
  type LlmPrompt,
  type LlmTask,
  type LlmUsage,
} from "../ports/llm.port.js";

const MODEL = "gemini-2.5-flash";
const PROVIDER = "google";

/** Finish reasons that are an acceptable end of generation. */
const FINISH_MAP: Record<string, LlmFinishReason> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
  RECITATION: "refusal",
};

function mapFinishReason(raw: unknown): LlmFinishReason {
  // The SDK omits finishReason on plain completions of some responses.
  if (raw === undefined || raw === null) return "stop";
  return (typeof raw === "string" && FINISH_MAP[raw]) || "other";
}

function numberOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function mapUsage(meta: unknown): LlmUsage {
  const m = (meta ?? {}) as Record<string, unknown>;
  return {
    inputTokens: numberOrNull(m.promptTokenCount),
    outputTokens: numberOrNull(m.candidatesTokenCount),
    totalTokens: numberOrNull(m.totalTokenCount),
  };
}

function statusOf(error: unknown): number | undefined {
  const e = error as { status?: unknown; statusCode?: unknown } | null;
  const s = typeof e?.status === "number" ? e.status : e?.statusCode;
  return typeof s === "number" && Number.isInteger(s) ? s : undefined;
}

/** Above this size the prose-wrapped fallback is refused. */
const MAX_FALLBACK_CHARS = 64_000;

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/**
 * Extracts a JSON value; tolerant like the in-service parsers it replaces
 * (objects, and arrays for the relation classifier). Linear: the first
 * opener of each kind and the last matching closer (indexOf/lastIndexOf),
 * one JSON.parse per span, the span that opens first tried first.
 */
function parseJson(text: unknown): unknown {
  if (typeof text !== "string" || text.trim() === "") {
    throw new LlmError("InvalidOutput", { reason: "empty" });
  }
  const direct = tryParse(text);
  if (direct.ok) return direct.value;
  if (text.length <= MAX_FALLBACK_CHARS) {
    const spans: Array<[number, number]> = [];
    const o = text.indexOf("{");
    const c = text.lastIndexOf("}");
    if (o !== -1 && c > o) spans.push([o, c]);
    const ao = text.indexOf("[");
    const ac = text.lastIndexOf("]");
    if (ao !== -1 && ac > ao) spans.push([ao, ac]);
    spans.sort((x, y) => x[0] - y[0]);
    for (const [start, end] of spans) {
      const r = tryParse(text.slice(start, end + 1));
      if (r.ok) return r.value;
    }
  }
  throw new LlmError("InvalidOutput", { reason: "not_json" });
}

/**
 * Direct Gemini chat adapter (ALY-37.2, AC-05). Behaviourally identical to
 * the in-service SDK calls it replaces: gemini-2.5-flash, the shared flash
 * limiter, no retries. The SDK is only imported under infrastructure/.
 */
@Injectable()
export class GeminiLlmAdapter implements LlmPort {
  private client: GoogleGenerativeAI | null = null;

  // `_task` in generateJson is reserved (routing/usage); `schema` is not sent
  // and `reasoning` is ignored here; `data` is returned unvalidated (caller's
  // job, AC-12). maxOutputTokens IS sent: 2.5-flash thinking tokens count
  // against it, so callers must leave headroom.
  constructor(
    private readonly config: ConfigService,
    private readonly rateLimiter: GeminiRateLimiterService,
  ) {}

  async generateJson(
    _task: LlmTask,
    prompt: LlmPrompt,
    opts: LlmGenerateOptions,
  ): Promise<LlmJsonResult> {
    const started = Date.now();
    if (opts.signal?.aborted) throw new LlmError("Aborted");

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
        reject(new LlmError("Aborted"));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          cause = "timeout";
          controller.abort();
          reject(new LlmError("Timeout"));
        }, opts.timeoutMs);
      }
    });
    guard.catch(() => undefined);

    const work = (async () => {
      await this.rateLimiter.acquire("flash");
      // SDK 0.24.1 only listens for abort, it never checks signal.aborted:
      // an abort that landed while acquire() waited must stop the call here.
      if (cause !== null) throw new Error("discarded");
      issued = true;
      const model = client.getGenerativeModel({
        model: MODEL,
        ...(prompt.system ? { systemInstruction: prompt.system } : {}),
        generationConfig: {
          responseMimeType: "application/json",
          maxOutputTokens: opts.maxOutputTokens,
        },
      });
      const result = await model.generateContent(
        { contents: [{ role: "user", parts: [{ text: prompt.user }] }] },
        { signal: controller.signal },
      );
      // Late result after abort/timeout: already recorded, discard it.
      if (cause !== null) throw new Error("discarded");
      this.rateLimiter.record("flash");
      // Read the finish reason before text(): the SDK throws on blocked output.
      const blocked = (
        result.response as { promptFeedback?: { blockReason?: unknown } }
      ).promptFeedback?.blockReason;
      if (blocked) {
        throw new LlmError("InvalidOutput", { reason: "prompt_blocked" });
      }
      const finishReason = mapFinishReason(
        result.response.candidates?.[0]?.finishReason,
      );
      if (finishReason === "length" || finishReason === "refusal" || finishReason === "content_filter") {
        throw new LlmError("InvalidOutput", {
          reason: `finish_${finishReason}` as LlmErrorReason,
        });
      }
      const data = parseJson(result.response.text());
      return {
        data,
        usage: mapUsage(result.response.usageMetadata),
        costUsd: null,
        requestedModel: MODEL,
        servedModel: MODEL,
        servedProvider: PROVIDER,
        finishReason,
        durationMs: Date.now() - started,
      } satisfies LlmJsonResult;
    })();
    // A late settle after abort/timeout must never surface or be logged.
    work.catch(() => undefined);

    try {
      return await Promise.race([work, guard]);
    } catch (error) {
      if (cause === "abort" || cause === "timeout") {
        // The request may still bill upstream: count it, then drop the result.
        if (issued) this.rateLimiter.record("flash");
        throw new LlmError(cause === "abort" ? "Aborted" : "Timeout");
      }
      throw this.normalize(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  private getClient(): GoogleGenerativeAI {
    if (this.client) return this.client;
    const key =
      this.config.get<string>("GOOGLE_AI_API_KEY") ??
      process.env.GOOGLE_AI_API_KEY;
    if (!key) throw new LlmError("ConfigError", { reason: "missing_api_key" });
    this.client = new GoogleGenerativeAI(key);
    return this.client;
  }

  private normalize(error: unknown): LlmError {
    if (error instanceof LlmError) return error;
    if (error instanceof GeminiRateLimitError) {
      // Raised locally by acquire() (cooldown/RPM/RPD): the limiter is
      // already blocking, re-arming would let blocked traffic extend the
      // cooldown forever. Deliberate improvement over legacy, which re-armed.
      return new LlmError("RateLimited", { retryAfterMs: error.retryAfterMs });
    }
    // Rate limit = numeric status 429 or a locally
    // raised GeminiRateLimitError ONLY (deliberate narrowing vs legacy
    // isGemini429Error; ALY-37.3 callers must switch on kind). The SDK wraps
    // every network failure as a status-less GoogleGenerativeAIError whose
    // message embeds transport text (IPs, "quota"...), so no message or name
    // heuristic is safe: a real HTTP 429 always carries a numeric status.
    const status = statusOf(error);
    if (status === 429) {
      this.rateLimiter.handleRateLimitHit("flash");
      return new LlmError("RateLimited", { httpStatus: status ?? 429 });
    }
    if ((error as { name?: unknown } | null)?.name === "AbortError") {
      return new LlmError("Aborted");
    }
    // Class and status only: the SDK message can quote the prompt.
    return new LlmError("UpstreamError", { httpStatus: status });
  }
}
