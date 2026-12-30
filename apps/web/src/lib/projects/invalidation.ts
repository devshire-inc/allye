import type { QueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { isInfiniteData, mapInfinitePages } from './infinite'

/**
 * Task/spec changes cascade (task → spec → epic → overview/list stats, design §7). Invalidate every
 * Projects cache by prefix (R-09): TanStack dedupes refetches and only active queries refetch.
 */
export function invalidateProjectsCascade(queryClient: QueryClient): Promise<unknown> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all }),
    queryClient.invalidateQueries({ queryKey: queryKeys.specs.all }),
    queryClient.invalidateQueries({ queryKey: queryKeys.epics.all }),
    queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }),
  ])
}

/** Spec changes don't affect task lists' own fields except `task.spec.status`, so tasks are included too. */
export const invalidateAfterSpecChange = invalidateProjectsCascade

interface Versioned {
  id?: string
  key?: string
  updated_at?: string
}

/**
 * `structuralSharing` for detail queries: never let an older snapshot (an in-flight refetch that started
 * before a mutation committed) replace the newer data a mutation already wrote into the cache.
 */
export function keepNewest<T>(oldData: unknown, newData: T): T {
  const prev = oldData as Versioned | undefined
  const next = newData as Versioned | undefined
  if (prev?.updated_at && next?.updated_at && prev.id === next.id) {
    if (new Date(next.updated_at).getTime() < new Date(prev.updated_at).getTime()) return oldData as T
  }
  return newData
}

/** Writes a fresh entity (mutation response) into its detail caches, by key, id and the requested alias. */
export function primeDetail<T extends Versioned>(
  queryClient: QueryClient,
  detailKey: (idOrKey: string) => readonly unknown[],
  entity: T | undefined | null,
  alias?: string,
): void {
  if (!entity || !entity.id) return
  const ids = new Set([entity.key, entity.id, alias].filter((v): v is string => !!v))
  ids.forEach((id) => {
    queryClient.setQueryData(detailKey(id), (old: T | undefined) => (old ? { ...old, ...entity } : entity))
  })
}

/** Patches one entity in every cached list under `prefix` with the mutation response (e.g. assignee after start). */
export function patchListsWith<T extends { id: string; key: string }>(
  queryClient: QueryClient,
  prefix: readonly unknown[],
  entity: Partial<T> & { id: string; key: string },
): void {
  const patchItem = (item: T) => (item.id === entity.id || item.key === entity.key ? { ...item, ...entity } : item)
  queryClient.getQueriesData<T[]>({ queryKey: prefix }).forEach(([key, data]) => {
    if (isInfiniteData(data)) queryClient.setQueryData(key, mapInfinitePages(data as never, patchItem as never))
    else if (Array.isArray(data)) queryClient.setQueryData(key, data.map(patchItem))
  })
}
