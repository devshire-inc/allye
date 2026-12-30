import type { InfiniteData, QueryClient } from '@tanstack/react-query'

import { queryKeys } from '@/lib/query-keys'
import type { LiveEventsPage, LiveSnapshot } from '@/types/live.types'
import { clarityBoardSession, clarityFrame, type ClarityBoardScript, type ClarityMoment, type ClarityReplayFrame } from './clarity-replay'
import { nextTask } from './tree-controller'
import { replayRunId } from './tree-replay'

// Dev-only clarity scene controller (ALY-284 AC-48): `?clarity=<session>&stage=<stage>` seeds the REAL LiveScreen with the replay of
// dev/clarity-replay.ts, in the tree or the ship (`view`). The selected session sits at a stage; the other one stands at a frame of
// its own, for the strip and the fleet. A seek writes the snapshot and the head page, so what is mounted takes it as a live update
// and the clock goes on from the frame's server time. Imported only by dev/main.tsx; never part of a build.

/** Real milliseconds between two replayed events (the Ship board's own tick). */
export const CLARITY_FRAME_MS = 900

export interface ClarityStageSpec extends ClarityMoment {
  /** Events applied. */
  n: number
}

interface ClaritySceneSpec {
  /** The other session and where it stands. */
  companion: { session: string; n: number }
  stages: Record<string, ClarityStageSpec>
}

export const CLARITY_SCENES = {
  /** ALY-279, three tasks and every stage: the capture set of AC-48, plus the moments the golden has no frame of. */
  '5a9b': {
    companion: { session: '91f2', n: 300 },
    stages: {
      planning: { n: 24 },
      building: { n: 40 },
      /** Between tasks: ALY-279.1 done, the next one not taken; the last event of its second, where the board stands. */
      between: { n: 69 },
      gates: { n: 156 },
      finishing: { n: 168 },
      pr: { n: 173 },
      ended: { n: 176 },
      /** A command still running, 57 s in: the popcorn of AC-29, at the time of the ship golden's first popcorn checkpoint. */
      waiting: { n: 165, at: 79850 },
      /** 40 s in: the recording crosses the 45 s of AC-29 on the real clock. */
      'before-waiting': { n: 165, at: 79833 },
      /** A task taken with no call yet (AC-07): the board script always starts the call first. */
      starting: { n: 68, status: { 'DEM-129.2': 'in_progress' } },
      /** A mission with no task to pick: a survey has no task node and no call here has a key, so the flight log has no tabs. */
      'no-tabs': { n: 6, mode: 'survey' },
    },
  },
  /** ALY-267, the long tree. */
  '91f2': {
    companion: { session: '5a9b', n: 164 },
    stages: {
      /** Only the captain works. */
      solo: { n: 169 },
      /** Two calls out, far down the list. */
      crew: { n: 300 },
    },
  },
} as const satisfies Record<string, ClaritySceneSpec>

export type ClaritySceneName = keyof typeof CLARITY_SCENES

const has = (table: object, key: string) => Object.prototype.hasOwnProperty.call(table, key)

export const isClarityScene = (value: string | null): value is ClaritySceneName => value !== null && has(CLARITY_SCENES, value)

/** The stage of the scene, else its first; an explicit event count in range wins and keeps nothing of the stage. */
export function parseClarityMoment(script: ClarityBoardScript, scene: ClaritySceneName, stage: string | null, frame: string | null): ClarityStageSpec {
  const stages: Record<string, ClarityStageSpec> = CLARITY_SCENES[scene].stages
  const total = clarityBoardSession(script, scene).ev.length
  if (frame !== null && /^\d{1,3}$/.test(frame) && Number(frame) >= 1 && Number(frame) <= total) return { n: Number(frame) }
  if (stage !== null && has(stages, stage)) return stages[stage]
  return Object.values(stages)[0]
}

export interface ClaritySceneController {
  current: () => LiveSnapshot
  runEvents: (runId: string) => LiveEventsPage
  frame: () => number
  /** Pins the session at `n` events, its clock at `at` when that is later, and writes the snapshot and the head page. */
  seek: (n: number, at?: number) => Promise<void>
  /** Plays forward one event per CLARITY_FRAME_MS to the session's end, then stops. */
  play: () => void
  pause: () => void
}

export function createClaritySceneController(queryClient: QueryClient, script: ClarityBoardScript, scene: ClaritySceneName, start: ClarityStageSpec): ClaritySceneController {
  const { session, n } = CLARITY_SCENES[scene].companion
  const companion = clarityFrame(script, session, n)
  const total = clarityBoardSession(script, scene).ev.length
  const runId = replayRunId(scene)
  let frame: ClarityReplayFrame = clarityFrame(script, scene, start.n, start)
  let timer: ReturnType<typeof setInterval> | null = null

  const all = () => {
    const order = script.sessions.map((s) => s.id)
    return [frame, companion].sort((a, b) => order.indexOf(a.run.shortId ?? '') - order.indexOf(b.run.shortId ?? ''))
  }
  const snapshot = (): LiveSnapshot => ({ serverTime: frame.serverTime, runs: all().map((f) => f.run), specs: all().flatMap((f) => f.specs), events: [] })
  const pageOf = (id: string): LiveEventsPage => all().find((f) => f.run.id === id)?.page ?? { events: [], nextBefore: null }
  const write = () => {
    queryClient.setQueryData(queryKeys.live.snapshot(), snapshot())
    queryClient.setQueryData<InfiniteData<LiveEventsPage, string | null>>(queryKeys.live.runEvents(runId), (old) =>
      old === undefined ? old : { pages: [frame.page], pageParams: [null] },
    )
  }
  const pause = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  const seek = async (target: number, at?: number) => {
    frame = clarityFrame(script, scene, target, { ...(at === undefined ? {} : { at }) })
    write()
    await nextTask()
    await nextTask()
  }
  const advance = () => {
    if (frame.n >= total) {
      pause()
      return
    }
    void seek(frame.n + 1)
  }
  return {
    current: snapshot,
    runEvents: pageOf,
    frame: () => frame.n,
    seek: async (target, at) => {
      pause()
      await seek(target, at)
    },
    play: () => {
      if (timer === null) timer = setInterval(advance, CLARITY_FRAME_MS)
    },
    pause,
  }
}
