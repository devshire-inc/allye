import { createHmac } from "node:crypto";
import { Logger } from "@nestjs/common";
import {
  APIConnectionTimeoutError,
  APIUserAbortError,
  OpenAI,
} from "openai";
import type { ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat/completions";
import {
  normalizeProvider,
  OPENROUTER_BASE_URL,
  type OpenRouterChatConfig,
  type OpenRouterConfig,
} from "../llm.config.js";
import { conformsToSchema, isSupportedSchema } from "./json-schema-subset.js";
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

/** Closed set of gateway events worth a counter or an alert (no content). */
export type LlmGatewayEvent =
  | "served_model_mismatch"
  | "quota_exceeded"
  | "no_endpoints"
  // Embedding gateway (ALY-37.9), additive.
  | "embedding_canary_failed"
  | "embedding_guard_violation";

export interface LlmGatewayEventAttrs {
  model?: string;
  provider?: string;
  status?: number;
  /** Closed reason identifier (lowercase snake case); anything else is dropped. */
  reason?: string;
}

/**
 * Counter/alert hook. Implementations must only count and alert: attributes
 * are sanitized identifiers, never prompt, response or header content.
 */
export interface LlmGatewayAlerts {
  record(event: LlmGatewayEvent, attrs?: LlmGatewayEventAttrs): void;
}

export const LLM_GATEWAY_ALERTS = Symbol("LLM_GATEWAY_ALERTS");

/**
 * Default sink: structured counts through the Nest logger, ids only.
 * Counters are log-only and in-process; metric export and alert routing
 * belong to ALY-37.7/37.8.
 */
export class LoggingLlmGatewayAlerts implements LlmGatewayAlerts {
  private readonly logger = new Logger("LlmGateway");
  private readonly counts = new Map<LlmGatewayEvent, number>();

  record(event: LlmGatewayEvent, attrs?: LlmGatewayEventAttrs): void {
    const count = (this.counts.get(event) ?? 0) + 1;
    this.counts.set(event, count);
    this.logger.warn(
      `llm_gateway_event event=${event} count=${count}` +
        (attrs?.model ? ` model=${attrs.model}` : "") +
        (attrs?.provider ? ` provider=${attrs.provider}` : "") +
        (attrs?.status !== undefined ? ` status=${attrs.status}` : "") +
        (typeof attrs?.reason === "string" && /^[a-z0-9_]{1,40}$/.test(attrs.reason)
          ? ` reason=${attrs.reason}`
          : ""),
    );
  }
}

type OpenRouterExtras = {
  models?: string[];
  provider: {
    only: string[];
    allow_fallbacks: false;
    data_collection: "deny";
    zdr: true;
    require_parameters: true;
    max_price: { prompt: number; completion: number };
  };
  reasoning: { effort: "none" | "low" };
};

// No space: a remote string with spaces could forge extra key=value tokens in a log line.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,79}$/;
const safeId = (v: unknown): string | undefined =>
  typeof v === "string" && SAFE_ID.test(v) ? v : undefined;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const numberOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** Cost is a spend figure: negative or non-finite means unknown. */
const costOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

/** Used when the caller gives no deadline (timeoutMs <= 0). */
const DEFAULT_TIMEOUT_MS = 20_000;
/** Largest response body the adapter will read. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

class ResponseTooLargeError extends Error {
  constructor() {
    super("response too large");
    this.name = "ResponseTooLargeError";
  }
}

/** Bounded-body wrapper around the transport; also used for injected fetch. */
function boundedFetch(base: typeof fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const res = await base(input, init);
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      await res.body?.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    if (!res.body) return res;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError();
      }
      chunks.push(value);
    }
    const headers = new Headers(res.headers);
    // Body is already decoded and re-materialized.
    headers.delete("content-length");
    headers.delete("content-encoding");
    const nullBody = [101, 204, 205, 304].includes(res.status);
    return new Response(nullBody ? null : Buffer.concat(chunks), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }) as typeof fetch;
}

