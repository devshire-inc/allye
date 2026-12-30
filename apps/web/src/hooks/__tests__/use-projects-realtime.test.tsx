import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from '@testing-library/react'
import type { ReactNode } from 'react'
import { renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { PROJECTS_SSE_EVENTS } from '@/types/projects.types'

const listeners = new Map<string, (payload: unknown) => void>()
const on = vi.fn((event: string, cb: (payload: unknown) => void) => listeners.set(event, cb))
const off = vi.fn((event: string) => listeners.delete(event))
vi.mock('@/lib/sse-service', () => ({ sseService: { on, off } }))

const { useProjectsRealtime, keysForProjectsEvent, REALTIME_INVALIDATION_WINDOW_MS } = await import(
  '@/hooks/use-projects-realtime'
)

const flush = () => act(() => { vi.advanceTimersByTime(REALTIME_INVALIDATION_WINDOW_MS) })

function setup() {
  const queryClient = new QueryClient()
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { invalidate, wrapper }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  listeners.clear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useProjectsRealtime', () => {
  it('subscribes to every contract event and cleans up on unmount', () => {
    const { wrapper } = setup()
    const { unmount } = renderHook(() => useProjectsRealtime('p1'), { wrapper })
    expect(on).toHaveBeenCalledTimes(PROJECTS_SSE_EVENTS.length)
    expect([...listeners.keys()]).toEqual([...PROJECTS_SSE_EVENTS])
    expect(listeners.has('spec.status_changed')).toBe(true)
    expect(listeners.has('project_app.changed')).toBe(true)
    unmount()
    expect(off).toHaveBeenCalledTimes(PROJECTS_SSE_EVENTS.length)
  })

  it('invalidates the cascade for task events of the current project', () => {
    const { wrapper, invalidate } = setup()
    renderHook(() => useProjectsRealtime('p1'), { wrapper })
    listeners.get('task.status_changed')?.({ id: 't1', project_id: 'p1' })
    flush()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['tasks'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['specs'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['epics'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['projects'] })
  })

  it('ignores events of other projects', () => {
    const { wrapper, invalidate } = setup()
    renderHook(() => useProjectsRealtime('p1'), { wrapper })
    listeners.get('spec.updated')?.({ id: 's1', project_id: 'p2' })
    flush()
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('handles all projects when unscoped', () => {
    const { wrapper, invalidate } = setup()
    renderHook(() => useProjectsRealtime(), { wrapper })
    listeners.get('project.created')?.({ id: 'p9', project_id: 'p9' })
    flush()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['projects'] })
  })

  it('maps event families to cache prefixes', () => {
    expect(keysForProjectsEvent('epic.status_changed')).toContainEqual(['epics'])
    expect(keysForProjectsEvent('project_app.changed')).toContainEqual(['projects'])
  })

  it('does not invalidate before the window ends and coalesces a burst into one call per key', () => {
    const { wrapper, invalidate } = setup()
    renderHook(() => useProjectsRealtime('p1'), { wrapper })
    for (let i = 0; i < 5; i++) listeners.get('task.updated')?.({ id: `t${i}`, project_id: 'p1' })
    expect(invalidate).not.toHaveBeenCalled()
    flush()
    expect(invalidate).toHaveBeenCalledTimes(4)
    for (const key of ['tasks', 'specs', 'epics', 'projects']) {
      expect(invalidate.mock.calls.filter(([f]) => f?.queryKey?.[0] === key)).toHaveLength(1)
    }
    flush()
    expect(invalidate).toHaveBeenCalledTimes(4)
  })

  it('delivers trailing: an event during the window is not dropped', () => {
    const { wrapper, invalidate } = setup()
    renderHook(() => useProjectsRealtime('p1'), { wrapper })
    listeners.get('project.updated')?.({ id: 'p1', project_id: 'p1' })
    act(() => { vi.advanceTimersByTime(REALTIME_INVALIDATION_WINDOW_MS - 1) })
    listeners.get('project.updated')?.({ id: 'p1', project_id: 'p1' })
    expect(invalidate).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(REALTIME_INVALIDATION_WINDOW_MS) })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['projects'] })
    expect(invalidate.mock.calls.filter(([f]) => f?.queryKey?.[0] === 'projects')).toHaveLength(1)
    invalidate.mockClear()
    listeners.get('project.updated')?.({ id: 'p1', project_id: 'p1' })
    flush()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['projects'] })
  })

  it('keeps distinct keys apart: an epic burst does not swallow a later task burst', () => {
    const { wrapper, invalidate } = setup()
    renderHook(() => useProjectsRealtime('p1'), { wrapper })
    listeners.get('epic.updated')?.({ id: 'e1', project_id: 'p1' })
    act(() => { vi.advanceTimersByTime(REALTIME_INVALIDATION_WINDOW_MS - 10) })
    listeners.get('task.updated')?.({ id: 't1', project_id: 'p1' })
    act(() => { vi.advanceTimersByTime(10) })
    const first = invalidate.mock.calls.map(([f]) => f?.queryKey?.[0])
    expect(first).toContain('epics')
    expect(first).not.toContain('tasks')
    act(() => { vi.advanceTimersByTime(REALTIME_INVALIDATION_WINDOW_MS) })
    expect(invalidate.mock.calls.map(([f]) => f?.queryKey?.[0])).toContain('tasks')
  })

  it('clears pending timers on unmount so nothing fires afterwards', () => {
    const { wrapper, invalidate } = setup()
    const { unmount } = renderHook(() => useProjectsRealtime('p1'), { wrapper })
    listeners.get('task.updated')?.({ id: 't1', project_id: 'p1' })
    unmount()
    flush()
    expect(invalidate).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
