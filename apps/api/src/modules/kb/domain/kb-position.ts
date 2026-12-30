/**
 * Fractional string positions of the page tree (ALY-42 D-11, AC-18).
 *
 * A position is a string over `KB_POSITION_ALPHABET`, compared BYTEWISE (the column is
 * `VARCHAR(64) COLLATE "C"`, so `ORDER BY position` is byte order; never use `localeCompare`).
 * Layout of a key: an integer part whose first character encodes its length (`a`..`z`: 2..27
 * characters, `A`..`Z`: negative integers) followed by an optional fraction that never ends in the
 * minimal digit `0`. This is the well-known fractional-indexing layout: appending or prepending at one
 * end grows the key by one character per 62^n steps (10,000 appends stay at 4 characters), and a
 * key between two neighbours is the shortest midpoint.
 *
 * Pure and deterministic: no randomness, no clock, no I/O. The functions never throw: a key that is
 * not valid, two keys that are not strictly ordered, or a result longer than the cap returns the
 * typed `PositionExhausted` signal. Callers answer the signal with a REBALANCE (ALY-42.8): the
 * siblings are renumbered under the space-tree lock in two phases (`planRebalance`: temporary
 * unique values, then the final values, because the partial unique indexes of `kb_pages` are not
 * deferrable) and the placement is retried once.
 */

export const KB_POSITION_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Size of `kb_pages.position` (VARCHAR(64)). */
export const KB_POSITION_MAX_LENGTH = 64;

export interface PositionExhausted {
  readonly exhausted: true;
  /** `length`: the key would exceed the cap; `invalid`: a neighbour key is malformed or the pair is not ordered. */
  readonly reason: "length" | "invalid";
  readonly maxLength: number;
}

export type PositionResult = string | PositionExhausted;

export interface PositionOptions {
  /** Cap on the key length; default 64 (the column size). Never above the default. */
  maxLength?: number;
}

export function isPositionExhausted(value: PositionResult): value is PositionExhausted {
  return typeof value !== "string";
}

const DIGITS = KB_POSITION_ALPHABET;
const BASE = DIGITS.length;
const LAST_DIGIT = DIGITS[BASE - 1];
const SMALLEST_INTEGER = `A${"0".repeat(26)}`;
const INTEGER_ZERO = "a0";

class InvalidKey extends Error {}

function integerLength(head: string): number {
  if (head >= "a" && head <= "z") return head.charCodeAt(0) - 97 + 2;
  if (head >= "A" && head <= "Z") return 90 - head.charCodeAt(0) + 2;
  throw new InvalidKey();
}

function integerPart(key: string): string {
  const length = integerLength(key[0] ?? "");
  if (length > key.length) throw new InvalidKey();
  return key.slice(0, length);
}

function validate(key: string): void {
  if (key.length === 0 || key === SMALLEST_INTEGER) throw new InvalidKey();
  for (const ch of key) if (DIGITS.indexOf(ch) < 0) throw new InvalidKey();
  const int = integerPart(key);
  if (key.slice(int.length).endsWith("0")) throw new InvalidKey();
}

/** Midpoint of two fractions (`a` below `b`, `b` null means 1). Neither ends in the minimal digit. */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? "0") === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a.length > 0 ? DIGITS.indexOf(a[0]) : 0;
  const digitB = b !== null ? DIGITS.indexOf(b[0]) : BASE;
  if (digitB - digitA > 1) {
    return DIGITS[Math.round(0.5 * (digitA + digitB))];
  }
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[digitA] + midpoint(a.slice(1), null);
}

function increment(int: string): string | null {
  const [head, ...digits] = int;
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) + 1;
    if (d === BASE) digits[i] = "0";
    else {
      digits[i] = DIGITS[d];
      carry = false;
    }
  }
  if (carry) {
    if (head === "Z") return "a0";
    if (head === "z") return null;
    const next = String.fromCharCode(head.charCodeAt(0) + 1);
    if (next > "a") digits.push("0");
    else digits.pop();
    return next + digits.join("");
  }
  return head + digits.join("");
}

function decrement(int: string): string | null {
  const [head, ...digits] = int;
  let borrow = true;
  for (let i = digits.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) - 1;
    if (d === -1) digits[i] = LAST_DIGIT;
    else {
      digits[i] = DIGITS[d];
      borrow = false;
    }
  }
  if (borrow) {
    if (head === "a") return `Z${LAST_DIGIT}`;
    if (head === "A") return null;
    const next = String.fromCharCode(head.charCodeAt(0) - 1);
    if (next < "Z") digits.push(LAST_DIGIT);
    else digits.pop();
    return next + digits.join("");
  }
  return head + digits.join("");
}

