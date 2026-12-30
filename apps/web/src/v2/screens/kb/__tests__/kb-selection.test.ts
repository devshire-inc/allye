import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { KbTreeNode } from '@/types/kb.types'
import {
  MAX_KB_SELECTION,
  clampSelection,
  kbSelectionScope,
  kbTreeOrder,
  inListOrder,
  topmostIds,
  useKbSelection,
  useKbTreeSelection,
} from '../kb-selection'
import { makeKbTreeNode } from './harness'

const order = ['a', 'b', 'c', 'd', 'e']
const many = Array.from({ length: 60 }, (_, i) => `p${String(i).padStart(2, '0')}`)

describe('kb-selection model (BR-04, AC-05, AC-09)', () => {
  it('orders ids by the level and drops those that are not in it', () => {
    expect(inListOrder(['e', 'x', 'a', 'a'], order)).toEqual(['a', 'e'])
  })

  it('refuses the 51st row and keeps what was already selected', () => {
    const fifty = many.slice(0, MAX_KB_SELECTION)
    expect(MAX_KB_SELECTION).toBe(50)
    expect(clampSelection(fifty, [], many)).toEqual({ ids: fifty, refused: false })
    const over = clampSelection([...fifty, 'p55'], fifty, many)
    expect(over.refused).toBe(true)
    expect(over.ids).toEqual(fifty)
  })

  it('a range past 50 keeps the current ones first, then fills in list order', () => {
    const over = clampSelection(many, ['p58'], many)
    expect(over.refused).toBe(true)
    expect(over.ids).toHaveLength(50)
    expect(over.ids).toContain('p58')
    expect(over.ids[0]).toBe('p00')
  })

  it('ignores ids that are not in the level', () => {
    expect(clampSelection(['zz', 'a'], [], order)).toEqual({ ids: ['a'], refused: false })
  })

  it('scopes a selection to team, space and level', () => {
    expect(kbSelectionScope('t1', 'ALY', null)).not.toBe(kbSelectionScope('t2', 'ALY', null))
    expect(kbSelectionScope('t1', 'ALY', null)).not.toBe(kbSelectionScope('t1', 'DOC', null))
    expect(kbSelectionScope('t1', 'ALY', null)).not.toBe(kbSelectionScope('t1', 'ALY', 'f1'))
  })

  it('keeps only the topmost selected pages (a selected child of a selected folder is dropped)', () => {
    const parents: Record<string, string | null> = { f: null, c: 'f', g: 'c', x: null }
    const parentOf = (id: string) => parents[id] ?? null
    expect(topmostIds(['f', 'c', 'g', 'x'], parentOf)).toEqual(['f', 'x'])
    expect(topmostIds(['c', 'x'], parentOf)).toEqual(['c', 'x'])
  })
})

describe('useKbSelection (BR-04)', () => {
  it('holds a requested set in list order and clamps it to 50 with one refusal flag', () => {
    const { result } = renderHook(() => useKbSelection('t|ALY|', many))
    act(() => result.current.request(['p02', 'p01']))
    expect(result.current.ids).toEqual(['p01', 'p02'])
    expect(result.current.refused).toBe(false)
    act(() => result.current.request(many))
    expect(result.current.ids).toHaveLength(50)
    expect(result.current.refused).toBe(true)
    act(() => result.current.request(['p01']))
    expect(result.current.refused).toBe(false)
  })

  it('empties on a team, space or level change (a new scope key)', () => {
    const { result, rerender } = renderHook(({ scope }) => useKbSelection(scope, order), { initialProps: { scope: 't1|ALY|' } })
    act(() => result.current.request(['a', 'b']))
    expect(result.current.ids).toEqual(['a', 'b'])
    rerender({ scope: 't1|ALY|f1' })
    expect(result.current.ids).toEqual([])
    rerender({ scope: 't1|ALY|' })
    expect(result.current.ids).toEqual([])
  })

  it('drops ids that left the level and keeps the ones that did not succeed', () => {
    const { result, rerender } = renderHook(({ rows }) => useKbSelection('s', rows), { initialProps: { rows: order } })
    act(() => result.current.request(['a', 'b', 'c']))
    rerender({ rows: ['b', 'd', 'e'] })
    expect(result.current.ids).toEqual(['b'])
  })

  it('clear empties it', () => {
    const { result } = renderHook(() => useKbSelection('s', order))
    act(() => result.current.request(['a']))
    act(() => result.current.clear())
    expect(result.current.ids).toEqual([])
  })
})

describe('tree pane selection (ALY-253.3, BR-13, AC-22)', () => {
  /** f (folder: f1, f2), b, then f2 holds g. */
  const ALY: KbTreeNode[] = [
    makeKbTreeNode('b', { position: 'a1' }),
    makeKbTreeNode('f', { position: 'a0', has_children: true }),
    makeKbTreeNode('f2', { parent_id: 'f', position: 'a1', has_children: true }),
    makeKbTreeNode('f1', { parent_id: 'f', position: 'a0' }),
    makeKbTreeNode('g', { parent_id: 'f2', position: 'a0' }),
  ]
  const ME: KbTreeNode[] = [makeKbTreeNode('m1'), makeKbTreeNode('m2', { position: 'z' })]

  it('orders a space tree depth first by position, whatever is expanded', () => {
    expect(kbTreeOrder(ALY)).toEqual(['f', 'f1', 'f2', 'g', 'b'])
  })

  it('belongs to one space: a request from another space replaces it; ids come back in tree order', () => {
    const trees: Record<string, KbTreeNode[]> = { ALY, '~me': ME }
    const { result } = renderHook(() => useKbTreeSelection('t1', (key) => trees[key]))
    act(() => result.current.request('ALY', ['b', 'f1']))
    expect(result.current).toMatchObject({ spaceKey: 'ALY', ids: ['f1', 'b'], refused: false })
    act(() => result.current.request('~me', ['m2']))
    expect(result.current).toMatchObject({ spaceKey: '~me', ids: ['m2'] })
    act(() => result.current.request('~me', []))
    expect(result.current).toMatchObject({ spaceKey: null, ids: [] })
  })

  it('drops a page that was trashed or moved to another parent, keeps the ones that did not change', () => {
    let trees: Record<string, KbTreeNode[]> = { ALY }
    const { result, rerender } = renderHook(() => useKbTreeSelection('t1', (key) => trees[key]))
    act(() => result.current.request('ALY', ['f1', 'b', 'g']))
    trees = { ALY: ALY.filter((n) => n.id !== 'g').map((n) => (n.id === 'f1' ? { ...n, parent_id: null } : n)) }
    rerender()
    expect(result.current.ids).toEqual(['b'])
  })

  it('empties on a team change and refuses past 50', () => {
    const big = Array.from({ length: 60 }, (_, i) => makeKbTreeNode(`p${String(i).padStart(2, '0')}`, { position: `a${String(i).padStart(2, '0')}` }))
    let team = 't1'
    const { result, rerender } = renderHook(() => useKbTreeSelection(team, () => big))
    act(() => result.current.request('ALY', big.map((n) => n.id)))
    expect(result.current.ids).toHaveLength(MAX_KB_SELECTION)
    expect(result.current.refused).toBe(true)
    team = 't2'
    rerender()
    expect(result.current).toMatchObject({ spaceKey: null, ids: [], refused: false })
  })
})
