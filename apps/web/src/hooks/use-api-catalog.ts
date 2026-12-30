/**
 * API Catalog Hooks - TanStack Query integration
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { apiCatalogService } from '@/services/api-catalog.service'
import { queryKeys } from '@/lib/query-keys'
import type {
  TApiCatalogFilter,
  TApiCatalogUpdate,
  TImportFromUrlRequest,
  ApiLifecycleStatus,
} from '@/types/api-catalog.types'

// ==================== Queries ====================

/** The catalog list; the key follows the request (`team_id` included). `enabled: false` sends nothing. */
export function useApiCatalog(filters: Partial<TApiCatalogFilter> = {}, { enabled = true }: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: queryKeys.apiCatalog.list(filters as Record<string, unknown>),
    queryFn: () => apiCatalogService.list(filters),
    enabled,
  })
}

export function useApiCatalogBySlug(slug: string | undefined) {
  return useQuery({
    queryKey: queryKeys.apiCatalog.bySlug(slug!),
    queryFn: () => apiCatalogService.getBySlug(slug!),
    enabled: !!slug,
  })
}

export function useOpenApiSpec(slugOrId: string | undefined, versionId?: string) {
  return useQuery({
    queryKey: queryKeys.apiCatalog.openApiSpec(slugOrId!, versionId),
    queryFn: () => apiCatalogService.getOpenApiSpec(slugOrId!, versionId),
    enabled: !!slugOrId,
  })
}

export function useApiVersions(slugOrId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.apiCatalog.versions(slugOrId!),
    queryFn: () => apiCatalogService.getVersions(slugOrId!),
    enabled: !!slugOrId,
  })
}

export function useApiEnvironments(slugOrId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.apiCatalog.environments(slugOrId!),
    queryFn: () => apiCatalogService.getEnvironments(slugOrId!),
    enabled: !!slugOrId,
  })
}

// ==================== Mutations ====================

export function useUpdateApiCatalog() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: TApiCatalogUpdate }) =>
      apiCatalogService.update(id, data),
    onMutate: async ({ id, data }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.apiCatalog.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.apiCatalog.all })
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
      queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all })
    },
  })
}

export function useDeleteApiCatalog() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => apiCatalogService.delete(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.apiCatalog.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.apiCatalog.all })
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
      queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all })
    },
  })
}

export function useBulkDeleteApiCatalog() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (ids: string[]) => apiCatalogService.bulkDelete(ids),
    onMutate: async (ids) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.apiCatalog.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.apiCatalog.all })
      const idSet = new Set(ids)
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.filter((item: { id: string }) => !idSet.has(item.id)))
      }
      return { prev }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all })
    },
  })
}

export function useBulkUpdateStatus() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ ids, status }: { ids: string[]; status: ApiLifecycleStatus }) =>
      apiCatalogService.bulkUpdateStatus(ids, status),
    onMutate: async ({ ids, status }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.apiCatalog.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.apiCatalog.all })
      const idSet = new Set(ids)
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.map((item: { id: string }) =>
          idSet.has(item.id) ? { ...item, lifecycle_status: status } : item
        ))
      }
      return { prev }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all })
    },
  })
}

export function useActivateVersion() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ specId, versionId }: { specId: string; versionId: string }) =>
      apiCatalogService.activateVersion(specId, versionId),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all })
    },
  })
}

export function useImportFromFile() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (formData: FormData) => apiCatalogService.importFromFile(formData),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all })
    },
  })
}

export function useImportFromUrl() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: TImportFromUrlRequest) => apiCatalogService.importFromUrl(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all })
    },
  })
}
