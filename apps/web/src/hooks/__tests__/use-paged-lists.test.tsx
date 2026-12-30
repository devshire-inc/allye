import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { flattenPages, nextPageOffset } from '@/lib/projects/infinite'
import { patchListItem } from '@/lib/projects/optimistic'

// ALY-179: first-page-first hooks. One request for the first render, the next page on demand, no repeated rows,
// the server total kept, optimistic patches reaching the paged entries.

const mockTaskService = { listPage: vi.fn(), get: vi.fn(), update: vi.fn(), transition: vi.fn() }
const mockSpecService = { listPage: vi.fn(), get: vi.fn() }
vi.mock('@/services/task.service', () => ({ taskService: mockTaskService }))
vi.mock('@/services/spec.service', () => ({ specService: mockSpecService }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

const { useTasksInfinite } = await import('@/hooks/use-tasks')
const { useSpecsInfinite } = await import('@/hooks/use-specs')

const page = (ids: number[], total: number, offset = 0) => ({
  items: ids.map((i) => ({ id: `t${i}`, key: `ALY-1.${i}`, status: 'todo' })),
  pagination: { limit: 100, offset, total },
})
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i)

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  return { queryClient, wrapper }
}

beforeEach(() => vi.clearAllMocks())

describe('paged list helpers', () => {
  it('stops on a short page or once the counted total is loaded', () => {
    const full = page(range(0, 100), 250)
    expect(nextPageOffset(full as never, [full] as never, 100)).toBe(100)
    expect(nextPageOffset(page(range(0, 40), 40) as never, [page(range(0, 40), 40)] as never, 100)).toBeUndefined()
    const exact = page(range(0, 100), 100)
    expect(nextPageOffset(exact as never, [exact] as never, 100)).toBeUndefined()
  })

  it('drops a row repeated by a shifted offset and keeps the server total', () => {
    const merged = flattenPages({ pages: [page(range(0, 100), 150), page(range(99, 51), 150, 100)], pageParams: [0, 100] } as never)
    expect(merged.items).toHaveLength(150)
    expect(new Set(merged.items.map((t) => (t as { id: string }).id)).size).toBe(150)
    expect(merged.total).toBe(150)
  })
})

describe('useTasksInfinite', () => {
  it('asks for one page first and the next offset only on demand', async () => {
    mockTaskService.listPage.mockImplementation(async (f: { offset: number }) => (f.offset ? page(range(100, 20), 120, 100) : page(range(0, 100), 120)))
    const { wrapper } = setup()
    const { result } = renderHook(() => useTasksInfinite({ project_id: 'p1', include_done: false }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.listPage).toHaveBeenCalledTimes(1)
    expect(mockTaskService.listPage.mock.calls[0][0]).toEqual({ project_id: 'p1', include_done: false, limit: 100, offset: 0 })
    expect(result.current.data).toMatchObject({ total: 120 })
    expect(result.current.data?.items).toHaveLength(100)
    expect(result.current.hasNextPage).toBe(true)
    await act(() => result.current.fetchNextPage())
    await waitFor(() => expect(result.current.data?.items).toHaveLength(120))
    expect(mockTaskService.listPage).toHaveBeenCalledTimes(2)
    expect(mockTaskService.listPage.mock.calls[1][0]).toMatchObject({ offset: 100 })
    expect(result.current.data?.items).toHaveLength(120)
    expect(result.current.hasNextPage).toBe(false)
  })

  it('passes the abort signal to the page request', async () => {
    mockTaskService.listPage.mockResolvedValue(page(range(0, 3), 3))
    const { wrapper } = setup()
    const { result } = renderHook(() => useTasksInfinite({ project_id: 'p1' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.listPage.mock.calls[0][1]).toHaveProperty('signal')
  })

  it('keeps a distinct cache entry per done flag, under the tasks list prefix', async () => {
    mockTaskService.listPage.mockResolvedValue(page(range(0, 2), 2))
    const { wrapper, queryClient } = setup()
    const { result, rerender } = renderHook(({ done }) => useTasksInfinite({ project_id: 'p1', include_done: done }), { wrapper, initialProps: { done: false } })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    rerender({ done: true })
    await waitFor(() => expect(mockTaskService.listPage).toHaveBeenCalledTimes(2))
    const keys = queryClient.getQueryCache().findAll({ queryKey: queryKeys.tasks.lists() }).map((q) => JSON.stringify(q.queryKey))
    expect(keys).toHaveLength(2)
    expect(new Set(keys).size).toBe(2)
  })

  it('optimistic patches reach the pages of an infinite entry', async () => {
    mockTaskService.listPage.mockResolvedValue(page(range(0, 3), 3))
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useTasksInfinite({ project_id: 'p1' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect((result.current.data?.items[1] as { status: string }).status).toBe('todo')
    const snapshot = await patchListItem(queryClient, queryKeys.tasks.lists(), 'ALY-1.1', { status: 'done' } as never)
    await waitFor(() => expect((result.current.data?.items[1] as { status: string }).status).toBe('done'))
    expect(snapshot).toHaveLength(1)
  })
})

describe('useSpecsInfinite', () => {
  it('specs: one page, include_done as given', async () => {
    mockSpecService.listPage.mockResolvedValue({ items: [{ id: 's1', key: 'ALY-1' }], pagination: { limit: 100, offset: 0, total: 1 } })
    const { wrapper } = setup()
    const { result } = renderHook(() => useSpecsInfinite({ project_id: 'p1', include_done: false }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockSpecService.listPage.mock.calls[0][0]).toEqual({ project_id: 'p1', include_done: false, limit: 100, offset: 0 })
    expect(result.current.hasNextPage).toBe(false)
  })
})
