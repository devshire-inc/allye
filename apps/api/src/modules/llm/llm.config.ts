/**
 * Typed LLM gateway configuration (ALY-37 AC-17, D-42). Read ONCE at boot by
 * LlmModule; flipping a provider is an environment change plus a restart.
 * Own validation, deliberately independent from src/config/environments.ts.
 *
 * Error messages name variables, never values (the API key must not leak).
 */
import * as path from "node:path";
import { parseDeploymentMode } from "../../config/deployment.js";
import type { EmbeddingVersion } from "./ports/embedding.port.js";
import {
  AttestationError,
  EMBEDDING_ATTESTATION_RECORD_PATH,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_PARITY_REPORT_PATH,
  MAX_MODEL_ID_LENGTH,
  isAllowedTaskTypeField,
  validateEmbeddingAttestation,
  type AttestationErrorCode,
  type EmbeddingAttestation,
} from "./infrastructure/embedding-attestation.js";

export const LLM_CONFIG = Symbol("LLM_CONFIG");

export type LlmProviderKind = "direct" | "openrouter";
export type OpenRouterReasoning = "none" | "low";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export interface OpenRouterMaxPrice {
  /** USD per million tokens (OpenRouter provider.max_price). */
  prompt: number;
  completion: number;
}

export interface OpenRouterChatConfig {
  model: string;
  /** Fallback models; empty unless OPENROUTER_FALLBACKS_VERIFIED=true (D-31). */
  models: string[];
  /** provider.only: request-wide pinned provider slugs; also the served-provider allowlist. */
  providerOnly: string[];
  /** Served-model allowlist: the primary plus the `models` actually sent (exact match). */
  allowedModels: string[];
  maxPrice: OpenRouterMaxPrice;
  reasoning: OpenRouterReasoning;
}

export interface OpenRouterConfig {
  apiKey: string;
  /** Always the OpenRouter constant; the adapter constructor re-validates it. */
  baseUrl: string;
  /** Secret HMAC key for the hashed `user` field; distinct from the api key. */
  userHashSalt: string;
  chat: OpenRouterChatConfig;
}

/**
 * Gateway guards (ALY-37.5). Non-secret, all with safe defaults. PROCESS-LOCAL:
 * every limit applies per API instance, not cluster-wide.
 */
export interface LlmGatewayLimits {
  /** Slots in flight per key ("llm", "embedding"). */
  maxConcurrent: number;
  /** Waiters queued per key beyond which calls get RateLimited (429). */
  maxQueue: number;
  /** Retry-After hint on overflow / tenant quota rejection. */
  retryAfterMs: number;
  /**
   * Fraction (0,1] of the TOTAL capacity (maxConcurrent + maxQueue) one tenant
   * may occupy: cap = max(1, ceil(capacity * share)), so 32 + 64 at 0.5 is 48
   * and a lone tenant is never below 1. It is a ceiling per tenant, not a
   * fair-share scheduler: two active tenants at 0.5 can fill the capacity.
   * Calls WITHOUT tenant context share one bucket under the same cap. Every
   * request-driven caller passes context.tenantId (memory save/search/
   * relocation, the embeddings routes, API-catalog search and import
   * indexing); none is left untenanted by design.
   */
  tenantMaxShare: number;
  /** Total bound for one embedding call incl. retries when the caller sets none (D-37). */
  embeddingBoundMs: number;
  /** Same, for embedDocuments batches (the adapter had no timeout there before). */
  embeddingBatchBoundMs: number;
  /**
   * Pre-flip sub-bound (ms) of the v2 leg of a dual embed (ALY-38.12, D-62).
   * While v1 is the active version a v2 result only counts, so a v2 leg slower
   * than this is dropped (counted as a v2 timeout, row keeps NULL v2 for the
   * backfill) instead of slowing the save. Always <= embeddingBoundMs; it does
   * not apply once v2 is required.
   */
  embeddingV2PreflipBoundMs: number;
  /**
   * Hold bound (ms) for chat calls that carry no timeout: they are aborted
   * and their slot/quota freed after this long, and they wait at most this
   * long for a slot. Calls with an explicit timeoutMs are unaffected.
   */
  holdBoundMs: number;
}

