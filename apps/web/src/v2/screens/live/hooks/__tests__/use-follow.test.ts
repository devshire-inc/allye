import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TimelineCrewEntry } from '../../model/timeline'
import type { TreeCallRow, TreeModel, TreeNode, TreeRow, TreeStateRow } from '../../model/tree'
import { HIGHLIGHT_MS, activeNodeId, useFollow, visibleChanges } from '../use-follow'

// ALY-264.16 (AC-22, AC-32, D-21): follow mode of the flight-log tree. Following by default (the AC-26 defaults, no
// manual open); a manual open or fold pauses it and keeps the manual states; "N new" counts the visible changes
// applied since the pause (calls started or ended, phrases, task moves, state rows), one counter per run; resume
// clears the manual opens and folds the trails; a task pick opens and highlights its node for 2 s (fake timers).

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

function call(id: string, { active = false, phrases = 0, taskKey = 'ALY-2.1' }: { active?: boolean; phrases?: number; taskKey?: string | null } = {}): TreeCallRow {
  const entry: TimelineCrewEntry = {
    kind: 'crew',
    id,
    at: at(0),
    startKnown: true,
    endedAt: active ? null : at(10),
    active,
    role: 'pilot',
    roleLabel: 'Pilot',
    taskKey,
    start: null,
    progress: null,
    result: null,
    template: { start: 'Engineer launched', result: null },
    chips: [],
    next: null,
    trail: phrases > 0 ? { items: Array.from({ length: phrases }, (_, i) => ({ at: at(i), text: `p${i}` })), verbs: [], count: phrases } : null,
  }
  return { kind: 'call', id, depth: 2, entry, starting: null, par: false }
}

const move = (id: string): TreeRow => ({
  kind: 'task',
  id,
  depth: 2,
  entry: { kind: 'task', id, at: at(5), taskKey: 'ALY-2.1', from: 'todo', to: 'in_progress', text: 'x' },
})
const stateRow = (id: string): TreeStateRow => ({ kind: 'state', id, depth: 2, state: 'waiting_input', at: at(6), text: '? needs you', answered: false })

function node(id: string, rows: TreeRow[], over: Partial<TreeNode> = {}): TreeNode {
  const taskKey = id.startsWith('task:') ? id.slice(5) : null
  return {
    id,
    kind: taskKey !== null ? 'task' : 'planning',
    label: id,
    title: id,
    taskKey,
    rows,
    startedAt: rows.length > 0 ? at(0) : null,
    endedAt: null,
    queued: rows.length === 0,
    alert: null,
    defaultOpen: rows.some((r) => r.kind === 'call' && r.entry.active),
    taskStatus: taskKey !== null ? 'in_progress' : null,
    ...over,
  }
}

const model = (nodes: TreeNode[], rootRows: TreeStateRow[] = []): TreeModel => ({ nodes, rootRows, running: 0, ended: false })

/** Planning (ended call), 2.1 running (open by default), 2.2 queued. */
const BASE = model([node('planning', [call('plan')]), node('task:ALY-2.1', [call('pilot', { active: true, phrases: 1 })]), node('task:ALY-2.2', [])])

