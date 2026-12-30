import type { QueryClient } from '@tanstack/react-query'

import { queryKeys } from '@/lib/query-keys'
import { LIVE_SSE_EVENTS, type LiveEvent, type LiveEventsPage, type LiveSnapshot } from '@/types/live.types'
import { DEMO_MAIN_SESSION, demoEventsPage, demoRunId, demoScenario, demoTotal, type DemoScenario, type DemoSteps } from './timeline'

// Dev-only demo controller (ALY-259 D-45): holds the step of every sample session, answers the stubbed snapshot
// and events reads, and replays the main session one board step at a time (its new rows go out as `live.event`
// through the harness's listener table, so the real realtime hook appends them to the timeline tail).
// Imported only by dev/main.tsx; never part of a build.

/** Real milliseconds between two replayed steps. */
export const DEMO_STEP_MS = 2500

/** Sends one stream event to the harness listeners (`sseService.on` stand-in). */
export type DemoEmit = (name: string, payload: unknown) => void

export interface LiveDemoControllerOptions {
  /** The harness load time: the board's "now" (timeline/DEMO_NOW_CLOCK). */
  nowMs: number
  steps: DemoSteps
  emit?: DemoEmit
}

export interface LiveDemoController {
  /** Snapshot at the current steps; what the stubbed `liveService.getSnapshot` returns. */
  current: () => LiveSnapshot
  /** One newest-first events page of a run; what the stubbed `liveService.getRunEvents` returns. */
  runEvents: (runId: string, before?: string | null, limit?: number) => LiveEventsPage
  /** Step of the main session. */
  step: () => number
  /**
   * Pauses, pins the main session at `step` and writes the snapshot; its loaded story is reset, so the timeline
   * refetches it. Resolves after the writes rendered.
   */
  seek: (step: number) => Promise<void>
  /** Replays the main session one step per DEMO_STEP_MS up to the end of its story, then stops. */
  play: () => void
  pause: () => void
}

/** Next task after React and TanStack had a chance to commit (MessageChannel is not faked by test clocks). */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

export function createLiveDemoController(queryClient: QueryClient, { nowMs, steps, emit }: LiveDemoControllerOptions): LiveDemoController {
  const total = demoTotal(DEMO_MAIN_SESSION)
  const mainRunId = demoRunId(DEMO_MAIN_SESSION)
  const clamp = (n: number) => (Number.isFinite(n) ? Math.min(total, Math.max(0, Math.trunc(n))) : total)
  let current: DemoSteps = { ...steps }
  let scenario: DemoScenario = demoScenario(current, nowMs)
  let timer: ReturnType<typeof setInterval> | null = null

  const setStep = (n: number) => {
    current = { ...current, [DEMO_MAIN_SESSION]: n }
    scenario = demoScenario(current, nowMs)
  }
  const write = () => queryClient.setQueryData(queryKeys.live.snapshot(), scenario.snapshot)

  const pause = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }

  const advance = () => {
    const step = current[DEMO_MAIN_SESSION] ?? total
    if (step >= total) {
      pause()
      return
    }
    const before = new Set((scenario.events[mainRunId] ?? []).map((e) => e.id))
    setStep(step + 1)
    write()
    const fresh: LiveEvent[] = (scenario.events[mainRunId] ?? []).filter((e) => !before.has(e.id)).reverse()
    for (const event of fresh) emit?.(LIVE_SSE_EVENTS.event, { event })
  }

  const play = () => {
    if (timer !== null) return
    timer = setInterval(advance, DEMO_STEP_MS)
  }

  const seek = async (target: number) => {
    pause()
    setStep(clamp(target))
    write()
    queryClient.setQueryData<LiveEvent[]>(queryKeys.live.runTail(mainRunId), [])
    await queryClient.resetQueries({ queryKey: queryKeys.live.runEvents(mainRunId) })
    await nextTask()
    await nextTask()
  }

  return {
    current: () => scenario.snapshot,
    runEvents: (runId, before, limit) => demoEventsPage(scenario.events[runId], before, limit),
    step: () => current[DEMO_MAIN_SESSION] ?? total,
    seek,
    play,
    pause,
  }
}
