import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { ProjectFilterDto } from '@/types/projects.types'

const mockProjectService = {
  list: vi.fn(),
  get: vi.fn(),
  overview: vi.fn(),
  listApps: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  archive: vi.fn(),
  unarchive: vi.fn(),
}
vi.mock('@/services/project.service', () => ({ projectService: mockProjectService }))

const mockEpicService = { list: vi.fn(), get: vi.fn(), create: vi.fn(), cancel: vi.fn(), reopen: vi.fn() }
vi.mock('@/services/epic.service', () => ({ epicService: mockEpicService }))

const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() }
vi.mock('sonner', () => ({ toast }))

const { useProjects, useProject, useProjectApps, useCreateProject, useArchiveProject, useUnarchiveProject } = await import(
  '@/hooks/use-projects'
)
const { useEpics, useCreateEpic, useCancelEpic, useReopenEpic } = await import('@/hooks/use-epics')

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { queryClient, invalidate, wrapper }
}

beforeEach(() => vi.clearAllMocks())

describe('use-projects', () => {
  it('useProjects passes filters', async () => {
    mockProjectService.list.mockResolvedValueOnce([{ id: 'p1' }])
    const { wrapper } = setup()
    const { result } = renderHook(() => useProjects({ team_id: 't1', status: 'active' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockProjectService.list).toHaveBeenCalledWith({ team_id: 't1', status: 'active' })
    expect(result.current.data).toEqual([{ id: 'p1' }])
  })

  it('useProject is disabled without a key', () => {
    const { wrapper } = setup()
    renderHook(() => useProject(undefined), { wrapper })
    expect(mockProjectService.get).not.toHaveBeenCalled()
  })

  it('useProjectApps requests non-archived apps by default', async () => {
    mockProjectService.listApps.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useProjectApps('ALY'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockProjectService.listApps).toHaveBeenCalledWith('ALY', { include_archived: false })
  })

  it('useCreateProject invalidates projects', async () => {
    mockProjectService.create.mockResolvedValueOnce({ id: 'p1', key: 'ALY' })
    const { wrapper, invalidate } = setup()
    const { result } = renderHook(() => useCreateProject(), { wrapper })
    await act(() => result.current.mutateAsync({ name: 'Allye', key: 'ALY' }))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['projects'] })
    expect(toast.success).toHaveBeenCalledWith('Project ALY created')
  })

  it('archive / unarchive invalidate and toast errors', async () => {
    mockProjectService.archive.mockResolvedValueOnce({ key: 'ALY' })
    mockProjectService.unarchive.mockRejectedValueOnce(new Error('nope'))
    const { wrapper, invalidate } = setup()
    const archive = renderHook(() => useArchiveProject(), { wrapper }).result
    await act(() => archive.current.mutateAsync('ALY'))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['projects'] })
    const unarchive = renderHook(() => useUnarchiveProject(), { wrapper }).result
    await act(async () => {
      await unarchive.current.mutateAsync('ALY').catch(() => undefined)
    })
    // Unexpected errors: generic copy (and logged), never the raw text.
    expect(toast.error).toHaveBeenCalledWith('Something went wrong.', expect.anything())
  })
})

describe('use-epics', () => {
  it('useEpics filters by project', async () => {
    mockEpicService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useEpics('ALY'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockEpicService.list).toHaveBeenCalledWith({ project_id: 'ALY' })
  })

  it('create, cancel (with open specs warning) and reopen', async () => {
    mockEpicService.create.mockResolvedValueOnce({ key: 'ALY-E1' })
    mockEpicService.cancel.mockResolvedValueOnce({
      epic: { key: 'ALY-E1' },
      warnings: { open_specs: [{ key: 'ALY-3', title: 't', status: 'draft' }] },
    })
    mockEpicService.reopen.mockResolvedValueOnce({ key: 'ALY-E1' })
    const { wrapper, invalidate } = setup()
    const create = renderHook(() => useCreateEpic(), { wrapper }).result
    await act(() => create.current.mutateAsync({ project_id: 'ALY', title: 'Auth' }))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['epics'] })
    const cancel = renderHook(() => useCancelEpic(), { wrapper }).result
    await act(() => cancel.current.mutateAsync({ idOrKey: 'ALY-E1' }))
    expect(toast.info).toHaveBeenCalledWith('1 open spec(s) were not cancelled: ALY-3')
    const reopen = renderHook(() => useReopenEpic(), { wrapper }).result
    await act(() => reopen.current.mutateAsync({ idOrKey: 'ALY-E1' }))
    expect(toast.success).toHaveBeenCalledWith('Epic ALY-E1 reopened')
  })
})