/** Estimated tokens of one UTC day. */
export interface AiBudgetLimits {
  free: number;
  /** A free organization in its first 7 days. */
  freeNew: number;
  /** All free organizations together. */
  freeTotal: number;
  /** A paying organization, for each active or invited person. */
  perPerson: number;
}

export interface AiBudgetConfig {
  mode: "count" | "enforce";
  /** Null only in "count", when the numbers are not decided yet. */
  limits: AiBudgetLimits | null;
}

export const DEFAULT_GATEWAY_LIMITS: LlmGatewayLimits = {
  maxConcurrent: 32,
  maxQueue: 64,
  retryAfterMs: 1000,
  tenantMaxShare: 0.5,
  embeddingBoundMs: 8000,
  embeddingBatchBoundMs: 120000,
  embeddingV2PreflipBoundMs: 3000,
  holdBoundMs: 120000,
};

/**
 * OpenRouter embedding path (ALY-37.9). Present only when
 * EMBEDDING_PROVIDER=openrouter AND the committed attestation validated.
 * Independent from the chat settings: chat may stay direct.
 */
export interface OpenRouterEmbeddingGatewayConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  providerOnly: string[];
  taskTypeField: string;
  /** Consecutive failed canary probes before failing closed (default 3). */
  canaryFailures: number;
  /** Canary probe period (default 60000). */
  canaryIntervalMs: number;
  attestation: EmbeddingAttestation;
}

/**
 * v2 embedding path (ALY-38.7): qwen/qwen3-embedding-8b@768 through OpenRouter.
 * Present only when EMBEDDING_V2_PROVIDER=openrouter. The model and dimensions
 * are code constants of the adapter; there is no attestation on this path. Independent from
 * EMBEDDING_PROVIDER, whose Gemini-via-OpenRouter guard is unchanged.
 */
export interface OpenRouterEmbeddingV2Config {
  apiKey: string;
  baseUrl: string;
  /** provider.only for v2: required, no default, separate from the v1 pin. */
  providerOnly: string[];
}

export interface LlmConfig {
  chatProvider: LlmProviderKind;
  limits: LlmGatewayLimits;
  embeddingProvider: LlmProviderKind;
  /** null unless LLM_CHAT_PROVIDER=openrouter. */
  openrouter: OpenRouterConfig | null;
  /** null unless EMBEDDING_PROVIDER=openrouter (ALY-37.9). */
  embeddingGateway: OpenRouterEmbeddingGatewayConfig | null;
  /** null unless EMBEDDING_V2_PROVIDER=openrouter (ALY-38.7). */
  embeddingV2: OpenRouterEmbeddingV2Config | null;
  /**
   * Vector space that search reads and that a save must write (ALY-38.5, AC-08).
   * "v1" unless EMBEDDING_ACTIVE_VERSION=v2; changes only through deploy config.
   */
  embeddingActiveVersion: EmbeddingVersion;
  /** Null on a self-hosted server (ALY-377 AC-14). */
  aiBudget: AiBudgetConfig | null;
}

export interface LoadLlmConfigOptions {
  /** Overrides the committed attestation locations (tests). */
  attestation?: { recordPath: string; reportPath: string };
}

export const DEFAULT_EMBEDDING_CANARY_FAILURES = 3;
export const DEFAULT_EMBEDDING_CANARY_INTERVAL_MS = 60_000;

export class LlmConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmConfigError";
  }
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._:-]+$/;
const PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,60}$/;

/** Provider names are compared slug-style: "Google Vertex" == "google-vertex". */
export function normalizeProvider(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  if (v === undefined) return undefined;
  const t = v.trim();
  return t === "" ? undefined : t;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = optional(env, name);
  if (!v) throw new LlmConfigError(`${name} is required`);
  return v;
}

function flag(env: NodeJS.ProcessEnv, name: string): LlmProviderKind {
  const v = optional(env, name) ?? "direct";
  if (v !== "direct" && v !== "openrouter") {
    throw new LlmConfigError(`${name} must be "direct" or "openrouter"`);
  }
  return v;
}

function list(env: NodeJS.ProcessEnv, name: string, re: RegExp): string[] {
  const v = optional(env, name);
  if (!v) return [];
  const items = v.split(",").map((s) => s.trim());
  if (items.some((s) => !re.test(s))) throw new LlmConfigError(`${name} has an invalid entry`);
  return [...new Set(items)];
}