const NO_ENDPOINTS = /no endpoints/i;
const MAX_RETRY_AFTER_MS = 3_600_000;

function retryAfterMs(headers: unknown): number | undefined {
  let raw: string | null | undefined;
  if (headers && typeof (headers as Headers).get === "function") {
    raw = (headers as Headers).get("retry-after");
  } else if (isRecord(headers)) {
    const v = headers["retry-after"];
    raw = typeof v === "string" ? v : undefined;
  }
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return undefined;
  return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS);
}

/**
 * OpenRouter chat adapter on the `openai` SDK (ALY-37.4, D-30). Built only
 * from explicit options: OPENAI_* environment variables are never consulted,
 * no OpenAI-specific header is sent and the SDK never retries (a retry could
 * only ever repeat the same zdr-pinned request; there is no retry path that
 * drops zdr). Logs nothing itself: alerts go to the injected sink as counts.
 */
export class OpenRouterLlmAdapter implements LlmPort {
  private readonly client: OpenAI;
  private readonly chat: OpenRouterChatConfig;

  constructor(
    private readonly config: OpenRouterConfig,
    private readonly alerts: LlmGatewayAlerts = new LoggingLlmGatewayAlerts(),
    deps: { fetch?: typeof fetch } = {},
  ) {
    if (!config.apiKey) throw new LlmError("ConfigError", { reason: "missing_api_key" });
    // The salt is mandatory and the api key is never an HMAC key.
    if (typeof config.userHashSalt !== "string" || config.userHashSalt.length < 16) {
      throw new LlmError("ConfigError", { reason: "invalid_config" });
    }
    // The base URL is a constant: anything but the exact OpenRouter URL
    // (userinfo, port, query, hash, trailing dot, other host/path) fails.
    if (config.baseUrl !== OPENROUTER_BASE_URL) {
      throw new LlmError("ConfigError", { reason: "invalid_base_url" });
    }
    this.chat = config.chat;

    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: OPENROUTER_BASE_URL,
      // Null (not undefined) so the SDK skips its OPENAI_ORG_ID /
      // OPENAI_PROJECT_ID / OPENAI_WEBHOOK_SECRET env fallbacks and the
      // OpenAI-Organization / OpenAI-Project headers are omitted. The SDK
      // still sends its own User-Agent and X-Stainless-* telemetry headers.
      organization: null,
      project: null,
      webhookSecret: null,
      maxRetries: 0,
      logLevel: "off",
      defaultHeaders: {},
      // A redirect would re-POST the prompt to another host.
      fetchOptions: { redirect: "error" },
      fetch: boundedFetch(deps.fetch ?? globalThis.fetch),
    });
  }

  async generateJson(
    _task: LlmTask,
    prompt: LlmPrompt,
    opts: LlmGenerateOptions,
  ): Promise<LlmJsonResult> {
    const started = Date.now();
    if (opts.signal?.aborted) throw new LlmError("Aborted");

    if (!Number.isInteger(opts.maxOutputTokens) || opts.maxOutputTokens <= 0) {
      throw new LlmError("ConfigError", { reason: "invalid_config" });
    }
    if (!isSupportedSchema(opts.schema.jsonSchema)) {
      throw new LlmError("ConfigError", { reason: "invalid_config" });
    }
    const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    const body = this.buildBody(prompt, opts);
    const controller = new AbortController();
    let cause: "abort" | "timeout" | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const guard = new Promise<never>((_, reject) => {
      onAbort = () => {
        cause = "abort";
        controller.abort();
        reject(new LlmError("Aborted"));
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        cause = "timeout";
        controller.abort();
        reject(new LlmError("Timeout"));
      }, timeoutMs);
    });
    guard.catch(() => undefined);

    const work = (async () => {
      const response: unknown = await this.client.chat.completions.create(body, {
        signal: controller.signal,
        timeout: timeoutMs,
        maxRetries: 0,
      });
      // Late result after abort/timeout: discard it.
      if (cause !== null) throw new Error("discarded");
      return this.toResult(response, started, opts.schema.jsonSchema);
    })();
    work.catch(() => undefined);

    try {
      return await Promise.race([work, guard]);
    } catch (error) {
      if (cause === "abort") throw new LlmError("Aborted");
      if (cause === "timeout") throw new LlmError("Timeout");
      throw this.normalize(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  private buildBody(
    prompt: LlmPrompt,
    opts: LlmGenerateOptions,
  ): ChatCompletionCreateParamsNonStreaming & OpenRouterExtras {
    const c = this.chat;
    const user = this.hashedUser(opts);
    return {
      model: c.model,
      // `models` is only ever populated when the pinned list serves every model.
      ...(c.models.length > 0 ? { models: [c.model, ...c.models] } : {}),
      messages: [
        ...(prompt.system ? [{ role: "system" as const, content: prompt.system }] : []),
        { role: "user" as const, content: prompt.user },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: opts.schema.name,
          strict: true,
          schema: opts.schema.jsonSchema as Record<string, unknown>,
        },
      },
      max_tokens: opts.maxOutputTokens,
      temperature: 0,
      ...(user ? { user } : {}),
      provider: {
        only: [...c.providerOnly],
        allow_fallbacks: false,
        data_collection: "deny",
        zdr: true,
        require_parameters: true,
        max_price: { prompt: c.maxPrice.prompt, completion: c.maxPrice.completion },
      },
      reasoning: { effort: (opts.reasoning ?? c.reasoning) === "none" ? "none" : "low" },
    };
  }

  /** AC-08: only an HMAC of the ids leaves the process. */
  private hashedUser(opts: LlmGenerateOptions): string | undefined {
    const tenant = opts.context?.tenantId;
    const user = opts.context?.userId;
    if (!tenant && !user) return undefined;
    // Rotating the salt changes every hashed user seen by OpenRouter.
    return createHmac("sha256", this.config.userHashSalt)
      .update(`${tenant ?? ""}:${user ?? ""}`)
      .digest("hex")
      .slice(0, 32);
  }

  private toResult(response: unknown, started: number, jsonSchema: object): LlmJsonResult {
    if (!isRecord(response)) throw new LlmError("UpstreamError");
    const choices = response.choices;
    const choice =
      Array.isArray(choices) && isRecord(choices[0]) ? (choices[0] as Record<string, unknown>) : undefined;

    // HTTP 200 carrying an error body (no usable choice).
    if (!choice && isRecord(response.error)) {
      throw this.fromErrorBody(response.error);
    }
    if (!choice) throw new LlmError("UpstreamError", { reason: "error_body" });

    this.assertServed(response);

    if (choice.finish_reason === "error" || isRecord(choice.error)) {
      throw isRecord(choice.error)
        ? this.fromErrorBody(choice.error)
        : new LlmError("UpstreamError", { reason: "error_body" });
    }
    const finishReason = this.mapFinish(choice.finish_reason);
    if (finishReason === "length" || finishReason === "content_filter") {
      throw new LlmError("InvalidOutput", {
        reason: finishReason === "length" ? "finish_length" : "finish_content_filter",
      });
    }
    const message = isRecord(choice.message) ? choice.message : {};
    if (typeof message.refusal === "string" && message.refusal !== "") {
      throw new LlmError("InvalidOutput", { reason: "finish_refusal" });
    }
    const content = message.content;
    if (typeof content !== "string" || content.trim() === "") {
      throw new LlmError("InvalidOutput", { reason: "empty" });
    }
    let data: unknown;
    try {
      data = JSON.parse(content);
    } catch {
      throw new LlmError("InvalidOutput", { reason: "not_json" });
    }
    if (!conformsToSchema(data, jsonSchema)) {
      throw new LlmError("InvalidOutput", { reason: "schema_violation" });
    }
    return {
      data,
      usage: this.mapUsage(response.usage),
      costUsd: isRecord(response.usage) ? costOrNull(response.usage.cost) : null,
      requestedModel: this.chat.model,
      servedModel: response.model as string,
      servedProvider: typeof response.provider === "string" ? response.provider : null,
      finishReason,
      durationMs: Date.now() - started,
    };
  }

  /** D-33: served model/provider must be allowlisted and inside the pinned list. */
  private assertServed(response: Record<string, unknown>): void {
    const model = response.model;
    const provider = response.provider;
    const modelOk = typeof model === "string" && this.chat.allowedModels.includes(model);
    const providerOk =
      typeof provider === "string" &&
      this.chat.providerOnly.map(normalizeProvider).includes(normalizeProvider(provider));
    if (!modelOk || !providerOk) {
      // D-33: the output is never returned; count and alert, ids only.
      this.alerts.record("served_model_mismatch", {
        model: safeId(model),
        provider: safeId(provider),
      });
      throw new LlmError("ServedModelMismatch");
    }
  }

  private mapFinish(raw: unknown): LlmFinishReason {
    if (raw === undefined || raw === null || raw === "stop") return "stop";
    if (raw === "length") return "length";
    if (raw === "content_filter") return "content_filter";
    return "other";
  }

  private mapUsage(usage: unknown): LlmUsage {
    const u = isRecord(usage) ? usage : {};
    const details = isRecord(u.completion_tokens_details) ? u.completion_tokens_details : {};
    return {
      inputTokens: numberOrNull(u.prompt_tokens),
      outputTokens: numberOrNull(u.completion_tokens),
      totalTokens: numberOrNull(u.total_tokens),
      reasoningTokens: numberOrNull(details.reasoning_tokens),
    };
  }

  /** `{ error: { code, message } }` inside a 2xx response. */
  private fromErrorBody(err: Record<string, unknown>): LlmError {
    const code = typeof err.code === "number" ? err.code : Number(err.code);
    const status = Number.isInteger(code) ? code : undefined;
    const message = typeof err.message === "string" ? err.message : "";
    return this.fromStatus(status, message, undefined, "error_body");
  }

  private fromStatus(
    status: number | undefined,
    messageText: string,
    headers: unknown,
    reason?: LlmErrorReason,
  ): LlmError {
    if (status === 429) {
      return new LlmError("RateLimited", {
        httpStatus: status,
        retryAfterMs: retryAfterMs(headers),
      });
    }
    if (status === 402) {
      this.alerts.record("quota_exceeded", { status });
      return new LlmError("QuotaExceeded", { httpStatus: status });
    }
    if (status === 404 && NO_ENDPOINTS.test(messageText)) {
      this.alerts.record("no_endpoints", { status });
      return new LlmError("NoEndpoints", { httpStatus: status });
    }
    return new LlmError("UpstreamError", { httpStatus: status, reason });
  }

  /** Class and status only: SDK messages quote the response body. */
  private normalize(error: unknown): LlmError {
    if (error instanceof LlmError) return error;
    if (error instanceof APIConnectionTimeoutError) return new LlmError("Timeout");
    if (
      error instanceof ResponseTooLargeError ||
      (error as { cause?: unknown } | null)?.cause instanceof ResponseTooLargeError
    ) {
      return new LlmError("UpstreamError", { reason: "response_too_large" });
    }
    if (error instanceof APIUserAbortError) return new LlmError("Aborted");
    if ((error as { name?: unknown } | null)?.name === "AbortError") return new LlmError("Aborted");
    const e = error as {
      status?: unknown;
      headers?: unknown;
      error?: unknown;
      message?: unknown;
    } | null;
    const status = typeof e?.status === "number" && Number.isInteger(e.status) ? e.status : undefined;
    if (status === undefined) return new LlmError("UpstreamError");
    // Inspected internally for the "no endpoints" signal; never echoed.
    const bodyMessage =
      isRecord(e?.error) && isRecord(e.error.error) && typeof e.error.error.message === "string"
        ? e.error.error.message
        : isRecord(e?.error) && typeof e.error.message === "string"
          ? e.error.message
          : typeof e?.message === "string"
            ? e.message
            : "";
    return this.fromStatus(status, bodyMessage, e?.headers);
  }
}
