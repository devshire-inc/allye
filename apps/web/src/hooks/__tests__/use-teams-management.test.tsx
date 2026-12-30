import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/team.service', () => ({
  teamService: {
    listTeams: vi.fn().mockResolvedValue([]),
    createTeam: vi.fn().mockResolvedValue({ id: '1', name: 'New Team' }),
    updateTeam: vi.fn().mockResolvedValue({ id: '1', name: 'Updated' }),
    deleteTeam: vi.fn().mockResolvedValue(undefined),
  },
}))

import { teamService } from '@/services/team.service'
import { useTeamsManagement } from '@/hooks/use-teams-management'

type Resolved<T extends (...args: never[]) => unknown> = Awaited<ReturnType<T>>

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

describe('use-teams-management', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('fetches teams list on mount', async () => {
    const teams = [{ id: '1', name: 'Team 1' }]
    vi.mocked(teamService.listTeams).mockResolvedValueOnce(teams as unknown as Resolved<typeof teamService.listTeams>)

    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(teamService.listTeams).toHaveBeenCalled()
    expect(result.current.teams).toEqual(teams)
  })

  it('exposes createTeam that calls the service', async () => {
    const created = { id: '2', name: 'Created' }
    vi.mocked(teamService.createTeam).mockResolvedValueOnce(created as unknown as Resolved<typeof teamService.createTeam>)

    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    let response: Resolved<typeof teamService.createTeam> | undefined
    await act(async () => {
      response = await result.current.createTeam({ name: 'Created' })
    })

    expect(teamService.createTeam).toHaveBeenCalledWith({ name: 'Created' })
    expect(response).toEqual(created)
  })

  it('exposes updateTeam that calls the service', async () => {
    const updated = { id: '1', name: 'Updated' }
    vi.mocked(teamService.updateTeam).mockResolvedValueOnce(updated as unknown as Resolved<typeof teamService.updateTeam>)

    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.updateTeam('1', { name: 'Updated' })
    })

    expect(teamService.updateTeam).toHaveBeenCalledWith('1', { name: 'Updated' })
  })

  it('exposes deleteTeam that calls the service', async () => {
    vi.mocked(teamService.deleteTeam).mockResolvedValueOnce(undefined)

    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.deleteTeam('1')
    })

    expect(teamService.deleteTeam).toHaveBeenCalledWith('1')
  })

  it('returns mutation loading states', () => {
    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    expect(result.current.isCreating).toBe(false)
    expect(result.current.isUpdating).toBe(false)
    expect(result.current.isDeleting).toBe(false)
  })

  it('getTeam returns a matching team from cached list', async () => {
    const teams = [{ id: 't1', name: 'Team 1' }, { id: 't2', name: 'Team 2' }]
    vi.mocked(teamService.listTeams).mockResolvedValueOnce(teams as unknown as Resolved<typeof teamService.listTeams>)

    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    const found = await result.current.getTeam('t1')
    expect(found).toEqual({ id: 't1', name: 'Team 1' })
  })

  // ==================== showInactive / soft-delete ====================

  it('showInactive starts as false', () => {
    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    expect(result.current.showInactive).toBe(false)
  })

  it('calls listTeams(false) by default', async () => {
    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(teamService.listTeams).toHaveBeenCalledWith(false)
  })

  it('calls listTeams(true) after setShowInactive(true)', async () => {
    const activeTeam = { id: '1', name: 'Active', deleted_at: null }
    const deletedTeam = { id: '2', name: 'Deleted', deleted_at: '2026-04-26T00:00:00Z' }
    vi.mocked(teamService.listTeams)
      .mockResolvedValueOnce([activeTeam] as unknown as Resolved<typeof teamService.listTeams>)   // first call: showInactive=false
      .mockResolvedValueOnce([activeTeam, deletedTeam] as unknown as Resolved<typeof teamService.listTeams>) // second call: showInactive=true

    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.teams).toEqual([activeTeam])

    act(() => {
      result.current.setShowInactive(true)
    })

    await waitFor(() => expect(teamService.listTeams).toHaveBeenCalledWith(true))
    await waitFor(() => expect(result.current.teams).toEqual([activeTeam, deletedTeam]))
  })

  it('setShowInactive toggles showInactive state', async () => {
    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    expect(result.current.showInactive).toBe(false)

    act(() => {
      result.current.setShowInactive(true)
    })

    expect(result.current.showInactive).toBe(true)

    act(() => {
      result.current.setShowInactive(false)
    })

    expect(result.current.showInactive).toBe(false)
  })

  it('exposes setShowInactive as a function', () => {
    const { result } = renderHook(() => useTeamsManagement(), { wrapper: createWrapper() })

    expect(typeof result.current.setShowInactive).toBe('function')
  })
})
