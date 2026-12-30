/**
 * PAT Hooks - TanStack Query implementation
 * Manages Personal Access Tokens CRUD
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { patService } from '@/services/pat.service'
import { queryKeys } from '@/lib/query-keys'
import type { TCreatePatRequest } from '@/types/pat.types'

export function usePats() {
  return useQuery({
    queryKey: queryKeys.pats.list(),
    queryFn: () => patService.list(),
  })
}

export function useCreatePat() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: TCreatePatRequest) => patService.create(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.pats.all })
    },
  })
}

export function useRevokePat() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => patService.revoke(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.pats.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.pats.all })
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.map((item: { id: string }) =>
          item.id === id ? { ...item, revoked: true, revoked_at: new Date().toISOString() } : item
        ))
      }
      return { prev }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.pats.all })
    },
  })
}
