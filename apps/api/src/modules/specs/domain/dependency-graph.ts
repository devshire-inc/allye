/**
 * Dependency edge "from depends on to" (spec_id → depends_on_spec_id; also used for tasks).
 */
export interface DependencyEdge {
  from: string;
  to: string;
}

/**
 * Returns the cycle that adding `from → to` would close, as a path of node ids starting and ending
 * with `from` (e.g. [A, B, C, A]), or null when the edge is safe. A self-dependency is the cycle [A, A].
 * Pure; shared by spec and task dependencies.
 */
export function wouldCreateCycle(edges: readonly DependencyEdge[], from: string, to: string): string[] | null {
  if (from === to) return [from, from];
  const adjacency = new Map<string, string[]>();
  for (const edge of edges) {
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }
  // BFS from `to` looking for `from`: a path to → … → from plus the new edge from → to is a cycle.
  const parent = new Map<string, string | null>([[to, null]]);
  const queue: string[] = [to];
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node === from) {
      const path: string[] = [];
      let current: string | null = node;
      while (current !== null) {
        path.push(current);
        current = parent.get(current) ?? null;
      }
      // path = [from, …, to]; reversed = [to, …, from]; the cycle reads from → to → … → from.
      return [from, ...path.reverse()];
    }
    for (const next of adjacency.get(node) ?? []) {
      if (!parent.has(next)) {
        parent.set(next, node);
        queue.push(next);
      }
    }
  }
  return null;
}
