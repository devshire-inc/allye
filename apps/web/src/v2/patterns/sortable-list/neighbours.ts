// Pure neighbour computation of the SortableList (ALY-150.1, AC-01, BR-01). Internal, not in the barrel.
// A drop on row `overId` puts the active row in that row's place (dnd-kit sortable semantics: the final index
// is the index of the row it is dropped on). The intent carries the rows that end up around it, among the
// ids the user can see, so the server can place the todo between them whatever is hidden by a filter.

/**
 * The rows around a moved row, named as the API move contract does: `afterId` = the row it goes right after
 * (the row above it once moved; null at the start), `beforeId` = the row it goes right before (the row below
 * it once moved; null at the end).
 */
export interface Neighbours {
  beforeId: string | null;
  afterId: string | null;
}

/** The neighbours after moving `activeId` to the place of `overId`, or null when nothing moves. */
export function computeNeighbours(visibleIds: readonly string[], activeId: string, overId: string): Neighbours | null {
  const from = visibleIds.indexOf(activeId);
  const to = visibleIds.indexOf(overId);
  if (from < 0 || to < 0 || from === to) return null;
  const next = visibleIds.filter((id) => id !== activeId);
  next.splice(to, 0, activeId);
  return { beforeId: next[to + 1] ?? null, afterId: next[to - 1] ?? null };
}
