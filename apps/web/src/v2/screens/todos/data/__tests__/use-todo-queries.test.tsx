import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getCounts: vi.fn(),
  getView: vi.fn(),
  getTodos: vi.fn(),
  user: { current: { id: 'user-a' } as { id: string } | null },
}))

vi.mock('@/services/todo.service', () => ({
  todoService: { getCounts: mocks.getCounts, getView: mocks.getView, getTodos: mocks.getTodos },
}))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({ user: mocks.user.current }),
}))

import {
  refetchAfterRenumber,
  retryAfterSeconds,
  todoCacheKeys,
  useTodoCounts,
  useTodosByStatus,
  useTodoView,
} from '../use-todo-queries'

function todo(id: string, extra: Record<string, unknown> = {}) {
  return { id, user_id: 'x', title: `t-${id}`, content: '', status: 'pending', priority: 'medium', tags: [], ...extra }
}
function counts(version: string) {
  return { today: { total: 1, overdue: 0, now: 1, later: 0, closed_today: null }, upcoming: 0, someday: 0, logbook: 0, version }
}
function http429(retryAfter?: number) {
  const e = new Error('Too many') as Error & { response: { status: number }; retryAfter?: number }
  e.response = { status: 429 }
  if (retryAfter !== undefined) e.retryAfter = retryAfter
  return e
}

let client: QueryClient
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}
function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
}
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(5) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  mocks.user.current = { id: 'user-a' }
  mocks.getCounts.mockReset().mockResolvedValue(counts('v1'))
  mocks.getView.mockReset().mockResolvedValue({ items: [], next_cursor: null })
  mocks.getTodos.mockReset().mockResolvedValue([])
  setVisibility('visible')
})
afterEach(() => {
  vi.useRealTimers()
  setVisibility('visible')
})

describe('useTodoView', () => {
  it('fetches the first page with today, limit 200 and passes the cursor on load more', async () => {
    vi.setSystemTime(new Date(2026, 9, 18, 10))
    mocks.getView
      .mockResolvedValueOnce({ items: [todo('1'), todo('2')], next_cursor: 'c1' })
      .mockResolvedValueOnce({ items: [todo('2'), todo('3')], next_cursor: null })
    const { result } = renderHook(() => useTodoView('today', { sort: 'date' }), { wrapper })
    await waitFor(() => expect(result.current.items).toHaveLength(2))
    expect(mocks.getView).toHaveBeenCalledWith('today', { sort: 'date', today: '2026-10-18', limit: 200 })
    expect(result.current.hasMore).toBe(true)
    await act(async () => { await result.current.loadMore() })
    expect(mocks.getView).toHaveBeenLastCalledWith('today', { sort: 'date', today: '2026-10-18', limit: 200, cursor: 'c1' })
    // deduped by id across pages
    await waitFor(() => expect(result.current.items.map((t) => t.id)).toEqual(['1', '2', '3']))
    expect(result.current.hasMore).toBe(false)
  })

  it('uses a first page of 50 for the logbook', async () => {
    renderHook(() => useTodoView('logbook'), { wrapper })
    await waitFor(() => expect(mocks.getView).toHaveBeenCalled())
    expect(mocks.getView.mock.calls[0][1]).toMatchObject({ limit: 50 })
  })

  it('exposes the raw error and retry', async () => {
    const boom = Object.assign(new Error('boom'), { response: { status: 400 } })
    mocks.getView.mockRejectedValueOnce(boom).mockResolvedValueOnce({ items: [todo('1')], next_cursor: null })
    const { result } = renderHook(() => useTodoView('someday'), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBe(boom)
    await act(async () => { await result.current.retry() })
    await waitFor(() => expect(result.current.items).toHaveLength(1))
  })

  it('stores view data as an object, never a bare array', async () => {
    mocks.getView.mockResolvedValue({ items: [todo('1')], next_cursor: null })
    const { result } = renderHook(() => useTodoView('today'), { wrapper })
    await waitFor(() => expect(result.current.items).toHaveLength(1))
    const cached = client.getQueriesData({ queryKey: ['todos'] })
    expect(cached.length).toBeGreaterThan(0)
    for (const [, data] of cached) expect(Array.isArray(data)).toBe(false)
  })

  it('does not call the service without a signed-in user', async () => {
    mocks.user.current = null
    const { result } = renderHook(() => useTodoView('today'), { wrapper })
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(mocks.getView).not.toHaveBeenCalled()
    expect(mocks.getCounts).not.toHaveBeenCalled()
    expect(result.current.items).toEqual([])
  })

  it('writes nothing to localStorage or sessionStorage', async () => {
    const before = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })]
    mocks.getView.mockResolvedValue({ items: [todo('1')], next_cursor: null })
    const { result } = renderHook(() => useTodoView('today'), { wrapper })
    await waitFor(() => expect(result.current.items).toHaveLength(1))
    expect([JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })]).toEqual(before)
  })
})