function price(env: NodeJS.ProcessEnv, name: string): number {
  const raw = required(env, name);
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new LlmConfigError(`${name} must be a positive number`);
  return n;
}

function bool(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = optional(env, name);
  if (v === undefined || v === "false") return false;
  if (v === "true") return true;
  throw new LlmConfigError(`${name} must be "true" or "false"`);
}

function parseChat(env: NodeJS.ProcessEnv): OpenRouterChatConfig {
  const model = required(env, "OPENROUTER_MODEL");
  if (!MODEL_RE.test(model)) throw new LlmConfigError("OPENROUTER_MODEL is not a valid model id");
  const fallbacks = list(env, "OPENROUTER_FALLBACK_MODELS", MODEL_RE).filter((m) => m !== model);
  const providerOnly = list(env, "OPENROUTER_PROVIDER_ONLY", PROVIDER_RE);
  if (providerOnly.length === 0) throw new LlmConfigError("OPENROUTER_PROVIDER_ONLY is required");

  // D-31: provider.only is request-wide, so fallbacks are sent only when the
  // operator attests (after the per-model zdr check) that the pinned list
  // serves every one of them; otherwise `models` is dropped.
  const models = bool(env, "OPENROUTER_FALLBACKS_VERIFIED") ? fallbacks : [];

  const reasoning = optional(env, "OPENROUTER_REASONING") ?? "low";
  if (reasoning !== "none" && reasoning !== "low") {
    throw new LlmConfigError('OPENROUTER_REASONING must be "none" or "low"');
  }

  return {
    model,
    models,
    providerOnly,
    allowedModels: [model, ...models],
    maxPrice: {
      prompt: price(env, "OPENROUTER_MAX_PRICE_PROMPT"),
      completion: price(env, "OPENROUTER_MAX_PRICE_COMPLETION"),
    },
    reasoning,
  };
}

/** Plain decimal only: hex ("0x20"), exponent ("1e3"), signs and spaces are rejected. */
const DECIMAL_RE = /^\d+(\.\d+)?$/;

function num(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  range: { min: number; max: number; int?: boolean; minExclusive?: boolean },
): number {
  const raw = optional(env, name);
  if (raw === undefined) return fallback;
  const n = DECIMAL_RE.test(raw) ? Number(raw) : NaN;
  const okLow = range.minExclusive ? n > range.min : n >= range.min;
  const ok =
    Number.isFinite(n) && okLow && n <= range.max && (!range.int || Number.isInteger(n));
  if (!ok) {
    throw new LlmConfigError(
      `${name} must be a plain ${range.int ? "integer" : "number"} ` +
        `${range.minExclusive ? ">" : ">="} ${range.min} and <= ${range.max}`,
    );
  }
  return n;
}

/**
 * AI_BUDGET_MODE: "count" (default) only counts, "enforce" also refuses. A self-hosted server has no budget. The numbers have
 * no default: they are set on the server.
 */
function parseAiBudget(env: NodeJS.ProcessEnv): AiBudgetConfig | null {
  const mode = optional(env, "AI_BUDGET_MODE") ?? "count";
  if (mode !== "count" && mode !== "enforce") throw new LlmConfigError('AI_BUDGET_MODE must be "count" or "enforce"');
  if (parseDeploymentMode(env.ALLYE_DEPLOYMENT) === "self_hosted") return null;
  const limits = {
    free: budgetLimit(env, "AI_BUDGET_DAILY_FREE"),
    freeNew: budgetLimit(env, "AI_BUDGET_DAILY_FREE_NEW"),
    freeTotal: budgetLimit(env, "AI_BUDGET_DAILY_FREE_TOTAL"),
    perPerson: budgetLimit(env, "AI_BUDGET_DAILY_PER_PERSON"),
  };
  const missing = Object.values(limits).filter((limit) => limit === undefined).length;
  if (missing > 0 && (mode === "enforce" || missing < 4)) {
    throw new LlmConfigError("AI_BUDGET_DAILY_FREE, AI_BUDGET_DAILY_FREE_NEW, AI_BUDGET_DAILY_FREE_TOTAL and AI_BUDGET_DAILY_PER_PERSON are required together");
  }
  // Same reading as SmartMemoryService: everything except "false" turns it on
  const rerank = env["RERANK_ENABLED"];
  if (mode === "enforce" && rerank !== undefined && rerank.toLowerCase() !== "false") {
    throw new LlmConfigError("AI_BUDGET_MODE=enforce needs RERANK_ENABLED=false, because its use is not counted");
  }
  return { mode, limits: missing > 0 ? null : (limits as AiBudgetLimits) };
}

