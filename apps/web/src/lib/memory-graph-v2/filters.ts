import type { GraphNodeV2, GraphEdgeV2, LinkDensityV2, MemoryGraphV2Filters } from '@/types/memory-graph-v2.types'

const STRONGEST_PER_NODE = 3

const edgeKey = (e: GraphEdgeV2) => `${e.source}|${e.target}|${e.type}`

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** Strong's threshold (D-08): median strength of the non-invalidated `loadedEdges`. */
export function strongThreshold(loadedEdges: GraphEdgeV2[]): number {
  return median(loadedEdges.filter((e) => !e.invalidatedAt).map((e) => e.strength))
}

/**
 * Link-density presets (D-08), computed on the client.
 * - all: every edge of `edges`.
 * - strong: edges with strength >= `threshold` (default strongThreshold(edges)); filterGraph
 *   passes the threshold of every loaded edge, so it is stable across filters. Only Strong reads it.
 * - strongest: each node keeps its 3 strongest edges among `edges` (ties broken by edge key);
 *   an edge stays when either endpoint keeps it.
 */
export function applyLinkDensity(
  edges: GraphEdgeV2[],
  preset: LinkDensityV2,
  threshold?: number,
): GraphEdgeV2[] {
  if (preset === 'all') return edges

  if (preset === 'strong') {
    const min = threshold ?? strongThreshold(edges)
    return edges.filter((e) => e.strength >= min)
  }

  const ranked = edges.map((e) => ({ edge: e, key: edgeKey(e) }))
  const byNode = new Map<string, typeof ranked>()
  ranked.forEach((r) => {
    for (const id of [r.edge.source, r.edge.target]) {
      const list = byNode.get(id)
      if (list) list.push(r)
      else byNode.set(id, [r])
    }
  })
  const kept = new Set<GraphEdgeV2>()
  byNode.forEach((list) => {
    list
      .sort((a, b) => b.edge.strength - a.edge.strength || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .slice(0, STRONGEST_PER_NODE)
      .forEach((r) => kept.add(r.edge))
  })
  return edges.filter((e) => kept.has(e))
}

/**
 * Per-view filters. The list view never hides memories by link density (BR-01);
 * only the graph view applies it. The graph view never drops nodes by search:
 * search only highlights there (AC-12), while the list keeps filtering by it.
 */
export function filtersForView(filters: MemoryGraphV2Filters, view: 'list' | 'graph'): MemoryGraphV2Filters {
  if (view === 'list') return filters.linkDensity !== 'all' ? { ...filters, linkDensity: 'all' } : filters
  return filters.search ? { ...filters, search: '' } : filters
}

/**
 * Ids of the nodes whose title contains `query` (trimmed, case-insensitive),
 * ordered by title then id so the "next match" order is stable. Blank query: [].
 */
export function matchSearch(nodes: GraphNodeV2[], query: string): string[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  return nodes
    .filter((n) => (n.title ?? '').toLowerCase().includes(q))
    .sort((a, b) => cmp((a.title ?? '').toLowerCase(), (b.title ?? '').toLowerCase()) || cmp(a.id, b.id))
    .map((n) => n.id)
}

export function filterGraph(
  nodes: GraphNodeV2[],
  edges: GraphEdgeV2[],
  filters: MemoryGraphV2Filters,
): { nodes: GraphNodeV2[]; edges: GraphEdgeV2[] } {
  const q = filters.search.trim().toLowerCase()
  const filteredNodes = nodes.filter((n) =>
    filters.sectors.has(n.sector) &&
    (filters.scope === 'both' || n.scope === filters.scope) &&
    (!q || (n.title ?? '').toLowerCase().includes(q))
  )
  const ids = new Set(filteredNodes.map((n) => n.id))
  const visibleState = (e: GraphEdgeV2) => filters.includeInvalidated || !e.invalidatedAt
  const candidateEdges = edges.filter((e) => ids.has(e.source) && ids.has(e.target) && visibleState(e))
  if (filters.linkDensity === 'all') return { nodes: filteredNodes, edges: candidateEdges }

  const filteredEdges = filters.linkDensity === 'strongest'
    ? strongestForGraph(filteredNodes, candidateEdges)
    : applyLinkDensity(candidateEdges, filters.linkDensity, strongThreshold(edges))
  // Strip nodes are always-on context (D-12): density never removes them.
  const connected = new Set(dropOrphans(filteredNodes, filteredEdges))
  return { nodes: filteredNodes.filter((n) => isStripNode(n) || connected.has(n)), edges: filteredEdges }
}

/**
 * Strongest in the graph view (D-08, D-12, AC-08): edges touching a strip node
 * never reach the canvas, so canvas edges are ranked among themselves and a
 * canvas node's slots are not taken by its links to the strip. Edges touching a
 * strip node are ranked as before, among every candidate edge; they only feed
 * the strip's chip highlight.
 */
function strongestForGraph(nodes: GraphNodeV2[], edges: GraphEdgeV2[]): GraphEdgeV2[] {
  const stripIds = new Set(nodes.filter(isStripNode).map((n) => n.id))
  if (stripIds.size === 0) return applyLinkDensity(edges, 'strongest')
  const touchesStrip = (e: GraphEdgeV2) => stripIds.has(e.source) || stripIds.has(e.target)
  const kept = new Set([
    ...applyLinkDensity(edges.filter((e) => !touchesStrip(e)), 'strongest'),
    ...applyLinkDensity(edges, 'strongest').filter(touchesStrip),
  ])
  return edges.filter((e) => kept.has(e))
}

/** Nodes that are an endpoint of at least one of `edges`, in input order (AC-08). */
export function dropOrphans(nodes: GraphNodeV2[], edges: GraphEdgeV2[]): GraphNodeV2[] {
  const connected = new Set<string>()
  edges.forEach((e) => { connected.add(e.source); connected.add(e.target) })
  return nodes.filter((n) => connected.has(n.id))
}

/**
 * Graph view (D-12): preferences are personal and always pinned, so a node
 * belongs to the pinned strip when it is pinned or is a preference. Such nodes
 * never reach the canvas nor the anchor ring (D-06). The list view ignores this (BR-01).
 */
export function isStripNode(n: GraphNodeV2): boolean {
  return n.pinned || n.sector === 'preferences'
}

export function countBySector(nodes: GraphNodeV2[]): Record<string, number> {
  const counts: Record<string, number> = {}
  nodes.forEach((n) => { counts[n.sector] = (counts[n.sector] ?? 0) + 1 })
  return counts
}
