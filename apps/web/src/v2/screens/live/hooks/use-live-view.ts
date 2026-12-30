import { useCallback, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { LIVE_COMPACT_MEDIA_QUERY } from '@v2/tokens/scales'
import { useMediaQuery } from '@/hooks/use-media-query'
import type { LiveRun } from '@/types/live.types'
import { SESSION_PARAM, parseSessionParam, resolveFocus } from '../model/focus'

/**
 * True below 760 px (`LIVE_COMPACT_MEDIA_QUERY`). Live has one structure at every width (ALY-259 D-40): the
 * flag only tunes sizes, never which parts render. The old `allye:live:view` choice is never read.
 */
export function useLiveCompact(): boolean {
  return useMediaQuery(LIVE_COMPACT_MEDIA_QUERY)
}

export interface LiveFocusState {
  focused: LiveRun | null
  /** Run id of the focused run, null when there are no sessions. */
  focusedId: string | null
  /** A user pick by run id (the strip); unknown ids are ignored. */
  select: (runId: string | null) => void
  /** Drops the selection and `?session=` ("Back to sessions"): no run is focused until a pick or a new param. */
  clear: () => void
}

interface Sticky {
  /** The sticky focused run id (ALY-215 D-22). */
  id: string | null
  /** A `?session=` value the user overrode by picking a run without a short id; ignored while unchanged. */
  overridden: string | null
  /** The user cleared the selection; ends on a pick or when the raw `?session=` becomes non-null. */
  cleared: boolean
}

/**
 * Focus is kept by run id (ALY-215 BR-12, D-22): a `?session=<shortId>` that matches a run wins and
 * becomes sticky (back and forward included); otherwise the sticky run stays while it is in the
 * snapshot; otherwise the first run in rank order is picked once and becomes sticky. The sticky id
 * lives in state, adjusted during render. The URL is written only when the user picks a run with a
 * valid short id; an automatic pick never touches it.
 */
export function useLiveFocus(runs: readonly LiveRun[]): LiveFocusState {
  const [params, setParams] = useSearchParams()
  const raw = params.get(SESSION_PARAM)
  const [sticky, setSticky] = useState<Sticky>({ id: null, overridden: null, cleared: false })
  // A changed param (back, forward, a new link) ends the user's override of the old value.
  if (sticky.overridden !== null && raw !== sticky.overridden) {
    setSticky({ id: sticky.id, overridden: null, cleared: sticky.cleared })
  }
  // A param appearing while cleared (back, forward, a new link) ends the clear.
  if (sticky.cleared && raw !== null) {
    setSticky({ id: sticky.id, overridden: sticky.overridden, cleared: false })
  }
  const param = sticky.overridden !== null && raw === sticky.overridden ? null : raw
  const focused = useMemo(() => sticky.cleared ? null : resolveFocus(runs, param, sticky.id), [runs, param, sticky.id, sticky.cleared])
  const focusedId = focused?.id ?? null
  // A param match or a fallback pick becomes the sticky run.
  if (focusedId !== null && focusedId !== sticky.id) {
    setSticky((prev) => ({ id: focusedId, overridden: prev.overridden, cleared: prev.cleared }))
  }
  const select = useCallback(
    (runId: string | null) => {
      const run = runId === null ? undefined : runs.find((r) => r.id === runId)
      if (!run) return
      const safe = parseSessionParam(run.shortId)
      // A run without a valid short id cannot be put in the URL: the current param is overridden instead.
      setSticky({ id: run.id, overridden: safe === null ? raw : null, cleared: false })
      if (safe === null) return
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          next.set(SESSION_PARAM, safe)
          return next
        },
        { replace: true },
      )
    },
    [runs, raw, setParams],
  )
  const clear = useCallback(() => {
    setSticky({ id: null, overridden: null, cleared: true })
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.delete(SESSION_PARAM)
        return next
      },
      { replace: true },
    )
  }, [setParams])
  return { focused, focusedId, select, clear }
}
