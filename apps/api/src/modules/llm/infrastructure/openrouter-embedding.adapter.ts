import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { APIConnectionTimeoutError, APIUserAbortError, OpenAI } from "openai";
import type { EmbeddingCreateParams } from "openai/resources/embeddings";
import { normalizeProvider, OPENROUTER_BASE_URL } from "../llm.config.js";
import {
  EmbeddingError,
  type EmbeddingErrorReason,
  type EmbeddingIntent,
  type EmbeddingOptions,
  type EmbeddingPort,
  type EmbeddingResult,
} from "../ports/embedding.port.js";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_TASK_TYPES,
  computeEmbeddingConfigHash,
  type EmbeddingAttestation,
} from "./embedding-attestation.js";
import type { LlmGatewayAlerts, LlmGatewayEvent } from "./openrouter-llm.adapter.js";

/** Embedding gateway events live in the shared union (additive). */
export type EmbeddingGatewayEvent = Extract<
  LlmGatewayEvent,
  "embedding_canary_failed" | "embedding_guard_violation"
>;

/** Same sink as chat: counts and alerts only, closed identifiers, no content. */
export type EmbeddingGatewayAlerts = LlmGatewayAlerts;

export interface EmbeddingTransportConfig {
  apiKey: string;
  /** Always the OpenRouter constant; re-validated by the constructor. */
  baseUrl: string;
  model: string;
  /** provider.only: pinned slugs, sent on EVERY request. */
  providerOnly: string[];
  /** Body field that carries the task type; null = no mechanism (unusable). */
  taskTypeField: string | null;
}

export interface OpenRouterEmbeddingConfig extends EmbeddingTransportConfig {
  /** Consecutive failed canary probes before failing closed. */
  canaryFailures: number;
  canaryIntervalMs: number;
}

/** Task types the attested mechanism can carry. */
export type TransportIntent = "document" | "search_query";

/** What the endpoint answered, before any guard (parity script and adapter). */
export interface RawEmbeddingResponse {
  items: Array<{ index: unknown; embedding: unknown }>;
  model: unknown;
  provider: unknown;
  /** Top-level response keys, names only (parity: "which fields come back"). */
  fields: string[];
}

// No space: a remote string with spaces could forge extra key=value tokens in a log line.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,79}$/;
export const safeId = (v: unknown): string | undefined =>
  typeof v === "string" && SAFE_ID.test(v) ? v : undefined;
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Largest response body the adapter will read (batch of 50 x 768 floats fits). */
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 20_000;
/** One chunk per request: 25 x 768 floats stays well under the 1 MiB body cap. */
export const BATCH_SIZE = 25;
/** While failed closed, re-alert at most this often (the rest are counted). */
const CANARY_REALERT_MS = 10 * 60_000;
/** Port label prefix; embedding_model is VarChar(50) so the id is <= 47. */
const LABEL_PREFIX = "or:";
/** A canary probe never waits longer than this. */
const PROBE_TIMEOUT_MS = 8_000;
const MAX_RETRY_AFTER_MS = 3_600_000;

export class ResponseTooLargeError extends Error {
  constructor() {
    super("response too large");
    this.name = "ResponseTooLargeError";
  }
}

