import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { teamScopeStore } from '@/lib/team-scope-store'
import { KB_PANE_MAX_DEPTH, kbPaneState, useKbPaneState } from '../kb-pane-state'

beforeEach(() => {
  teamScopeStore.reset()
  kbPaneState.reset()
  teamScopeStore.setReady('team-a', true)
})
afterEach(() => {
  cleanup()
  teamScopeStore.reset()
  kbPaneState.reset()
})

describe('kb pane state store', () => {
  it('sets and gets the scroll and selection of a level', () => {
    expect(kbPaneState.getLevel('team-a', 'KB', null)).toBeUndefined()
    kbPaneState.setLevel('team-a', 'KB', null, { scrollTop: 120 })
    kbPaneState.setLevel('team-a', 'KB', null, { selectedId: 'p1' })
    expect(kbPaneState.getLevel('team-a', 'KB', null)).toEqual({ scrollTop: 120, selectedId: 'p1' })
    expect(kbPaneState.getLevel('team-a', 'KB', 'f1')).toBeUndefined()
    expect(kbPaneState.getLevel('team-a', 'OTHER', null)).toBeUndefined()
  })

  it('pushes and pops the drilled stack', () => {
    kbPaneState.push('team-a', 'KB', { parentId: null, rowId: 'f1' })
    kbPaneState.push('team-a', 'KB', { parentId: 'f1', rowId: 'f2' })
    kbPaneState.setLevel('team-a', 'KB', 'f2', { scrollTop: 5 })
    expect(kbPaneState.getStack('KB')).toHaveLength(2)
    expect(kbPaneState.pop('team-a', 'KB')).toEqual({ parentId: 'f1', rowId: 'f2' })
    expect(kbPaneState.getLevel('team-a', 'KB', 'f2')).toBeUndefined()
    expect(kbPaneState.pop('team-a', 'KB')).toEqual({ parentId: null, rowId: 'f1' })
    expect(kbPaneState.pop('team-a', 'KB')).toBeUndefined()
  })

  it('caps the stack at 8 levels, dropping the oldest', () => {
    for (let i = 0; i < KB_PANE_MAX_DEPTH + 3; i++) {
      kbPaneState.push('team-a', 'KB', { parentId: `f${i}`, rowId: `f${i + 1}` })
    }
    const stack = kbPaneState.getStack('KB')
    expect(KB_PANE_MAX_DEPTH).toBe(8)
    expect(stack).toHaveLength(8)
    expect(stack[0].parentId).toBe('f3')
  })

  it('resets when the team changes (also when switching back)', () => {
    kbPaneState.setLevel('team-a', 'KB', null, { scrollTop: 9 })
    kbPaneState.push('team-a', 'KB', { parentId: null, rowId: 'f1' })
    teamScopeStore.setReady('team-b', true)
    expect(kbPaneState.getLevel('team-b', 'KB', null)).toBeUndefined()
    expect(kbPaneState.getStack('KB')).toEqual([])
    teamScopeStore.setReady('team-a', true)
    expect(kbPaneState.getLevel('team-a', 'KB', null)).toBeUndefined()
    expect(kbPaneState.getStack('KB')).toEqual([])
  })

  it('drops a late write tagged with the previous team', () => {
    teamScopeStore.setReady('team-b', true)
    kbPaneState.setLevel('team-a', 'KB', null, { scrollTop: 1 })
    kbPaneState.push('team-a', 'KB', { parentId: null, rowId: 'f1' })
    expect(kbPaneState.getLevel('team-a', 'KB', null)).toBeUndefined()
    expect(kbPaneState.getLevel('team-b', 'KB', null)).toBeUndefined()
    expect(kbPaneState.getStack('KB')).toEqual([])
  })

  it('clears on sign-out (team scope back to unset), even if the same team returns', () => {
    kbPaneState.setLevel('team-a', 'KB', null, { scrollTop: 9 })
    kbPaneState.push('team-a', 'KB', { parentId: null, rowId: 'f1' })
    teamScopeStore.reset()
    teamScopeStore.setReady('team-a', true)
    expect(kbPaneState.getLevel('team-a', 'KB', null)).toBeUndefined()
    expect(kbPaneState.getStack('KB')).toEqual([])
  })

  it('notifies subscribers on change and on reset, not after unsubscribe', () => {
    const l = vi.fn()
    const off = kbPaneState.subscribe(l)
    kbPaneState.setLevel('team-a', 'KB', null, { scrollTop: 1 })
    expect(l).toHaveBeenCalledTimes(1)
    teamScopeStore.setReady('team-b', true)
    expect(l).toHaveBeenCalledTimes(2)
    off()
    kbPaneState.setLevel('team-b', 'KB', null, { scrollTop: 2 })
    expect(l).toHaveBeenCalledTimes(2)
  })

  it('persists nothing', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    kbPaneState.setLevel('team-a', 'KB', null, { scrollTop: 1 })
    kbPaneState.push('team-a', 'KB', { parentId: null, rowId: 'f1' })
    expect(setItem).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
    setItem.mockRestore()
  })
})

describe('useKbPaneState', () => {
  it('returns state scoped to the current team and re-renders on writes', () => {
    const { result } = renderHook(() => useKbPaneState())
    expect(result.current.teamId).toBe('team-a')
    act(() => result.current.setLevel('KB', null, { scrollTop: 40 }))
    expect(result.current.getLevel('KB', null)).toEqual({ scrollTop: 40 })
  })

  it('a setter captured before a team switch is dropped', () => {
    const { result } = renderHook(() => useKbPaneState())
    const stale = result.current.setLevel
    act(() => teamScopeStore.setReady('team-b', true))
    act(() => stale('KB', null, { scrollTop: 7 }))
    expect(result.current.teamId).toBe('team-b')
    expect(result.current.getLevel('KB', null)).toBeUndefined()
  })
})

describe('kb pane state scroll', () => {
  it('stores the scroll offset without emitting and drops it for another team', () => {
    const listener = vi.fn()
    const off = kbPaneState.subscribe(listener)
    kbPaneState.setScroll('team-a', 'KB', null, 42)
    expect(listener).not.toHaveBeenCalled()
    expect(kbPaneState.getLevel('team-a', 'KB', null)).toEqual({ scrollTop: 42 })
    kbPaneState.setScroll('team-b', 'KB', null, 7)
    expect(kbPaneState.getLevel('team-a', 'KB', null)).toEqual({ scrollTop: 42 })
    off()
  })
})
