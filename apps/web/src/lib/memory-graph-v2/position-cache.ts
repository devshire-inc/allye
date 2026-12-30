// Remembers where the force simulation left each node so a filter change
// (sector chip, scope, search, link-density preset, invalidated relations)
// rebuilds graphData without throwing away the layout (AC-05, BR-04).

interface Point {
  x: number
  y: number
}

export interface PositionCache {
  /**
   * Stores the finite x/y of each node; NaN/undefined/infinite are ignored.
   * Known ids are updated in place (no allocation per tick).
   */
  capture(nodes: { id: string; x?: number; y?: number }[]): void
  /**
   * New node objects: cached x/y for known ids, `seed(node)` for the rest.
   * vx/vy are reset to 0 on every returned node so a kept node does not fly
   * off with the velocity it had when the old simulation was replaced.
   * Inputs are never mutated.
   */
  apply<T extends { id: string }>(
    nodes: T[],
    seed: (n: T) => Point
  ): (T & Point & { vx: number; vy: number })[]
  has(id: string): boolean
  /** The stored entry for `id` (read-only view), or undefined. */
  get(id: string): Readonly<Point> | undefined
}

export function createPositionCache(): PositionCache {
  const positions = new Map<string, Point>()

  return {
    capture(nodes) {
      // Runs on every engine tick: update known entries in place and
      // allocate only for ids seen for the first time.
      nodes.forEach((n) => {
        if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return
        const p = positions.get(n.id)
        if (p) {
          p.x = n.x
          p.y = n.y
        } else {
          positions.set(n.id, { x: n.x, y: n.y })
        }
      })
    },
    apply(nodes, seed) {
      return nodes.map((n) => {
        const p = positions.get(n.id) ?? seed(n)
        return { ...n, x: p.x, y: p.y, vx: 0, vy: 0 }
      })
    },
    has(id) {
      return positions.has(id)
    },
    get(id) {
      return positions.get(id)
    },
  }
}
