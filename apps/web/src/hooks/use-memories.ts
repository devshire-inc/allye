/**
 * Memories Hooks - TanStack Query integration
 */

import { useRef } from 'react'
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { memoryService } from '@/services/memory.service'
import { queryKeys } from '@/lib/query-keys'
import type {
  TMemoryFilter,
  TCreateMemoryDto,
  TUpdateMemoryDto,
  TMemoryImportance,
  TMemory,
  TMemoryReaderParams,
} from '@/types/memory.types'

const tagsKey = [...queryKeys.memories.all, 'tags'] as const
const graphPrefix = [...queryKeys.memories.all, 'graph'] as const
const relationsPrefix = [...queryKeys.memories.all, 'relations'] as const
const recentPrefix = [...queryKeys.memories.all, 'recent'] as const

function invalidateListScopedQueries(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.invalidateQueries({ queryKey: queryKeys.memories.lists() })
  queryClient.invalidateQueries({ queryKey: queryKeys.memories.stats() })
  queryClient.invalidateQueries({ queryKey: recentPrefix })
  queryClient.invalidateQueries({ queryKey: tagsKey })
  queryClient.invalidateQueries({ queryKey: queryKeys.memories.readerAll() })
  queryClient.invalidateQueries({ queryKey: queryKeys.memories.readerTagsAll() })
}

export const MEMORY_READER_PAGE_SIZE = 50
const READER_STALE_TIME = 30_000

// Same source the SSE service and the api client read for the active team.
function currentTeamId(): string {
  return localStorage.getItem('allye_current_team_id') || ''
}

export function useMemories(filters: TMemoryFilter = {}) {
  return useQuery({
    queryKey: queryKeys.memories.list(filters as Record<string, unknown>),
    queryFn: () => memoryService.list(filters),
  })
}

// The API rejects offsets above this (400), so paging stops here.
export const MEMORY_READER_MAX_OFFSET = 10_000

export function useMemoriesReader(input: TMemoryReaderParams = {}) {
  const teamId = currentTeamId()
  // Defaults are applied before the key is built so key == request.
  const params: TMemoryReaderParams = { ...input, sort: input.sort ?? 'updatedAt', order: input.order ?? 'desc' }
  return useInfiniteQuery({
    queryKey: queryKeys.memories.reader(teamId, params as Record<string, unknown>),
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      memoryService.listPage({
        ...params,
        includeTeam: true,
        limit: MEMORY_READER_PAGE_SIZE,
        offset: pageParam,
      }),
    // pageParam = rows loaded so far (server offset), regardless of client-side dedupe.
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.rows.length, 0)
      if (loaded >= MEMORY_READER_MAX_OFFSET) return undefined
      if (last.total !== undefined) return loaded < last.total && last.rows.length > 0 ? loaded : undefined
      return last.rows.length >= MEMORY_READER_PAGE_SIZE ? loaded : undefined
    },
    select: (data) => {
      const seen = new Set<string>()
      const rows: TMemory[] = []
      for (const page of data.pages) {
        for (const row of page.rows) {
          if (seen.has(row.id)) continue
          seen.add(row.id)
          rows.push(row)
        }
      }
      return { ...data, rows, total: data.pages[data.pages.length - 1]?.total }
    },
    staleTime: READER_STALE_TIME,
    refetchOnWindowFocus: true,
  })
}

export function useMemoryReaderDetail(id: string | undefined) {
  const teamId = currentTeamId()
  return useQuery({
    queryKey: queryKeys.memories.readerDetail(teamId, id ?? ''),
    queryFn: () => memoryService.getById(id!),
    enabled: !!id,
    // 404/403 mean "not available": show it at once instead of retrying.
    retry: (count, err) => {
      const status = (err as { response?: { status?: number } } | null)?.response?.status
      return status !== 404 && status !== 403 && count < 3
    },
  })
}

export function useMemoryReaderTags() {
  const teamId = currentTeamId()
  return useQuery({
    queryKey: queryKeys.memories.readerTags(teamId),
    queryFn: () => memoryService.getTags(),
  })
}

export function useCreateMemory() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: TCreateMemoryDto) => memoryService.create(data),
    onSuccess: () => {
      invalidateListScopedQueries(queryClient)
      // A new node can appear in any open graph — refetch them, but
      // keepPreviousData on use-memory-graph prevents a visual flash.
      queryClient.invalidateQueries({ queryKey: graphPrefix })
    },
  })
}

