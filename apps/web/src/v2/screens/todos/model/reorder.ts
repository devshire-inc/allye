// Reorder rules of the list views (ALY-150.2, BR-01, D-05). Pure: no React, no data layer.

export const REORDER_DISABLED_REASON = "Clear filters and sort by Manual to reorder";
export const REORDER_CLOSED_REASON = "Closed todos cannot be moved";

/** Why reorder is off for the whole list (a search, a filter or a non-manual sort), or undefined when it is on. */
export function reorderDisabledReason(state: { sort: string; filtersActive: boolean }): string | undefined {
  return state.filtersActive || state.sort !== "manual" ? REORDER_DISABLED_REASON : undefined;
}
