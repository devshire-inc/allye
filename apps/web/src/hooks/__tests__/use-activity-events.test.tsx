import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/activity-event.service', () => ({
  activityEventService: {
    getActivityEvents: vi.fn().mockResolvedValue([]),
  },
}))

vi.mock('@/lib/sse-service', () => ({
  sseService: {
    on: vi.fn(),
    off: vi.fn(),
  },
}))

import { activityEventService } from '@/services/activity-event.service'
import { sseService } from '@/lib/sse-service'
import { useActivityEvents } from '@/hooks/use-activity-events'

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

describe('use-activity-events', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('fetches activity events for an entity', async () => {
    const events = [{ id: '1', type: 'created' }, { id: '2', type: 'updated' }]
    vi.mocked(activityEventService.getActivityEvents).mockResolvedValueOnce(events as unknown as Awaited<ReturnType<typeof activityEventService.getActivityEvents>>)

    const { result } = renderHook(
      () => useActivityEvents('task', 'wi-1'),
      { wrapper: createWrapper() }
    )

    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(activityEventService.getActivityEvents).toHaveBeenCalledWith({
      entity_type: 'task',
      entity_id: 'wi-1',
      filter: undefined,
      limit: undefined,
    })
    expect(result.current.data).toEqual(events)
  })

  it('does not fetch when entityId is empty', async () => {
    renderHook(
      () => useActivityEvents('task', ''),
      { wrapper: createWrapper() }
    )

    await new Promise((r) => setTimeout(r, 50))
    expect(activityEventService.getActivityEvents).not.toHaveBeenCalled()
  })

  it('passes filter and limit to service', async () => {
    vi.mocked(activityEventService.getActivityEvents).mockResolvedValueOnce([])

    renderHook(
      () => useActivityEvents('task', 'wi-1', 'comments', 10),
      { wrapper: createWrapper() }
    )

    await waitFor(() =>
      expect(activityEventService.getActivityEvents).toHaveBeenCalledWith({
        entity_type: 'task',
        entity_id: 'wi-1',
        filter: 'comments',
        limit: 10,
      })
    )
  })

  it('does not pass filter when it is "all"', async () => {
    vi.mocked(activityEventService.getActivityEvents).mockResolvedValueOnce([])

    renderHook(
      () => useActivityEvents('task', 'wi-1', 'all'),
      { wrapper: createWrapper() }
    )

    await waitFor(() =>
      expect(activityEventService.getActivityEvents).toHaveBeenCalledWith({
        entity_type: 'task',
        entity_id: 'wi-1',
        filter: undefined,
        limit: undefined,
      })
    )
  })

  it('sets up SSE listener for real-time updates', () => {
    renderHook(
      () => useActivityEvents('task', 'wi-1'),
      { wrapper: createWrapper() }
    )

    expect(sseService.on).toHaveBeenCalledWith('activity-event.created', expect.any(Function))
  })

  it('cleans up SSE listener on unmount', () => {
    const { unmount } = renderHook(
      () => useActivityEvents('task', 'wi-1'),
      { wrapper: createWrapper() }
    )

    unmount()

    expect(sseService.off).toHaveBeenCalledWith('activity-event.created', expect.any(Function))
  })

  it('does not fetch when enabled is false and fetches once it turns true', async () => {
    const { rerender } = renderHook(
      ({ enabled }) => useActivityEvents('task', 'wi-1', 'changes', undefined, { enabled }),
      { wrapper: createWrapper(), initialProps: { enabled: false } }
    )

    await new Promise((r) => setTimeout(r, 50))
    expect(activityEventService.getActivityEvents).not.toHaveBeenCalled()

    rerender({ enabled: true })
    await waitFor(() => expect(activityEventService.getActivityEvents).toHaveBeenCalledTimes(1))
  })
})
