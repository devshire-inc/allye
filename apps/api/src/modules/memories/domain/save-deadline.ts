/**
 * End-to-end save deadline (ALY-37.7, AC-14/AC-22, D-35/D-37/D-38).
 *
 * One clock per save, started at request entry. Every LLM step gets the
 * REMAINING time as its timeout plus an AbortSignal that fires at the
 * deadline (adapters and the limiter free their slot on abort). Embedding is
 * NOT bound by this deadline: it is mandatory and has its own bound (the
 * EmbeddingPort retry bound), and a save only degrades after it completed.
 *
 * Time budget of a save (initial values): 20000 ms deadline + 500 ms
 * tolerance < 30000 ms MCP save timeout. The tolerance covers the DB work
 * that is never skipped (exact-duplicate twin check under the advisory lock
 * and the insert); the row-lock timeout of an UPDATE is clamped below the
 * remaining deadline (lockTimeoutMs).
 *
 * Pure: no Nest, no env access. The settings are validated at boot by the
 * SmartMemoryService constructor (parseSaveDeadlineSettings, assertWorstCaseBelowMcp).
 */

/** The MCP client's save timeout; the API deadline plus tolerance stays below it (AC-22). */
export const MCP_SAVE_TIMEOUT_MS = 30000;
export const DEFAULT_SAVE_DEADLINE_MS = 20000;
export const DEFAULT_SAVE_DEADLINE_TOLERANCE_MS = 500;

/**
 * An embedding that happens AFTER the resolver step (UPDATE pre-lock merge,
 * post-commit repair, noop repair) needs at least this much time left once the
 * tolerance is reserved; otherwise the step is skipped (UPDATE degrades to ADD,
 * repair leaves the vector NULL for the index route) so the save still ends
 * within deadline + tolerance (AC-14).
 */
export const MIN_EMBEDDING_BUDGET_MS = 1000;
/** Advisory-lock wait of the twin check when no deadline bounds it (Prisma interactive default). */
export const TWIN_LOCK_WAIT_DEFAULT_MS = 5000;
/**
 * The twin-check lock wait is never bounded below this, even past the
 * deadline (the check is never skipped), so it counts in the worst case.
 */
export const TWIN_LOCK_WAIT_FLOOR_MS = 1000;

export interface SaveDeadlineSettings {
  deadlineMs: number;
  toleranceMs: number;
}

export class SaveDeadlineConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SaveDeadlineConfigError";
  }
}

const INTEGER_RE = /^\d+$/;

function parseInteger(
  raw: unknown,
  name: string,
  fallback: number,
  min: number,
): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  let n = NaN;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string" && INTEGER_RE.test(raw)) n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) {
    // Names only: the offending value is never echoed.
    throw new SaveDeadlineConfigError(
      `${name} must be a plain integer number of milliseconds >= ${min}`,
    );
  }
  return n;
}

/**
 * Strict parse + AC-22 check. Unset/empty gives the default; hex, exponent,
 * signs, spaces and fractions are rejected; deadline + tolerance must stay
 * strictly below MCP_SAVE_TIMEOUT_MS.
 */
export function parseSaveDeadlineSettings(source: {
  deadlineMs?: unknown;
  toleranceMs?: unknown;
}): SaveDeadlineSettings {
  const deadlineMs = parseInteger(
    source.deadlineMs,
    "MEMORY_SAVE_DEADLINE_MS",
    DEFAULT_SAVE_DEADLINE_MS,
    1,
  );
  const toleranceMs = parseInteger(
    source.toleranceMs,
    "MEMORY_SAVE_DEADLINE_TOLERANCE_MS",
    DEFAULT_SAVE_DEADLINE_TOLERANCE_MS,
    0,
  );
  if (deadlineMs + toleranceMs >= MCP_SAVE_TIMEOUT_MS) {
    throw new SaveDeadlineConfigError(
      "MEMORY_SAVE_DEADLINE_MS plus MEMORY_SAVE_DEADLINE_TOLERANCE_MS must be below the MCP save timeout",
    );
  }
  return { deadlineMs, toleranceMs };
}

/**
 * The worst case of a save is deadline + max(tolerance, the
 * twin-lock wait floor) + one embedding bound; it must also stay below the MCP
 * save timeout. Names only.
 */
export function assertWorstCaseBelowMcp(
  settings: SaveDeadlineSettings,
  embeddingBoundMs: number,
): void {
  if (
    settings.deadlineMs +
      Math.max(settings.toleranceMs, TWIN_LOCK_WAIT_FLOOR_MS) +
      embeddingBoundMs >=
    MCP_SAVE_TIMEOUT_MS
  ) {
    throw new SaveDeadlineConfigError(
      "MEMORY_SAVE_DEADLINE_MS plus MEMORY_SAVE_DEADLINE_TOLERANCE_MS plus EMBEDDING_BOUND_MS must be below the MCP save timeout",
    );
  }
}