/** Bounded-body wrapper around the transport (same contract as the chat adapter). */
export function boundedFetch(base: typeof fetch): typeof fetch {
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

export function retryAfterMs(headers: unknown): number | undefined {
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
 * Hardened HTTP layer of the OpenRouter embeddings path. Built only from
 * explicit options (OPENAI_* env is never consulted, no org/project header,
 * no SDK retry, redirects are errors, bounded body). It validates NOTHING
 * about the vectors: the adapter's guards (and the parity script) do.
 *
 * `models` is never sent for embeddings: a fallback would silently change the
 * vector space (D-04). Every request carries zdr and data_collection deny
 * (NFR-04) and the pinned provider list with fallbacks off.
 */
export class OpenRouterEmbeddingTransport {
  private readonly client: OpenAI;

  constructor(
    private readonly config: EmbeddingTransportConfig,
    deps: { fetch?: typeof fetch } = {},
  ) {
    if (!config.apiKey) throw new EmbeddingError("NotConfigured", { reason: "missing_api_key" });
    if (config.baseUrl !== OPENROUTER_BASE_URL) {
      throw new EmbeddingError("NotConfigured", { reason: "invalid_config" });
    }
    if (!config.model || config.providerOnly.length === 0) {
      throw new EmbeddingError("NotConfigured", { reason: "invalid_config" });
    }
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

  /** One HTTP request for `inputs` (already chunked by the caller). */
  async request(
    inputs: string[],
    intent: TransportIntent,
    o: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<RawEmbeddingResponse> {
    if (!this.config.taskTypeField) {
      // No attested way to pass a task type: unusable by design.
      throw new EmbeddingError("NotConfigured", { reason: "task_type_unsupported" });
    }
    if (o.signal?.aborted) throw new EmbeddingError("Aborted");
    const timeoutMs = o.timeoutMs !== undefined && o.timeoutMs > 0 ? o.timeoutMs : DEFAULT_TIMEOUT_MS;
    const body = {
      model: this.config.model,
      input: inputs.length === 1 ? inputs[0] : inputs,
      dimensions: EMBEDDING_DIMENSIONS,
      encoding_format: "float",
      provider: {
        only: [...this.config.providerOnly],
        allow_fallbacks: false,
        data_collection: "deny",
        zdr: true,
        require_parameters: true,
      },
      [this.config.taskTypeField]: EMBEDDING_TASK_TYPES[intent],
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

    const work = (async (): Promise<RawEmbeddingResponse> => {
      const response: unknown = await this.client.embeddings.create(
        body as unknown as EmbeddingCreateParams,
        { signal: controller.signal, timeout: timeoutMs, maxRetries: 0 },
      );
      if (cause !== null) throw new Error("discarded");
      return this.toRaw(response);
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

  private toRaw(response: unknown): RawEmbeddingResponse {
    if (!isRecord(response)) throw new EmbeddingError("Unavailable", { reason: "invalid_response" });
    // HTTP 200 carrying an error body: a provider failure, never a vector.
    if (isRecord(response.error) && !Array.isArray(response.data)) {
      const code = Number(response.error.code);
      const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined;
      if (status === 429) throw new EmbeddingError("RateLimited", { httpStatus: 429 });
      throw new EmbeddingError("Unavailable", { httpStatus: status });
    }
    const data = Array.isArray(response.data) ? response.data : [];
    return {
      items: data.map((d) => ({
        index: isRecord(d) ? d.index : undefined,
        embedding: isRecord(d) ? d.embedding : undefined,
      })),
      model: response.model,
      provider: response.provider,
      fields: Object.keys(response).sort(),
    };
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

export interface EmbeddingScheduler {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const defaultScheduler: EmbeddingScheduler = {
  setInterval: (fn, ms) => {
    const h = setInterval(fn, ms);
    // Never keeps the process alive.
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

function norm(v: readonly number[]): number {
  let s = 0;
  for (const x of v) s += x * x;
  return Math.sqrt(s);
}

function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  const d = norm(a) * norm(b);
  return d === 0 ? 0 : dot / d;
}

/**
 * OpenRouter embedding adapter (ALY-37.9, AC-16, D-04, D-41, BR-07).
 *
 * Constructed ONLY from a validated attestation record. Every response is
 * checked (count, 768 length, finite, L2 norm within the attested tolerance of
 * the attested expectation, served model, provider) and a violation is an
 * EmbeddingError InvalidVector: the caller fails with the s1 503 and stores
 * nothing. A canary probe runs on an interval; after N consecutive failures
 * the adapter alerts and FAILS CLOSED (documents and queries both throw
 * Unavailable/canary_failed) until a probe passes again. There is never a
 * fallback to another embedding model (D-04).
 *
 * embedQuery keeps document semantics unless the caller passes the explicit
 * "search_query" intent (D-04), exactly like the direct adapter.
 */
export class OpenRouterEmbeddingAdapter implements EmbeddingPort, OnModuleInit, OnModuleDestroy {
  private readonly transport: OpenRouterEmbeddingTransport;
  private readonly pinned: string[];
  private readonly scheduler: EmbeddingScheduler;
  private timer: unknown;
  private inFlight: Promise<boolean> | null = null;
  private failures = 0;
  private failClosed = false;
  private lastCanaryAlertAt: number | null = null;
  private suppressedAlerts = 0;
  private readonly now: () => number;

  constructor(
    private readonly config: OpenRouterEmbeddingConfig,
    private readonly attestation: EmbeddingAttestation,
    private readonly alerts: EmbeddingGatewayAlerts,
    deps: { fetch?: typeof fetch; scheduler?: EmbeddingScheduler; now?: () => number } = {},
  ) {
    if (
      !config.taskTypeField ||
      computeEmbeddingConfigHash({
        model: config.model,
        dimensions: EMBEDDING_DIMENSIONS,
        providerOnly: config.providerOnly,
        taskTypeField: config.taskTypeField,
      }) !== attestation.configHash ||
      !Number.isInteger(config.canaryFailures) ||
      config.canaryFailures < 1 ||
      !Number.isInteger(config.canaryIntervalMs) ||
      config.canaryIntervalMs < 1
    ) {
      throw new EmbeddingError("NotConfigured", { reason: "invalid_config" });
    }
    this.transport = new OpenRouterEmbeddingTransport(config, { fetch: deps.fetch });
    this.pinned = attestation.pinnedProviders.map(normalizeProvider);
    this.scheduler = deps.scheduler ?? defaultScheduler;
    this.now = deps.now ?? Date.now;
  }

  isFailClosed(): boolean {
    return this.failClosed;
  }

  /** Canary alerts withheld by the re-alert window since the last emitted one. */
  suppressedCanaryAlerts(): number {
    return this.suppressedAlerts;
  }

  embedDocument(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.single(text, o?.intent ?? "document", o);
  }

  // D-04: the memory-search query space is the DOCUMENT space today.
  embedQuery(text: string, o?: EmbeddingOptions): Promise<EmbeddingResult> {
    return this.single(text, o?.intent ?? "document", o);
  }

  async embedDocuments(texts: string[], o?: EmbeddingOptions): Promise<EmbeddingResult[]> {
    const intent = this.intentOf(o?.intent ?? "document");
    this.assertOpen();
    if (texts.length === 0) return [];
    const budget = o?.timeoutMs !== undefined && o.timeoutMs > 0 ? o.timeoutMs : undefined;
    const deadline = budget !== undefined ? Date.now() + budget : undefined;
    const out: EmbeddingResult[] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const remaining = deadline !== undefined ? deadline - Date.now() : undefined;
      if (remaining !== undefined && remaining <= 0) throw new EmbeddingError("Timeout");
      out.push(
        ...(await this.run(texts.slice(i, i + BATCH_SIZE), intent, {
          signal: o?.signal,
          timeoutMs: remaining,
        })),
      );
    }
    return out;
  }

  private async single(
    text: string,
    intent: EmbeddingIntent,
    o?: EmbeddingOptions,
  ): Promise<EmbeddingResult> {
    const t = this.intentOf(intent);
    this.assertOpen();
    const [r] = await this.run([text], t, { signal: o?.signal, timeoutMs: o?.timeoutMs });
    return r;
  }

  /** Only the two intents the parity run proved are carried (no silent remap). */
  private intentOf(intent: EmbeddingIntent): TransportIntent {
    if (intent === "document" || intent === "search_query") return intent;
    throw new EmbeddingError("NotConfigured", { reason: "unsupported_intent" });
  }

  private assertOpen(): void {
    // Fail closed for UNCACHED texts only: EmbeddingsService's in-process
    // cache answers before the port, and those vectors passed the guards.
    if (this.failClosed) throw new EmbeddingError("Unavailable", { reason: "canary_failed" });
  }

  /** One request + every guard; all-or-nothing. */
  private async run(
    inputs: string[],
    intent: TransportIntent,
    o: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<EmbeddingResult[]> {
    const raw = await this.transport.request(inputs, intent, o);
    return this.guard(raw, inputs.length);
  }

  private violation(
    reason: EmbeddingErrorReason,
    event: LlmGatewayEvent | EmbeddingGatewayEvent,
    raw?: RawEmbeddingResponse,
  ): EmbeddingError {
    this.alerts.record(event, {
      model: safeId(raw?.model),
      // The slug form is always log-safe; the raw remote string never is.
      provider: typeof raw?.provider === "string" ? safeId(normalizeProvider(raw.provider)) : undefined,
      reason,
    });
    return new EmbeddingError("InvalidVector", { reason });
  }

  private guard(raw: RawEmbeddingResponse, count: number): EmbeddingResult[] {
    const a = this.attestation;
    if (raw.items.length !== count) {
      throw this.violation("invalid_response", "embedding_guard_violation", raw);
    }
    if (typeof raw.model !== "string" || raw.model !== a.servedModel) {
      throw this.violation("served_model_mismatch", "served_model_mismatch", raw);
    }
    if (typeof raw.provider === "string") {
      if (!this.pinned.includes(normalizeProvider(raw.provider))) {
        throw this.violation("provider_mismatch", "served_model_mismatch", raw);
      }
    } else if (a.providerReported) {
      throw this.violation("provider_mismatch", "served_model_mismatch", raw);
    }

    const ordered: unknown[] = new Array<unknown>(count);
    for (const it of raw.items) {
      if (
        typeof it.index !== "number" ||
        !Number.isInteger(it.index) ||
        it.index < 0 ||
        it.index >= count ||
        ordered[it.index] !== undefined
      ) {
        throw this.violation("invalid_response", "embedding_guard_violation", raw);
      }
      ordered[it.index] = it.embedding;
    }

    return ordered.map((v) => {
      if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
        throw this.violation("dimension_mismatch", "embedding_guard_violation", raw);
      }
      if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) {
        throw this.violation("non_finite", "embedding_guard_violation", raw);
      }
      const vector = v as number[];
      // Stored vectors are NOT renormalised: the expectation is the attested one.
      if (Math.abs(norm(vector) - a.norm.expected) > a.norm.tolerance) {
        throw this.violation("norm_out_of_tolerance", "embedding_guard_violation", raw);
      }
      // The port label (what gets stored) is distinguishable from direct rows;
      // the guard above compared the RAW served model, never this label.
      return {
        vector,
        model: `${LABEL_PREFIX}${a.servedModel}`.slice(0, 50),
        dimensions: EMBEDDING_DIMENSIONS,
      };
    });
  }

  /**
   * One canary probe (public for tests and ops). Returns whether it passed.
   * Concurrent calls share one in-flight probe. Never throws.
   */
  probe(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    const p = this.probeOnce().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = p;
    return p;
  }

  private async probeOnce(): Promise<boolean> {
    const c = this.attestation.canary;
    let ok = false;
    try {
      // Bypasses the fail-closed gate on purpose: it is how recovery happens.
      const [r] = await this.run([c.text], "document", { timeoutMs: PROBE_TIMEOUT_MS });
      ok = cosine(r.vector, c.vector) >= c.minCosine;
    } catch {
      ok = false;
    }
    if (ok) {
      this.failures = 0;
      this.failClosed = false;
      return true;
    }
    this.failures += 1;
    if (this.failures >= this.config.canaryFailures) {
      const t = this.now();
      const transition = !this.failClosed;
      this.failClosed = true;
      // Alert on the transition, then at most once per window; count the rest.
      if (
        transition ||
        this.lastCanaryAlertAt === null ||
        t - this.lastCanaryAlertAt >= CANARY_REALERT_MS
      ) {
        this.lastCanaryAlertAt = t;
        this.suppressedAlerts = 0;
        this.alerts.record("embedding_canary_failed", {
          model: safeId(this.attestation.servedModel),
          reason: "canary_failed",
        });
      } else {
        this.suppressedAlerts += 1;
      }
    }
    return false;
  }

  onModuleInit(): void {
    if (this.timer !== undefined) return;
    this.timer = this.scheduler.setInterval(() => {
      void this.probe();
    }, this.config.canaryIntervalMs);
    // First probe right after boot; skipped when destroyed in the meantime.
    void Promise.resolve().then(() => {
      if (this.timer !== undefined) void this.probe();
    });
  }

  onModuleDestroy(): void {
    if (this.timer === undefined) return;
    this.scheduler.clearInterval(this.timer);
    this.timer = undefined;
  }
}