describe('counts polling and version refetch', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 9, 18, 10))
    mocks.getView.mockResolvedValue({ items: [todo('1')], next_cursor: null })
  })

  function mountBoth() {
    return renderHook(
      () => ({ c: useTodoCounts(), v: useTodoView('today') }),
      { wrapper },
    )
  }

  it('sends today and utc_offset (minutes east) to counts', async () => {
    renderHook(() => useTodoCounts(), { wrapper })
    await flush()
    const expected = -new Date(2026, 9, 18, 10).getTimezoneOffset() || 0
    expect(mocks.getCounts).toHaveBeenCalledWith('2026-10-18', expected)
  })

  it('polls only the counts every 60 s and leaves the view alone while the version is unchanged', async () => {
    const { result } = mountBoth()
    await flush()
    expect(result.current.v.items).toHaveLength(1)
    expect(mocks.getCounts).toHaveBeenCalledTimes(1)
    expect(mocks.getView).toHaveBeenCalledTimes(1)
    await tick(60_000)
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
    await tick(60_000)
    expect(mocks.getCounts).toHaveBeenCalledTimes(3)
    expect(mocks.getView).toHaveBeenCalledTimes(1)
  })

  it('refetches the view once (first page only) when the version changes, not on first load', async () => {
    mocks.getView
      .mockResolvedValueOnce({ items: [todo('1')], next_cursor: 'c1' })
      .mockResolvedValueOnce({ items: [todo('2')], next_cursor: null })
    const { result } = mountBoth()
    await flush()
    expect(mocks.getView).toHaveBeenCalledTimes(1)
    await act(async () => { await result.current.v.loadMore() })
    expect(mocks.getView).toHaveBeenCalledTimes(2)
    mocks.getView.mockClear()
    mocks.getView.mockResolvedValue({ items: [todo('9')], next_cursor: null })
    mocks.getCounts.mockResolvedValue(counts('v2'))
    await tick(60_000)
    await flush()
    expect(mocks.getView).toHaveBeenCalledTimes(1)
    expect(mocks.getView.mock.calls[0][1]).not.toHaveProperty('cursor')
    expect(result.current.v.items.map((t) => t.id)).toEqual(['9'])
  })

  it('pauses polling for Retry-After on a 429, keeps the last data, then resumes', async () => {
    const { result } = mountBoth()
    await flush()
    expect(result.current.c.counts?.version).toBe('v1')
    mocks.getCounts.mockRejectedValueOnce(http429(120))
    await tick(60_000)
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
    expect(result.current.c.isPaused).toBe(true)
    expect(result.current.c.counts?.version).toBe('v1')
    await tick(100_000)
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
    // a focus event does not break the pause
    act(() => { window.dispatchEvent(new Event('focus')) })
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
    await tick(21_000)
    expect(result.current.c.isPaused).toBe(false)
    expect(mocks.getCounts).toHaveBeenCalledTimes(3)
    await tick(60_000)
    expect(mocks.getCounts).toHaveBeenCalledTimes(4)
  })

  it('falls back to 60 s without Retry-After and clamps it', () => {
    expect(retryAfterSeconds(http429())).toBe(60)
    expect(retryAfterSeconds(http429(0))).toBe(1)
    expect(retryAfterSeconds(http429(99999))).toBe(3600)
    expect(retryAfterSeconds(http429(2.2))).toBe(3)
  })

  it('does not poll while the tab is hidden', async () => {
    renderHook(() => useTodoCounts(), { wrapper })
    await flush()
    setVisibility('hidden')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await tick(180_000)
    expect(mocks.getCounts).toHaveBeenCalledTimes(1)
  })

  it('with live=false fetches once, does not poll and ignores focus, but an explicit refetch still works', async () => {
    const { result } = renderHook(() => useTodoCounts({ live: false }), { wrapper })
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(1)
    await tick(180_000)
    expect(mocks.getCounts).toHaveBeenCalledTimes(1)
    act(() => { window.dispatchEvent(new Event('focus')) })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(1)
    await act(async () => { await result.current.refetch() })
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
  })

  it('resumes polling when live goes from false to true', async () => {
    const { rerender } = renderHook(({ live }) => useTodoCounts({ live }), { wrapper, initialProps: { live: false } })
    await flush()
    await tick(120_000)
    expect(mocks.getCounts).toHaveBeenCalledTimes(1)
    rerender({ live: true })
    await tick(60_000)
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
  })

  it('refetches counts once on window focus and on the tab becoming visible', async () => {
    renderHook(() => useTodoCounts(), { wrapper })
    await flush()
    await tick(6_000)
    act(() => { window.dispatchEvent(new Event('focus')) })
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
    await tick(6_000)
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(3)
  })

  it('debounces wake events: focus bursts and visibility+focus together make one request', async () => {
    renderHook(() => useTodoCounts(), { wrapper })
    await flush()
    await tick(6_000)
    for (let i = 0; i < 5; i++) {
      act(() => { window.dispatchEvent(new Event('focus')) })
      await tick(20)
    }
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
    await tick(6_000)
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
    })
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(3)
  })

  it('ignores focus while the tab is hidden', async () => {
    renderHook(() => useTodoCounts(), { wrapper })
    await flush()
    await tick(6_000)
    setVisibility('hidden')
    act(() => { window.dispatchEvent(new Event('focus')) })
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(1)
  })

  it('refetches the counts once when the UTC offset changes mid-day', async () => {
    const spy = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(180)
    renderHook(() => useTodoCounts(), { wrapper })
    await flush()
    expect(mocks.getCounts).toHaveBeenCalledTimes(1)
    expect(mocks.getCounts.mock.calls[0][1]).toBe(-180)
    spy.mockReturnValue(120)
    setVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await tick(61_000)
    spy.mockRestore()
    expect(mocks.getCounts).toHaveBeenCalledTimes(2)
    expect(mocks.getCounts.mock.calls[1][1]).toBe(-120)
  })

  it('keeps the previous counts while the new day loads (no empty flash) but never across users', async () => {
    vi.setSystemTime(new Date(2026, 9, 18, 23, 59, 30))
    let release: (v: unknown) => void = () => {}
    const { result } = renderHook(() => useTodoCounts(), { wrapper })
    await flush()
    expect(result.current.counts?.version).toBe('v1')
    mocks.getCounts.mockImplementationOnce(() => new Promise((r) => { release = r }))
    await tick(31_000)
    expect(result.current.counts?.version).toBe('v1')
    expect(result.current.isLoading).toBe(false)
    release(counts('v2'))
    await flush()
    expect(result.current.counts?.version).toBe('v2')
  })

  it('a view unmounted at version v1 and mounted again after v2 refetches', async () => {
    const counter = renderHook(() => useTodoCounts(), { wrapper })
    const first = renderHook(() => useTodoView('upcoming'), { wrapper })
    await flush()
    expect(mocks.getView).toHaveBeenCalledTimes(1)
    first.unmount()
    mocks.getCounts.mockResolvedValue(counts('v2'))
    // well inside the 30 s staleTime of the view: only the version change can make it refetch
    await tick(5_000)
    await act(async () => { await counter.result.current.refetch() })
    await flush()
    expect(counter.result.current.version).toBe('v2')
    expect(mocks.getView).toHaveBeenCalledTimes(1)
    renderHook(() => useTodoView('upcoming'), { wrapper })
    await flush()
    expect(mocks.getView).toHaveBeenCalledTimes(2)
  })

  it('a version change during an in-flight loadMore leaves one page and no duplicates', async () => {
    mocks.getView.mockResolvedValueOnce({ items: [todo('1')], next_cursor: 'c1' })
    const { result } = mountBoth()
    await flush()
    let release: (v: unknown) => void = () => {}
    mocks.getView.mockImplementationOnce(() => new Promise((r) => { release = r }))
    act(() => { void result.current.v.loadMore() })
    mocks.getView.mockResolvedValue({ items: [todo('1'), todo('5')], next_cursor: null })
    mocks.getCounts.mockResolvedValue(counts('v2'))
    await tick(60_000)
    await flush()
    release({ items: [todo('1'), todo('2')], next_cursor: null })
    await flush()
    expect(result.current.v.items.map((t) => t.id)).toEqual(['1', '5'])
    expect(result.current.v.hasMore).toBe(false)
  })

  it('refetches counts and views with the new today after local midnight', async () => {
    vi.setSystemTime(new Date(2026, 9, 18, 23, 59, 30))
    mountBoth()
    await flush()
    expect(mocks.getCounts.mock.calls[0][0]).toBe('2026-10-18')
    expect(mocks.getView.mock.calls[0][1]).toMatchObject({ today: '2026-10-18' })
    await tick(31_000)
    expect(mocks.getCounts.mock.calls.at(-1)?.[0]).toBe('2026-10-19')
    expect(mocks.getView.mock.calls.at(-1)?.[1]).toMatchObject({ today: '2026-10-19' })
    expect(mocks.getView).toHaveBeenCalledTimes(2)
  })

  it('refetches with the new today when the computer slept through midnight', async () => {
    vi.setSystemTime(new Date(2026, 9, 18, 22))
    mountBoth()
    await flush()
    vi.setSystemTime(new Date(2026, 9, 19, 8))
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await flush()
    expect(mocks.getCounts.mock.calls.at(-1)?.[0]).toBe('2026-10-19')
    expect(mocks.getView.mock.calls.at(-1)?.[1]).toMatchObject({ today: '2026-10-19' })
  })

  it('stops all timers on unmount', async () => {
    const { unmount } = mountBoth()
    await flush()
    unmount()
    mocks.getCounts.mockClear()
    await tick(300_000)
    expect(mocks.getCounts).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('retry policy (real default retry behaviour)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    client = new QueryClient() // no retry:false override
  })
  const http = (status: number) => Object.assign(new Error(`http ${status}`), { response: { status } })

  it.each([429, 400])('makes exactly one view request on a %i', async (status) => {
    mocks.getView.mockRejectedValue(http(status))
    renderHook(() => useTodoView('today'), { wrapper })
    await tick(60_000)
    expect(mocks.getView).toHaveBeenCalledTimes(1)
  })

  it.each([429, 400])('makes exactly one Board request on a %i', async (status) => {
    mocks.getTodos.mockRejectedValue(http(status))
    renderHook(() => useTodosByStatus('pending'), { wrapper })
    await tick(60_000)
    expect(mocks.getTodos).toHaveBeenCalledTimes(1)
  })

  it('retries a 500 at most once', async () => {
    mocks.getView.mockRejectedValue(http(500))
    renderHook(() => useTodoView('today'), { wrapper })
    await tick(60_000)
    expect(mocks.getView).toHaveBeenCalledTimes(2)
  })
})

