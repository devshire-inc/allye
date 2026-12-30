import type { LiveRun } from '@/types/live.types'
import { orderRuns } from './derive'

// Focus of the Live screen (ALY-206 BR-02; ALY-259 BR-01: the strip is the only selector, there is no view
// registry). Pure: the URL value is untrusted, never rendered and never used to build a path or query (D-03).

export const SESSION_PARAM = 'session'

const SHORT_ID = /^[0-9a-f]{4,8}$/

/** The raw `?session=` value when it has the short id shape, otherwise null. */
export function parseSessionParam(raw: unknown): string | null {
  return typeof raw === 'string' && SHORT_ID.test(raw) ? raw : null
}

/**
 * The focused run (ALY-215 BR-12, D-22), kept by run id: the run whose `shortId` equals the param
 * exactly, else the sticky run while it is in the snapshot (ended runs stay focusable), else the
 * first run in rank order (D-02, via `orderRuns`), else null when there are no sessions. Rank changes
 * and new attention runs never move a sticky focus.
 */
export function resolveFocus(runs: readonly LiveRun[], raw: unknown, stickyId: string | null = null): LiveRun | null {
  const ordered = orderRuns(runs)
  const wanted = parseSessionParam(raw)
  if (wanted !== null) {
    const hit = ordered.find((r) => r.shortId === wanted)
    if (hit) return hit
  }
  if (stickyId !== null) {
    const sticky = runs.find((r) => r.id === stickyId)
    if (sticky) return sticky
  }
  return ordered[0] ?? null
}

/** Sessions rendered at most in the strip; a "+N more" note says how many are left. */
export const LIVE_VISIBLE_MAX = 20
