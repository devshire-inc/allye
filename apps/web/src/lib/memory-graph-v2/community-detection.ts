import { UndirectedGraph } from 'graphology'
// graphology-communities-louvain ships no TypeScript types — resolves to
// `any` under this project's noImplicitAny:false, same pattern already used
// for d3-force-3d in Graph2D.tsx.
import louvain from 'graphology-communities-louvain'
import type { GraphNodeV2, GraphEdgeV2 } from '@/types/memory-graph-v2.types'

// Real community structure detected from the graph's own connections
// (Louvain modularity optimization), as opposed to the `sector` field which
// is a manually-assigned category. Two nodes tagged "knowledge" and
// "decisions" that reference each other constantly can land in the same
// detected community; two "decisions" nodes that never interact won't.
export function detectCommunities(nodes: GraphNodeV2[], edges: GraphEdgeV2[]): Map<string, number> {
  const graph = new UndirectedGraph()
  nodes.forEach((n) => {
    if (!graph.hasNode(n.id)) graph.addNode(n.id)
  })
  edges.forEach((e) => {
    if (!graph.hasNode(e.source) || !graph.hasNode(e.target) || e.source === e.target) return
    if (graph.hasEdge(e.source, e.target)) return
    graph.addEdge(e.source, e.target, { weight: Math.max(e.strength, 0.01) })
  })

  if (graph.size === 0) {
    // No edges at all — every node is its own singleton community.
    const map = new Map<string, number>()
    nodes.forEach((n, i) => map.set(n.id, i))
    return map
  }

  const assignment: Record<string, number> = louvain(graph, { getEdgeWeight: 'weight' })
  return new Map(Object.entries(assignment))
}

// Detected communities have no inherent identity or semantic meaning (unlike
// sectors, which map to fixed, named colors) — cycle through a fixed palette
// keyed by community index so the same community renders the same color
// across re-renders of the same graph snapshot.
const COMMUNITY_PALETTE = [
  '#e0b0ff', '#ffb703', '#8ecae6', '#fb8500', '#06d6a0', '#ef476f',
  '#118ab2', '#ffd166', '#c77dff', '#80ed99', '#f4a261', '#4cc9f0',
]

export function communityColor(id: number): string {
  return COMMUNITY_PALETTE[Math.abs(id) % COMMUNITY_PALETTE.length]
}