function budgetLimit(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const limit = num(env, name, -1, { min: 0, max: 1_000_000_000_000, int: true });
  return limit < 0 ? undefined : limit;
}

function parseLimits(env: NodeJS.ProcessEnv): LlmGatewayLimits {
  const d = DEFAULT_GATEWAY_LIMITS;
  const embeddingBoundMs = num(env, "EMBEDDING_BOUND_MS", d.embeddingBoundMs, {
    min: 1,
    max: 60_000,
    int: true,
  });
  // The default follows a smaller full bound; an explicit value above it fails boot.
  const embeddingV2PreflipBoundMs = num(
    env,
    "EMBEDDING_V2_PREFLIP_BOUND_MS",
    Math.min(d.embeddingV2PreflipBoundMs, embeddingBoundMs),
    { min: 1, max: 60_000, int: true },
  );
  if (embeddingV2PreflipBoundMs > embeddingBoundMs) {
    throw new LlmConfigError(
      "EMBEDDING_V2_PREFLIP_BOUND_MS must be <= EMBEDDING_BOUND_MS",
    );
  }
  return {
    maxConcurrent: num(env, "LLM_LIMITER_MAX_CONCURRENT", d.maxConcurrent, { min: 1, max: 1000, int: true }),
    maxQueue: num(env, "LLM_LIMITER_MAX_QUEUE", d.maxQueue, { min: 0, max: 10_000, int: true }),
    retryAfterMs: num(env, "LLM_LIMITER_RETRY_AFTER_MS", d.retryAfterMs, { min: 1, max: 60_000, int: true }),
    tenantMaxShare: num(env, "LLM_TENANT_MAX_SHARE", d.tenantMaxShare, { min: 0, max: 1, minExclusive: true }),
    embeddingBoundMs,
    embeddingBatchBoundMs: num(env, "EMBEDDING_BATCH_BOUND_MS", d.embeddingBatchBoundMs, {
      min: 1,
      max: 600_000,
      int: true,
    }),
    embeddingV2PreflipBoundMs,
    holdBoundMs: num(env, "LLM_HOLD_BOUND_MS", d.holdBoundMs, { min: 1, max: 600_000, int: true }),
  };
}

const ATTESTATION_HINT: Record<AttestationErrorCode, string> = {
  missing_record:
    `EMBEDDING_PROVIDER=openrouter needs the committed attestation record ${EMBEDDING_ATTESTATION_RECORD_PATH} ` +
    "(ALY-37.9): run a parity check and commit its record and report, or set EMBEDDING_PROVIDER=direct",
  invalid_record:
    `EMBEDDING_PROVIDER=openrouter: the attestation record ${EMBEDDING_ATTESTATION_RECORD_PATH} is malformed`,
  missing_report:
    `EMBEDDING_PROVIDER=openrouter: the parity report ${EMBEDDING_PARITY_REPORT_PATH} is missing`,
  report_not_measured:
    `EMBEDDING_PROVIDER=openrouter: ${EMBEDDING_PARITY_REPORT_PATH} is not status measured`,
  report_header_mismatch:
    `EMBEDDING_PROVIDER=openrouter: the front matter of ${EMBEDDING_PARITY_REPORT_PATH} does not name the model and config of ${EMBEDDING_ATTESTATION_RECORD_PATH}`,
  report_hash_mismatch:
    `EMBEDDING_PROVIDER=openrouter: ${EMBEDDING_PARITY_REPORT_PATH} does not match the hash in ${EMBEDDING_ATTESTATION_RECORD_PATH}`,
  config_hash_mismatch:
    `EMBEDDING_PROVIDER=openrouter: the attestation does not match the active embedding config; ` +
    "check OPENROUTER_EMBEDDING_MODEL, OPENROUTER_EMBEDDING_PROVIDER_ONLY and OPENROUTER_EMBEDDING_TASK_TYPE_FIELD",
};

