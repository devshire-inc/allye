import type { InfiniteData, QueryClient } from '@tanstack/react-query'

import { queryKeys } from '@/lib/query-keys'
import type { LiveEventsPage, LiveSnapshot } from '@/types/live.types'
import { shipBoardSession, shipFrame, type ShipBoardScript, type ShipReplayFrame } from './ship-replay'
import { nextTask } from './tree-controller'
import { replayRunId } from './tree-replay'

// Dev-only Ship scene controller (ALY-267 AC-04): seeds the REAL LiveScreen with the board replay of dev/ship-replay.ts, which
// reaches the Ship view through LiveScreen and ShipLoader alone. The selected session sits at a board event; the others sit at
// their board start, as the board shows them. A seek writes the snapshot and the head page, so the mounted scene
// takes it as a live update: the crew walks what is new. Imported only by dev/main.tsx; never part of a build.

/** Real milliseconds between two replayed events (the board's own tick, `_acc >= 900`). */
export const SHIP_FRAME_MS = 900
/** Ticks a `q` holds the replay: the board waits for an answer here, and nobody answers a recording. */
export const SHIP_ASK_HOLD_TICKS = 4

export interface ShipSceneSpec {
  session: string
  /** Board event count. */
  frame: number
}

/** The defined states of the capture set, on the scrubbed board sessions. */
export const SHIP_SCENES = {
  /** Medic and Shield of the final gates out at once. */
  live: { session: 'a3ff', frame: 602 },
  /** The question of 262.7: the red alert, the details open by themselves. */
  'needs-you': { session: 'a3ff', frame: 312 },
  /** Both gates reached, the Watcher just back. */
  gate: { session: 'a3ff', frame: 619 },
  /** PR #106 opened: the shuttle launches. */
  pr: { session: 'a3ff', frame: 621 },
  ended: { session: 'a3ff', frame: 632 },
  /** A short ended session: the spec drives its replay bar. */
  replay: { session: '731f', frame: 175 },
  /** A session with no bridge, at work. */
  plain: { session: '9b2e', frame: 7 },
} as const satisfies Record<string, ShipSceneSpec>

export type ShipSceneName = keyof typeof SHIP_SCENES

export const isShipScene = (value: string | null): value is ShipSceneName => value !== null && Object.prototype.hasOwnProperty.call(SHIP_SCENES, value)

/** An event count of the session, else its scene's. */
export function parseShipFrame(script: ShipBoardScript, scene: ShipSceneName, raw: string | null): number {
  const { session, frame } = SHIP_SCENES[scene]
  if (raw === null || !/^\d{1,3}$/.test(raw)) return frame
  const n = Number(raw)
  return n >= 1 && n <= shipBoardSession(script, session).ev.length ? n : frame
}

export interface ShipSceneController {
  current: () => LiveSnapshot
  runEvents: (runId: string) => LiveEventsPage
  /** Events applied to the selected session. */
  frame: () => number
  /** Pins the session at `n` events and writes the snapshot and the head page. */
  seek: (n: number) => Promise<void>
  /** Plays forward one event per SHIP_FRAME_MS to the session's end, then stops. */
  play: () => void
  pause: () => void
}

export function createShipSceneController(queryClient: QueryClient, script: ShipBoardScript, sid: string, start: number): ShipSceneController {
  const session = shipBoardSession(script, sid)
  const total = session.ev.length
  const others = script.sessions.filter((s) => s.id !== sid).map((s) => shipFrame(script, s.id, s.start))
  let frame: ShipReplayFrame = shipFrame(script, sid, start)
  let timer: ReturnType<typeof setInterval> | null = null
  let held = 0

  const all = () => {
    const order = script.sessions.map((s) => s.id)
    return [frame, ...others].sort((a, b) => order.indexOf(a.run.shortId ?? '') - order.indexOf(b.run.shortId ?? ''))
  }
  const snapshot = (): LiveSnapshot => ({ serverTime: frame.serverTime, runs: all().map((f) => f.run), specs: all().flatMap((f) => f.specs), events: [] })
  const pageOf = (runId: string): LiveEventsPage => all().find((f) => f.run.id === runId)?.page ?? { events: [], nextBefore: null }
  const write = () => {
    queryClient.setQueryData(queryKeys.live.snapshot(), snapshot())
    queryClient.setQueryData<InfiniteData<LiveEventsPage, string | null>>(queryKeys.live.runEvents(replayRunId(sid)), (old) =>
      old === undefined ? old : { pages: [frame.page], pageParams: [null] },
    )
  }
  const pause = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  const seek = async (n: number) => {
    frame = shipFrame(script, sid, n)
    held = 0
    write()
    await nextTask()
    await nextTask()
  }
  const advance = () => {
    if (frame.n >= total) {
      pause()
      return
    }
    if (session.ev[frame.n - 1]?.[1] === 'q' && held < SHIP_ASK_HOLD_TICKS) {
      held += 1
      return
    }
    void seek(frame.n + 1)
  }
  return {
    current: snapshot,
    runEvents: pageOf,
    frame: () => frame.n,
    seek: async (n) => {
      pause()
      await seek(n)
    },
    play: () => {
      if (timer === null) timer = setInterval(advance, SHIP_FRAME_MS)
    },
    pause,
  }
}
