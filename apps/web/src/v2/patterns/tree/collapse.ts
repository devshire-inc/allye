// Collapse-all (ALY-253.1, AC-11, BR-07): the expansion every space and folder has after "Collapse all" is
// empty. A new set per call, so the caller can store and mutate it without sharing state.
export function collapseAll(): Set<string> {
  return new Set<string>();
}