function setup(first: TreeModel = BASE, runId = 'run-1') {
  return renderHook((p: { runId: string; model: TreeModel }) => useFollow(p), { initialProps: { runId, model: first } })
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('visibleChanges and activeNodeId (AC-22)', () => {
  it('counts a call once when it starts and once when it ends, each phrase, each task move and each state row', () => {
    expect(visibleChanges(model([]))).toBe(0)
    expect(visibleChanges(model([node('task:ALY-2.1', [call('a', { active: true })])]))).toBe(1)
    expect(visibleChanges(model([node('task:ALY-2.1', [call('a')])]))).toBe(2)
    expect(visibleChanges(model([node('task:ALY-2.1', [call('a', { phrases: 3 }), move('m'), stateRow('s')])], [stateRow('end')]))).toBe(8)
  })

  it('keeps the last node open by default in view, none when no node is', () => {
    expect(activeNodeId(BASE)).toBe('task:ALY-2.1')
    expect(activeNodeId(model([node('planning', [call('plan')])]))).toBeNull()
  })
})

describe('useFollow (AC-22, D-21)', () => {
  it('follows by default: no manual open, no new count, no highlight', () => {
    const { result } = setup()
    expect(result.current.following).toBe(true)
    expect(result.current.open.size).toBe(0)
    expect(result.current.newCount).toBe(0)
    expect(result.current.highlightId).toBeNull()
  })

  it('stops following on a manual fold or open and keeps every manual state', () => {
    const { result } = setup()
    act(() => result.current.toggle('task:ALY-2.1'))
    expect(result.current.following).toBe(false)
    expect(result.current.open.get('task:ALY-2.1')).toBe(false)
    act(() => result.current.toggle('planning'))
    expect(result.current.open.get('planning')).toBe(true)
    expect(result.current.open.get('task:ALY-2.1')).toBe(false)
    act(() => result.current.toggle('task:ALY-2.1'))
    expect(result.current.open.get('task:ALY-2.1')).toBe(true)
    expect(result.current.following).toBe(false)
  })

  it('never pauses on a queued node or an unknown id', () => {
    const { result } = setup()
    act(() => result.current.toggle('task:ALY-2.2'))
    act(() => result.current.toggle('nope'))
    expect(result.current.following).toBe(true)
  })

  it('counts the visible changes applied since the pause: started, ended, phrases, task moves, state rows', () => {
    const { result, rerender } = setup()
    // Changes while following are not counted.
    const grown = model([node('planning', [call('plan')]), node('task:ALY-2.1', [call('pilot', { active: true, phrases: 2 })]), node('task:ALY-2.2', [])])
    rerender({ runId: 'run-1', model: grown })
    expect(result.current.newCount).toBe(0)
    act(() => result.current.toggle('planning'))
    expect(result.current.newCount).toBe(0)
    // The pilot ends (+1) with 2 more phrases (+2); a copilot starts (+1); a task move (+1) and a needs-you row (+1).
    const later = model([
      node('planning', [call('plan')]),
      node('task:ALY-2.1', [call('pilot', { phrases: 4 }), call('copilot', { active: true }), move('mv'), stateRow('wait')]),
      node('task:ALY-2.2', []),
    ])
    rerender({ runId: 'run-1', model: later })
    expect(result.current.newCount).toBe(6)
    // An ended row at the root (+1).
    rerender({ runId: 'run-1', model: model(later.nodes, [stateRow('end')]) })
    expect(result.current.newCount).toBe(7)
  })

  it('resumes: follows again, clears the manual opens and the count, and folds the expanded trails', () => {
    const { result, rerender } = setup()
    act(() => result.current.toggle('task:ALY-2.1'))
    rerender({ runId: 'run-1', model: model([...BASE.nodes, node('other', [call('o', { active: true })])]) })
    expect(result.current.newCount).toBe(1)
    const epoch = result.current.trailEpoch
    act(() => result.current.resume())
    expect(result.current.following).toBe(true)
    expect(result.current.open.size).toBe(0)
    expect(result.current.newCount).toBe(0)
    expect(result.current.trailEpoch).not.toBe(epoch)
  })

  it('resets on a run switch: following, no manual open, a fresh counter', () => {
    const { result, rerender } = setup()
    act(() => result.current.toggle('task:ALY-2.1'))
    rerender({ runId: 'run-1', model: model([...BASE.nodes, node('other', [call('o', { active: true })])]) })
    expect(result.current.newCount).toBe(1)
    rerender({ runId: 'run-2', model: BASE })
    expect(result.current.following).toBe(true)
    expect(result.current.open.size).toBe(0)
    expect(result.current.newCount).toBe(0)
    act(() => result.current.toggle('task:ALY-2.1'))
    expect(result.current.newCount).toBe(0)
  })
})

describe('node reveal (ALY-267 D-22)', () => {
  type Props = { runId: string; model: TreeModel; pickKey?: number; reveal?: { nodeId: string; seq: number } | null }

  function revealing(first: Props) {
    return renderHook((p: Props) => useFollow(p), { initialProps: first })
  }

  it.each(['planning', 'task:ALY-2.1'])('opens and highlights %s on mount for 2 s, as a manual open', (nodeId) => {
    const { result } = revealing({ runId: 'run-1', model: BASE, reveal: { nodeId, seq: 1 } })
    expect(result.current.following).toBe(false)
    expect(result.current.open.get(nodeId)).toBe(true)
    expect(result.current.highlightId).toBe(nodeId)
    act(() => void vi.advanceTimersByTime(HIGHLIGHT_MS))
    expect(result.current.highlightId).toBeNull()
    expect(result.current.open.get(nodeId)).toBe(true)
  })

  it('counts what changes after it in the "N new" of the pause', () => {
    const { result, rerender } = revealing({ runId: 'run-1', model: BASE, reveal: { nodeId: 'planning', seq: 1 } })
    expect(result.current.newCount).toBe(0)
    const next = model([node('planning', [call('plan')]), node('task:ALY-2.1', [call('pilot', { active: true, phrases: 2 })]), node('task:ALY-2.2', [])])
    rerender({ runId: 'run-1', model: next, reveal: { nodeId: 'planning', seq: 1 } })
    expect(result.current.newCount).toBe(1)
  })

  it('waits for a node the tree does not hold yet', () => {
    const reveal = { nodeId: 'other', seq: 1 }
    const { result, rerender } = revealing({ runId: 'run-1', model: BASE, reveal })
    expect(result.current.following).toBe(true)
    expect(result.current.highlightId).toBeNull()
    rerender({ runId: 'run-1', model: model([...BASE.nodes, node('other', [call('o')])]), reveal })
    expect(result.current.highlightId).toBe('other')
  })

  it('applies a reveal once, whatever renders after it, a resume included', () => {
    const reveal = { nodeId: 'planning', seq: 1 }
    const { result, rerender } = revealing({ runId: 'run-1', model: BASE, reveal })
    act(() => result.current.resume())
    rerender({ runId: 'run-1', model: { ...BASE }, reveal })
    expect(result.current.following).toBe(true)
    rerender({ runId: 'run-1', model: { ...BASE }, pickKey: 1, reveal })
    expect(result.current.following).toBe(true)
    expect(result.current.open.size).toBe(0)
  })

  it('applies a new reveal of the same node and restarts the 2 s', () => {
    const { result, rerender } = revealing({ runId: 'run-1', model: BASE, reveal: { nodeId: 'planning', seq: 1 } })
    act(() => void vi.advanceTimersByTime(1500))
    rerender({ runId: 'run-1', model: BASE, reveal: { nodeId: 'planning', seq: 2 } })
    act(() => void vi.advanceTimersByTime(1500))
    expect(result.current.highlightId).toBe('planning')
    act(() => void vi.advanceTimersByTime(500))
    expect(result.current.highlightId).toBeNull()
  })

  it('leaves the follow mode alone without a reveal', () => {
    const { result } = revealing({ runId: 'run-1', model: BASE, reveal: null })
    expect(result.current.following).toBe(true)
    expect(result.current.highlightId).toBeNull()
    expect(result.current.open.size).toBe(0)
  })
})

describe('task pick (AC-32)', () => {
  it('opens and highlights the task node for 2 s and stops following', () => {
    const { result } = setup()
    act(() => result.current.pickTask('ALY-2.1'))
    expect(result.current.following).toBe(false)
    expect(result.current.open.get('task:ALY-2.1')).toBe(true)
    expect(result.current.highlightId).toBe('task:ALY-2.1')
    act(() => void vi.advanceTimersByTime(HIGHLIGHT_MS - 1))
    expect(result.current.highlightId).toBe('task:ALY-2.1')
    act(() => void vi.advanceTimersByTime(1))
    expect(result.current.highlightId).toBeNull()
    // The manual open stays after the highlight.
    expect(result.current.open.get('task:ALY-2.1')).toBe(true)
  })

  it('highlights the queued node of a task with no call yet', () => {
    const { result } = setup()
    act(() => result.current.pickTask('ALY-2.2'))
    expect(result.current.highlightId).toBe('task:ALY-2.2')
  })

  it('falls back to the node holding the task\'s calls, and ignores a task the tree does not hold', () => {
    const { result } = setup(model([node('other', [call('o', { taskKey: 'ALY-9.1' })])]))
    act(() => result.current.pickTask('ALY-9.1'))
    expect(result.current.highlightId).toBe('other')
    act(() => result.current.resume())
    act(() => result.current.pickTask('ALY-7.7'))
    expect(result.current.following).toBe(true)
  })

  it('restarts the 2 s on a new pick and clears its timer on unmount', () => {
    const { result, unmount } = setup()
    act(() => result.current.pickTask('ALY-2.1'))
    act(() => void vi.advanceTimersByTime(1500))
    act(() => result.current.pickTask('ALY-2.1'))
    act(() => void vi.advanceTimersByTime(1500))
    expect(result.current.highlightId).toBe('task:ALY-2.1')
    act(() => void vi.advanceTimersByTime(500))
    expect(result.current.highlightId).toBeNull()
    act(() => result.current.pickTask('ALY-2.2'))
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
