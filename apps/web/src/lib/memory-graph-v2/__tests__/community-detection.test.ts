// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { detectCommunities } from '../community-detection'
import type { GraphNodeV2, GraphEdgeV2 } from '@/types/memory-graph-v2.types'

const node = (id: string): GraphNodeV2 => ({
  id, title: id, sector: 'decisions', scope: 'personal',
  importance: 0.5, accessCount: 0, pinned: false, createdAt: '2026-01-01',
  neighborCount: 0,
})

const edge = (source: string, target: string, strength = 0.8): GraphEdgeV2 => ({
  source, target, type: 'similar', strength, invalidatedAt: null,
})

describe('detectCommunities', () => {
  it('returns a community id for every node, including ones with no edges', () => {
    const nodes = [node('a'), node('b'), node('orphan')]
    const result = detectCommunities(nodes, [edge('a', 'b')])
    expect(result.size).toBe(3)
    expect(result.has('orphan')).toBe(true)
  })

  it('gives every node its own community when there are no edges at all', () => {
    const nodes = [node('a'), node('b'), node('c')]
    const result = detectCommunities(nodes, [])
    const ids = new Set(result.values())
    expect(ids.size).toBe(3)
  })

  it('groups two tightly-connected clusters into different communities', () => {
    // a-b-c form a triangle; d-e-f form another triangle; a single weak
    // bridge edge links the two groups. Louvain should still find two
    // communities rather than merging everything into one.
    const nodes = ['a', 'b', 'c', 'd', 'e', 'f'].map(node)
    const edges: GraphEdgeV2[] = [
      edge('a', 'b'), edge('b', 'c'), edge('a', 'c'),
      edge('d', 'e'), edge('e', 'f'), edge('d', 'f'),
      edge('c', 'd', 0.05),
    ]
    const result = detectCommunities(nodes, edges)
    const groupOne = new Set([result.get('a'), result.get('b'), result.get('c')])
    const groupTwo = new Set([result.get('d'), result.get('e'), result.get('f')])
    expect(groupOne.size).toBe(1)
    expect(groupTwo.size).toBe(1)
    expect([...groupOne][0]).not.toBe([...groupTwo][0])
  })

  it('is deterministic-ish: re-running on the same graph yields the same partition shape', () => {
    const nodes = ['a', 'b', 'c', 'd'].map(node)
    const edges = [edge('a', 'b'), edge('c', 'd')]
    const first = detectCommunities(nodes, edges)
    const second = detectCommunities(nodes, edges)
    expect(first.get('a') === first.get('b')).toBe(second.get('a') === second.get('b'))
    expect(first.get('c') === first.get('d')).toBe(second.get('c') === second.get('d'))
    expect(first.get('a') === first.get('c')).toBe(second.get('a') === second.get('c'))
  })
})
