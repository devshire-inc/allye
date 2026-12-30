/**
 * Teams Management Hook - TanStack Query implementation
 * Manages teams CRUD operations
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { teamService } from '@/services/team.service'
import { queryKeys } from '@/lib/query-keys'
import type { TTeam } from '@/types/teams.types'

export interface TCreateTeamRequest {
  name: string
  description?: string
  prefix?: string
}

export interface TUpdateTeamRequest {
  name?: string
  description?: string
  prefix?: string
}

export interface TTeamFilters {
  search?: string
  status?: 'active' | 'inactive'
}

export function useTeamsManagement() {
  const queryClient = useQueryClient()
  const [filters, setFilters] = useState<TTeamFilters>({})
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 20,
    total: 0,
  })
  const [showInactive, setShowInactive] = useState(false)

  // Query for teams list
  const {
    data: teams = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.teams.list({ includeDeleted: showInactive }),
    queryFn: () => teamService.listTeams(showInactive),
  })

  // Create team mutation
  const createTeamMutation = useMutation({
    mutationFn: (data: TCreateTeamRequest) => teamService.createTeam(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.teams.all })
    },
  })

  // Update team mutation
  const updateTeamMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: TUpdateTeamRequest }) =>
      teamService.updateTeam(id, data),
    onMutate: async ({ id, data }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.teams.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.teams.all })
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.map((item: { id: string }) =>
          item.id === id ? { ...item, ...data } : item
        ))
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

  // Delete team mutation
  const deleteTeamMutation = useMutation({
    mutationFn: (id: string) => teamService.deleteTeam(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.teams.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.teams.all })
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.filter((item: { id: string }) => item.id !== id))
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

  // Actions
  const fetchTeams = useCallback(
    async (newFilters?: TTeamFilters) => {
      if (newFilters) {
        setFilters(newFilters)
      }
      await refetch()
    },
    [refetch]
  )

  const createTeam = useCallback(
    async (data: TCreateTeamRequest): Promise<TTeam> => {
      return createTeamMutation.mutateAsync(data)
    },
    [createTeamMutation]
  )

  const updateTeam = useCallback(
    async (id: string, data: TUpdateTeamRequest): Promise<TTeam> => {
      return updateTeamMutation.mutateAsync({ id, data })
    },
    [updateTeamMutation]
  )

  const deleteTeam = useCallback(
    async (id: string): Promise<void> => {
      await deleteTeamMutation.mutateAsync(id)
    },
    [deleteTeamMutation]
  )

  const getTeam = useCallback(
    async (id: string): Promise<TTeam | undefined> => {
      return teams.find((t) => t.id === id)
    },
    [teams]
  )

  const setPage = useCallback((page: number) => {
    setPagination((prev) => ({ ...prev, page }))
  }, [])

  const refreshData = useCallback(async () => {
    await refetch()
  }, [refetch])

  return {
    // State
    teams,
    loading: isLoading,
    error: error?.message ?? null,
    filters,
    pagination,
    showInactive,
    setShowInactive,

    // Actions
    fetchTeams,
    createTeam,
    updateTeam,
    deleteTeam,
    getTeam,
    setFilters,
    setPage,
    refreshData,

    // Mutation states
    isCreating: createTeamMutation.isPending,
    isUpdating: updateTeamMutation.isPending,
    isDeleting: deleteTeamMutation.isPending,
  }
}
