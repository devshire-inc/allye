import type { QueryClient, QueryKey } from '@tanstack/react-query'
import { isInfiniteData, mapInfinitePages } from './infinite'

export type CacheSnapshot = [QueryKey, unknown][]

/**
 * Optimistically patches one item (matched by id or key) in every cached list under `prefix`.
 * Returns the snapshot for rollback.
 */
export async function patchListItem<T extends { id: string; key: string }>(
  queryClient: QueryClient,
  prefix: QueryKey,
  idOrKey: string,
  patch: Partial<T>,
): Promise<CacheSnapshot> {
  await queryClient.cancelQueries({ queryKey: prefix })
  const snapshot = queryClient.getQueriesData({ queryKey: prefix })
  for (const [key, data] of snapshot) {
    const patchItem = (item: T) => (item.id === idOrKey || item.key === idOrKey ? { ...item, ...patch } : item)
    if (isInfiniteData(data)) queryClient.setQueryData(key, mapInfinitePages(data as never, patchItem as never))
    else if (Array.isArray(data)) queryClient.setQueryData(key, (data as T[]).map(patchItem))
  }
  return snapshot
}

export function restoreSnapshot(queryClient: QueryClient, snapshot?: CacheSnapshot): void {
  snapshot?.forEach(([key, data]) => queryClient.setQueryData(key, data))
}
