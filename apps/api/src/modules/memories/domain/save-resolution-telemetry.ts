/**
 * Save-resolution telemetry (ALY-37.8, AC-18, NFR-04, D-37).
 *
 * Pure and dependency free. Everything that can end up in the
 * `memory_save_resolution` log line passes through the builders here, which
 * keep ONLY closed enums, safe ids (charset + length cap) and finite numbers.
 * A hostile value from an adapter (newlines, quotes, tokens, memory text)
 * collapses to a fixed marker or null: it can never reach the log.
 *
 * No I/O, no throwing: a malformed sample produces a sanitized step, never an
 * exception on the save's hot path.
 *
 * COST CAVEAT (observability only, no decision reads it): a model call that is
 * still in flight when the save ends early (or the deadline fires) is recorded
 * as `aborted` with NO usage and NO cost, although the provider may still bill
 * it. Per-save totals and the tenant/team day aggregate can therefore
 * UNDERCOUNT the real spend; the provider invoice and the gateway's own spend
 * cap are the source of truth.
 */

/** The steps of a save, in canonical report order. */
export const SAVE_STEPS = [
  "embedding",
  "candidate_search",
  "sector",
  "resolver",
  "relations",
  "twin_check",
  "write",
] as const;
export type SaveStep = (typeof SAVE_STEPS)[number];

export const SAVE_STEP_OUTCOMES = [
  "ok",
  // never started (deadline already passed, nothing to do)
  "skipped",
  // started and then cut by an early exit or the deadline; the provider may
  // still bill it, so its cost is unknown (see the header note)
  "aborted",
  "failed",
  "degraded",
  "cache_hit",
] as const;
export type SaveStepOutcome = (typeof SAVE_STEP_OUTCOMES)[number];

/**
 * Closed error classes: the LlmError and EmbeddingError kinds plus a few fixed
 * class names of our own. Never a message, never provider text.
 */
export const SAVE_ERROR_CLASSES = [
  // LlmErrorKind
  "RateLimited",
  "QuotaExceeded",
  "UpstreamError",
  "Timeout",
  "Aborted",
  "InvalidOutput",
  "NoEndpoints",
  "ServedModelMismatch",
  "ConfigError",
  // EmbeddingErrorKind (the rest are shared with the list above)
  "Unavailable",
  "InvalidVector",
  "NotConfigured",
  // fixed names of our own
  "DeadlineExceeded",
  "QueueFull",
  "LockTimeout",
  "Unexpected",
] as const;
export type SaveErrorClass = (typeof SAVE_ERROR_CLASSES)[number];

export const SAVE_FINISH_REASONS = [
  "stop",
  "length",
  "refusal",
  "content_filter",
  "other",
] as const;
export type SaveFinishReason = (typeof SAVE_FINISH_REASONS)[number];

export interface StepTokens {
  input: number | null;
  output: number | null;
  reasoning: number | null;
  total: number | null;
}

export interface SaveStepTelemetry {
  step: SaveStep;
  durationMs: number;
  outcome: SaveStepOutcome;
  errorClass: SaveErrorClass | null;
  /** LLM/embedding steps only. */
  requestedModel?: string | null;
  servedModel?: string | null;
  servedProvider?: string | null;
  tokens?: StepTokens;
  costUsd?: number | null;
  finishReason?: SaveFinishReason | null;
}

/**
 * What an LLM-backed step reports about ONE port call. Deliberately untyped
 * values: they come from adapters and are sanitized by buildStep.
 */
export interface LlmCallSample {
  cacheHit?: boolean;
  requestedModel?: unknown;
  servedModel?: unknown;
  servedProvider?: unknown;
  usage?: {
    inputTokens?: unknown;
    outputTokens?: unknown;
    reasoningTokens?: unknown;
    totalTokens?: unknown;
  } | null;
  costUsd?: unknown;
  finishReason?: unknown;
  /** Closed kind or a fixed class name; anything else becomes "Unexpected". */
  errorClass?: unknown;
}