/** Non-secret embedding gateway variables plus the key; no attestation involved. */
export interface OpenRouterEmbeddingSettings {
  apiKey: string;
  model: string;
  providerOnly: string[];
  /** null only when `taskTypeFieldOptional` (the parity script reports it as a failed gate). */
  taskTypeField: string | null;
  canaryFailures: number;
  canaryIntervalMs: number;
}

export function parseEmbeddingGatewaySettings(
  env: NodeJS.ProcessEnv,
  o: { taskTypeFieldOptional?: boolean } = {},
): OpenRouterEmbeddingSettings {
  const apiKey = required(env, "OPENROUTER_API_KEY");
  if (/\s/.test(apiKey)) throw new LlmConfigError("OPENROUTER_API_KEY must not contain whitespace");
  const model = required(env, "OPENROUTER_EMBEDDING_MODEL");
  // The stored label is `or:<model>` in a VarChar(50): the id is capped at 47.
  if (!MODEL_RE.test(model) || model.length > MAX_MODEL_ID_LENGTH) {
    throw new LlmConfigError(
      `OPENROUTER_EMBEDDING_MODEL is not a valid model id (at most ${MAX_MODEL_ID_LENGTH} characters)`,
    );
  }
  const providerOnly = list(env, "OPENROUTER_EMBEDDING_PROVIDER_ONLY", PROVIDER_RE);
  if (providerOnly.length === 0) {
    throw new LlmConfigError("OPENROUTER_EMBEDDING_PROVIDER_ONLY is required");
  }
  let taskTypeField: string | null = optional(env, "OPENROUTER_EMBEDDING_TASK_TYPE_FIELD") ?? null;
  if (taskTypeField === null && !o.taskTypeFieldOptional) {
    throw new LlmConfigError("OPENROUTER_EMBEDDING_TASK_TYPE_FIELD is required");
  }
  if (taskTypeField !== null && !isAllowedTaskTypeField(taskTypeField)) {
    throw new LlmConfigError("OPENROUTER_EMBEDDING_TASK_TYPE_FIELD is not a valid field name");
  }
  const canaryFailures = num(env, "EMBEDDING_CANARY_FAILURES", DEFAULT_EMBEDDING_CANARY_FAILURES, {
    min: 1,
    max: 100,
    int: true,
  });
  const canaryIntervalMs = num(
    env,
    "EMBEDDING_CANARY_INTERVAL_MS",
    DEFAULT_EMBEDDING_CANARY_INTERVAL_MS,
    { min: 1000, max: 3_600_000, int: true },
  );
  taskTypeField = taskTypeField ?? null;
  return { apiKey, model, providerOnly, taskTypeField, canaryFailures, canaryIntervalMs };
}

function parseEmbeddingGateway(
  env: NodeJS.ProcessEnv,
  opts: LoadLlmConfigOptions,
): OpenRouterEmbeddingGatewayConfig {
  // The repo ships without a record: a flip without one fails here, naming
  // the record path and the parity script, never a value.
  const paths = opts.attestation ?? {
    recordPath: path.resolve(process.cwd(), EMBEDDING_ATTESTATION_RECORD_PATH),
    reportPath: path.resolve(process.cwd(), EMBEDDING_PARITY_REPORT_PATH),
  };
  const st = parseEmbeddingGatewaySettings(env);
  const taskTypeField = st.taskTypeField as string;

  let attestation: EmbeddingAttestation;
  try {
    attestation = validateEmbeddingAttestation({
      ...paths,
      active: {
        model: st.model,
        dimensions: EMBEDDING_DIMENSIONS,
        providerOnly: st.providerOnly.map(normalizeProvider),
        taskTypeField,
      },
    });
  } catch (e) {
    const code = e instanceof AttestationError ? e.code : "invalid_record";
    throw new LlmConfigError(ATTESTATION_HINT[code]);
  }
  return {
    apiKey: st.apiKey,
    baseUrl: OPENROUTER_BASE_URL,
    model: st.model,
    providerOnly: st.providerOnly,
    taskTypeField,
    canaryFailures: st.canaryFailures,
    canaryIntervalMs: st.canaryIntervalMs,
    attestation,
  };
}

