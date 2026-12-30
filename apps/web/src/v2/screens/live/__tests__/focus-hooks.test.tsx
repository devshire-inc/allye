import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeLiveRun } from '@/test/fixtures/live'

const mm = vi.hoisted(() => ({ compact: false }))
vi.mock('@/hooks/use-media-query', () => ({ useMediaQuery: () => mm.compact }))

import * as viewHooks from '../hooks/use-live-view'

const { useLiveCompact, useLiveFocus } = viewHooks

const runs = [
  makeLiveRun({ id: 'r-b', shortId: 'abcd1234', role: 'session' }),
  makeLiveRun({ id: 'r-a', shortId: 'ffff0000', role: 'bridge' }),
]

const wrap = (url: string) =>
  function W({ children }: { children: ReactNode }) {
    return <MemoryRouter initialEntries={[url]}>{children}</MemoryRouter>
  }

function focusHook(url: string, list = runs) {
  return renderHook(
    () => ({ f: useLiveFocus(list), loc: useLocation() }),
    { wrapper: wrap(url) },
  )
}

describe('useLiveFocus (AC-03, AC-10)', () => {
  it('focuses a valid short id', () => {
    expect(focusHook('/live?session=abcd1234').result.current.f.focused?.id).toBe('r-b')
  })
  it.each([
    'deadbeef',
    'ABCD',
    'abc',
    'abcdef012',
    '%3Cscript%3E',
    '..%2Fx',
    'abcd',
  ])('ignores %s and focuses the first session', (v) => {
    expect(focusHook(`/live?session=${v}`).result.current.f.focused?.id).toBe('r-a')
  })
  it('uses the first value of a repeated param', () => {
    expect(focusHook('/live?session=abcd1234&session=ffff0000').result.current.f.focused?.id).toBe('r-b')
    expect(focusHook('/live?session=nope&session=abcd1234').result.current.f.focused?.id).toBe('r-a')
  })
  it('is null with no sessions', () => {
    expect(focusHook('/live?session=abcd1234', []).result.current.f.focused).toBeNull()
  })
  it('select writes the short id with replace and keeps other params', () => {
    const { result } = focusHook('/live?x=1')
    act(() => result.current.f.select('r-b'))
    expect(result.current.loc.search).toContain('x=1')
    expect(result.current.loc.search).toContain('session=abcd1234')
    expect(result.current.f.focused?.id).toBe('r-b')
  })
  it('select ignores an unknown or hostile id', () => {
    const { result } = focusHook('/live')
    for (const id of ['<b>', 'abcd1234', '\u{202e}r-b', null]) {
      act(() => result.current.f.select(id))
      expect(result.current.loc.search).toBe('')
      expect(result.current.f.focused?.id).toBe('r-a')
    }
  })
  describe('clear (ALY-260 AC-06)', () => {
    it('clears the focus and removes ?session= keeping other params', () => {
      const { result } = focusHook('/live?x=1&session=abcd1234')
      expect(result.current.f.focusedId).toBe('r-b')
      act(() => result.current.f.clear())
      expect(result.current.f.focusedId).toBeNull()
      expect(result.current.f.focused).toBeNull()
      expect(result.current.loc.search).toBe('?x=1')
    })
    it('select after clear focuses again', () => {
      const { result } = focusHook('/live?session=abcd1234')
      act(() => result.current.f.clear())
      act(() => result.current.f.select('r-a'))
      expect(result.current.f.focusedId).toBe('r-a')
      expect(result.current.loc.search).toContain('session=ffff0000')
    })
    it('a snapshot update does not re-focus', () => {
      let list = runs
      const { result, rerender } = renderHook(() => useLiveFocus(list), { wrapper: wrap('/live?session=abcd1234') })
      act(() => result.current.clear())
      list = [...runs, makeLiveRun({ id: 'r-c', shortId: 'cccc0000' })]
      rerender()
      expect(result.current.focusedId).toBeNull()
    })
    it('a browser param change un-clears', () => {
      const { result } = renderHook(() => ({ f: useLiveFocus(runs), nav: useNavigate() }), { wrapper: wrap('/live?session=abcd1234') })
      act(() => result.current.f.clear())
      expect(result.current.f.focusedId).toBeNull()
      act(() => result.current.nav('/live?session=ffff0000'))
      expect(result.current.f.focusedId).toBe('r-a')
    })
  })
  it('falls back without throwing when the focused session is removed', () => {
    let list = runs
    const { result, rerender } = renderHook(() => useLiveFocus(list), { wrapper: wrap('/live?session=abcd1234') })
    expect(result.current.focused?.id).toBe('r-b')
    list = runs.slice(1)
    rerender()
    expect(result.current.focused?.id).toBe('r-a')
    list = []
    rerender()
    expect(result.current.focused).toBeNull()
  })
})

