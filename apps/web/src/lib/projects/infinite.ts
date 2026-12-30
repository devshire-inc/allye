/**
 * First-page-first lists (ALY-179): pure helpers shared by the infinite task and spec queries.
 */

import type { InfiniteData } from '@tanstack/react-query'
import type { Paginated } from '@/types/projects.types'

/** The rows loaded so far, de-duplicated, with the server `total` of the filter. */
export interface PagedList<T> {
  items: T[]
  /** Rows matching the filter on the server (from the last page loaded). */
  total: number
}

/** Offset of the next page, or `undefined` at the end (a short page, or everything the server counted is loaded). */
export function nextPageOffset<T>(last: Paginated<T>, pages: Paginated<T>[], limit: number): number | undefined {
  if (last.items.length < limit) return undefined
  const loaded = pages.reduce((n, page) => n + page.items.length, 0)
  return loaded >= last.pagination.total ? undefined : loaded
}

/** Pages → one list. Offset paging can repeat a row when the list shifts between two pages: the first one wins. */
export function flattenPages<T extends { id: string }>(data: InfiniteData<Paginated<T>>): PagedList<T> {
  const seen = new Map<string, T>()
  for (const page of data.pages) for (const item of page.items) if (!seen.has(item.id)) seen.set(item.id, item)
  const last = data.pages[data.pages.length - 1]
  return { items: [...seen.values()], total: Math.max(last?.pagination.total ?? 0, seen.size) }
}

export function isInfiniteData(value: unknown): value is InfiniteData<Paginated<unknown>> {
  return typeof value === 'object' && value !== null && Array.isArray((value as { pages?: unknown }).pages)
}

/** Maps every row of an infinite cache entry (optimistic patches reach paged lists too). */
export function mapInfinitePages<T>(data: InfiniteData<Paginated<T>>, map: (item: T) => T): InfiniteData<Paginated<T>> {
  return { ...data, pages: data.pages.map((page) => ({ ...page, items: page.items.map(map) })) }
}
