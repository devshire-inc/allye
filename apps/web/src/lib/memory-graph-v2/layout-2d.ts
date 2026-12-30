import type { GraphNodeV2, GraphEdgeV2, NodeSizeMetricV2 } from '@/types/memory-graph-v2.types'

// Neighbor-count normalization cap — nodes at or above this many active
// edges render at max radius. 24 (not 8) so real hub nodes (20-30+
// connections in a dense workspace) actually read as visually large instead
// of clipping to the same size as a moderately-connected node.
const NEIGHBOR_COUNT_CAP = 24

// sqrt curve: expands separation between orphan/low-connection nodes (where
// a linear ratio makes everything under ~6 connections look nearly
// identical) while compressing the gap between "well connected" and
// "extremely well connected" hubs, so one mega-hub doesn't visually dominate
// the whole graph. Endpoints are unchanged (v=0 -> 0, v=1 -> 1).
function sizeFactor(node: GraphNodeV2, metric: NodeSizeMetricV2): number {
  const v = metric === 'importance'
    ? node.importance // already 0-1
    : Math.min(node.neighborCount, NEIGHBOR_COUNT_CAP) / NEIGHBOR_COUNT_CAP
  return Math.sqrt(v)
}

export function nodeRadius(node: GraphNodeV2, metric: NodeSizeMetricV2): number {
  return 4 + sizeFactor(node, metric) * 18
}

export function nodeRadius3D(node: GraphNodeV2, metric: NodeSizeMetricV2): number {
  return 3 + sizeFactor(node, metric) * 15
}

// Relevance score used both for backend ORDER BY (priority_score desc, then
// recency) and for the client-only "simulate cut" preview — keep them
// consistent so the preview looks like what a real server-side cap would do.
function relevanceScore(node: GraphNodeV2): number {
  return node.importance * 1000 + new Date(node.createdAt).getTime() / 1e15
}

export function simulateCut(
  nodes: GraphNodeV2[],
  edges: GraphEdgeV2[],
  n: number,
): { nodes: GraphNodeV2[]; edges: GraphEdgeV2[]; totalBeforeCap: number } {
  if (nodes.length <= n) return { nodes, edges, totalBeforeCap: nodes.length }
  const kept = [...nodes].sort((a, b) => relevanceScore(b) - relevanceScore(a)).slice(0, n)
  const keptIds = new Set(kept.map((k) => k.id))
  const keptEdges = edges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target))
  return { nodes: kept, edges: keptEdges, totalBeforeCap: nodes.length }
}