function between(a: string | null, b: string | null): string {
  if (a !== null) validate(a);
  if (b !== null) validate(b);
  if (a !== null && b !== null && a >= b) throw new InvalidKey();
  if (a === null) {
    if (b === null) return INTEGER_ZERO;
    const ib = integerPart(b);
    const fb = b.slice(ib.length);
    if (ib === SMALLEST_INTEGER) return ib + midpoint("", fb);
    if (ib < b) return ib;
    const res = decrement(ib);
    if (res === null) throw new InvalidKey();
    return res;
  }
  if (b === null) {
    const ia = integerPart(a);
    const fa = a.slice(ia.length);
    const i = increment(ia);
    return i === null ? ia + midpoint(fa, null) : i;
  }
  const ia = integerPart(a);
  const fa = a.slice(ia.length);
  const ib = integerPart(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb);
  const i = increment(ia);
  if (i === null) throw new InvalidKey();
  if (i < b) return i;
  return ia + midpoint(fa, null);
}

function compute(a: string | null, b: string | null, options: PositionOptions | undefined): PositionResult {
  const requested = options?.maxLength;
  const maxLength =
    typeof requested === "number" && Number.isInteger(requested) && requested >= 2 && requested <= KB_POSITION_MAX_LENGTH
      ? requested
      : KB_POSITION_MAX_LENGTH;
  try {
    const key = between(a, b);
    return key.length > maxLength ? { exhausted: true, reason: "length", maxLength } : key;
  } catch (error) {
    if (error instanceof InvalidKey) return { exhausted: true, reason: "invalid", maxLength };
    throw error;
  }
}

/** A key after `last` (the greatest sibling), or the first key when there is none. */
export function positionAfter(last?: string | null, options?: PositionOptions): PositionResult {
  return compute(last ?? null, null, options);
}

/** A key before `first` (the smallest sibling), or the first key when there is none. */
export function positionBefore(first?: string | null, options?: PositionOptions): PositionResult {
  return compute(null, first ?? null, options);
}

/** A key strictly between two ADJACENT siblings; either side may be absent (an end of the list). */
export function positionBetween(a?: string | null, b?: string | null, options?: PositionOptions): PositionResult {
  return compute(a ?? null, b ?? null, options);
}

/** Upper bound of one rebalance (the 10,000 pages cap is the most siblings a space can hold). */
const MAX_REBALANCE = 100_000;
const TEMPORARY_PREFIX = "!";
const TEMPORARY_DIGITS = 8;

/**
 * `count` evenly spread, strictly increasing keys (consecutive integers of the layout above, so
 * 500 siblings take 3 characters and 10,000 take 4). Every key is valid input of `positionBetween`.
 */
export function evenPositions(count: number): string[] {
  if (!Number.isInteger(count) || count < 0 || count > MAX_REBALANCE) throw new RangeError("rebalance size out of range");
  const keys: string[] = [];
  let previous: string | null = null;
  for (let i = 0; i < count; i++) {
    const next = compute(previous, null, undefined);
    if (isPositionExhausted(next)) throw new RangeError("rebalance key exhausted");
    keys.push(next);
    previous = next;
  }
  return keys;
}

/**
 * `count` distinct temporary keys for phase 1 of a rebalance. They start with `!`, a character that
 * is not in `KB_POSITION_ALPHABET`, so they can never equal a real key (stored or final), and they
 * are ordered like their index. They live only inside the rebalance transaction.
 */
export function temporaryPositions(count: number): string[] {
  if (!Number.isInteger(count) || count < 0 || count > MAX_REBALANCE) throw new RangeError("rebalance size out of range");
  return Array.from({ length: count }, (_, i) => `${TEMPORARY_PREFIX}${String(i).padStart(TEMPORARY_DIGITS, "0")}`);
}

export function isTemporaryPosition(key: string): boolean {
  return key.startsWith(TEMPORARY_PREFIX);
}

export interface RebalanceStep {
  id: string;
  /** Phase 1 value: unique among themselves and against every real key. */
  temporary: string;
  /** Phase 2 value: strictly increasing in the order of `ids`. */
  final: string;
}

/** The two-phase renumbering of the siblings `ids` (already in their current order). */
export function planRebalance(ids: readonly string[]): RebalanceStep[] {
  const temporary = temporaryPositions(ids.length);
  const final = evenPositions(ids.length);
  return ids.map((id, i) => ({ id, temporary: temporary[i], final: final[i] }));
}
