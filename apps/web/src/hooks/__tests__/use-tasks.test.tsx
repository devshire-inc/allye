import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { TaskFilterDto } from '@/types/projects.types'

const mockTaskService = {
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  transition: vi.fn(),
  addDependency: vi.fn(),
  bulkUpdate: vi.fn(),
}
vi.mock('@/services/task.service', () => ({ taskService: mockTaskService }))

const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() }
vi.mock('sonner', () => ({ toast }))

const { useTasks, useTaskTransition, useUpdateTask, useCreateTask, useTaskDependencyMutation, useBulkUpdateTasks } = await import(
  '@/hooks/use-tasks'
)

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { queryClient, invalidate, wrapper }
}

const listKey = queryKeys.tasks.list({ project_id: 'ALY' })

beforeEach(() => vi.clearAllMocks())

describe('use-tasks', () => {
  it('useTasks calls the service with filters', async () => {
    mockTaskService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useTasks({ project_id: 'ALY', mine: true }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.list).toHaveBeenCalledWith({ project_id: 'ALY', mine: true })
  })

  it('transition is optimistic and reports cascades and coverage warnings (D-29)', async () => {
    const { wrapper, queryClient, invalidate } = setup()
    queryClient.setQueryData(listKey, [{ id: 't1', key: 'ALY-1.1', status: 'todo' }])
    mockTaskService.transition.mockResolvedValueOnce({
      task: { key: 'ALY-1.1' },
      transition: { action: 'start', from: 'todo', to: 'in_progress' },
      spec_transition: { key: 'ALY-1', from: 'approved', to: 'in_progress' },
      warnings: { uncovered_acs: ['AC-03'] },
    })
    const { result } = renderHook(() => useTaskTransition(), { wrapper })
    await act(() => result.current.mutateAsync({ idOrKey: 'ALY-1.1', action: 'start', from: 'todo' }))
    expect(toast.info).toHaveBeenCalledWith('Spec ALY-1 moved to In progress')
    expect(toast.info).toHaveBeenCalledWith('Uncovered acceptance criteria: AC-03')
    expect(toast.error).not.toHaveBeenCalled()
    for (const k of [['tasks'], ['specs'], ['epics'], ['projects']]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: k })
    }
  })

  it('rolls back on a guard error', async () => {
    const { wrapper, queryClient } = setup()
    queryClient.setQueryData(listKey, [{ id: 't1', key: 'ALY-1.1', status: 'todo' }])
    let reject: (e: unknown) => void = () => {}
    mockTaskService.transition.mockReturnValueOnce(new Promise((_r, j) => (reject = j)))
    const { result } = renderHook(() => useTaskTransition(), { wrapper })
    act(() => {
      result.current.mutate({ idOrKey: 'ALY-1.1', action: 'start', from: 'todo' })
    })
    await waitFor(() =>
      expect(queryClient.getQueryData<{ status: string }[]>(listKey)?.[0].status).toBe('in_progress'),
    )
    const { AxiosError } = await import('axios')
    const err = new AxiosError('Request failed')
    err.response = {
      status: 422,
      data: {
        error: {
          message: {
            code: 'TASK_BLOCKED',
            message: 'task ALY-1.1 blocked by ALY-1.0 (in_progress)',
            details: { blocked_by: [{ id: 't0', key: 'ALY-1.0', title: 'Schema', status: 'in_progress' }] },
          },
        },
      },
    } as never
    await act(async () => reject(err))
    await waitFor(() => expect(queryClient.getQueryData<{ status: string }[]>(listKey)?.[0].status).toBe('todo'))
    // Friendly copy with a link to the blocking task, not the raw backend string.
    expect(toast.error).toHaveBeenCalledWith("This task can't start yet: it depends on unfinished tasks.", expect.anything())
  })

  it('update assignee is optimistic', async () => {
    const { wrapper, queryClient } = setup()
    queryClient.setQueryData(listKey, [{ id: 't1', key: 'ALY-1.1', status: 'todo', assignee: null }])
    let resolve: (v: unknown) => void = () => {}
    mockTaskService.update.mockReturnValueOnce(new Promise((r) => (resolve = r)))
    const { result } = renderHook(() => useUpdateTask(), { wrapper })
    act(() => {
      result.current.mutate({ idOrKey: 't1', dto: { assignee_id: 'u1' }, optimisticAssignee: { id: 'u1', name: 'Ana' } })
    })
    await waitFor(() =>
      expect(queryClient.getQueryData<{ assignee: { name: string } }[]>(listKey)?.[0].assignee?.name).toBe('Ana'),
    )
    await act(async () => resolve({}))
    expect(mockTaskService.update).toHaveBeenCalledWith('t1', { assignee_id: 'u1' })
  })

  // ALY-322 D-05: "Copy for AI" waits while a task change is being saved.
  it.each([
    ['create', useCreateTask, 'create', { spec_id: 's1', title: 'New' }],
    ['update', useUpdateTask, 'update', { idOrKey: 't1', dto: { title: 'New' } }],
    ['status change', useTaskTransition, 'transition', { idOrKey: 't1', action: 'start' }],
    ['dependency', useTaskDependencyMutation, 'addDependency', { idOrKey: 't1', dependsOn: 't2' }],
    ['bulk update', useBulkUpdateTasks, 'bulkUpdate', { ids: ['t1'] }],
  ] as const)('a pending %s counts as a task save', async (_label, useHook, method, vars) => {
    mockTaskService[method].mockReturnValueOnce(new Promise(() => {}))
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useHook(), { wrapper })
    act(() => result.current.mutate(vars as never))
    await waitFor(() => expect(mockTaskService[method]).toHaveBeenCalled())
    expect(queryClient.isMutating({ mutationKey: ['tasks', 'save'] })).toBe(1)
  })
})

