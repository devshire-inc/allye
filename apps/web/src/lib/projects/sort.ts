/**
 * List sorting shared by the Specs and Tasks lists. The API accepts `sort=<field>` / `sort=-<field>`
 * (`priority|key|title|status|updated_at|created_at`) on `GET /specs` and `GET /tasks`; the same order is
 * also applied client-side, so the list is sorted even on an API that ignores the param.
 */

import { compareKeys } from './board'
import { PRIORITY_ORDER } from './constants'

export const LIST_SORT_FIELDS = ['priority', 'key', 'title', 'status', 'updated_at', 'created_at'] as const
export type ListSortField = (typeof LIST_SORT_FIELDS)[number]

export interface ListSort {
  field: ListSortField
  desc: boolean
}

/** `-priority` → `{ field: 'priority', desc: true }`; anything unknown → null (default order). */
export function parseSortParam(value: string | null | undefined): ListSort | null {
  if (!value) return null
  const desc = value.startsWith('-')
  const field = (desc ? value.slice(1) : value) as ListSortField
  return LIST_SORT_FIELDS.includes(field) ? { field, desc } : null
}

export function sortParam(sort: ListSort | null | undefined): string | undefined {
  if (!sort) return undefined
  return `${sort.desc ? '-' : ''}${sort.field}`
}

/** Header click cycle: ascending → descending → default order. */
export function nextSort(current: ListSort | null, field: ListSortField): ListSort | null {
  if (!current || current.field !== field) return { field, desc: false }
  if (!current.desc) return { field, desc: true }
  return null
}

interface Sortable {
  key: string
  title: string
  status: string
  priority: string
  updated_at?: string
  created_at?: string
}

function compareField<T extends Sortable>(a: T, b: T, field: ListSortField, statusOrder: readonly string[]): number {
  switch (field) {
    case 'priority':
      return (
        (PRIORITY_ORDER[a.priority as keyof typeof PRIORITY_ORDER] ?? 9) -
        (PRIORITY_ORDER[b.priority as keyof typeof PRIORITY_ORDER] ?? 9)
      )
    case 'key':
      return compareKeys(a.key, b.key)
    case 'title':
      return a.title.localeCompare(b.title, 'en', { sensitivity: 'base' })
    case 'status':
      return statusOrder.indexOf(a.status) - statusOrder.indexOf(b.status)
    case 'updated_at':
    case 'created_at':
      return (a[field] ?? '').localeCompare(b[field] ?? '')
  }
}

/**
 * Stable sort by one field (key breaks ties, always ascending). `statusOrder` is the workflow order
 * (Draft → … → Cancelled), not alphabetical. Without a sort the items are returned as they are.
 */
export function sortList<T extends Sortable>(items: readonly T[], sort: ListSort | null, statusOrder: readonly string[]): T[] {
  if (!sort) return [...items]
  const dir = sort.desc ? -1 : 1
  return [...items].sort((a, b) => dir * compareField(a, b, sort.field, statusOrder) || compareKeys(a.key, b.key))
}
