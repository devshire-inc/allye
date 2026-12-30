// Which nodes the camera fit considers (AC-10): isolated outliers are left out
// so one stray memory far from the ring does not shrink everything else.
//
// Rule: take the P5–P95 box of the finite node positions on each axis, grow it
// by half its span (at least FIT_MIN_MARGIN graph units) on every side, and
// exclude only degree-0 nodes that lie outside that box. Linked nodes are
// always kept. No exclusion at all on tiny graphs (percentiles mean nothing
// there) or when no node has a link (everything is "isolated": fit them all).

/** Below this many nodes every node is fitted. */
export const FIT_MIN_NODES = 10
const FIT_PERCENTILE = 0.05
const FIT_MARGIN_RATIO = 0.5
const FIT_MIN_MARGIN = 60

interface Positioned {
  id: string
  x?: number
  y?: number
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.round(p * (sorted.length - 1))]
}

function range(values: number[]): { min: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b)
  const lo = percentile(sorted, FIT_PERCENTILE)
  const hi = percentile(sorted, 1 - FIT_PERCENTILE)
  const margin = Math.max((hi - lo) * FIT_MARGIN_RATIO, FIT_MIN_MARGIN)
  return { min: lo - margin, max: hi + margin }
}

const keepAll = () => true

/**
 * Node predicate for force-graph's zoomToFit, computed from the positions the
 * nodes have now. Nodes without a finite position are kept.
 */
export function fitNodeFilter(
  nodes: readonly Positioned[],
  degreeById: ReadonlyMap<string, number>,
): (node: { id?: string | number }) => boolean {
  if (nodes.length < FIT_MIN_NODES) return keepAll
  if (!nodes.some((n) => (degreeById.get(n.id) ?? 0) > 0)) return keepAll

  const placed = nodes.filter((n) => Number.isFinite(n.x) && Number.isFinite(n.y))
  if (placed.length < FIT_MIN_NODES) return keepAll
  const bx = range(placed.map((n) => n.x))
  const by = range(placed.map((n) => n.y))

  const excluded = new Set<string>()
  placed.forEach((n) => {
    if ((degreeById.get(n.id) ?? 0) > 0) return
    if (n.x < bx.min || n.x > bx.max || n.y < by.min || n.y > by.max) excluded.add(n.id)
  })
  if (excluded.size === 0 || excluded.size === nodes.length) return keepAll
  return (node) => !excluded.has(String(node.id))
}