// ALY-156: lists take the active team unless addressed, explicit or allTeams (D-03, D-16, D-04).
describe('useTasks team scope', () => {
  // Implementations survive vi.clearAllMocks: start each case from a clean list mock.
  beforeEach(() => {
    mockTaskService.list.mockReset()
  })

  const listQueries = (queryClient: QueryClient) => queryClient.getQueryCache().findAll({ queryKey: queryKeys.tasks.lists() })
  const listKeys = (queryClient: QueryClient) => listQueries(queryClient).map((q) => q.queryKey)
  const wait = () => new Promise((r) => setTimeout(r, 20))

  it('sends and keys team A when the team is ready (AC-01)', async () => {
    teamScopeStore.setReady('team-a', true)
    mockTaskService.list.mockResolvedValueOnce([{ id: 'a1' }])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useTasks({ mine: true, status: 'todo' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.list).toHaveBeenCalledWith({ mine: true, status: 'todo', team_id: 'team-a' })
    expect(listKeys(queryClient)).toStrictEqual([queryKeys.tasks.list({ mine: true, status: 'todo', team_id: 'team-a' })])
  })

  it.each<[string, TaskFilterDto]>([
    ['project_id', { project_id: 'p1', status: 'todo' }],
    ['spec_id', { spec_id: 's1', include_done: true }],
    ['epic_id', { epic_id: 'e1' }],
    ['an empty spec_id (spec still loading)', { spec_id: '', include_done: true }],
  ])('never adds the team to a list addressed by %s', async (_label, filters) => {
    teamScopeStore.setReady('team-a', true)
    mockTaskService.list.mockResolvedValueOnce([])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useTasks(filters), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.list.mock.calls[0][0]).toStrictEqual(filters)
    expect(listKeys(queryClient)).toStrictEqual([queryKeys.tasks.list(filters as Record<string, unknown>)])
  })

  it('keeps an explicit team_id', async () => {
    teamScopeStore.setReady('team-a', true)
    mockTaskService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useTasks({ team_id: 'team-b', status: 'todo' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.list.mock.calls[0][0]).toStrictEqual({ team_id: 'team-b', status: 'todo' })
  })

  it('sends no team with allTeams', async () => {
    teamScopeStore.setReady('team-a', true)
    mockTaskService.list.mockResolvedValueOnce([])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useTasks({ mine: true }, { allTeams: true }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.list.mock.calls[0][0]).toStrictEqual({ mine: true })
    expect(listKeys(queryClient)).toStrictEqual([queryKeys.tasks.list({ mine: true })])
  })

  it('sends no request while the team is pending, then requests the ready team (AC-17, D-16)', async () => {
    teamScopeStore.setPending()
    mockTaskService.list.mockResolvedValueOnce([{ id: 'a1' }])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useTasks({ mine: true }), { wrapper })
    await wait()
    expect(mockTaskService.list).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe('idle')
    expect(listQueries(queryClient).every((q) => q.state.data === undefined)).toBe(true)
    expect(listKeys(queryClient).some((k) => 'team_id' in (k[2] as object))).toBe(false)

    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'a1' }]))
    expect(mockTaskService.list).toHaveBeenCalledTimes(1)
    expect(mockTaskService.list).toHaveBeenCalledWith({ mine: true, team_id: 'team-a' })
  })

  it.each<[string, TaskFilterDto, { allTeams?: boolean }]>([
    ['an addressed list', { project_id: 'p1' }, {}],
    ['an explicit team', { team_id: 'team-b' }, {}],
    ['an allTeams list', { mine: true }, { allTeams: true }],
  ])('does not hold back %s while the team is pending', async (_label, filters, options) => {
    teamScopeStore.setPending()
    mockTaskService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useTasks(filters, options), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.list.mock.calls[0][0]).toStrictEqual(filters)
  })

  it('with the team unset sends exactly today\'s params and key (AC-17)', async () => {
    mockTaskService.list.mockResolvedValueOnce([])
    const { wrapper, queryClient } = setup()
    const filters: TaskFilterDto = { mine: true, status: 'todo' }
    const { result } = renderHook(() => useTasks(filters), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockTaskService.list.mock.calls[0][0]).toStrictEqual({ mine: true, status: 'todo' })
    expect(listKeys(queryClient)).toStrictEqual([['tasks', 'list', { mine: true, status: 'todo' }]])
  })

  it('with the team unset still honours enabled: false', async () => {
    const { wrapper } = setup()
    renderHook(() => useTasks({ mine: true }, { enabled: false }), { wrapper })
    await wait()
    expect(mockTaskService.list).not.toHaveBeenCalled()
  })

  it('a single-team user sees the same rows, requested with the only team (AC-12)', async () => {
    teamScopeStore.setReady('only-team', true)
    const rows = [{ id: 't1', key: 'ALY-1.1' }]
    mockTaskService.list.mockResolvedValueOnce(rows)
    const { wrapper } = setup()
    const { result } = renderHook(() => useTasks({ mine: true }), { wrapper })
    await waitFor(() => expect(result.current.data).toEqual(rows))
    expect(mockTaskService.list).toHaveBeenCalledWith({ mine: true, team_id: 'only-team' })
  })

  it('keepPrevious never shows team A rows while team B loads (AC-13, BR-04)', async () => {
    teamScopeStore.setReady('team-a', true)
    const rowsA = [{ id: 'a1' }]
    mockTaskService.list.mockResolvedValueOnce(rowsA)
    const { wrapper } = setup()
    const seen: unknown[] = []
    const { result } = renderHook(
      () => {
        const query = useTasks({ mine: true }, { keepPrevious: true })
        seen.push(query.data)
        return query
      },
      { wrapper },
    )
    await waitFor(() => expect(result.current.data).toEqual(rowsA))
    let resolveB: (v: unknown) => void = () => {}
    mockTaskService.list.mockReturnValueOnce(new Promise((r) => (resolveB = r)))
    const switchedAt = seen.length
    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(mockTaskService.list).toHaveBeenLastCalledWith({ mine: true, team_id: 'team-b' }))
    expect(result.current.data).toBeUndefined()
    await act(async () => resolveB([{ id: 'b1' }]))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'b1' }]))
    expect(seen.slice(switchedAt)).not.toContainEqual(rowsA)
  })

  it('keepPrevious still keeps the previous rows within the same team', async () => {
    teamScopeStore.setReady('team-a', true)
    const rows = [{ id: 'a1' }]
    mockTaskService.list.mockResolvedValueOnce(rows)
    const { wrapper } = setup()
    const { result, rerender } = renderHook(({ filters }) => useTasks(filters, { keepPrevious: true }), {
      wrapper,
      initialProps: { filters: { mine: true, sort: 'key' } as TaskFilterDto },
    })
    await waitFor(() => expect(result.current.data).toEqual(rows))
    mockTaskService.list.mockReturnValueOnce(new Promise(() => {}))
    rerender({ filters: { mine: true, sort: '-key' } })
    expect(result.current.data).toEqual(rows)
    expect(result.current.isPlaceholderData).toBe(true)
    await waitFor(() => expect(mockTaskService.list).toHaveBeenLastCalledWith({ mine: true, sort: '-key', team_id: 'team-a' }))
  })

  it.each<[string, TaskFilterDto, { allTeams?: boolean }]>([
    ['an addressed list', { project_id: 'p1' }, {}],
    ['an allTeams list', { mine: true }, { allTeams: true }],
  ])('keepPrevious still works for %s on a filter change with a ready team', async (_label, base, options) => {
    teamScopeStore.setReady('team-a', true)
    const rows = [{ id: 'x1' }]
    mockTaskService.list.mockResolvedValueOnce(rows)
    const { wrapper } = setup()
    const { result, rerender } = renderHook(
      ({ filters }) => useTasks(filters, { keepPrevious: true, ...options }),
      { wrapper, initialProps: { filters: { ...base, sort: 'key' } as TaskFilterDto } },
    )
    await waitFor(() => expect(result.current.data).toEqual(rows))
    mockTaskService.list.mockReturnValueOnce(new Promise(() => {}))
    rerender({ filters: { ...base, sort: '-key' } })
    expect(result.current.data).toEqual(rows)
    expect(result.current.isPlaceholderData).toBe(true)
  })

  it('a late team A response lands only in A\'s key after the switch to B (AC-02)', async () => {
    teamScopeStore.setReady('team-a', true)
    let resolveA: (v: unknown) => void = () => {}
    mockTaskService.list.mockReturnValueOnce(new Promise((r) => (resolveA = r)))
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useTasks({ mine: true }, { keepPrevious: true }), { wrapper })
    await waitFor(() => expect(mockTaskService.list).toHaveBeenCalledWith({ mine: true, team_id: 'team-a' }))
    mockTaskService.list.mockResolvedValueOnce([{ id: 'b1' }])
    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'b1' }]))
    await act(async () => resolveA([{ id: 'a1' }]))
    await wait()
    expect(result.current.data).toEqual([{ id: 'b1' }])
    expect(queryClient.getQueryData(queryKeys.tasks.list({ mine: true, team_id: 'team-b' }))).toEqual([{ id: 'b1' }])
    expect(queryClient.getQueryData(queryKeys.tasks.list({ mine: true, team_id: 'team-a' }))).toEqual([{ id: 'a1' }])
  })
})
