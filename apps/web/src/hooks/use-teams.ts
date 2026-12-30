/**
 * Teams Hook - TanStack Query implementation
 * Manages teams and users data
 */

import { sessionNumber } from '@/lib/session-takeover'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useCallback, useMemo, useState } from 'react'
import { teamService } from '@/services/team.service'
import { queryKeys } from '@/lib/query-keys'
import { getCache, setCache, CACHE_TTL } from '@/lib/cache'
import type {
  TUser,
  TTeam,
  TCreateUserRequest,
  TUpdateUserRequest,
  TUserFilters,
} from '@/types/teams.types'

export function useTeams() {
  const queryClient = useQueryClient()
  const [filters, setFilters] = useState<TUserFilters>({})
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 20,
    total: 0,
  })

  // Query for team management data
  const {
    data: managementData,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.teams.management(filters),
    queryFn: () => teamService.getTeamManagementData(filters),
  })

  // Query for teams list with localStorage cache (lightweight summary endpoint)
  const { data: teamsList = [] } = useQuery({
    queryKey: queryKeys.teams.summary(),
    queryFn: async () => {
      // Try localStorage cache first
      const cached = getCache<TTeam[]>('teams_list', 'teams')
      if (cached) return cached

      // Fetch from API
      const session = sessionNumber()
      const data = await teamService.listTeamsSummary()

      // Store in localStorage, unless another sign-in was accepted meanwhile
      if (sessionNumber() === session) setCache('teams_list', data)

      return data
    },
    staleTime: CACHE_TTL.teams,
  })

  // Query for access groups
  const { data: accessGroupsList = [] } = useQuery({
    queryKey: queryKeys.accessGroups.lists(),
    queryFn: () => teamService.listAccessGroups(),
  })

  // Create user mutation
  const createUserMutation = useMutation({
    mutationFn: (data: TCreateUserRequest) => teamService.createUser(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.teams.all })
    },
  })

  // Update user mutation
  const updateUserMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: TUpdateUserRequest }) =>
      teamService.updateUser(id, data),
    onMutate: async ({ id, data }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.teams.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.teams.all })
      for (const [qk, qd] of prev) {
        if (qd && typeof qd === 'object' && 'users' in qd && Array.isArray((qd as { users: unknown[] }).users)) {
          const obj = qd as { users: Array<{ id: string }> }
          queryClient.setQueryData(qk, {
            ...obj,
            users: obj.users.map((item) => item.id === id ? { ...item, ...data } : item),
          })
        }
      }
      return { prev }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.teams.all })
    },
  })

  // Update user status mutation (separate endpoint)
  const updateUserStatusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      teamService.updateUserStatus(id, status),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.teams.all })
    },
  })

  // Update user access group mutation (separate endpoint)
  const updateUserAccessGroupMutation = useMutation({
    mutationFn: ({ id, accessGroupId }: { id: string; accessGroupId: string }) =>
      teamService.updateUserAccessGroup(id, accessGroupId),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.teams.all })
    },
  })

  // Resend invite mutation
  const resendInviteMutation = useMutation({
    mutationFn: (id: string) => teamService.resendInvite(id),
  })

  // Delete user mutation
  const deleteUserMutation = useMutation({
    mutationFn: (id: string) => teamService.deleteUser(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.teams.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.teams.all })
      for (const [qk, qd] of prev) {
        if (qd && typeof qd === 'object' && 'users' in qd && Array.isArray((qd as { users: unknown[] }).users)) {
          const obj = qd as { users: Array<{ id: string }> }
          queryClient.setQueryData(qk, {
            ...obj,
            users: obj.users.filter((item) => item.id !== id),
          })
        }
      }
      return { prev }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.teams.all })
    },
  })

  // Process users to include team and accessGroup objects
  const processedUsers = useMemo(() => {
    const users = managementData?.users ?? []
    const teams = managementData?.teams ?? teamsList
    const accessGroups = managementData?.accessGroups ?? accessGroupsList

    return users.map((user) => {
      const teamId = user.team_members?.[0]?.team_id || user.team_id
      const team = teams.find((t) => t.id === teamId)
      const accessGroup = accessGroups.find((ag) => ag.id === user.access_group_id)
      return {
        ...user,
        team_id: teamId,
        team: team ?? undefined,
        accessGroup: accessGroup ?? undefined,
      }
    })
  }, [managementData, teamsList, accessGroupsList])

  // Filter users locally
  const filteredUsers = useMemo(() => {
    return processedUsers.filter((user) => {
      if (filters.search) {
        const searchTerm = filters.search.toLowerCase()
        const matchesSearch =
          user.name.toLowerCase().includes(searchTerm) ||
          user.email.toLowerCase().includes(searchTerm)
        if (!matchesSearch) return false
      }

      if (filters.teamId && user.team_id !== filters.teamId) return false
      if (filters.accessGroupId && user.access_group_id !== filters.accessGroupId) return false
      if (filters.status && user.status !== filters.status) return false

      return true
    })
  }, [processedUsers, filters])

  // Actions
  const fetchUsers = useCallback(
    async (newFilters?: TUserFilters) => {
      if (newFilters) {
        setFilters(newFilters)
      }
      await refetch()
    },
    [refetch]
  )

  const fetchTeams = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.teams.lists() })
  }, [queryClient])

  const fetchAccessGroups = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.accessGroups.lists() })
  }, [queryClient])

  const createUser = useCallback(
    async (data: TCreateUserRequest): Promise<TUser> => {
      return createUserMutation.mutateAsync(data)
    },
    [createUserMutation]
  )

  const updateUser = useCallback(
    async (id: string, data: TUpdateUserRequest): Promise<TUser> => {
      return updateUserMutation.mutateAsync({ id, data })
    },
    [updateUserMutation]
  )

  const updateUserStatus = useCallback(
    async (id: string, status: string): Promise<TUser> => {
      return updateUserStatusMutation.mutateAsync({ id, status })
    },
    [updateUserStatusMutation]
  )

  const updateUserAccessGroup = useCallback(
    async (id: string, accessGroupId: string): Promise<TUser> => {
      return updateUserAccessGroupMutation.mutateAsync({ id, accessGroupId })
    },
    [updateUserAccessGroupMutation]
  )

  const resendInvite = useCallback(
    async (id: string): Promise<void> => {
      await resendInviteMutation.mutateAsync(id)
    },
    [resendInviteMutation]
  )

  const deleteUser = useCallback(
    async (id: string): Promise<void> => {
      await deleteUserMutation.mutateAsync(id)
    },
    [deleteUserMutation]
  )

  const setPage = useCallback((page: number) => {
    setPagination((prev) => ({ ...prev, page }))
  }, [])

  const refreshData = useCallback(async () => {
    await refetch()
  }, [refetch])

  return {
    // State
    users: filteredUsers,
    teams: managementData?.teams ?? teamsList,
    accessGroups: managementData?.accessGroups ?? accessGroupsList,
    loading: isLoading,
    error: error?.message ?? null,
    filters,
    pagination,

    // Actions
    fetchUsers,
    fetchTeams,
    fetchAccessGroups,
    createUser,
    updateUser,
    updateUserStatus,
    updateUserAccessGroup,
    resendInvite,
    deleteUser,
    setFilters,
    setPage,
    refreshData,

    // Mutation states
    isCreating: createUserMutation.isPending,
    isUpdating: updateUserMutation.isPending,
    isDeleting: deleteUserMutation.isPending,
  }
}
