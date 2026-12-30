/**
 * Shared envelope helpers for the Projects services (project, epic, spec, task).
 * API envelope: `{ ..., data: { statusCode, message, data: T, pagination? } }` (contract §6).
 */

import type { Paginated, Pagination } from '@/types/projects.types'

export function extractData<T>(response: { data: unknown }): T | undefined {
  const outer = response.data as Record<string, unknown> | undefined
  if (!outer || typeof outer !== 'object') return undefined
  const inner = outer.data as Record<string, unknown> | undefined
  if (inner && typeof inner === 'object' && !Array.isArray(inner) && 'data' in inner) {
    return inner.data as T
  }
  if ('data' in outer) return outer.data as T
  return outer as T
}

export function extractPage<T>(response: { data: unknown }): Paginated<T> {
  const items = extractData<T[]>(response)
  const list = Array.isArray(items) ? items : []
  const outer = response.data as Record<string, unknown> | undefined
  const inner = outer?.data as Record<string, unknown> | undefined
  const pagination = (inner?.pagination ?? outer?.pagination) as Pagination | undefined
  return {
    items: list,
    pagination: pagination ?? { limit: list.length, offset: 0, total: list.length },
  }
}

/** Query string from a filter object; skips undefined/null/empty values, booleans become "true"/"false". */
export function buildQuery(filters: object = {}): string {
  const params = new URLSearchParams()
  Object.entries(filters).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return
    params.append(key, String(value))
  })
  const qs = params.toString()
  return qs ? `?${qs}` : ''
}

/** Fetches every page (`offset + limit < total`) with the given page size (boards use 200). */
export async function fetchAllPages<T>(
  fetchPage: (offset: number) => Promise<Paginated<T>>,
): Promise<T[]> {
  const all: T[] = []
  let offset = 0
  // Hard stop to avoid runaway loops on a misbehaving server.
  for (let i = 0; i < 50; i++) {
    const page = await fetchPage(offset)
    all.push(...page.items)
    const { limit, total } = page.pagination
    offset += page.items.length
    if (page.items.length === 0 || offset >= total || page.items.length < limit) break
  }
  return all
}

export const enc = encodeURIComponent
