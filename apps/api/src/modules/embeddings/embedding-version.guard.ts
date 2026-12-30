/**
 * Flip preflight rule (ALY-38.11, AC-08, BR-06, D-53). Pure: no IO, no clock.
 *
 * Fail closed: the active version may move to v2 only when EVERY expected table has
 * valid counts, no embeddable row is missing its v2 vector, and the v2 thresholds
 * are measured (not provisional). Anything else is a refusal with closed tokens.
 */
export interface TableCoverageCounts {
  /** Rows matching the embeddable predicate of the table. */
  total: number;
  /** Embeddable rows whose embedding_v2 is NULL. */
  missingV2: number;
}

export type FlipReason =
  | `coverage_below_100:${string}`
  | `counts_unavailable:${string}`
  | "thresholds_provisional";

export interface FlipInput {
  counts: Readonly<Record<string, TableCoverageCounts | undefined>> | null | undefined;
  v2ThresholdsProvisional: boolean;
  tablesExpected: readonly string[];
}

export interface FlipDecision {
  allowed: boolean;
  reasons: FlipReason[];
}

const validCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0;

export function evaluateFlip(input: FlipInput): FlipDecision {
  const reasons: FlipReason[] = [];
  const counts = input.counts ?? {};
  const tables = input.tablesExpected;

  for (const table of tables) {
    const entry = Object.prototype.hasOwnProperty.call(counts, table) ? counts[table] : undefined;
    if (
      typeof entry !== "object" ||
      entry === null ||
      !validCount(entry.total) ||
      !validCount(entry.missingV2) ||
      entry.missingV2 > entry.total
    ) {
      reasons.push(`counts_unavailable:${table}`);
    } else if (entry.missingV2 !== 0) {
      reasons.push(`coverage_below_100:${table}`);
    }
  }

  // thresholds are checked as a strict boolean: anything but exactly false refuses.
  if (input.v2ThresholdsProvisional !== false) reasons.push("thresholds_provisional");
  // No expected table means nothing was verified: never allowed.
  if (tables.length === 0) reasons.push("counts_unavailable:none");

  return { allowed: reasons.length === 0, reasons };
}
