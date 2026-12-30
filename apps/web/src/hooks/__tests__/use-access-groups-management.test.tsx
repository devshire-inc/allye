import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/team.service', () => ({
  teamService: {
    listAccessGroups: vi.fn().mockResolvedValue([]),
    createAccessGroup: vi.fn().mockResolvedValue({ id: '1', name: 'New Group' }),
    updateAccessGroup: vi.fn().mockResolvedValue({ id: '1', name: 'Updated' }),
    deleteAccessGroup: vi.fn().mockResolvedValue(undefined),
  },
}))

import { teamService } from '@/services/team.service'
import { useAccessGroupsManagement } from '@/hooks/use-access-groups-management'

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

describe('use-access-groups-management', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('fetches access groups and returns them', async () => {
    const groups = [{ id: '1', name: 'Admins' }, { id: '2', name: 'Users' }]
    vi.mocked(teamService.listAccessGroups).mockResolvedValueOnce(groups as unknown as Awaited<ReturnType<typeof teamService.listAccessGroups>>)

    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    expect(teamService.listAccessGroups).toHaveBeenCalled()
    expect(result.current.accessGroups).toEqual(groups)
    expect(result.current.error).toBeNull()
  })

  it('creates an access group', async () => {
    const created = { id: '3', name: 'New Group' }
    vi.mocked(teamService.listAccessGroups).mockResolvedValueOnce([])
    vi.mocked(teamService.createAccessGroup).mockResolvedValueOnce(created as unknown as Awaited<ReturnType<typeof teamService.createAccessGroup>>)

    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    let response: unknown
    await act(async () => {
      response = await result.current.createAccessGroup({ name: 'New Group' })
    })

    expect(teamService.createAccessGroup).toHaveBeenCalledWith({ name: 'New Group' })
    expect(response).toEqual(created)
  })

  it('updates an access group', async () => {
    const updated = { id: '1', name: 'Updated' }
    vi.mocked(teamService.listAccessGroups).mockResolvedValueOnce([])
    vi.mocked(teamService.updateAccessGroup).mockResolvedValueOnce(updated as unknown as Awaited<ReturnType<typeof teamService.updateAccessGroup>>)

    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.updateAccessGroup('1', { name: 'Updated' })
    })

    expect(teamService.updateAccessGroup).toHaveBeenCalledWith('1', { name: 'Updated' })
  })

  it('deletes an access group', async () => {
    vi.mocked(teamService.listAccessGroups).mockResolvedValueOnce([])
    vi.mocked(teamService.deleteAccessGroup).mockResolvedValueOnce(undefined)

    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(async () => {
      await result.current.deleteAccessGroup('1')
    })

    expect(teamService.deleteAccessGroup).toHaveBeenCalledWith('1')
  })

  it('getAccessGroup finds by id from loaded groups', async () => {
    const groups = [{ id: '1', name: 'Admins' }, { id: '2', name: 'Users' }]
    vi.mocked(teamService.listAccessGroups).mockResolvedValueOnce(groups as unknown as Awaited<ReturnType<typeof teamService.listAccessGroups>>)

    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.loading).toBe(false))

    let found: unknown
    await act(async () => {
      found = await result.current.getAccessGroup('2')
    })

    expect(found).toEqual({ id: '2', name: 'Users' })
  })

  it('exposes mutation states', async () => {
    vi.mocked(teamService.listAccessGroups).mockResolvedValueOnce([])

    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    expect(result.current.isCreating).toBe(false)
    expect(result.current.isUpdating).toBe(false)
    expect(result.current.isDeleting).toBe(false)
  })

  it('exposes pagination state', () => {
    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    expect(result.current.pagination).toEqual({ page: 1, limit: 20, total: 0 })
  })

  it('setPage updates pagination', () => {
    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    act(() => {
      result.current.setPage(3)
    })

    expect(result.current.pagination.page).toBe(3)
  })

  it('setFilters updates filters', () => {
    const { result } = renderHook(() => useAccessGroupsManagement(), { wrapper: createWrapper() })

    act(() => {
      result.current.setFilters({ search: 'admin' })
    })

    expect(result.current.filters).toEqual({ search: 'admin' })
  })
})
