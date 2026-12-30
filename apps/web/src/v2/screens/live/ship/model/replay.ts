import type { ShipEvent } from './ship-events'
import type { ShipModel } from './ship-model'
import type { ShipGate } from './ship-roles'

// The replay of an ended session (ALY-267 AC-47, D-10, D-12): pure, on the session's own event list. A cursor is a number of
// leading events, as in `buildShipModel`, and its time is the time of those events. Nothing here reads a clock: the time steps
// come in from the shared Live clock, and they pace the list by events, as the board does, so a long silence of the session is
// not a long silence of its replay.

export const REPLAY_SPEEDS = [0.5, 1, 2, 4, 8] as const
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number]

/** Time step per event at 1x (the board's pace). */
export const REPLAY_EVENT_MS = 900

/** The most one time step counts for: the clock stops in a hidden tab, and a replay does not catch up on the time it was away. */
const MAX_STEP_MS = 2000

export interface ReplayPosition {
  upTo: number
  /** Time step not yet worth an event. */
  carry: number
}

export interface ReplayMoment {
  id: string
  label: string
  /** The cursor with this moment just applied. */
  upTo: number
}

const GATE_LABELS: Readonly<Record<ShipGate, string>> = { shield: 'Shield clear', watcher: 'Inspector approved' }

/** The moments a user can jump to, in the order of the list: the first dispatch, each gate, the PR, the end (LS-09: those two come last). */
export function replayMoments(events: readonly ShipEvent[]): ReplayMoment[] {
  const moments: ReplayMoment[] = []
  const gates = new Map<ShipGate, number>()
  let dispatched = false
  events.forEach((event, index) => {
    const add = (label: string) => moments.push({ id: event.id, label, upTo: index + 1 })
    if (event.kind === 'start' && !dispatched && event.role !== 'mothership') {
      dispatched = true
      add('First dispatch')
    } else if (event.kind === 'stop' && event.gate !== null) {
      const n = (gates.get(event.gate) ?? 0) + 1
      gates.set(event.gate, n)
      add(n > 1 ? `${GATE_LABELS[event.gate]} ${n}` : GATE_LABELS[event.gate])
    } else if (event.kind === 'pr') add(`PR #${event.pr}`)
    else if (event.kind === 'end') add('End')
  })
  return moments
}

/** What a command brought (ALY-270) reaches a cursor only once its time does: a replay shows no future. */
export function clipCommandEnds(applied: readonly ShipEvent[], clock: number): ShipEvent[] {
  return applied.map((event) => {
    if (event.kind !== 'phrase' || event.end === undefined || event.end <= clock) return event
    const { end: _end, ok: _ok, ...known } = event
    return known
  })
}

export const clampCursor = (upTo: number, total: number) => Math.min(total, Math.max(0, Math.floor(upTo) || 0))

/** The time of a cursor: its newest event, or the first one while nothing is applied. */
export function replayTime(events: readonly ShipEvent[], upTo: number): number {
  return (events[clampCursor(upTo, events.length) - 1] ?? events[0])?.t ?? 0
}

/** One time step of the clock. A step that is not a finite step forward moves nothing. */
export function stepReplay({ upTo, carry }: ReplayPosition, dtMs: number, speed: number, total: number): ReplayPosition {
  const dt = Number.isFinite(dtMs) && dtMs > 0 ? Math.min(dtMs, MAX_STEP_MS) : 0
  const paced = carry + dt * speed
  const steps = Math.floor(paced / REPLAY_EVENT_MS)
  const next = Math.min(total, upTo + steps)
  return { upTo: next, carry: next === total ? 0 : paced - steps * REPLAY_EVENT_MS }
}

/**
 * What a cursor may know of the actions the API only counts: `hiddenActions` and the entry's trail hold the end of the step. The
 * API keeps a step's newest phrases, so the counted ones came before them and wait for the first phrase served. A segment with no
 * phrase left has nothing to wait for: it replays as typing dots and its count (D-12). The list is `applied`, not yet at the head;
 * `model` is fresh from `buildShipModel`, so its calls are written in place.
 */
export function clipHiddenActions(model: ShipModel, applied: readonly ShipEvent[]): ShipEvent[] {
  const said = new Set<string>()
  for (const event of applied) if (event.kind === 'phrase' && event.stepKey !== null) said.add(event.stepKey)
  return applied.map((event) => {
    if (event.kind !== 'start' || event.hiddenActions === 0 || said.has(event.stepKey)) return event
    const served = (event.entry.trail?.count ?? 0) - event.hiddenActions
    if (served <= 0) return event
    const call = model.calls.get(event.agent)
    if (call !== undefined) {
      if (call.entry === event.entry && event.entry.trail != null) call.entry = { ...event.entry, trail: { ...event.entry.trail, count: served } }
    }
    return { ...event, hiddenActions: 0 }
  })
}
