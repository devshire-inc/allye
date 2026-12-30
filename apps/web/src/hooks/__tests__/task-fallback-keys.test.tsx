import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useMemo, type ReactNode } from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { hashKey, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import { makeTask } from '@/test/fixtures/projects'

const mockTaskService = { list: vi.fn() }
vi.mock('@/services/task.service', () => ({ taskService: mockTaskService }))

const { useTasks } = await import('@/hooks/use-tasks')

// ALY-156 AC-11: the task page (pages/TaskPage.tsx), the task screen (v2/screens/projects/TaskScreen.tsx)
// and the task drawer (v2/screens/projects/task/TaskDrawer.tsx) key their previous / next fallback with
// `queryKeys.tasks.list(specFilters)` next to `useTasks(specFilters, { enabled: !!specId })`, and the
// sibling lookup excludes that fallback by hash. The spec-addressed list never takes the team, so both
// keys stay equal under a ready team, `spec_id: ''` (spec still loading) included.

/** The fallback exactly as those three screens build it. */
function useSpecTasksFallback(specId: string | undefined) {
  const specFilters = useMemo(() => ({ spec_id: specId ?? '', include_done: true, include_cancelled: true }), [specId])
  const { data: specTasks } = useTasks(specFilters, { enabled: !!specId })
  return useMemo(() => ({ queryKey: queryKeys.tasks.list(specFilters), tasks: specTasks }), [specFilters, specTasks])
}

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { queryClient, wrapper }
}

const listHashes = (queryClient: QueryClient) =>
  queryClient.getQueryCache().findAll({ queryKey: queryKeys.tasks.lists() }).map((q) => q.queryHash)
const wait = () => new Promise((r) => setTimeout(r, 20))

beforeEach(() => {
  vi.clearAllMocks()
  mockTaskService.list.mockReset()
  mockTaskService.list.mockResolvedValue([makeTask()])
})

describe('task fallback keys under a ready team', () => {
  it('equal the useTasks key once the spec is known', async () => {
    teamScopeStore.setReady('team-a', true)
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useSpecTasksFallback('s1'), { wrapper })
    await waitFor(() => expect(result.current.tasks).toEqual([makeTask()]))
    expect(listHashes(queryClient)).toStrictEqual([hashKey(result.current.queryKey)])
    expect(mockTaskService.list.mock.calls).toStrictEqual([[{ spec_id: 's1', include_done: true, include_cancelled: true }]])
  })

  it('equal the useTasks key while the spec is loading (spec_id \'\')', async () => {
    teamScopeStore.setReady('team-a', true)
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useSpecTasksFallback(undefined), { wrapper })
    await wait()
    expect(mockTaskService.list).not.toHaveBeenCalled()
    expect(listHashes(queryClient)).toStrictEqual([hashKey(result.current.queryKey)])
    expect(result.current.queryKey).toStrictEqual(['tasks', 'list', { spec_id: '', include_done: true, include_cancelled: true }])
  })

  it('stay equal when the spec arrives after loading', async () => {
    teamScopeStore.setReady('team-a', true)
    const { wrapper, queryClient } = setup()
    const { result, rerender } = renderHook(({ specId }) => useSpecTasksFallback(specId), {
      wrapper,
      initialProps: { specId: undefined as string | undefined },
    })
    rerender({ specId: 's1' })
    await waitFor(() => expect(result.current.tasks).toEqual([makeTask()]))
    const active = queryClient.getQueryCache().findAll({ queryKey: queryKeys.tasks.lists(), type: 'active' })
    expect(active.map((q) => q.queryHash)).toStrictEqual([hashKey(result.current.queryKey)])
  })

  it('equal the useTasks key while the team is pending, without holding the spec list back', async () => {
    teamScopeStore.setPending()
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useSpecTasksFallback('s1'), { wrapper })
    await waitFor(() => expect(result.current.tasks).toEqual([makeTask()]))
    expect(listHashes(queryClient)).toStrictEqual([hashKey(result.current.queryKey)])
  })

  it('the same ready team does scope a list that is not addressed (contrast)', async () => {
    teamScopeStore.setReady('team-a', true)
    const filters = { include_done: true, include_cancelled: true }
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useTasks(filters), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(listHashes(queryClient)).not.toContain(hashKey(queryKeys.tasks.list(filters)))
    expect(mockTaskService.list).toHaveBeenCalledWith({ ...filters, team_id: 'team-a' })
  })
})
