import type { GraphNodeV2 } from '@/types/memory-graph-v2.types'

// Older memories fade rather than vanish — floor keeps them clearly visible
// (never below ~55% vividness) so the graph doesn't read as "old = gone".
const AGE_HALFLIFE_DAYS = 120
const RECENCY_FLOOR = 0.55

export function recencyFactor(createdAt: string, now: number = Date.now()): number {
  const ageDays = Math.max(0, (now - new Date(createdAt).getTime()) / 86_400_000)
  const decay = Math.pow(0.5, ageDays / AGE_HALFLIFE_DAYS)
  return RECENCY_FLOOR + decay * (1 - RECENCY_FLOOR)
}

// "Hot" = currently important, frequently accessed, and recent — a
// composite lens the graph doesn't otherwise show (importance and
// neighborCount already drive node size, but accessCount and recency
// together are new information). Top ~6% of the visible set, floor 1 /
// cap 20 so it stays meaningful whether the graph has 10 nodes or 1000.
export function computeHotNodeIds(nodes: GraphNodeV2[], now: number = Date.now()): Set<string> {
  if (nodes.length === 0) return new Set()
  const maxAccess = Math.max(1, ...nodes.map((n) => n.accessCount))
  const scored = nodes.map((n) => {
    const accessNorm = n.accessCount / maxAccess
    const recency = recencyFactor(n.createdAt, now)
    const score = n.importance * 0.4 + accessNorm * 0.35 + recency * 0.25
    return { id: n.id, score }
  })
  scored.sort((a, b) => b.score - a.score)
  const topCount = Math.max(1, Math.min(20, Math.round(nodes.length * 0.06)))
  return new Set(scored.slice(0, topCount).map((s) => s.id))
}
