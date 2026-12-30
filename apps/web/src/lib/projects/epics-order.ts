/**
 * Overview epics ordering (pure): grouped in_progress → planned → done → cancelled.
 * - in_progress: highest progress first (done / non-cancelled specs); tie → most recently updated.
 * - planned: `position` ascending when set, else most recently created first.
 * - done: most recently completed (else updated) first.
 * - cancelled: most recently cancelled (else updated) first.
 * Missing dates sort last within their rule; full ties keep the API order (stable sort).
 */

import type { EpicStatus, OverviewEpic } from '@/types/projects.types'

const STATUS_RANK: Record<EpicStatus, number> = { in_progress: 0, planned: 1, done: 2, cancelled: 3 }

function time(value: string | null | undefined): number {
  const t = value ? Date.parse(value) : NaN
  return Number.isNaN(t) ? -Infinity : t
}

/** Descending by time; equal (incl. both missing) → 0. */
function newerFirst(a: string | null | undefined, b: string | null | undefined): number {
  const ta = time(a)
  const tb = time(b)
  if (ta === tb) return 0
  return tb > ta ? 1 : -1
}

function progressRatio(e: OverviewEpic): number {
  const total = e.progress?.total ?? 0
  return total > 0 ? (e.progress?.done ?? 0) / total : 0
}

function hasPosition(e: OverviewEpic): e is OverviewEpic & { position: number } {
  return typeof e.position === 'number' && Number.isFinite(e.position)
}

function compareWithinStatus(a: OverviewEpic, b: OverviewEpic): number {
  switch (a.status) {
    case 'in_progress': {
      const diff = progressRatio(b) - progressRatio(a)
      return diff !== 0 ? diff : newerFirst(a.updated_at, b.updated_at)
    }
    case 'planned': {
      const pa = hasPosition(a)
      const pb = hasPosition(b)
      if (pa && pb) return a.position - b.position
      if (pa !== pb) return pa ? -1 : 1
      return newerFirst(a.created_at, b.created_at)
    }
    case 'done':
      return newerFirst(a.completed_at ?? a.updated_at, b.completed_at ?? b.updated_at)
    case 'cancelled':
      return newerFirst(a.cancelled_at ?? a.updated_at, b.cancelled_at ?? b.updated_at)
    default:
      return 0
  }
}

export function compareOverviewEpics(a: OverviewEpic, b: OverviewEpic): number {
  const rank = (STATUS_RANK[a.status] ?? 99) - (STATUS_RANK[b.status] ?? 99)
  return rank !== 0 ? rank : compareWithinStatus(a, b)
}

export function sortOverviewEpics<T extends OverviewEpic>(epics: readonly T[]): T[] {
  return [...epics].sort(compareOverviewEpics)
}

export interface OverviewEpicToggles {
  showDone: boolean
  showCancelled: boolean
}

/** URL params `epics_done=1` / `epics_cancelled=1` → toggles (both off by default). */
export function overviewEpicTogglesFromSearch(params: URLSearchParams): OverviewEpicToggles {
  return {
    showDone: params.get('epics_done') === '1',
    showCancelled: params.get('epics_cancelled') === '1',
  }
}

/** Writes the toggles to URL params, omitting defaults. */
export function applyOverviewEpicToggles(params: URLSearchParams, t: OverviewEpicToggles): URLSearchParams {
  const next = new URLSearchParams(params)
  if (t.showDone) next.set('epics_done', '1')
  else next.delete('epics_done')
  if (t.showCancelled) next.set('epics_cancelled', '1')
  else next.delete('epics_cancelled')
  return next
}