/**
 * MEMORY_SAVE_MERGED_DECISION is "true" or "false" (case-insensitive),
 * a boolean, or unset/empty (= false). Anything else fails the boot, naming the
 * variable only.
 */
export function parseMergedDecisionFlag(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === "") return false;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    if (raw.toLowerCase() === "true") return true;
    if (raw.toLowerCase() === "false") return false;
  }
  throw new SaveDeadlineConfigError(
    "MEMORY_SAVE_MERGED_DECISION must be true or false",
  );
}

export type DeadlineRace<T> = { timedOut: false; value: T } | { timedOut: true };

export interface SaveDeadlineOptions {
  /** Epoch ms of the request entry; defaults to now. */
  startedAt?: number;
  now?: () => number;
}

export class SaveDeadline {
  private readonly controller = new AbortController();
  private readonly deadlineAt: number;
  private readonly startedAtMs: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly settings: SaveDeadlineSettings,
    opts: SaveDeadlineOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    // A stamp in the future (clock skew) never extends the deadline.
    const now = this.now();
    this.startedAtMs = Math.min(opts.startedAt ?? now, now);
    this.deadlineAt = this.startedAtMs + settings.deadlineMs;
    const remaining = this.deadlineAt - this.now();
    if (remaining <= 0) {
      this.controller.abort();
    } else {
      this.timer = setTimeout(() => this.controller.abort(), remaining);
      // Never keep the process alive for a deadline timer.
      this.timer.unref?.();
    }
  }

  /** Fires at the deadline; hand it to every LLM step. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * ALY-37.8: the clock of this save, so step durations in telemetry share the
   * (injectable) time source of the deadline.
   */
  nowMs(): number {
    return this.now();
  }

  /** ALY-37.8: ms since the request entry (never negative). */
  elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAtMs);
  }

  remainingMs(): number {
    return Math.max(0, this.deadlineAt - this.now());
  }

  get expired(): boolean {
    return this.controller.signal.aborted || this.remainingMs() <= 0;
  }

  /** The REMAINING time as a step timeout: integer, at least 1 ms. */
  stepTimeoutMs(): number {
    return Math.max(1, Math.ceil(this.remainingMs()));
  }

  /**
   * Row-lock timeout of an UPDATE: the default clamped so that lock wait plus
   * the tolerance fits the remaining deadline; never below 1 ms.
   */
  lockTimeoutMs(defaultMs: number): number {
    const room = Math.floor(this.remainingMs() - this.settings.toleranceMs);
    return Math.max(1, Math.min(defaultMs, room));
  }

  /**
   * Budget of an embedding that runs after the resolver step: the bound clamped
   * to remaining - tolerance. `deadlineDriven` says the clamp (not the bound)
   * applies, so a failure there may degrade instead of 503. null = no room.
   */
  embeddingBudget(
    boundMs: number,
  ): { timeoutMs: number; deadlineDriven: boolean } | null {
    const room = Math.floor(this.remainingMs() - this.settings.toleranceMs);
    if (room < MIN_EMBEDDING_BUDGET_MS) return null;
    const timeoutMs = Math.min(boundMs, room);
    return { timeoutMs, deadlineDriven: timeoutMs < boundMs };
  }

  /**
   * Bound of the twin-check advisory-lock wait: min(default, max(1000,
   * remaining + tolerance)). Never skips the check, only bounds the wait.
   */
  twinLockWaitMs(defaultMs: number = TWIN_LOCK_WAIT_DEFAULT_MS): number {
    const room = Math.floor(this.remainingMs() + this.settings.toleranceMs);
    return Math.min(defaultMs, Math.max(TWIN_LOCK_WAIT_FLOOR_MS, room));
  }

  /** A signal that aborts with the deadline OR with `own` (early exit of a step). */
  childSignal(own: AbortSignal): AbortSignal {
    return AbortSignal.any([this.controller.signal, own]);
  }

  /**
   * Resolves with the promise's value, or `{ timedOut: true }` when the
   * deadline fires first. The abandoned promise keeps a no-op handler so a
   * late rejection is never an unhandled rejection.
   */
  race<T>(promise: Promise<T>): Promise<DeadlineRace<T>> {
    promise.then(
      () => undefined,
      () => undefined,
    );
    if (this.expired) return Promise.resolve({ timedOut: true });
    return new Promise<DeadlineRace<T>>((resolve, reject) => {
      const onAbort = () => resolve({ timedOut: true });
      this.controller.signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          this.controller.signal.removeEventListener("abort", onAbort);
          resolve({ timedOut: false, value });
        },
        (err) => {
          this.controller.signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  /** Clears the timer (call in finally); the signal never fires afterwards. */
  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