// ALY-156: the projects list takes the active team unless it is explicit or allTeams (D-03, D-16).
describe('useProjects team scope', () => {
  // Implementations survive vi.clearAllMocks: start each case from a clean list mock.
  beforeEach(() => {
    mockProjectService.list.mockReset()
  })

  const listQueries = (queryClient: QueryClient) => queryClient.getQueryCache().findAll({ queryKey: queryKeys.projects.lists() })
  const listKeys = (queryClient: QueryClient) => listQueries(queryClient).map((q) => q.queryKey)
  const wait = () => new Promise((r) => setTimeout(r, 20))

  it('sends and keys team A when the team is ready (AC-01)', async () => {
    teamScopeStore.setReady('team-a', true)
    mockProjectService.list.mockResolvedValueOnce([{ id: 'p1' }])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useProjects(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockProjectService.list).toHaveBeenCalledWith({ team_id: 'team-a' })
    expect(listKeys(queryClient)).toStrictEqual([queryKeys.projects.list({ team_id: 'team-a' })])
  })

  it('adds the team to the other filters', async () => {
    teamScopeStore.setReady('team-a', true)
    mockProjectService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useProjects({ status: 'active' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockProjectService.list).toHaveBeenCalledWith({ status: 'active', team_id: 'team-a' })
  })

  it('keeps an explicit team_id', async () => {
    teamScopeStore.setReady('team-a', true)
    mockProjectService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useProjects({ team_id: 'team-b', status: 'active' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockProjectService.list.mock.calls[0][0]).toStrictEqual({ team_id: 'team-b', status: 'active' })
  })

  it('sends no team with allTeams', async () => {
    teamScopeStore.setReady('team-a', true)
    mockProjectService.list.mockResolvedValueOnce([])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useProjects({ status: 'active' }, { allTeams: true }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockProjectService.list.mock.calls[0][0]).toStrictEqual({ status: 'active' })
    expect(listKeys(queryClient)).toStrictEqual([queryKeys.projects.list({ status: 'active' })])
  })

  it('sends no request while the team is pending, then requests the ready team (AC-17, D-16)', async () => {
    teamScopeStore.setPending()
    mockProjectService.list.mockResolvedValueOnce([{ id: 'p1' }])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useProjects(), { wrapper })
    await wait()
    expect(mockProjectService.list).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe('idle')
    expect(listQueries(queryClient).every((q) => q.state.data === undefined)).toBe(true)
    expect(listKeys(queryClient).some((k) => 'team_id' in (k[2] as object))).toBe(false)

    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'p1' }]))
    expect(mockProjectService.list).toHaveBeenCalledTimes(1)
    expect(mockProjectService.list).toHaveBeenCalledWith({ team_id: 'team-a' })
  })

  it.each<[string, ProjectFilterDto, { allTeams?: boolean }]>([
    ['an explicit team', { team_id: 'team-b' }, {}],
    ['an allTeams list', {}, { allTeams: true }],
  ])('does not hold back %s while the team is pending', async (_label, filters, options) => {
    teamScopeStore.setPending()
    mockProjectService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useProjects(filters, options), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockProjectService.list.mock.calls[0][0]).toStrictEqual(filters)
  })

  it('with the team unset sends exactly today\'s params and key (AC-17)', async () => {
    mockProjectService.list.mockResolvedValueOnce([])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useProjects(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockProjectService.list.mock.calls[0][0]).toStrictEqual({})
    expect(listKeys(queryClient)).toStrictEqual([['projects', 'list', {}]])
  })

  it('a single-team user sees the same rows, requested with the only team (AC-12)', async () => {
    teamScopeStore.setReady('only-team', true)
    const rows = [{ id: 'p1', key: 'ALY' }]
    mockProjectService.list.mockResolvedValueOnce(rows)
    const { wrapper } = setup()
    const { result } = renderHook(() => useProjects(), { wrapper })
    await waitFor(() => expect(result.current.data).toEqual(rows))
    expect(mockProjectService.list).toHaveBeenCalledWith({ team_id: 'only-team' })
  })

  it('after a switch requests team B and never shows team A rows while B loads (BR-04)', async () => {
    teamScopeStore.setReady('team-a', true)
    const rowsA = [{ id: 'pa' }]
    mockProjectService.list.mockResolvedValueOnce(rowsA)
    const { wrapper } = setup()
    const seen: unknown[] = []
    const { result } = renderHook(
      () => {
        const query = useProjects()
        seen.push(query.data)
        return query
      },
      { wrapper },
    )
    await waitFor(() => expect(result.current.data).toEqual(rowsA))
    let resolveB: (v: unknown) => void = () => {}
    mockProjectService.list.mockReturnValueOnce(new Promise((r) => (resolveB = r)))
    const switchedAt = seen.length
    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(mockProjectService.list).toHaveBeenLastCalledWith({ team_id: 'team-b' }))
    expect(result.current.data).toBeUndefined()
    await act(async () => resolveB([{ id: 'pb' }]))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'pb' }]))
    expect(seen.slice(switchedAt)).not.toContainEqual(rowsA)
  })
})
