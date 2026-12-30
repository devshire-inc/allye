// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { isPendingDependency, layoutTaskGraph } from '@/lib/projects/graph-layout'

const node = (id: string, spec = 'ALY-1') => ({ id, key: id, spec_key: spec })

describe('layoutTaskGraph', () => {
  it('puts each task one column after its deepest dependency', () => {
    const { positions, layers, cyclic } = layoutTaskGraph(
      [node('ALY-1.1'), node('ALY-1.2'), node('ALY-1.3'), node('ALY-1.4')],
      [
        { from: 'ALY-1.1', to: 'ALY-1.2' },
        { from: 'ALY-1.2', to: 'ALY-1.4' },
        { from: 'ALY-1.1', to: 'ALY-1.4' },
        { from: 'ALY-1.3', to: 'ALY-1.4' },
      ],
    )
    expect(positions.get('ALY-1.1')!.layer).toBe(0)
    expect(positions.get('ALY-1.3')!.layer).toBe(0)
    expect(positions.get('ALY-1.2')!.layer).toBe(1)
    expect(positions.get('ALY-1.4')!.layer).toBe(2)
    expect(layers).toBe(3)
    expect(cyclic).toEqual([])
  })

  it('is deterministic and groups rows by spec, then key', () => {
    const nodes = [node('ALY-2.1', 'ALY-2'), node('ALY-1.10'), node('ALY-1.2')]
    const a = layoutTaskGraph(nodes, [])
    const b = layoutTaskGraph([...nodes].reverse(), [])
    expect([...a.positions.values()].sort((x, y) => x.row - y.row).map((p) => p.id)).toEqual(['ALY-1.2', 'ALY-1.10', 'ALY-2.1'])
    expect([...a.positions.entries()].sort()).toEqual([...b.positions.entries()].sort())
    expect(a.positions.get('ALY-1.10')).toMatchObject({ x: 0, y: 96 })
  })

  it('does not hang on cycles and ignores unknown / self edges', () => {
    const { positions, cyclic } = layoutTaskGraph(
      [node('A'), node('B'), node('C')],
      [
        { from: 'A', to: 'B' },
        { from: 'B', to: 'A' },
        { from: 'C', to: 'C' },
        { from: 'C', to: 'ZZZ' },
      ],
    )
    expect(cyclic).toEqual(['A', 'B'])
    expect(positions.get('C')!.layer).toBe(0)
    expect(positions.get('A')!.layer).toBe(1)
    expect(positions.size).toBe(3)
  })

  it('handles an empty graph', () => {
    expect(layoutTaskGraph([], []).positions.size).toBe(0)
  })
})

describe('isPendingDependency', () => {
  it('cancelled and done are resolved (D-18)', () => {
    expect(isPendingDependency('done')).toBe(false)
    expect(isPendingDependency('cancelled')).toBe(false)
    expect(isPendingDependency('in_review')).toBe(true)
  })
})

describe('layoutTaskGraph wrapIsolated', () => {
  it('lays unrelated tasks out in a grid below the dependency chains (not one tall column)', () => {
    const nodes = [node('ALY-1.1'), node('ALY-1.2'), node('ALY-1.3'), node('ALY-1.4'), node('ALY-1.5'), node('ALY-1.6'), node('ALY-1.7')]
    const { positions } = layoutTaskGraph(nodes, [{ from: 'ALY-1.1', to: 'ALY-1.2' }], { wrapIsolated: true, isolatedColumns: 4 })
    expect(positions.get('ALY-1.1')).toMatchObject({ layer: 0, row: 0 })
    expect(positions.get('ALY-1.2')).toMatchObject({ layer: 1, row: 0 })
    // 5 isolated tasks: 4 per row, after a blank row.
    expect(positions.get('ALY-1.3')).toMatchObject({ layer: 0, row: 2 })
    expect(positions.get('ALY-1.6')).toMatchObject({ layer: 3, row: 2 })
    expect(positions.get('ALY-1.7')).toMatchObject({ layer: 0, row: 3 })
  })
})
