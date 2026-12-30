/**
 * `sort` query parameter of the Projects list endpoints: one field, `-` prefix for descending
 * (`sort=-updated_at`). Enum fields sort in declaration order: `priority` = critical → low,
 * `status` = workflow order. `key` is a natural sort (`ALY-9` < `ALY-10`, `ALY-7.2` < `ALY-7.10`).
 */
export interface ListSort<F extends string = string> {
  field: F;
  direction: "asc" | "desc";
}

export const TASK_SORT_FIELDS = ["priority", "key", "title", "status", "updated_at", "created_at"] as const;
export const SPEC_SORT_FIELDS = ["priority", "key", "title", "status", "updated_at", "submitted_at", "approved_at", "done_at"] as const;
/** Spec sort fields backed by a nullable timestamp: null rows come last in both directions (ALY-183 BR-02). */
export const SPEC_NULLABLE_SORT_FIELDS: readonly SpecSortField[] = ["submitted_at", "approved_at", "done_at"];

export type TaskSortField = (typeof TASK_SORT_FIELDS)[number];
export type SpecSortField = (typeof SPEC_SORT_FIELDS)[number];

/** `^-?(a|b|c)$` for the DTO validator. */
export function sortPattern(fields: readonly string[]): RegExp {
  return new RegExp(`^-?(${fields.join("|")})$`);
}

/** Parses an already validated `sort` value (undefined → default order of the endpoint). */
export function parseListSort<F extends string>(value: string | undefined): ListSort<F> | undefined {
  if (!value) return undefined;
  return value.startsWith("-")
    ? { field: value.slice(1) as F, direction: "desc" }
    : { field: value as F, direction: "asc" };
}

/** Natural comparison of keys (`ALY-9` < `ALY-10`). */
export function compareKeys(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });
}

/**
 * Page of ids sorted naturally by key (Prisma cannot order by a numeric key suffix): sorts every
 * matching `{ id, key }` and slices the page. Ties (same key) cannot happen (keys are unique).
 */
export function pageByKey(
  rows: ReadonlyArray<{ id: string; key: string }>,
  direction: "asc" | "desc",
  page: { limit: number; offset: number },
): string[] {
  const sorted = [...rows].sort((a, b) => (direction === "asc" ? compareKeys(a.key, b.key) : compareKeys(b.key, a.key)));
  return sorted.slice(page.offset, page.offset + page.limit).map((r) => r.id);
}
