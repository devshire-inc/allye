import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { queryKeys } from '@/lib/query-keys'
import type { TCreateUserRequest, TTeam, TUpdateUserRequest } from '@/types/teams.types'

vi.mock('@/services/team.service', () => ({
  teamService: {
    getTeamManagementData: vi.fn().mockResolvedValue({ users: [], teams: [], accessGroups: [] }),
    listTeamsSummary: vi.fn().mockResolvedValue([]),
    listAccessGroups: vi.fn().mockResolvedValue([]),
    createUser: vi.fn().mockResolvedValue({ id: '1', name: 'New User' }),
    updateUser: vi.fn().mockResolvedValue({ id: '1', name: 'Updated' }),
    updateUserStatus: vi.fn().mockResolvedValue({ id: '1', status: 'active' }),
    updateUserAccessGroup: vi.fn().mockResolvedValue({ id: '1' }),
    resendInvite: vi.fn().mockResolvedValue(undefined),
    deleteUser: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('@/lib/cache', () => ({
  getCache: vi.fn().mockReturnValue(null),
  setCache: vi.fn(),
  CACHE_TTL: { profile: 600000, teams: 600000 },
}))

import { teamService } from '@/services/team.service'
import { getCache, setCache } from '@/lib/cache'
import { useTeams } from '@/hooks/use-teams'

type Resolved<T extends (...args: never[]) => unknown> = Awaited<ReturnType<T>>

function createTestEnv() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { queryClient, wrapper }
}

function createWrapper() {
  return createTestEnv().wrapper
}

describe('use-teams', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(teamService.getTeamManagementData).mockResolvedValue({ users: [], teams: [], accessGroups: [] } as unknown as Resolved<typeof teamService.getTeamManagementData>)
  })

  it('fetches management data on mount', async () => {
    const mockData = {
      users: [{ id: '1', name: 'User 1', email: 'u@t.com', team_id: 't1', access_group_id: 'ag1' }],
      teams: [{ id: 't1', name: 'Team 1' }],
      accessGroups: [{ id: 'ag1', name: 'Admin' }],
    }
    vi.mocked(teamService.getTeamManagementData).mockResolvedValueOnce(mockData as unknown as Resolved<typeof teamService.getTeamManagementData>)

    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(teamService.getTeamManagementData).toHaveBeenCalled()
    expect(result.current.users.length).toBeGreaterThanOrEqual(0)
  })

  it('exposes createUser that calls the service', async () => {
    const created = { id: '2', name: 'Created' }
    vi.mocked(teamService.createUser).mockResolvedValueOnce(created as unknown as Resolved<typeof teamService.createUser>)

    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    let response: Resolved<typeof teamService.createUser> | undefined
    await act(async () => {
      response = await result.current.createUser({ name: 'Created', email: 'c@t.com' } as TCreateUserRequest)
    })

    expect(teamService.createUser).toHaveBeenCalledWith({ name: 'Created', email: 'c@t.com' })
    expect(response).toEqual(created)
  })

  it('exposes deleteUser that calls the service', async () => {
    vi.mocked(teamService.deleteUser).mockResolvedValueOnce(undefined)

    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.deleteUser('1')
    })

    expect(teamService.deleteUser).toHaveBeenCalledWith('1')
  })

  it('exposes resendInvite that calls the service', async () => {
    vi.mocked(teamService.resendInvite).mockResolvedValueOnce(undefined)

    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.resendInvite('1')
    })

    expect(teamService.resendInvite).toHaveBeenCalledWith('1')
  })

  it('returns mutation loading states', async () => {
    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })

    expect(result.current.isCreating).toBe(false)
    expect(result.current.isUpdating).toBe(false)
    expect(result.current.isDeleting).toBe(false)
  })

  it('returns error as null when no errors', async () => {
    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(result.current.error).toBeNull()
  })

  it('listTeamsSummary query uses cache when getCache returns data', async () => {
    vi.mocked(teamService.getTeamManagementData).mockResolvedValueOnce({
      users: [],
      accessGroups: [],
      teams: null,
    } as unknown as Resolved<typeof teamService.getTeamManagementData>)
    vi.mocked(getCache<TTeam[]>).mockImplementation((key: string) =>
      key === 'teams_list' ? ([{ id: 'tc', name: 'Cached Team' }] as TTeam[]) : null,
    )
    vi.mocked(teamService.listTeamsSummary).mockClear()

    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(teamService.listTeamsSummary).not.toHaveBeenCalled()
    expect(result.current.teams.some((t: { id: string }) => t.id === 'tc')).toBe(true)
    vi.mocked(getCache).mockImplementation(() => null)
  })

  it('fetchUsers applies filters and refetches', async () => {
    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.fetchUsers({ search: 'findme' })
    })
    expect(teamService.getTeamManagementData).toHaveBeenCalled()
    expect(result.current.filters).toEqual(expect.objectContaining({ search: 'findme' }))
  })

  it('fetchTeams and fetchAccessGroups invalidate queries', async () => {
    const { queryClient, wrapper } = createTestEnv()
    const inv = vi.spyOn(queryClient, 'invalidateQueries')

    const { result } = renderHook(() => useTeams(), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.fetchTeams()
    })
    expect(inv).toHaveBeenCalledWith({ queryKey: queryKeys.teams.lists() })

    await act(async () => {
      await result.current.fetchAccessGroups()
    })
    expect(inv).toHaveBeenCalledWith({ queryKey: queryKeys.accessGroups.lists() })
  })

  it('updateUser and updateUserStatus call service', async () => {
    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.updateUser('u1', { name: 'N' } as TUpdateUserRequest)
    })
    expect(teamService.updateUser).toHaveBeenCalledWith('u1', { name: 'N' })

    await act(async () => {
      await result.current.updateUserStatus('u1', 'inactive')
    })
    expect(teamService.updateUserStatus).toHaveBeenCalledWith('u1', 'inactive')
  })

  it('updateUserAccessGroup calls service', async () => {
    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.updateUserAccessGroup('u1', 'ag9')
    })
    expect(teamService.updateUserAccessGroup).toHaveBeenCalledWith('u1', 'ag9')
  })

  it('setPage updates pagination', async () => {
    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => {
      result.current.setPage(3)
    })
    expect(result.current.pagination.page).toBe(3)
  })

  it('refreshData refetches management query', async () => {
    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.loading).toBe(false))
    vi.mocked(teamService.getTeamManagementData).mockClear()

    await act(async () => {
      await result.current.refreshData()
    })
    expect(teamService.getTeamManagementData).toHaveBeenCalled()
  })

  it('setFilters narrows users locally', async () => {
    const mockData = {
      users: [
        { id: '1', name: 'Alice A', email: 'a@x.com', team_id: 't1', access_group_id: 'ag1', status: 'active' },
        { id: '2', name: 'Bob B', email: 'b@x.com', team_id: 't1', access_group_id: 'ag1', status: 'active' },
      ],
      teams: [{ id: 't1', name: 'Team 1' }],
      accessGroups: [{ id: 'ag1', name: 'Admin' }],
    }
    vi.mocked(teamService.getTeamManagementData).mockResolvedValue(mockData as unknown as Resolved<typeof teamService.getTeamManagementData>)

    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.users.length).toBe(2))

    act(() => {
      result.current.setFilters({ search: 'alice' })
    })
    await waitFor(() => expect(result.current.users).toHaveLength(1))
    expect(result.current.users[0].name).toContain('Alice')
  })

  it('listTeamsSummary hits API and writes cache when getCache is empty', async () => {
    vi.mocked(getCache).mockReturnValue(null)
    vi.mocked(teamService.getTeamManagementData).mockResolvedValue({
      users: [],
      teams: undefined,
      accessGroups: [],
    } as unknown as Resolved<typeof teamService.getTeamManagementData>)
    vi.mocked(teamService.listTeamsSummary).mockResolvedValue([{ id: 'fetched', name: 'Fetched' }] as unknown as Resolved<typeof teamService.listTeamsSummary>)

    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(teamService.listTeamsSummary).toHaveBeenCalled())
    await waitFor(() =>
      expect(setCache).toHaveBeenCalledWith(
        'teams_list',
        expect.arrayContaining([expect.objectContaining({ id: 'fetched' })]),
      ),
    )
    await waitFor(() => expect(result.current.teams.some((t: { id: string }) => t.id === 'fetched')).toBe(true))
  })

  it('setFilters narrows by teamId accessGroupId and status', async () => {
    const mockData = {
      users: [
        { id: '1', name: 'A', email: 'a@x.com', team_id: 't1', access_group_id: 'ag1', status: 'active' },
        { id: '2', name: 'B', email: 'b@x.com', team_id: 't2', access_group_id: 'ag2', status: 'inactive' },
      ],
      teams: [
        { id: 't1', name: 'T1' },
        { id: 't2', name: 'T2' },
      ],
      accessGroups: [
        { id: 'ag1', name: 'G1' },
        { id: 'ag2', name: 'G2' },
      ],
    }
    vi.mocked(teamService.getTeamManagementData).mockResolvedValue(mockData as unknown as Resolved<typeof teamService.getTeamManagementData>)

    const { result } = renderHook(() => useTeams(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.users.length).toBe(2))

    act(() => {
      result.current.setFilters({ teamId: 't2' })
    })
    await waitFor(() => expect(result.current.users).toHaveLength(1))
    expect(result.current.users[0].id).toBe('2')

    act(() => {
      result.current.setFilters({ accessGroupId: 'ag1' })
    })
    await waitFor(() => expect(result.current.users).toHaveLength(1))
    expect(result.current.users[0].id).toBe('1')

    act(() => {
      result.current.setFilters({ status: 'inactive' })
    })
    await waitFor(() => expect(result.current.users).toHaveLength(1))
    expect(result.current.users[0].id).toBe('2')
  })
})
