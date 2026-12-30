import type { InfiniteData, QueryClient } from '@tanstack/react-query'

import { queryKeys } from '@/lib/query-keys'
import type { LiveEventsPage, LiveSnapshot } from '@/types/live.types'
import { boardFrameNumbers, boardSession, replayFrame, replayRunId, type BoardScript, type ReplayFrame } from './tree-replay'

// Dev-only LtTree scene controller (ALY-264 AC-31, D-09): seeds the REAL LiveScreen with the board replay of
// dev/tree-replay.ts. The selected scene (a board session) sits at a board frame; the other sessions of the board sit
// at their board start, as the strip of LtTreeDesk shows them. A seek writes the snapshot and the scene's events page
// (the head page with `steps[]`, as a resync refresh would), so the mounted tree animates exactly as on a live push:
// rise on a new call, tick on a new phrase, the 250 ms stagger when a seek brings several phrases at once, and follow.
// Imported only by dev/main.tsx; never part of a build.

/** Real milliseconds between two replayed frames (the board's own tick, tree_engine `setInterval(1150)`). */
export const TREE_FRAME_MS = 1150

/** The scenes: the four sessions of LtTreeDesk v149. */
export const TREE_SCENES = ['731f', 'f5c6', '9b2e', 'c03d'] as const
export type TreeScene = (typeof TREE_SCENES)[number]

export const isTreeScene = (v: unknown): v is TreeScene => typeof v === 'string' && (TREE_SCENES as readonly string[]).includes(v)

/** A golden frame number of the scene, else null (`end` is its last frame). */
export function parseTreeFrame(script: BoardScript, scene: TreeScene, raw: string | null): number | null {
  const frames = boardFrameNumbers(boardSession(script, scene))
  if (raw === 'end') return frames[frames.length - 1]
  if (raw === null || !/^\d{1,3}$/.test(raw)) return null
  const n = Number(raw)
  return frames.includes(n) ? n : null
}

/** The board start frame of a session (its `start`, clamped to the script). */
function boardStart(script: BoardScript, sid: string): number {
  const s = boardSession(script, sid)
  return Math.min(s.start, s.ev.length)
}

export interface TreeSceneController {
  current: () => LiveSnapshot
  runEvents: (runId: string) => LiveEventsPage
  /** Frame of the scene. */
  frame: () => number
  /** Pins the scene at frame `n` (a golden frame number) and writes the snapshot and the head page. */
  seek: (n: number) => Promise<void>
  /** Plays the scene forward one frame per TREE_FRAME_MS to its last frame, then stops. */
  play: () => void
  pause: () => void
}

/** Resolves on a MessageChannel task, so a faked test clock never stalls it. */
export function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

export function createTreeSceneController(queryClient: QueryClient, script: BoardScript, scene: TreeScene, start: number): TreeSceneController {
  const frames = boardFrameNumbers(boardSession(script, scene))
  const others = script.sessions.filter((s) => s.id !== scene).map((s) => replayFrame(script, s.id, boardStart(script, s.id)))
  let n = start
  let frame: ReplayFrame = replayFrame(script, scene, n)
  let timer: ReturnType<typeof setInterval> | null = null

  const snapshot = (): LiveSnapshot => {
    const all = [frame, ...others]
    const order = script.sessions.map((s) => s.id)
    all.sort((a, b) => order.indexOf(a.session.id) - order.indexOf(b.session.id))
    return { serverTime: frame.serverTime, runs: all.map((f) => f.run), specs: all.flatMap((f) => f.specs), events: [] }
  }
  const pageOf = (runId: string): LiveEventsPage => {
    const f = [frame, ...others].find((x) => x.run.id === runId)
    return f !== undefined ? f.page : { events: [], nextBefore: null }
  }
  const write = () => {
    queryClient.setQueryData(queryKeys.live.snapshot(), snapshot())
    const runId = replayRunId(scene)
    queryClient.setQueryData<InfiniteData<LiveEventsPage, string | null>>(queryKeys.live.runEvents(runId), (old) =>
      old === undefined ? old : { pages: [frame.page], pageParams: [null] },
    )
  }
  const pause = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  const seek = async (target: number) => {
    n = frames.includes(target) ? target : frames[frames.length - 1]
    frame = replayFrame(script, scene, n)
    write()
    await nextTask()
    await nextTask()
  }
  const advance = () => {
    const next = frames.find((k) => k > n)
    if (next === undefined) {
      pause()
      return
    }
    void seek(next)
  }
  return {
    current: snapshot,
    runEvents: pageOf,
    frame: () => n,
    seek: async (target) => {
      pause()
      await seek(target)
    },
    play: () => {
      if (timer === null) timer = setInterval(advance, TREE_FRAME_MS)
    },
    pause,
  }
}
