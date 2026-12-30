import { appendFileSync } from "node:fs";

/**
 * Test metrics (ALY-54 AC-03, BR-02). A test that measures elapsed time RECORDS the duration and
 * asserts a load-independent property instead: an operation or statement count, or a ratio between
 * two input sizes with a generous margin. A slow or loaded runner must never fail a test.
 *
 * `recordMetric` prints ONE line, easy to grep in CI logs:
 *
 *   [metric] <name> <value> <unit>[ target=<target><unit>][ <key>=<value> ...]
 *
 * and appends the same line to the GitHub job summary when GITHUB_STEP_SUMMARY is set (best effort,
 * never throws). `target` is advisory (for example the NFR-01 500 ms p95): printed, never asserted.
 *
 * Shared contract of the ALY-54 slices: later slices may ADD exports; never change these.
 * No jest globals here: `npm run build` compiles this file with the application.
 */

/** Options of `recordMetric`. */
export interface MetricOptions {
  /** Advisory target printed next to the value; never asserted. */
  readonly target?: number;
  /** Context printed as `key=value` pairs (input sizes, sample counts, statement counts). */
  readonly context?: Readonly<Record<string, string | number | boolean>>;
}

const METRIC_PREFIX = "[metric]";

/** One token per field: whitespace would break the one-line format. */
function token(text: string): string {
  return text.trim().replace(/\s+/g, "_") || "_";
}

/** Integers as is; other values with 4 significant digits (a sub-microsecond duration stays visible). */
function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(4)));
}

/**
 * Prints one `[metric]` line (see the header) and returns it. `name` is a dotted identifier such as
 * `kb.pages.list-tree.10k`; `unit` is `ms`, `count`, `ratio`, `bytes` or any short unit.
 */
export function recordMetric(name: string, value: number, unit: string, options: MetricOptions = {}): string {
  const parts = [METRIC_PREFIX, token(name), formatNumber(value), token(unit)];
  if (options.target !== undefined) parts.push(`target=${formatNumber(options.target)}${token(unit)}`);
  for (const [key, raw] of Object.entries(options.context ?? {})) {
    parts.push(`${token(key)}=${typeof raw === "number" ? formatNumber(raw) : token(String(raw))}`);
  }
  const line = parts.join(" ");
  console.info(line);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    try {
      appendFileSync(summary, `- \`${line}\`\n`);
    } catch {
      // best effort: a metric never fails a test
    }
  }
  return line;
}

