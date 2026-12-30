import { useSyncExternalStore } from 'react'

/**
 * Shared 1-second clock for Live (BR-07, D-06): one module-level interval for every
 * subscriber, paused while the document is hidden, with a server offset so a wrong
 * local clock does not distort durations. Components only re-render on a tick.
 */

const TICK_MS = 1000

let offsetMs = 0
let now = Date.now()
let timer: ReturnType<typeof setInterval> | null = null
const listeners = new Set<() => void>()

/** Server time minus the local clock; 0 when the server time is unparseable. */
export function computeServerOffsetMs(serverTimeIso: string, localNowMs: number): number {
  const server = Date.parse(serverTimeIso)
  return Number.isNaN(server) ? 0 : server - localNowMs
}

/** Duration between two ISO instants; an open end uses the corrected now. */
export function durationMs(startIso: string, endIso: string | null, correctedNow: number): number {
  const start = Date.parse(startIso)
  if (Number.isNaN(start)) return 0
  const end = endIso === null ? correctedNow : Date.parse(endIso)
  if (Number.isNaN(end)) return 0
  return Math.max(0, end - start)
}

function tick() {
  now = Date.now() + offsetMs
  listeners.forEach((listener) => listener())
}

function startTimer() {
  if (timer === null && !document.hidden) timer = setInterval(tick, TICK_MS)
}

function stopTimer() {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
}

function onVisibilityChange() {
  if (document.hidden) {
    stopTimer()
  } else if (listeners.size > 0) {
    tick()
    startTimer()
  }
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    document.addEventListener('visibilitychange', onVisibilityChange)
    now = Date.now() + offsetMs
    startTimer()
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      stopTimer()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }
}

const getSnapshot = () => now

/** Sets the offset from the snapshot's serverTime (see computeServerOffsetMs). */
export function setLiveServerOffset(ms: number) {
  offsetMs = ms
  tick()
}

/** Test helper: drops the timer, subscribers and offset. */
export function resetLiveClock() {
  stopTimer()
  listeners.clear()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  offsetMs = 0
  now = Date.now()
}

/** Corrected now (local clock plus server offset) as of the last tick. */
export function useLiveNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Elapsed ms between startIso and endIso (or the corrected now when null). */
export function useLiveDuration(startIso: string, endIso: string | null): number {
  const correctedNow = useLiveNow()
  return durationMs(startIso, endIso, correctedNow)
}
