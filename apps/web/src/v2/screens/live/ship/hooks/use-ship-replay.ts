import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import { LIVE_RUN_TAIL_MAX } from '@/hooks/use-live-run-events'
import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import type { LiveRun } from '@/types/live.types'

import type { TimelineEntry } from '../../model/timeline'
import { replayMoments, replayTime, stepReplay } from '../model/replay'
import type { ReplayMoment, ReplaySpeed } from '../model/replay'
import { eventsFrom } from '../model/ship-events'
import type { ShipStore } from '../model/ship-store'

export type ShipReplayPhase = 'loading' | 'failed' | 'ready'

export interface ShipReplayControls {
  phase: ShipReplayPhase
  /** What failed while `failed`. */
  failure: unknown
  moments: readonly ReplayMoment[]
  /** Events applied; the whole list until the user moves the cursor. */
  upTo: number
  total: number
  /** Event time of the cursor. */
  time: number
  playing: boolean
  speed: ReplaySpeed
  setSpeed(speed: ReplaySpeed): void
  /** Play or pause; from the end it plays from the start. */
  toggle(): void
  restart(): void
  jump(moment: ReplayMoment): void
}

/**
 * The replay of one ended session (ALY-267 AC-47, AC-63, D-12): it loads the whole events page, then drives the store's cursor. It
 * starts at the end of the session, with the store at its head, and takes the cursor only on the user's word. The time steps come
 * from the store's clock, so a hidden tab stops the replay with the clock. Mount it per session: leaving gives the store back at
 * its head, with the crew placed there.
 */
export function useShipReplay(store: ShipStore, run: LiveRun, entries: readonly TimelineEntry[], source: UseLiveRunEventsResult): ShipReplayControls {
  // The store's own list: with the clarity layer its session phrases come with the input, and off they are gone from both at once.
  const input = useSyncExternalStore(store.subscribe, store.getInput)
  const clarity = input?.clarity
  const sessionTrail = input?.sessionTrail
  const events = useMemo(() => eventsFrom({ run, entries, specs: [], clarity, sessionTrail }), [run, entries, clarity, sessionTrail])
  const moments = useMemo(() => replayMoments(events), [events])
  const total = events.length

  const { pages, status, error, hasOlder, isFetchingOlder, olderError, fetchOlder } = source
  const rows = pages.reduce((n, page) => n + page.events.length, 0)
  const older = hasOlder && rows < LIVE_RUN_TAIL_MAX && olderError === null
  const failure = status === 'error' ? error : olderError
  const failed = failure !== null && failure !== undefined
  const phase: ShipReplayPhase = failed ? 'failed' : status === 'pending' || older ? 'loading' : 'ready'

  useEffect(() => {
    if (status === 'success' && older && !isFetchingOlder) fetchOlder()
  }, [status, older, isFetchingOlder, rows, fetchOlder])

  const [cursor, setCursor] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState<ReplaySpeed>(1)
  const position = useRef({ upTo: 0, carry: 0 })
  const active = useRef(false)

  const place = useCallback(
    (upTo: number) => {
      active.current = true
      position.current.upTo = upTo
      setCursor(upTo)
      store.setReplay({ upTo, now: replayTime(events, upTo) })
    },
    [store, events],
  )

  /** The crew does not walk to a moment: the store's cursor moves first, and the loop then takes its whole prefix. */
  const jumpTo = useCallback(
    (upTo: number) => {
      position.current.carry = 0
      place(upTo)
      store.requestFastForward()
    },
    [store, place],
  )

  useEffect(() => {
    store.setRate(speed)
    return () => store.setRate(1)
  }, [store, speed])

  useEffect(() => {
    if (!playing) return
    return store.onClock((dtMs) => {
      const next = stepReplay(position.current, dtMs, speed, total)
      position.current.carry = next.carry
      if (next.upTo !== position.current.upTo) place(next.upTo)
      if (next.upTo >= total) setPlaying(false)
    })
  }, [store, playing, speed, total, place])

  // In the layout phase: the host's own layout effect then takes the jump with the live teams, and leaves none for a later change.
  useLayoutEffect(
    () => () => {
      if (!active.current) return
      active.current = false
      store.setReplay(null)
      store.requestFastForward()
    },
    [store],
  )

  const upTo = Math.min(cursor ?? total, total)
  return {
    phase,
    failure: failed ? failure : null,
    moments,
    upTo,
    total,
    time: replayTime(events, upTo),
    playing,
    speed,
    setSpeed,
    toggle() {
      if (playing) {
        setPlaying(false)
        return
      }
      if (upTo >= total) jumpTo(0)
      setPlaying(true)
    },
    restart() {
      jumpTo(0)
      setPlaying(true)
    },
    jump(moment) {
      jumpTo(moment.upTo)
      if (moment.upTo >= total) setPlaying(false)
    },
  }
}