export type LlmCallObserver = (sample: LlmCallSample) => void;

/** Calls an observer without ever letting it throw into the caller. */
export function reportCall(
  observer: LlmCallObserver | undefined,
  sample: LlmCallSample,
): void {
  if (!observer) return;
  try {
    observer(sample);
  } catch {
    // Telemetry never affects the save.
  }
}

/**
 * Runs one port call and reports its sample (usage, cost, models, finish
 * reason) or its closed error class to the observer, then returns the result
 * or rethrows the SAME error untouched. With no observer it is a plain call.
 */
export async function observeLlmCall<
  R extends {
    usage?: LlmCallSample["usage"];
    costUsd?: unknown;
    requestedModel?: unknown;
    servedModel?: unknown;
    servedProvider?: unknown;
    finishReason?: unknown;
  },
>(observer: LlmCallObserver | undefined, call: () => Promise<R>): Promise<R> {
  if (!observer) return call();
  let result: R;
  try {
    result = await call();
  } catch (err) {
    reportCall(observer, { errorClass: errorClassOf(err) });
    throw err;
  }
  reportCall(observer, {
    requestedModel: result?.requestedModel,
    servedModel: result?.servedModel,
    servedProvider: result?.servedProvider,
    usage: result?.usage,
    costUsd: result?.costUsd,
    finishReason: result?.finishReason,
  });
  return result;
}

/**
 * The closed error class of a thrown value: LlmError / EmbeddingError kind or
 * HTTP status, never its message.
 */
export function errorClassOf(err: unknown): SaveErrorClass {
  // Total: it runs inside catch blocks right before the original error is
  // rethrown, so a throwing getter or a Proxy must never replace that error.
  try {
    if (err === null || typeof err !== "object") return "Unexpected";
    const e = err as { kind?: unknown; name?: unknown; status?: unknown };
    if (
      typeof e.kind === "string" &&
      (e.name === "LlmError" || e.name === "EmbeddingError")
    ) {
      return closedErrorClass(e.kind);
    }
    const status =
      typeof (err as { getStatus?: unknown }).getStatus === "function"
        ? (err as { getStatus: () => unknown }).getStatus()
        : e.status;
    if (status === 429) return "RateLimited";
    if (status === 503) return "Unavailable";
    return "Unexpected";
  } catch {
    return "Unexpected";
  }
}

function closedErrorClass(value: unknown): SaveErrorClass {
  return typeof value === "string" &&
    (SAVE_ERROR_CLASSES as readonly string[]).includes(value)
    ? (value as SaveErrorClass)
    : "Unexpected";
}

/** Same charset/length cap the adapters use for model and provider ids. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,79}$/;
export const INVALID_ID_MARKER = "invalid";

/** null when absent; "invalid" when present but not a safe id. */
export function sanitizeId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && SAFE_ID.test(value)
    ? value
    : INVALID_ID_MARKER;
}

/** Cap of any single counter: far above any real token count, below 2^53. */
const MAX_COUNT = 1_000_000_000;

function sanitizeCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return null;
  return Math.min(Math.floor(value), MAX_COUNT);
}

const MAX_COST_USD = 1_000_000;

function sanitizeCost(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.min(roundUsd(value), MAX_COST_USD);
}

/** Avoids float noise in sums and keeps the line short. */
export function roundUsd(value: number): number {
  return Math.round(value * 1e9) / 1e9;
}

/** Duration in whole ms, never negative or non-finite. */
export function sanitizeDurationMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.min(Math.floor(value), MAX_COUNT);
}

function sanitizeFinishReason(value: unknown): SaveFinishReason | null {
  if (value === undefined || value === null) return null;
  return typeof value === "string" &&
    (SAVE_FINISH_REASONS as readonly string[]).includes(value)
    ? (value as SaveFinishReason)
    : "other";
}

