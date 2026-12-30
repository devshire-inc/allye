/**
 * Board grouping, ordering and filtering (pure). D-34 toggles: "Show done" (on) / "Show cancelled" (off).
 */

import type { SpecStatus, SpecSummary, Task, TaskStatus } from '@/types/projects.types'
import { PRIORITY_ORDER, SPEC_COLUMNS, TASK_COLUMNS } from './constants'

export interface DoneCancelledToggles {
  showDone: boolean
  showCancelled: boolean
}

export const DEFAULT_TOGGLES: DoneCancelledToggles = { showDone: true, showCancelled: false }

/** Toggles → API list flags (`GET /specs`, `GET /tasks`; API defaults match the UI defaults). */
export function listFlagsFromToggles(t: DoneCancelledToggles): { include_done: boolean; include_cancelled: boolean } {
  return { include_done: t.showDone, include_cancelled: t.showCancelled }
}

/** URL params (`done=0`, `cancelled=1`) → toggles. Absent params mean the defaults. */
export function togglesFromSearch(params: URLSearchParams): DoneCancelledToggles {
  return {
    showDone: params.get('done') !== '0',
    showCancelled: params.get('cancelled') === '1',
  }
}

/**
 * Project tabs (ALY-179 BR-02): done items stay out of the first request, so "Show done" is OFF by default and
 * `done=1` turns it on (the legacy `done=0` just means the default). Cancelled keeps `cancelled=1`.
 */
export const DEFAULT_PAGE_TOGGLES: DoneCancelledToggles = { showDone: false, showCancelled: false }

export function pageTogglesFromSearch(params: URLSearchParams): DoneCancelledToggles {
  return { showDone: params.get('done') === '1', showCancelled: params.get('cancelled') === '1' }
}

export function applyPageTogglesToSearch(params: URLSearchParams, t: DoneCancelledToggles): URLSearchParams {
  const next = new URLSearchParams(params)
  if (t.showDone) next.set('done', '1')
  else next.delete('done')
  if (t.showCancelled) next.set('cancelled', '1')
  else next.delete('cancelled')
  return next
}

/** Writes toggles to URL params, omitting defaults. */
export function applyTogglesToSearch(params: URLSearchParams, t: DoneCancelledToggles): URLSearchParams {
  const next = new URLSearchParams(params)
  if (t.showDone) next.delete('done')
  else next.set('done', '0')
  if (t.showCancelled) next.set('cancelled', '1')
  else next.delete('cancelled')
  return next
}

/** Client-side filter with the same toggles (e.g. the epic's spec list from `GET /epics/:id`). */
export function filterByToggles<T extends { status: string }>(items: T[], t: DoneCancelledToggles): T[] {
  return items.filter((i) => {
    if (i.status === 'done' && !t.showDone) return false
    if (i.status === 'cancelled' && !t.showCancelled) return false
    return true
  })
}

export function specColumns(t: DoneCancelledToggles): SpecStatus[] {
  const cols = SPEC_COLUMNS.filter((c) => c !== 'done' || t.showDone)
  return t.showCancelled ? [...cols, 'cancelled'] : cols
}

export function taskColumns(t: DoneCancelledToggles): TaskStatus[] {
  const cols = TASK_COLUMNS.filter((c) => c !== 'done' || t.showDone)
  return t.showCancelled ? [...cols, 'cancelled'] : cols
}

/** Natural compare of keys (`ALY-7.10` after `ALY-7.9`). */
export function compareKeys(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true })
}

/** Priority first (critical → low), then key. */
export function sortByPriorityThenKey<T extends { priority: string; key: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const pa = PRIORITY_ORDER[a.priority as keyof typeof PRIORITY_ORDER] ?? 9
    const pb = PRIORITY_ORDER[b.priority as keyof typeof PRIORITY_ORDER] ?? 9
    return pa - pb || compareKeys(a.key, b.key)
  })
}

function groupByStatus<T extends { status: S; priority: string; key: string }, S extends string>(
  items: T[],
  statuses: readonly S[],
): Record<S, T[]> {
  const groups = Object.fromEntries(statuses.map((s) => [s, [] as T[]])) as Record<S, T[]>
  for (const item of sortByPriorityThenKey(items)) {
    if (groups[item.status]) groups[item.status].push(item)
  }
  return groups
}

export function groupSpecsByStatus(specs: SpecSummary[]): Record<SpecStatus, SpecSummary[]> {
  return groupByStatus(specs, [...SPEC_COLUMNS, 'cancelled'] as SpecStatus[])
}

export function groupTasksByStatus(tasks: Task[]): Record<TaskStatus, Task[]> {
  return groupByStatus(tasks, [...TASK_COLUMNS, 'cancelled'] as TaskStatus[])
}