function parseEmbeddingV2(env: NodeJS.ProcessEnv): OpenRouterEmbeddingV2Config | null {
  const kind = optional(env, "EMBEDDING_V2_PROVIDER") ?? "none";
  if (kind === "none") return null;
  if (kind !== "openrouter") {
    throw new LlmConfigError('EMBEDDING_V2_PROVIDER must be "none" or "openrouter"');
  }
  const apiKey = required(env, "OPENROUTER_API_KEY");
  if (/\s/.test(apiKey)) throw new LlmConfigError("OPENROUTER_API_KEY must not contain whitespace");
  const providerOnly = list(env, "OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY", PROVIDER_RE);
  if (providerOnly.length === 0) {
    throw new LlmConfigError(
      "OPENROUTER_EMBEDDING_V2_PROVIDER_ONLY is required when EMBEDDING_V2_PROVIDER=openrouter",
    );
  }
  return { apiKey, baseUrl: OPENROUTER_BASE_URL, providerOnly };
}

/**
 * EMBEDDING_ACTIVE_VERSION: exact "v1" | "v2" (trimmed; empty = "v1"). v2 needs
 * the v2 path to exist, otherwise no query could be embedded and every search
 * would fail: that is a boot error. Coverage of the v2 column is deliberately
 * NOT checked here (a gauge and the flip command own it, ALY-38.11).
 */
function parseActiveVersion(
  env: NodeJS.ProcessEnv,
  embeddingV2: OpenRouterEmbeddingV2Config | null,
): EmbeddingVersion {
  const v = optional(env, "EMBEDDING_ACTIVE_VERSION") ?? "v1";
  if (v !== "v1" && v !== "v2") {
    throw new LlmConfigError('EMBEDDING_ACTIVE_VERSION must be "v1" or "v2"');
  }
  if (v === "v2" && embeddingV2 === null) {
    throw new LlmConfigError(
      'EMBEDDING_ACTIVE_VERSION=v2 requires EMBEDDING_V2_PROVIDER=openrouter',
    );
  }
  return v;
}

export function loadLlmConfig(
  env: NodeJS.ProcessEnv = process.env,
  opts: LoadLlmConfigOptions = {},
): LlmConfig {
  const chatProvider = flag(env, "LLM_CHAT_PROVIDER");
  const embeddingProvider = flag(env, "EMBEDDING_PROVIDER");
  const limits = parseLimits(env);
  const aiBudget = parseAiBudget(env);
  // `direct` never touches the attestation record or its variables (AC-17).
  const embeddingGateway =
    embeddingProvider === "openrouter" ? parseEmbeddingGateway(env, opts) : null;
  // Own parse, no attestation: the v2 path boots without the ALY-37 record.
  const embeddingV2 = parseEmbeddingV2(env);
  const embeddingActiveVersion = parseActiveVersion(env, embeddingV2);
  if (chatProvider === "direct") {
    return {
      chatProvider,
      embeddingProvider,
      limits,
      openrouter: null,
      embeddingGateway,
      embeddingV2,
      embeddingActiveVersion,
      aiBudget,
    };
  }
  const apiKey = required(env, "OPENROUTER_API_KEY");
  if (/\s/.test(apiKey)) throw new LlmConfigError("OPENROUTER_API_KEY must not contain whitespace");
  // Keyed with its own secret: OpenRouter holds the api key, so a key-derived
  // pseudonym would be reproducible by the receiving third party.
  const userHashSalt = required(env, "OPENROUTER_USER_HASH_SALT");
  if (/\s/.test(userHashSalt) || userHashSalt.length < 16) {
    throw new LlmConfigError(
      "OPENROUTER_USER_HASH_SALT must be at least 16 characters without whitespace",
    );
  }
  return {
    chatProvider,
    embeddingProvider,
    limits,
    embeddingGateway,
    embeddingV2,
    embeddingActiveVersion,
    aiBudget,
    openrouter: {
      apiKey,
      baseUrl: OPENROUTER_BASE_URL,
      userHashSalt,
      chat: parseChat(env),
    },
  };
}