describe('useLiveFocus sticky by run id (ALY-215 AC-20, BR-12, D-22)', () => {
  const bridgeB = makeLiveRun({ id: 'r-b', shortId: 'abcd1234', role: 'bridge' })
  const sessionA = makeLiveRun({ id: 'r-a', shortId: 'ffff0000', role: 'session' })
  const needsYou = makeLiveRun({ id: 'r-n', shortId: '0000beef', role: 'bridge', attention: 'needs_you', state: 'waiting_input' })
  const noShort = makeLiveRun({ id: 'r-x', shortId: null, role: 'session' })

  function sticky(url: string, initial: readonly ReturnType<typeof makeLiveRun>[] = runs) {
    let list = initial
    const hook = renderHook(() => ({ f: useLiveFocus(list), loc: useLocation(), nav: useNavigate() }), { wrapper: wrap(url) })
    const set = (next: readonly ReturnType<typeof makeLiveRun>[]) => {
      list = next
      hook.rerender()
    }
    return { ...hook, set }
  }

  it('keeps the focus when a new snapshot reorders the runs without a param', () => {
    const { result, set } = sticky('/live')
    expect(result.current.f.focusedId).toBe('r-a')
    set([bridgeB, sessionA])
    expect(result.current.f.focusedId).toBe('r-a')
    expect(result.current.loc.search).toBe('')
  })
  it('a new needs-you run never steals the focus', () => {
    const { result, set } = sticky('/live')
    set([needsYou, ...runs])
    expect(result.current.f.focusedId).toBe('r-a')
  })
  it('keeps an ended focused run that stays in the snapshot', () => {
    const { result, set } = sticky('/live')
    set([runs[0], { ...runs[1], state: 'ended', endedAt: '2026-10-20T12:30:00.000Z' }])
    expect(result.current.f.focusedId).toBe('r-a')
  })
  it('picks the first run in rank order once when the focused run leaves, then keeps it', () => {
    const { result, set } = sticky('/live')
    set([runs[0]])
    expect(result.current.f.focusedId).toBe('r-b')
    set([needsYou, sessionA, runs[0]])
    expect(result.current.f.focusedId).toBe('r-b')
    expect(result.current.loc.search).toBe('')
  })
  it('a matching param wins and becomes sticky, including back and forward', () => {
    const { result } = sticky('/live?session=ffff0000')
    expect(result.current.f.focusedId).toBe('r-a')
    act(() => result.current.nav('/live?session=abcd1234'))
    expect(result.current.f.focusedId).toBe('r-b')
    act(() => result.current.nav(-1))
    expect(result.current.f.focusedId).toBe('r-a')
    act(() => result.current.nav(1))
    expect(result.current.f.focusedId).toBe('r-b')
  })
  it.each(['deadbeef', '0000aaaa', 'ABCD', '%3Cscript%3E', encodeURIComponent('\u{202e}abcd')])(
    'keeps the sticky run for the param %s',
    (v) => {
      const { result } = sticky('/live')
      act(() => result.current.f.select('r-b'))
      act(() => result.current.nav(`/live?session=${v}`))
      expect(result.current.f.focusedId).toBe('r-b')
    },
  )
  it('keeps the sticky run when the param is removed', () => {
    const { result } = sticky('/live?session=abcd1234')
    expect(result.current.f.focusedId).toBe('r-b')
    act(() => result.current.nav('/live'))
    expect(result.current.f.focusedId).toBe('r-b')
  })
  it('selects a run without a short id by run id and writes no URL', () => {
    const { result, set } = sticky('/live', [...runs, noShort])
    act(() => result.current.f.select('r-x'))
    expect(result.current.f.focusedId).toBe('r-x')
    expect(result.current.loc.search).toBe('')
    set([noShort, ...runs])
    expect(result.current.f.focusedId).toBe('r-x')
  })
  it('a pick without a short id overrides a matching param until the param changes', () => {
    const { result } = sticky('/live?session=abcd1234', [...runs, noShort])
    expect(result.current.f.focusedId).toBe('r-b')
    act(() => result.current.f.select('r-x'))
    expect(result.current.f.focusedId).toBe('r-x')
    expect(result.current.loc.search).toBe('?session=abcd1234')
    act(() => result.current.nav('/live?session=ffff0000'))
    expect(result.current.f.focusedId).toBe('r-a')
    act(() => result.current.nav('/live?session=abcd1234'))
    expect(result.current.f.focusedId).toBe('r-b')
  })
})

describe('useLiveCompact and the retired view choice (ALY-259 AC-01, D-40)', () => {
  beforeEach(() => {
    mm.compact = false
    window.localStorage.clear()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it('follows the compact media query', () => {
    expect(renderHook(() => useLiveCompact()).result.current).toBe(false)
    mm.compact = true
    expect(renderHook(() => useLiveCompact()).result.current).toBe(true)
  })

  it('exports no view hook or storage key', () => {
    expect(Object.keys(viewHooks).sort()).toEqual(['useLiveCompact', 'useLiveFocus'])
  })

  it('never reads or writes allye:live:view', () => {
    window.localStorage.setItem('allye:live:view', 'fleet')
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const { result } = renderHook(() => ({ c: useLiveCompact(), f: useLiveFocus(runs) }), { wrapper: wrap('/live') })
    act(() => result.current.f.select('r-b'))
    expect(getItem).not.toHaveBeenCalled()
    expect(setItem).not.toHaveBeenCalled()
  })
})
