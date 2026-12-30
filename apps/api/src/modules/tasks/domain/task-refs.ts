import { domainError } from "../../projects/shared/projects-errors.js";

export interface RefAnchor {
  anchor: string;
  deprecated: boolean;
}

export interface RefClassification {
  valid: string[];
  unknown: string[];
  deprecated: string[];
}

/** Unique refs, trimmed and uppercased, in input order. */
export function normalizeRefs(refs: readonly string[]): string[] {
  return [...new Set(refs.map((r) => r.trim().toUpperCase()).filter(Boolean))];
}

/** Splits refs into valid / unknown (no such anchor in the spec) / deprecated (design §6 rule 2). */
export function classifyRefs(refs: readonly string[], anchors: readonly RefAnchor[]): RefClassification {
  const byAnchor = new Map(anchors.map((a) => [a.anchor, a]));
  const result: RefClassification = { valid: [], unknown: [], deprecated: [] };
  for (const ref of normalizeRefs(refs)) {
    const anchor = byAnchor.get(ref);
    if (!anchor) result.unknown.push(ref);
    else if (anchor.deprecated) result.deprecated.push(ref);
    else result.valid.push(ref);
  }
  return result;
}

/** Per-item problem of a bulk request (`TASK_INVALID_REFS.details.items[]`). */
export interface InvalidRefsItem {
  index: number;
  temp_id: string;
  unknown: string[];
  deprecated: string[];
}

/**
 * 422 TASK_INVALID_REFS when any ref is unknown or deprecated. `details = { unknown, deprecated,
 * valid }` (+ `items` for bulk requests).
 */
export function assertValidRefs(
  specKey: string,
  classification: RefClassification,
  items?: InvalidRefsItem[],
): void {
  const { unknown, deprecated, valid } = classification;
  if (unknown.length === 0 && deprecated.length === 0) return;
  const parts: string[] = [];
  if (unknown.length) parts.push(`unknown ${unknown.join(", ")}`);
  if (deprecated.length) parts.push(`deprecated ${deprecated.join(", ")}`);
  throw domainError(
    "TASK_INVALID_REFS",
    `invalid refs for spec ${specKey}: ${parts.join("; ")} (use non-deprecated anchors of the spec)`,
    { unknown, deprecated, valid, ...(items ? { items } : {}) },
  );
}