function cachedImportance(
  queryClient: ReturnType<typeof useQueryClient>,
  id: string,
): TMemoryImportance | undefined {
  const detail = queryClient.getQueryData<{ importance?: TMemoryImportance }>(
    queryKeys.memories.detail(id),
  )
  if (detail?.importance) return detail.importance
  for (const [, list] of queryClient.getQueriesData({ queryKey: queryKeys.memories.lists() })) {
    if (!Array.isArray(list)) continue
    const hit = list.find((item: { id?: string }) => item?.id === id) as
      | { importance?: TMemoryImportance }
      | undefined
    if (hit?.importance) return hit.importance
  }
  return undefined
}

export function useUpdateMemory() {
  const queryClient = useQueryClient()
  // Importance as cached BEFORE the optimistic patch of onMutate, keyed by the variables object
  // (onMutate and mutationFn receive the same instance).
  const resolvedCurrent = useRef(new WeakMap<object, TMemoryImportance>())
  return useMutation({
    // `current` is the memory's present importance; priority_score is sent only when
    // data.importance differs from it. Callers that omit it (v1) get it from the caches; when it
    // cannot be resolved nothing is sent for importance (never guessed).
    // `ifMatch` (ALY-135.3, optional): sent as the If-Match header, the exact ISO `updatedAt` the API
    // compares; a stale value rejects with ConflictError (409). Callers without it (v1) are unchanged.
    mutationFn: (vars: { id: string; data: TUpdateMemoryDto; current?: TMemoryImportance; ifMatch?: string }) => {
      const current = vars.current ?? resolvedCurrent.current.get(vars)
      if (vars.ifMatch !== undefined) {
        return current === undefined
          ? memoryService.update(vars.id, vars.data, vars.ifMatch)
          : memoryService.update(vars.id, vars.data, vars.ifMatch, current)
      }
      return current === undefined
        ? memoryService.update(vars.id, vars.data)
        : memoryService.update(vars.id, vars.data, undefined, current)
    },
    onMutate: async (vars) => {
      const { id, data } = vars
      if (data.importance !== undefined && vars.current === undefined) {
        const cached = cachedImportance(queryClient, id)
        if (cached) resolvedCurrent.current.set(vars, cached)
      }
      // Cancel only list-shaped queries we are about to patch optimistically.
      await queryClient.cancelQueries({ queryKey: queryKeys.memories.lists() })
      await queryClient.cancelQueries({ queryKey: recentPrefix })
      const prev = [
        ...queryClient.getQueriesData({ queryKey: queryKeys.memories.lists() }),
        ...queryClient.getQueriesData({ queryKey: recentPrefix }),
      ]
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.map((item: { id: string }) =>
          item.id === id ? { ...item, ...data } : item
        ))
      }
      return { prev }
    },
    onSuccess: (updated) => {
      if (updated) {
        queryClient.setQueryData(queryKeys.memories.detail(updated.id), updated)
      }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: (_data, _err, vars) => {
      invalidateListScopedQueries(queryClient)
      queryClient.invalidateQueries({ queryKey: queryKeys.memories.detail(vars.id) })
      queryClient.invalidateQueries({ queryKey: queryKeys.memories.readerDetailAll() })
      // Intentionally not invalidating graph/relations — title/content
      // edits don't change topology. If the backend later recomputes
      // similarities on update, revisit this.
    },
  })
}

export function useDeleteMemory() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => memoryService.delete(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.memories.lists() })
      await queryClient.cancelQueries({ queryKey: recentPrefix })
      const prev = [
        ...queryClient.getQueriesData({ queryKey: queryKeys.memories.lists() }),
        ...queryClient.getQueriesData({ queryKey: recentPrefix }),
      ]
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.filter((item: { id: string }) => item.id !== id))
      }
      return { prev }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: (_data, _err, id) => {
      invalidateListScopedQueries(queryClient)
      queryClient.removeQueries({ queryKey: queryKeys.memories.detail(id) })
      queryClient.removeQueries({ queryKey: queryKeys.memories.readerDetailAll(), predicate: (q) => q.queryKey[3] === id })
      queryClient.removeQueries({ queryKey: [...relationsPrefix, id] })
      queryClient.invalidateQueries({ queryKey: graphPrefix })
    },
  })
}

export function useMemoryTags() {
  return useQuery({
    queryKey: tagsKey,
    queryFn: () => memoryService.getTags(),
  })
}
