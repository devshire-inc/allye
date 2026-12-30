// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { nodeRadius, simulateCut } from '../layout-2d'
import type { GraphNodeV2, GraphEdgeV2 } from '@/types/memory-graph-v2.types'

const node = (over: Partial<GraphNodeV2>): GraphNodeV2 => ({
  id: 'n1', title: 't', sector: 'decisions', scope: 'personal',
  importance: 0.5, accessCount: 0, pinned: false, createdAt: '2026-01-01',
  neighborCount: 0, ...over,
})

describe('nodeRadius', () => {
  it('scales with importance (0-1 scale) when metric is importance', () => {
    expect(nodeRadius(node({ importance: 0 }), 'importance')).toBe(4)
    expect(nodeRadius(node({ importance: 1 }), 'importance')).toBe(22)
  })
  it('scales with neighborCount capped at 24 when metric is neighbors', () => {
    expect(nodeRadius(node({ neighborCount: 0 }), 'neighbors')).toBe(4)
    expect(nodeRadius(node({ neighborCount: 24 }), 'neighbors')).toBe(22)
    expect(nodeRadius(node({ neighborCount: 100 }), 'neighbors')).toBe(22) // capped
  })
  it('uses a sqrt curve so low-connection nodes separate more than a linear ratio would', () => {
    // linear would give neighborCount=6 (v=0.25) a radius of 4 + 0.25*18 = 8.5;
    // the sqrt curve pulls it up toward the hub end instead, widening the
    // visual gap between "orphan" and "has a few connections".
    const linear = 4 + 0.25 * 18
    expect(nodeRadius(node({ neighborCount: 6 }), 'neighbors')).toBeGreaterThan(linear)
  })
  it('reads as clearly smaller for an orphan than for a well-connected hub', () => {
    const orphan = nodeRadius(node({ neighborCount: 0 }), 'neighbors')
    const hub = nodeRadius(node({ neighborCount: 24 }), 'neighbors')
    expect(hub).toBeGreaterThan(orphan * 3)
  })
})

describe('simulateCut', () => {
  it('returns everything unchanged when under the cap', () => {
    const nodes = [node({ id: 'a' }), node({ id: 'b' })]
    const result = simulateCut(nodes, [], 500)
    expect(result.nodes).toHaveLength(2)
    expect(result.totalBeforeCap).toBe(2)
  })
  it('keeps only the top-N by relevance and drops edges touching cut nodes', () => {
    const nodes = [
      node({ id: 'high', importance: 0.9 }),
      node({ id: 'low', importance: 0.1 }),
    ]
    const edges: GraphEdgeV2[] = [{ source: 'high', target: 'low', type: 'similar', strength: 0.5, invalidatedAt: null }]
    const result = simulateCut(nodes, edges, 1)
    expect(result.nodes.map((n) => n.id)).toEqual(['high'])
    expect(result.edges).toHaveLength(0)
    expect(result.totalBeforeCap).toBe(2)
  })
})