export interface RawStep {
  step: SaveStep;
  durationMs: unknown;
  outcome: SaveStepOutcome;
  /** Raw error class candidate (closed set enforced). */
  errorClass?: unknown;
  /** Present for LLM and embedding steps. */
  llm?: LlmCallSample;
}

/** Builds ONE sanitized step. Never throws. */
export function buildStep(raw: RawStep): SaveStepTelemetry {
  const outcome = (SAVE_STEP_OUTCOMES as readonly string[]).includes(
    raw.outcome,
  )
    ? raw.outcome
    : "failed";
  const step: SaveStepTelemetry = {
    step: (SAVE_STEPS as readonly string[]).includes(raw.step)
      ? raw.step
      : "write",
    durationMs: sanitizeDurationMs(raw.durationMs),
    outcome,
    errorClass:
      raw.errorClass === undefined || raw.errorClass === null
        ? null
        : closedErrorClass(raw.errorClass),
  };
  const llm = raw.llm;
  if (llm) {
    step.requestedModel = sanitizeId(llm.requestedModel);
    step.servedModel = sanitizeId(llm.servedModel);
    step.servedProvider = sanitizeId(llm.servedProvider);
    const usage = llm.usage ?? null;
    step.tokens = {
      input: sanitizeCount(usage?.inputTokens),
      output: sanitizeCount(usage?.outputTokens),
      reasoning: sanitizeCount(usage?.reasoningTokens),
      total: sanitizeCount(usage?.totalTokens),
    };
    step.costUsd = sanitizeCost(llm.costUsd);
    step.finishReason = sanitizeFinishReason(llm.finishReason);
  }
  return step;
}

export interface SaveTotals {
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
}

function sumOrNull(values: Array<number | null | undefined>): number | null {
  let sum = 0;
  let any = false;
  for (const v of values) {
    if (typeof v === "number") {
      sum += v;
      any = true;
    }
  }
  return any ? sum : null;
}

/** Totals over the sanitized steps; a field no step reported stays null. */
export function buildTotals(
  steps: readonly SaveStepTelemetry[],
  durationMs: unknown,
): SaveTotals {
  const cost = sumOrNull(steps.map((s) => s.costUsd));
  return {
    durationMs: sanitizeDurationMs(durationMs),
    inputTokens: sumOrNull(steps.map((s) => s.tokens?.input)),
    outputTokens: sumOrNull(steps.map((s) => s.tokens?.output)),
    reasoningTokens: sumOrNull(steps.map((s) => s.tokens?.reasoning)),
    costUsd: cost === null ? null : roundUsd(cost),
  };
}

/** Hard cap of recorded steps per save (a few repeated repairs at most). */
const MAX_STEPS = 16;

/**
 * Per-save collector. `now` is the SaveDeadline clock, so durations follow the
 * same (injectable) time source as the deadline. record() never throws.
 */
export class SaveTelemetryCollector {
  private readonly recorded: SaveStepTelemetry[] = [];

  constructor(private readonly now: () => number) {}

  /** Start stamp of a step. */
  start(): number {
    try {
      return this.now();
    } catch {
      return 0;
    }
  }

  has(step: SaveStep): boolean {
    return this.recorded.some((s) => s.step === step);
  }

  record(
    step: SaveStep,
    startedAt: number,
    fields: {
      outcome: SaveStepOutcome;
      errorClass?: unknown;
      llm?: LlmCallSample;
    },
  ): void {
    try {
      if (this.recorded.length >= MAX_STEPS) return;
      this.recorded.push(
        buildStep({
          step,
          durationMs: this.now() - startedAt,
          outcome: fields.outcome,
          errorClass: fields.errorClass,
          llm: fields.llm,
        }),
      );
    } catch {
      // Telemetry never affects the save.
    }
  }

