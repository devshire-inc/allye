// The session in the owner's hands (ALY-267 D-06, ALY-325 AC-06, AC-09): its data in, its model at the head or at a replay's cursor out.
// React hears of data and of the cursor; the clock and the speed change in silence. A snapshot is replaced, never edited.
import { clampCursor, clipCommandEnds, clipHiddenActions } from './replay'
import { eventsFrom } from './ship-events'
import type { ShipEvent, ShipInput } from './ship-events'
import { buildShipModel } from './ship-model'
import type { ShipModel } from './ship-model'

/** A point of the session's past: the first `upTo` events, seen at their own time `now` (D-10). */
export interface ShipReplay {
  upTo: number
  now: number
}

export interface ShipSnapshot {
  model: ShipModel | null
  /** The events applied. */
  events: readonly ShipEvent[]
}

export interface ShipStore {
  getSnapshot(): ShipSnapshot
  subscribe(listener: () => void): () => void
  /** The session as the tree sees it; null when there is none. */
  setData(input: ShipInput | null): void
  /** What the last `setData` wrote: the replay builds its list from the same input as the model. */
  getInput(): ShipInput | null
  setNow(ms: number): void
  /** The corrected live time of the last tick; null before the first. */
  getNow(): number | null
  /** Each time step of the clock, in ms, and only a step forward: the replay's clock. */
  onClock(listener: (dtMs: number) => void): () => void
  setReplay(replay: ShipReplay | null): void
  /** The speed of the replay, for the crew. */
  setRate(rate: number): void
  getRate(): number
  /** The crew jumps to the store's model: true once, for whoever draws it next. Whatever brings the model there is written first. */
  requestFastForward(): void
  takeFastForward(): boolean
}

const NO_EVENTS: readonly ShipEvent[] = []

export function createShipStore(): ShipStore {
  let snapshot: ShipSnapshot = { model: null, events: NO_EVENTS }
  let input: ShipInput | null = null
  let replay: ShipReplay | null = null
  let liveNow = 0
  let rate = 1
  let jump = false
  const listeners = new Set<() => void>()
  const clock = new Set<(dtMs: number) => void>()
  const tell = () => listeners.forEach((listener) => listener())

  /** A whole list on every write: two deltas between two frames would lose the first. */
  function read(): ShipSnapshot {
    if (input === null) return { model: null, events: NO_EVENTS }
    const all = eventsFrom(input)
    const upTo = replay === null ? all.length : clampCursor(replay.upTo, all.length)
    const model = buildShipModel(input, upTo)
    return { model, events: upTo === all.length ? all : clipCommandEnds(clipHiddenActions(model, all.slice(0, upTo)), model.clock) }
  }

  const add = <T>(set: Set<T>, listener: T) => {
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => add(listeners, listener),
    getInput: () => input,
    setData(next) {
      input = next
      snapshot = read()
      tell()
    },
    setNow(ms) {
      const dtMs = ms - liveNow
      liveNow = ms
      if (dtMs > 0) clock.forEach((listener) => listener(dtMs))
    },
    getNow: () => (liveNow === 0 ? null : liveNow),
    onClock: (listener) => add(clock, listener),
    setReplay(next) {
      replay = next
      snapshot = read()
      tell()
    },
    setRate(next) {
      rate = next
      tell()
    },
    getRate: () => rate,
    requestFastForward() {
      jump = true
      tell()
    },
    takeFastForward() {
      const asked = jump
      jump = false
      return asked
    },
  }
}
