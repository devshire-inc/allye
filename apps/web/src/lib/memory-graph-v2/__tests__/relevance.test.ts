// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { recencyFactor, computeHotNodeIds } from '../relevance'
import type { GraphNodeV2 } from '@/types/memory-graph-v2.types'

const NOW = new Date('2026-07-24T00:00:00.000Z').getTime()
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()

const node = (over: Partial<GraphNodeV2>): GraphNodeV2 => ({
  id: 'n1', title: 'Título', sector: 'decisions', scope: 'personal',
  importance: 0.5, accessCount: 0, pinned: false, createdAt: daysAgo(0),
  neighborCount: 0, ...over,
})

describe('recencyFactor', () => {
  it('is 1 (fully vivid) for a memory created right now', () => {
    expect(recencyFactor(daysAgo(0), NOW)).toBeCloseTo(1)
  })
  it('decays for older memories but never drops below the floor', () => {
    const veryOld = recencyFactor(daysAgo(5000), NOW)
    expect(veryOld).toBeGreaterThanOrEqual(0.55)
    expect(veryOld).toBeLessThan(0.6)
  })
  it('is monotonically non-increasing with age', () => {
    const a = recencyFactor(daysAgo(10), NOW)
    const b = recencyFactor(daysAgo(200), NOW)
    const c = recencyFactor(daysAgo(1000), NOW)
    expect(a).toBeGreaterThanOrEqual(b)
    expect(b).toBeGreaterThanOrEqual(c)
  })
})

describe('computeHotNodeIds', () => {
  it('returns an empty set for an empty graph', () => {
    expect(computeHotNodeIds([], NOW).size).toBe(0)
  })

  it('picks the node that is important, frequently accessed, and recent over one that is not', () => {
    const hot = node({ id: 'hot', importance: 0.95, accessCount: 100, createdAt: daysAgo(1) })
    const cold = node({ id: 'cold', importance: 0.1, accessCount: 0, createdAt: daysAgo(2000) })
    const filler = Array.from({ length: 20 }, (_, i) => node({ id: `f${i}`, importance: 0.3, accessCount: 5, createdAt: daysAgo(300) }))
    const ids = computeHotNodeIds([hot, cold, ...filler], NOW)
    expect(ids.has('hot')).toBe(true)
    expect(ids.has('cold')).toBe(false)
  })

  it('caps the hot set at 20 even for very large graphs', () => {
    const nodes = Array.from({ length: 1000 }, (_, i) => node({ id: `n${i}`, importance: Math.random() }))
    expect(computeHotNodeIds(nodes, NOW).size).toBe(20)
  })

  it('always returns at least one node for a non-empty graph', () => {
    const nodes = Array.from({ length: 3 }, (_, i) => node({ id: `n${i}` }))
    expect(computeHotNodeIds(nodes, NOW).size).toBeGreaterThanOrEqual(1)
  })
})