  /** Steps in canonical order (stable inside the same step). */
  steps(): SaveStepTelemetry[] {
    const order = (s: SaveStep) => SAVE_STEPS.indexOf(s);
    return this.recorded
      .map((s, i) => ({ s, i }))
      .sort((a, b) => order(a.s.step) - order(b.s.step) || a.i - b.i)
      .map(({ s }) => s);
  }
}

/** The running cost of one id inside the current UTC day. */
export interface CostAggregateEntry {
  id: string;
  dayUsd: number;
}

/** Fields added to the log line by the aggregator. */
export interface CostAggregateSnapshot {
  /** UTC day of the totals, YYYY-MM-DD. */
  day: string;
  tenant: CostAggregateEntry | null;
  team: CostAggregateEntry | null;
}

export const COST_AGGREGATOR_MAX_ENTRIES = 1000;

interface AggregateSlot {
  day: string;
  usd: number;
}

/**
 * Bounded, process-local running cost per tenant and per team for the current
 * UTC day. It is an observability aid, NOT a quota: it is per instance (a
 * horizontally scaled deployment sees one slice per process), resets at the
 * UTC day change and at a restart, and evicts the least recently used ids past
 * its cap. A null/invalid cost adds nothing. It can undercount (an `aborted`
 * in-flight call carries no cost; see the module header) and nothing reads it
 * to make a decision.
 */
export class SaveCostAggregator {
  private readonly slots = new Map<string, AggregateSlot>();

  constructor(
    private readonly opts: {
      now?: () => number;
      maxEntries?: number;
    } = {},
  ) {}

  private clock(): number {
    return (this.opts.now ?? Date.now)();
  }

  private today(): string {
    return new Date(this.clock()).toISOString().slice(0, 10);
  }

  private get maxEntries(): number {
    const n = this.opts.maxEntries ?? COST_AGGREGATOR_MAX_ENTRIES;
    return Number.isInteger(n) && n > 0 ? n : COST_AGGREGATOR_MAX_ENTRIES;
  }

  get size(): number {
    return this.slots.size;
  }

  private read(key: string, day: string): number {
    const slot = this.slots.get(key);
    return slot && slot.day === day ? slot.usd : 0;
  }

  private add(key: string, day: string, usd: number): number {
    const current = this.read(key, day);
    const next = roundUsd(current + usd);
    // LRU: re-insert as most recent, evict the oldest past the cap.
    this.slots.delete(key);
    this.slots.set(key, { day, usd: next });
    while (this.slots.size > this.maxEntries) {
      const oldest = this.slots.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.slots.delete(oldest);
    }
    return next;
  }

  /**
   * Adds the save's cost (when a finite number >= 0) to the tenant and to the
   * team, and returns the running day totals. Ids are sanitized; an unsafe id
   * is not tracked. Never throws.
   */
  record(input: {
    tenantId?: string | null;
    teamId?: string | null;
    costUsd: number | null;
  }): CostAggregateSnapshot {
    const day = this.today();
    const snapshot: CostAggregateSnapshot = { day, tenant: null, team: null };
    try {
      const tenantId = tracked(input.tenantId);
      const teamId = tracked(input.teamId);
      const cost = sanitizeCost(input.costUsd);
      const add = cost !== null && cost > 0;
      if (tenantId) {
        const key = `t:${tenantId}`;
        const usd = add ? this.add(key, day, cost) : this.read(key, day);
        snapshot.tenant = { id: tenantId, dayUsd: usd };
      }
      if (teamId) {
        const key = `m:${teamId}`;
        const usd = add ? this.add(key, day, cost) : this.read(key, day);
        snapshot.team = { id: teamId, dayUsd: usd };
      }
    } catch {
      // Telemetry never affects the save.
    }
    return snapshot;
  }
}

function tracked(id: string | null | undefined): string | null {
  const s = sanitizeId(id);
  return s === null || s === INVALID_ID_MARKER ? null : s;
}
