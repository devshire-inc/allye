import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { makeSpecDetail, makeTask } from '@/test/fixtures/projects'

const mockSpecService = { get: vi.fn(), update: vi.fn(), transition: vi.fn() }
vi.mock('@/services/spec.service', () => ({ specService: mockSpecService }))
const mockTaskService = { list: vi.fn(), get: vi.fn(), transition: vi.fn() }
vi.mock('@/services/task.service', () => ({ taskService: mockTaskService }))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
const appNavigate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/app-navigation', () => ({ appNavigate }))

const { useSpec, useUpdateSpec, useSpecTransition } = await import('@/hooks/use-specs')
const { useTaskTransition } = await import('@/hooks/use-tasks')
const { useTasks } = await import('@/hooks/use-tasks')
const { teamScopeStore } = await import('@/lib/team-scope-store')

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  return { queryClient, wrapper }
}

beforeEach(() => vi.clearAllMocks())

describe('Projects cache after mutations (stale spec page)', () => {
  it('Save: the spec page shows the PATCH response immediately, and a late stale refetch never overwrites it', async () => {
    const v1 = makeSpecDetail({ key: 'ALY-7', content: '', current_version: 1, updated_at: '2026-10-01T10:00:00Z' })
    const v2 = { ...v1, content: '- [AC-01] x\n', current_version: 2, updated_at: '2026-10-01T10:05:00Z' }
    mockSpecService.get.mockResolvedValueOnce(v1)
    const { wrapper } = setup()
    const { result } = renderHook(() => ({ spec: useSpec('ALY-7'), update: useUpdateSpec() }), { wrapper })
    await waitFor(() => expect(result.current.spec.data?.current_version).toBe(1))

    // The refetch triggered by the invalidation answers the old snapshot (read before the commit).
    mockSpecService.get.mockResolvedValue(v1)
    mockSpecService.update.mockResolvedValueOnce(v2)
    await act(() => result.current.update.mutateAsync({ idOrKey: 'ALY-7', dto: { base_version: 1, content: v2.content } }))
    await waitFor(() => expect(result.current.spec.data?.current_version).toBe(2))
    await waitFor(() => expect(mockSpecService.get).toHaveBeenCalledTimes(2))
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.spec.data?.content).toBe('- [AC-01] x\n')
  })

  it('Approve: the transition response updates the spec detail (status) right away', async () => {
    const spec = makeSpecDetail({ key: 'ALY-7', status: 'in_review', updated_at: '2026-10-01T10:00:00Z' })
    mockSpecService.get.mockResolvedValue(spec)
    const { wrapper } = setup()
    const { result } = renderHook(() => ({ spec: useSpec('ALY-7'), tr: useSpecTransition() }), { wrapper })
    await waitFor(() => expect(result.current.spec.data?.status).toBe('in_review'))
    mockSpecService.transition.mockResolvedValueOnce({
      spec: { ...spec, status: 'approved', updated_at: '2026-10-01T10:01:00Z' },
      transition: { action: 'approve', from: 'in_review', to: 'approved' },
      previous_status: 'in_review',
      warnings: {},
    })
    await act(() => result.current.tr.mutateAsync({ idOrKey: 'ALY-7', action: 'approve', from: 'in_review' }))
    await waitFor(() => expect(result.current.spec.data?.status).toBe('approved'))
  })

  it('Start: the auto-assigned assignee (D-30) shows on the card without waiting for a refetch', async () => {
    const task = makeTask({ key: 'ALY-7.1', status: 'todo', assignee: null })
    const { queryClient, wrapper } = setup()
    queryClient.setQueryData(queryKeys.tasks.list({ project_id: 'p1' }), [task])
    mockTaskService.list.mockImplementation(() => new Promise(() => {}))
    mockTaskService.transition.mockResolvedValueOnce({
      task: { ...task, status: 'in_progress', assignee: { id: 'u1', name: 'Bento' } },
      transition: { action: 'start', from: 'todo', to: 'in_progress' },
      warnings: {},
    })
    const { result } = renderHook(() => useTaskTransition(), { wrapper })
    await act(() => result.current.mutateAsync({ idOrKey: 'ALY-7.1', action: 'start', from: 'todo' }))
    const list = queryClient.getQueryData<typeof task[]>(queryKeys.tasks.list({ project_id: 'p1' }))
    expect(list?.[0].assignee?.name).toBe('Bento')
  })

  it('Complete: shows "Unblocked: …" when dependents became ready', async () => {
    const task = makeTask({ key: 'ALY-7.1', status: 'in_review' })
    mockTaskService.transition.mockResolvedValueOnce({
      task: { ...task, status: 'done' },
      transition: { action: 'complete', from: 'in_review', to: 'done' },
      warnings: {},
      unblocked: [{ id: 't2', key: 'ALY-7.2', title: 'Next' }],
    })
    const { wrapper } = setup()
    const { result } = renderHook(() => useTaskTransition(), { wrapper })
    await act(() => result.current.mutateAsync({ idOrKey: 'ALY-7.1', action: 'complete', from: 'in_review', projectKey: 'ALY' }))
    expect(toast.success).toHaveBeenCalledWith('Unblocked: ALY-7.2', expect.objectContaining({ action: expect.objectContaining({ label: 'Open' }) }))
  })

  it('Complete of a migrated task (legacy key): "Open" goes to the task\'s project, not the key prefix', async () => {
    const task = makeTask({ key: 'TEMA-12.3', project_id: 'p1' })
    mockTaskService.transition.mockResolvedValueOnce({
      task: { ...task, status: 'done' },
      transition: { action: 'complete', from: 'in_review', to: 'done' },
      warnings: {},
      unblocked: [{ id: 't4', key: 'TEMA-12.4', title: 'Next' }],
    })
    const { wrapper } = setup()
    const { result } = renderHook(() => useTaskTransition(), { wrapper })
    await act(() =>
      result.current.mutateAsync({ idOrKey: 'TEMA-12.3', action: 'complete', from: 'in_review', projectKey: 'ALY', specKey: 'TEMA-12' }),
    )
    const options = toast.success.mock.calls.find(([title]) => title === 'Unblocked: TEMA-12.4')?.[1] as { action: { onClick: () => void } }
    options.action.onClick()
    expect(appNavigate).toHaveBeenCalledWith('/projects/ALY/tasks?task=TEMA-12.4')
  })
})