export interface EpicLane<T> {
  /** Epic id, or null for "No epic". */
  epicId: string | null
  epicKey: string | null
  title: string
  items: T[]
}

/** Swimlanes by epic, ordered by epic key; "No epic" last. */
export function groupSpecsByEpic(specs: SpecSummary[], noEpicLabel = 'No epic'): EpicLane<SpecSummary>[] {
  const lanes = new Map<string, EpicLane<SpecSummary>>()
  const loose: SpecSummary[] = []
  for (const spec of sortByPriorityThenKey(specs)) {
    if (!spec.epic) {
      loose.push(spec)
      continue
    }
    const lane = lanes.get(spec.epic.id) ?? {
      epicId: spec.epic.id,
      epicKey: spec.epic.key,
      title: spec.epic.title,
      items: [],
    }
    lane.items.push(spec)
    lanes.set(spec.epic.id, lane)
  }
  const ordered = [...lanes.values()].sort((a, b) => compareKeys(a.epicKey ?? '', b.epicKey ?? ''))
  if (loose.length > 0) ordered.push({ epicId: null, epicKey: null, title: noEpicLabel, items: loose })
  return ordered
}

export interface TaskClientFilter {
  spec?: string
  epic?: string
  assignee?: string
  mine?: boolean
  userId?: string | null
  q?: string
}

/**
 * Client-side task filter (used for optimistic data and quick search). Spec/epic match id or key.
 * Epic is matched through the spec's epic, which `Task` doesn't carry, so pass `specEpic` lookups when needed.
 */
export function filterTasks(tasks: Task[], f: TaskClientFilter, specEpic?: Map<string, string | null>): Task[] {
  const q = f.q?.trim().toLowerCase()
  return tasks.filter((t) => {
    if (f.spec && t.spec?.id !== f.spec && t.spec?.key !== f.spec) return false
    if (f.epic && specEpic) {
      const epic = specEpic.get(t.spec?.id)
      if (f.epic === 'none' ? epic : epic !== f.epic) return false
    }
    if (f.assignee && t.assignee?.id !== f.assignee) return false
    if (f.mine && (!f.userId || t.assignee?.id !== f.userId)) return false
    if (q && !t.title.toLowerCase().includes(q) && !t.key.toLowerCase().includes(q)) return false
    return true
  })
}

/** Percent helper with 0 for empty totals. */
export function percent(done: number, total: number): number {
  if (!total) return 0
  return Math.round((done / total) * 100)
}

/** Spec task progress excludes cancelled tasks. */
export function specTaskProgress(stats: SpecSummary['task_stats']): { done: number; total: number; percent: number } {
  const total = Math.max(0, (stats?.total ?? 0) - (stats?.cancelled ?? 0))
  const done = stats?.done ?? 0
  return { done, total, percent: percent(done, total) }
}

/** Local search of projects by name or key. */
export function matchesProjectSearch(project: { name: string; key: string }, q: string): boolean {
  const term = q.trim().toLowerCase()
  if (!term) return true
  return project.name.toLowerCase().includes(term) || project.key.toLowerCase().includes(term)
}

export interface TaskLane {
  /** Spec id / assignee id, or `none` (unassigned). */
  id: string
  title: string
  /** Spec key (spec lanes link to the spec page). */
  specKey?: string
  specStatus?: Task['spec']['status']
  items: Task[]
}

/**
 * Task swimlanes / list groups: by spec (ordered by spec key) or by assignee (by name, "Unassigned"
 * last). Items keep the board order (priority, then key).
 */
export function groupTasksIntoLanes(tasks: Task[], by: 'spec' | 'assignee'): TaskLane[] {
  const lanes = new Map<string, TaskLane>()
  for (const task of sortByPriorityThenKey(tasks)) {
    const id = by === 'spec' ? task.spec.id : (task.assignee?.id ?? 'none')
    let lane = lanes.get(id)
    if (!lane) {
      lane =
        by === 'spec'
          ? { id, title: `${task.spec.key} · ${task.spec.title}`, specKey: task.spec.key, specStatus: task.spec.status, items: [] }
          : { id, title: task.assignee?.name ?? 'Unassigned', items: [] }
      lanes.set(id, lane)
    }
    lane.items.push(task)
  }
  const list = [...lanes.values()]
  if (by === 'spec') return list.sort((a, b) => compareKeys(a.specKey ?? '', b.specKey ?? ''))
  return list.sort((a, b) => (a.id === 'none' ? 1 : b.id === 'none' ? -1 : a.title.localeCompare(b.title)))
}
