// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { fitNodeFilter, FIT_MIN_NODES } from '@/lib/memory-graph-v2/viewport-fit'

type P = { id: string; x?: number; y?: number }

// A 4x5 grid of connected nodes, 20 units apart, around the origin.
function grid(): P[] {
  const out: P[] = []
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 5; j++) out.push({ id: `g${i}${j}`, x: i * 20 - 30, y: j * 20 - 40 })
  }
  return out
}
const connected = (nodes: P[]) => new Map(nodes.map((n) => [n.id, 2]))

describe('fitNodeFilter (AC-10)', () => {
  it('excludes an isolated node far outside the percentile box of the graph', () => {
    const nodes = [...grid(), { id: 'far', x: 5000, y: -4000 }]
    const keep = fitNodeFilter(nodes, connected(grid()))
    expect(keep({ id: 'far' })).toBe(false)
    for (const n of grid()) expect(keep(n)).toBe(true)
  })

  it('keeps a far node that has links (only isolated outliers are dropped)', () => {
    const nodes = [...grid(), { id: 'far', x: 5000, y: -4000 }]
    const degree = connected(nodes)
    expect(fitNodeFilter(nodes, degree)({ id: 'far' })).toBe(true)
  })

  it('keeps an isolated node that sits near the rest of the graph', () => {
    const nodes = [...grid(), { id: 'near', x: 60, y: 70 }]
    expect(fitNodeFilter(nodes, connected(grid()))({ id: 'near' })).toBe(true)
  })

  it('falls back to every node when no node has links (all isolated)', () => {
    const nodes = [...grid(), { id: 'far', x: 5000, y: -4000 }]
    const keep = fitNodeFilter(nodes, new Map())
    for (const n of nodes) expect(keep(n)).toBe(true)
  })

  it(`keeps every node on tiny graphs (< ${FIT_MIN_NODES} nodes)`, () => {
    const nodes: P[] = [{ id: 'a', x: 0, y: 0 }, { id: 'b', x: 10, y: 0 }, { id: 'far', x: 9000, y: 9000 }]
    const keep = fitNodeFilter(nodes, new Map([['a', 1], ['b', 1]]))
    expect(keep({ id: 'far' })).toBe(true)
  })

  it('keeps nodes without a finite position and ignores them for the box', () => {
    const nodes = [...grid(), { id: 'nan', x: Number.NaN, y: 1 }, { id: 'far', x: 5000, y: 0 }]
    const keep = fitNodeFilter(nodes, connected(grid()))
    expect(keep({ id: 'nan' })).toBe(true)
    expect(keep({ id: 'far' })).toBe(false)
  })

  it('accepts numeric ids the way force-graph passes node objects', () => {
    const nodes = [...grid(), { id: '7', x: 5000, y: 5000 }]
    const keep = fitNodeFilter(nodes, connected(grid()))
    expect(keep({ id: 7 })).toBe(false)
  })
})