/** Runs `fn` once and returns its result with the elapsed wall-clock milliseconds (to record, not to assert). */
export function timeMs<T>(fn: () => T): { result: T; ms: number } {
  const started = process.hrtime.bigint();
  const result = fn();
  return { result, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

/** Async form of `timeMs`. */
export async function timeMsAsync<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = process.hrtime.bigint();
  const result = await fn();
  return { result, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

/** Median of a non-empty list (mean of the two middle values for an even length). */
export function median(values: readonly number[]): number {
  if (values.length === 0) throw new RangeError("median of an empty list");
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Options of `measureScaling`. */
export interface ScalingOptions {
  /** Timed rounds; the median of each side is kept (default 7). */
  readonly samples?: number;
  /** Untimed rounds first, so JIT and regexp tier-up do not land on one side (default 2). */
  readonly warmup?: number;
  /** Calls per timed sample (default 1); raised automatically until a small sample lasts `minSampleMs`. */
  readonly repeat?: number;
  /** Shortest small-side sample worth timing, in CPU milliseconds (default 1): fast functions get repeated. */
  readonly minSampleMs?: number;
  /**
   * The bound the caller asserts the ratio against. Optional; without it nothing changes. With it:
   * when the first two timed pairs both exceed 2 x maxRatio (a regression, not noise) the
   * measurement stops there instead of running every sample of a slow large side; a median ratio
   * just above maxRatio (up to 2 x) is measured once more and the second result is returned, so
   * noise has to hit twice to fail a test.
   */
  readonly maxRatio?: number;
}

/** Upper bound of the automatic repeat count of `measureScaling`. */
const MAX_REPEAT = 10_000;

/**
 * Result of `measureScaling`: median CPU milliseconds per call of each side, their ratio
 * `largeMs / smallMs` and the calls per sample.
 */
export interface Scaling {
  readonly smallMs: number;
  readonly largeMs: number;
  readonly ratio: number;
  readonly repeat: number;
}

/** CPU time of this process (user + system) in milliseconds: time spent waiting for a core is not counted. */
function cpuMs(): number {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}

/**
 * Measures how the cost of a function grows between two input sizes. `small` and `large` run in
 * ALTERNATING rounds and each sample is CPU time, not wall time: a busy runner that preempts this
 * process does not inflate one side (measured on two cores shared with four busy loops: wall-clock
 * ratios of linear 8x shapes reached 32-41x, CPU-time ratios stayed under 11x). Returns the median per call
 * of each side and their ratio. Assert the ratio with a margin a linear implementation keeps while a
 * quadratic one cannot (for example 8x the input: linear about 8, quadratic about 64, assert under
 * 32). A function too fast to time once is repeated inside each sample (same count on both sides)
 * so a small sample lasts `minSampleMs`.
 */
export function measureScaling(small: () => unknown, large: () => unknown, options: ScalingOptions = {}): Scaling {
  const samples = Math.max(1, options.samples ?? 7);
  const warmup = Math.max(0, options.warmup ?? 2);
  const minSampleMs = options.minSampleMs ?? 1;
  let repeat = Math.max(1, options.repeat ?? 1);
  const sample = (fn: () => unknown): number => {
    const started = cpuMs();
    for (let i = 0; i < repeat; i += 1) fn();
    return (cpuMs() - started) / repeat;
  };
  for (let i = 0; i < warmup; i += 1) {
    sample(small);
    sample(large);
  }
  const perCall = sample(small);
  if (perCall * repeat < minSampleMs) repeat = Math.min(MAX_REPEAT, Math.ceil(minSampleMs / Math.max(perCall, 1e-6)));
  const ratioOf = (smallMs: number, largeMs: number): number => largeMs / Math.max(smallMs, 1e-6);
  const stopAbove = options.maxRatio === undefined ? Infinity : 2 * options.maxRatio;
  const measure = (): Scaling => {
    const smallSamples: number[] = [];
    const largeSamples: number[] = [];
    for (let i = 0; i < samples; i += 1) {
      smallSamples.push(sample(small));
      largeSamples.push(sample(large));
      // two timed pairs far above the bound: a regression, the remaining slow samples add nothing
      if (i === 1 && smallSamples.every((smallMs, j) => ratioOf(smallMs, largeSamples[j]) > stopAbove)) break;
    }
    const smallMs = median(smallSamples);
    const largeMs = median(largeSamples);
    return { smallMs, largeMs, ratio: ratioOf(smallMs, largeMs), repeat };
  };
  const first = measure();
  const justAbove = options.maxRatio !== undefined && first.ratio > options.maxRatio && first.ratio <= stopAbove;
  return justAbove ? measure() : first;
}

/** Records a `measureScaling` result as one `ratio` metric with both medians (CPU ms per call) as context. */
export function recordScaling(name: string, scaling: Scaling, context: MetricOptions["context"] = {}): string {
  return recordMetric(name, scaling.ratio, "ratio", {
    context: { ...context, smallMs: scaling.smallMs, largeMs: scaling.largeMs, repeat: scaling.repeat },
  });
}

/** One call recorded by a `StatementCounter`. */
export interface RecordedStatement {
  /** Method path on the wrapped client: `$queryRaw`, `$executeRaw`, `specAnchor.updateMany`, ... */
  readonly method: string;
  /** SQL text when the first argument carries it (`Prisma.sql`, a tagged template or a raw string). */
  readonly sql?: string;
}

/** Counts the statements a Prisma-like client receives (see `createStatementCounter`). */
export interface StatementCounter {
  /** Calls recorded since the counter was created or last reset, in call order (a live view: copy it to keep it). */
  readonly statements: readonly RecordedStatement[];
  /** `statements.length`. */
  readonly count: number;
  /**
   * A proxy of `client` (a PrismaClient, a transaction client or any `$queryRaw`/`$executeRaw`
   * holder) that records every method call on it or on its nested objects (model delegates) as
   * one statement, then forwards the call unchanged. Several clients may share one counter.
   */
  wrap<T extends object>(client: T): T;
  /** Forgets the recorded statements. */
  reset(): void;
}

function sqlOf(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") return first;
  if (Array.isArray(first)) {
    const parts: unknown[] = first;
    return parts.every((part): part is string => typeof part === "string") ? parts.join("?") : undefined;
  }
  if (first !== null && typeof first === "object" && "sql" in first) {
    const sql: unknown = (first as { sql: unknown }).sql;
    return typeof sql === "string" ? sql : undefined;
  }
  return undefined;
}

/** Statement counter for load-independent assertions on database work (single statement, count independent of input size). */
export function createStatementCounter(): StatementCounter {
  const statements: RecordedStatement[] = [];

  const wrapAt = <T extends object>(target: T, path: string): T =>
    new Proxy(target, {
      get(object, property) {
        const value: unknown = Reflect.get(object, property, object);
        if (typeof property === "symbol") return value;
        const descriptor = Reflect.getOwnPropertyDescriptor(object, property);
        // proxy invariant: a non-configurable, read-only property must be returned as is
        if (descriptor && descriptor.configurable === false && descriptor.writable === false) return value;
        const method = path ? `${path}.${property}` : property;
        if (typeof value === "function") {
          return (...args: unknown[]): unknown => {
            const sql = sqlOf(args);
            statements.push(sql === undefined ? { method } : { method, sql });
            return Reflect.apply(value, object, args);
          };
        }
        if (value !== null && typeof value === "object") return wrapAt(value, method);
        return value;
      },
    });

  return {
    get statements() {
      return statements;
    },
    get count() {
      return statements.length;
    },
    wrap: <T extends object>(client: T): T => wrapAt(client, ""),
    reset: () => {
      statements.length = 0;
    },
  };
}