describe('Projects cache with a team-scoped list (ALY-156)', () => {
  it('Start: the transition response reaches the list cached under the team key (prefix match)', async () => {
    teamScopeStore.setReady('team-a', true)
    const task = makeTask({ key: 'ALY-7.1', status: 'todo', assignee: null })
    mockTaskService.list.mockResolvedValueOnce([task])
    const { queryClient, wrapper } = setup()
    const { result } = renderHook(() => ({ list: useTasks({ mine: true }), tr: useTaskTransition() }), { wrapper })
    await waitFor(() => expect(result.current.list.data).toEqual([task]))
    mockTaskService.list.mockImplementation(() => new Promise(() => {}))
    mockTaskService.transition.mockResolvedValueOnce({
      task: { ...task, status: 'in_progress', assignee: { id: 'u1', name: 'Bento' } },
      transition: { action: 'start', from: 'todo', to: 'in_progress' },
      warnings: {},
    })
    await act(() => result.current.tr.mutateAsync({ idOrKey: 'ALY-7.1', action: 'start', from: 'todo' }))
    const scoped = queryClient.getQueryData<typeof task[]>(queryKeys.tasks.list({ mine: true, team_id: 'team-a' }))
    expect(scoped?.[0]).toMatchObject({ status: 'in_progress', assignee: { name: 'Bento' } })
    await waitFor(() => expect(result.current.list.data?.[0].assignee?.name).toBe('Bento'))
  })
})
