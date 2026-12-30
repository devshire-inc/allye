/**
 * Access Groups Management Hook - TanStack Query implementation
 * Manages access groups CRUD operations
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { teamService } from '@/services/team.service'
import { queryKeys } from '@/lib/query-keys'
import type { TAccessGroup } from '@/types/teams.types'

export interface TCreateAccessGroupRequest {
  name: string
  description?: string
  is_default?: boolean
}

export interface TUpdateAccessGroupRequest {
  name?: string
  description?: string
  is_default?: boolean
  permissions?: string[]
}

export interface TAccessGroupFilters {
  search?: string
  status?: 'active' | 'inactive'
}

export function useAccessGroupsManagement() {
  const queryClient = useQueryClient()
  const [filters, setFilters] = useState<TAccessGroupFilters>({})
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 20,
    total: 0,
  })

  // Query for access groups list
  const {
    data: accessGroups = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: queryKeys.accessGroups.lists(),
    queryFn: () => teamService.listAccessGroups(),
  })

  // Create access group mutation
  const createAccessGroupMutation = useMutation({
    mutationFn: (data: TCreateAccessGroupRequest) =>
      teamService.createAccessGroup(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.accessGroups.all })
    },
  })

  // Update access group mutation
  const updateAccessGroupMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: TUpdateAccessGroupRequest }) =>
      teamService.updateAccessGroup(id, data),
    onMutate: async ({ id, data }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.accessGroups.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.accessGroups.all })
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
      queryClient.invalidateQueries({ queryKey: queryKeys.accessGroups.all })
    },
  })

  // Delete access group mutation
  const deleteAccessGroupMutation = useMutation({
    mutationFn: (id: string) => teamService.deleteAccessGroup(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.accessGroups.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.accessGroups.all })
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
      queryClient.invalidateQueries({ queryKey: queryKeys.accessGroups.all })
    },
  })

  // Actions
  const fetchAccessGroups = useCallback(
    async (newFilters?: TAccessGroupFilters) => {
      if (newFilters) {
        setFilters(newFilters)
      }
      await refetch()
    },
    [refetch]
  )

  const createAccessGroup = useCallback(
    async (data: TCreateAccessGroupRequest): Promise<TAccessGroup> => {
      return createAccessGroupMutation.mutateAsync(data)
    },
    [createAccessGroupMutation]
  )

  const updateAccessGroup = useCallback(
    async (id: string, data: TUpdateAccessGroupRequest): Promise<TAccessGroup> => {
      return updateAccessGroupMutation.mutateAsync({ id, data })
    },
    [updateAccessGroupMutation]
  )

  const deleteAccessGroup = useCallback(
    async (id: string): Promise<void> => {
      await deleteAccessGroupMutation.mutateAsync(id)
    },
    [deleteAccessGroupMutation]
  )

  const getAccessGroup = useCallback(
    async (id: string): Promise<TAccessGroup | undefined> => {
      return accessGroups.find((g) => g.id === id)
    },
    [accessGroups]
  )

  const setPage = useCallback((page: number) => {
    setPagination((prev) => ({ ...prev, page }))
  }, [])

  const refreshData = useCallback(async () => {
    await refetch()
  }, [refetch])

  return {
    // State
    accessGroups,
    loading: isLoading,
    error: error?.message ?? null,
    filters,
    pagination,

    // Actions
    fetchAccessGroups,
    createAccessGroup,
    updateAccessGroup,
    deleteAccessGroup,
    getAccessGroup,
    setFilters,
    setPage,
    refreshData,

    // Mutation states
    isCreating: createAccessGroupMutation.isPending,
    isUpdating: updateAccessGroupMutation.isPending,
    isDeleting: deleteAccessGroupMutation.isPending,
  }
}