describe('refetchAfterRenumber', () => {
  it('refetches only the first page of the bucket views once', async () => {
    mocks.getView
      .mockResolvedValueOnce({ items: [todo('1')], next_cursor: 'c1' })
      .mockResolvedValueOnce({ items: [todo('2')], next_cursor: null })
    const { result } = renderHook(() => useTodoView('upcoming'), { wrapper })
    await waitFor(() => expect(result.current.items).toHaveLength(1))
    await act(async () => { await result.current.loadMore() })
    mocks.getView.mockClear()
    mocks.getView.mockResolvedValue({ items: [todo('7')], next_cursor: null })
    await act(async () => { await refetchAfterRenumber(client, 'user-a', 'upcoming') })
    expect(mocks.getView).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.items.map((t) => t.id)).toEqual(['7']))
  })
})

describe('per-user isolation', () => {
  it('never returns user A data to user B and drops A queries on user change', async () => {
    mocks.getView.mockImplementation(async () => ({ items: [todo(mocks.user.current?.id === 'user-a' ? 'a-secret' : 'b-own')], next_cursor: null }))
    const { result, rerender } = renderHook(() => useTodoView('today'), { wrapper })
    await waitFor(() => expect(result.current.items.map((t) => t.id)).toEqual(['a-secret']))

    mocks.user.current = { id: 'user-b' }
    rerender()
    // first render for B must not expose A's todo
    expect(result.current.items.map((t) => t.id)).not.toContain('a-secret')
    await waitFor(() => expect(result.current.items.map((t) => t.id)).toEqual(['b-own']))
    const keys = client.getQueryCache().getAll().map((q) => q.queryKey)
    expect(keys.some((k) => k[0] === 'todos' && k[1] === 'user-a')).toBe(false)
    expect(keys.some((k) => k[0] === 'todos' && k[1] === 'user-b')).toBe(true)
  })

  it('a request of user A resolving after the switch to B never touches B', async () => {
    let releaseA: (v: unknown) => void = () => {}
    mocks.getView.mockImplementationOnce(() => new Promise((r) => { releaseA = r }))
    const { result, rerender } = renderHook(() => useTodoView('today'), { wrapper })
    await waitFor(() => expect(mocks.getView).toHaveBeenCalledTimes(1))
    mocks.getView.mockResolvedValue({ items: [todo('b-own')], next_cursor: null })
    mocks.user.current = { id: 'user-b' }
    rerender()
    await waitFor(() => expect(result.current.items.map((t) => t.id)).toEqual(['b-own']))
    await act(async () => { releaseA({ items: [todo('a-late')], next_cursor: null }); await new Promise((r) => setTimeout(r, 10)) })
    expect(result.current.items.map((t) => t.id)).toEqual(['b-own'])
    for (const [key, data] of client.getQueriesData({ queryKey: ['todos'] })) {
      expect(key[1]).toBe('user-b')
      expect(JSON.stringify(data)).not.toContain('a-late')
    }
  })

  it('drops every todo query on logout', async () => {
    const { result, rerender } = renderHook(() => useTodoView('today'), { wrapper })
    mocks.getView.mockResolvedValue({ items: [todo('1')], next_cursor: null })
    await waitFor(() => expect(mocks.getView).toHaveBeenCalled())
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    mocks.user.current = null
    rerender()
    await waitFor(() => expect(client.getQueryCache().getAll().filter((q) => q.queryKey[0] === 'todos' && q.queryKey[1] === 'user-a')).toHaveLength(0))
    expect(result.current.items).toEqual([])
  })

  it('builds keys under the user prefix', () => {
    expect(todoCacheKeys.view('u', 'today', { today: 'd' })).toEqual(['todos', 'u', 'view', 'today', { today: 'd' }])
    expect(todoCacheKeys.viewPrefix('u', 'today')).toEqual(['todos', 'u', 'view', 'today'])
    expect(todoCacheKeys.counts('u', 'd')).toEqual(['todos', 'u', 'counts', 'd'])
  })
})

describe('useTodosByStatus', () => {
  it('lists per status ordered by position and loads more by offset', async () => {
    const full = Array.from({ length: 50 }, (_, i) => todo(`d${i}`))
    mocks.getTodos.mockResolvedValueOnce(full).mockResolvedValueOnce([todo('d50'), todo('d0')])
    const { result } = renderHook(() => useTodosByStatus('completed', { tags: ['x'] }), { wrapper })
    await waitFor(() => expect(result.current.items).toHaveLength(50))
    expect(mocks.getTodos).toHaveBeenCalledWith({ tags: ['x'], status: 'completed', order: 'position', limit: 50, offset: 0 })
    expect(result.current.hasMore).toBe(true)
    await act(async () => { await result.current.loadMore() })
    expect(mocks.getTodos).toHaveBeenLastCalledWith({ tags: ['x'], status: 'completed', order: 'position', limit: 50, offset: 50 })
    await waitFor(() => expect(result.current.items).toHaveLength(51))
    expect(result.current.hasMore).toBe(false)
  })

  it('keys by user and status and stores an object', async () => {
    mocks.getTodos.mockResolvedValue([todo('1')])
    const { result } = renderHook(() => useTodosByStatus('pending'), { wrapper })
    await waitFor(() => expect(result.current.items).toHaveLength(1))
    const [[key, data]] = client.getQueriesData({ queryKey: todoCacheKeys.statusPrefix('user-a') })
    expect(key.slice(0, 4)).toEqual(['todos', 'user-a', 'status', 'pending'])
    expect(Array.isArray(data)).toBe(false)
  })
})
