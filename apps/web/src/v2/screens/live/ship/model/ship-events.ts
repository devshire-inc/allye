import type { LiveNextStep, LiveRun, LiveSpec, LiveTaskStatus, LiveTrailItem } from '@/types/live.types'
import type { ClarityTrail } from '../../model/clarity'
import { isEnded } from '../../model/derive'
import { agentText } from '../../model/safe-text'
import { callShort, isUnsuccessful } from '../../model/summary'
import type { TimelineCrewEntry, TimelineEntry } from '../../model/timeline'
import { shipRoleOf, stepGateOf, type ShipGate, type ShipRoleId } from './ship-roles'

// The ordered events of one session (ALY-267 BR-01, D-05, D-10): a pure function of the merged timeline entries and
// the run, like the tree. It reads no clock. The same data gives the same list for any arrival order: one entry per
// step or row id, one sort key, and every time clamped so a call runs forward on a finite clock.

export interface ShipInput {
  run: LiveRun
  /** `mergeTimeline` of the run. */
  entries: readonly TimelineEntry[]
  /** The visible specs; a spec of the run missing here has no tasks. */
  specs: readonly LiveSpec[]
  /** The clarity layer (ALY-284 D-21): on in the product; absent is off, as the pinned v156 replays are. */
  clarity?: boolean
  /** With `clarity`, the only source of the session's phrases: the captain's joined trail after `gateTrail`. */
  sessionTrail?: ClarityTrail | null
}

interface ShipEventBase {
  /** Stable across rebuilds: the sim drains a queue keyed by it. */
  id: string
  /** Event time in ms, finite and never decreasing along the list. */
  t: number
}

export interface ShipStartEvent extends ShipEventBase {
  kind: 'start'
  agent: string
  stepKey: string
  /** Order of this start among every start of the session (the board's call index). */
  i: number
  role: ShipRoleId
  taskKey: string | null
  segment: number
  /** Actions of the segment the API counts but no longer serves as phrases. */
  hiddenActions: number
  entry: TimelineCrewEntry
}

export interface ShipPhraseEvent extends ShipEventBase {
  kind: 'phrase'
  /** Null for a phrase of the session itself. */
  agent: string | null
  stepKey: string | null
  /** Already through `agentText`. */
  text: string
  /** ALY-270: a session phrase's command, its end in ms and its result; absent when the phrase has none. */
  tu?: string
  end?: number
  ok?: boolean | null
}

export interface ShipStopEvent extends ShipEventBase {
  kind: 'stop'
  agent: string
  stepKey: string
  gate: ShipGate | null
  /** The step failed or was blocked: no gate, and no end of a phase (ALY-325 AC-14). */
  unsuccessful?: boolean
  next: LiveNextStep | null
  /** Fixed vocabulary (`callShort`). */
  short: string
}

export interface ShipTaskEvent extends ShipEventBase {
  kind: 'task'
  taskKey: string
  from: LiveTaskStatus
  to: LiveTaskStatus
}

export interface ShipAskEvent extends ShipEventBase {
  kind: 'ask'
}

export interface ShipPrEvent extends ShipEventBase {
  kind: 'pr'
  pr: number
}

export interface ShipEndEvent extends ShipEventBase {
  kind: 'end'
}

export type ShipEvent = ShipStartEvent | ShipPhraseEvent | ShipStopEvent | ShipTaskEvent | ShipAskEvent | ShipPrEvent | ShipEndEvent

/** Order of the kinds at one time. */
const KIND_RANK: Readonly<Record<ShipEvent['kind'], number>> = { start: 0, phrase: 1, stop: 2, task: 3, ask: 4, pr: 5, end: 6 }

/** Sort key of an event: time, segment, kind, step, trail position, id. Rows outside a step sort after the steps. */
interface Placed {
  event: ShipEvent
  segment: number
  step: string
  seq: number
}

const NO_SEGMENT = Infinity

const compare = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0)
/** By code unit: `localeCompare` depends on the locale. */
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const byKey = (a: Placed, b: Placed) =>
  compare(a.event.t, b.event.t) ||
  compare(a.segment, b.segment) ||
  compare(KIND_RANK[a.event.kind], KIND_RANK[b.event.kind]) ||
  compareText(a.step, b.step) ||
  compare(a.seq, b.seq) ||
  compareText(a.event.id, b.event.id)

const parse = (iso: unknown) => (typeof iso === 'string' ? Date.parse(iso) : NaN)
const or = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback)

const PR_MAX = 9999999
const validPr = (pr: unknown): pr is number => typeof pr === 'number' && Number.isInteger(pr) && pr >= 1 && pr <= PR_MAX

const stepKeyOf = (entry: TimelineCrewEntry) => entry.stepKey ?? entry.id

/** One entry per step or row id, so a duplicate delivery changes nothing. */
function uniqueEntries(entries: readonly TimelineEntry[]): TimelineEntry[] {
  const seen = new Map<string, TimelineEntry>()
  for (const entry of entries) {
    const key = `${entry.kind}:${entry.kind === 'crew' ? stepKeyOf(entry) : entry.id}`
    if (!seen.has(key)) seen.set(key, entry)
  }
  return [...seen.values()]
}

/** The time a bad time falls back to: the run start, else the earliest time known, else 0. */
function baseTime(run: LiveRun, entries: readonly TimelineEntry[]): number {
  const start = parse(run.startedAt)
  if (Number.isFinite(start)) return start
  const times = entries.flatMap((e) => (e.kind === 'crew' ? [e.at, e.endedAt, ...(e.trail?.items ?? []).map((i) => i.at)] : [e.at]))
  const finite = times.map(parse).filter(Number.isFinite)
  return finite.length > 0 ? Math.min(...finite) : 0
}

/** The phrases of a trail with ids that hold across rebuilds; a phrase the agent really repeated stays. */
function phraseIds(prefix: string, items: readonly LiveTrailItem[]) {
  const seen = new Map<string, number>()
  return items.flatMap((item) => {
    const text = agentText(item.text)
    if (text === null) return []
    const key = `${item.at}:${text}`
    const n = seen.get(key) ?? 0
    seen.set(key, n + 1)
    return [{ id: `${prefix}:${key}:${n}`, at: item.at, text, item }]
  })
}

const SESSION_PREFIX = 'phrase:session'

/** With clarity on the gated trail is the only source (D-21): the run trail stays for the pinned replays. */
const sessionItems = ({ run, clarity, sessionTrail }: ShipInput) => (clarity === true ? sessionTrail?.items : run.trail?.items) ?? []

/** The exact state of a phrase (ALY-270): a field it does not have stays absent, and an unreadable end is none. */
function commandFields({ tu, end, ok }: LiveTrailItem): Pick<ShipPhraseEvent, 'tu' | 'end' | 'ok'> {
  const endMs = parse(end)
  return { ...(tu === undefined ? {} : { tu }), ...(Number.isFinite(endMs) ? { end: endMs } : {}), ...(ok === undefined ? {} : { ok }) }
}

/** The session's own phrases: they belong to no step, and a phrase the clock cannot place holds on the one before. */
function sessionPhrases(input: ShipInput, base: number): Placed[] {
  let last = base
  return phraseIds(SESSION_PREFIX, sessionItems(input)).map(({ id, at, text, item }, seq) => {
    last = or(parse(at), last)
    return { event: { kind: 'phrase', id, t: last, agent: null, stepKey: null, text, ...commandFields(item) }, segment: NO_SEGMENT, step: '', seq }
  })
}

/** The session's items the `applied` events hold, as the trail has them: the list is the one cut of the past. */
export function appliedSessionItems(input: ShipInput, applied: readonly ShipEvent[]): LiveTrailItem[] {
  const ids = new Set(applied.flatMap((e) => (e.kind === 'phrase' && e.agent === null ? [e.id] : [])))
  return phraseIds(SESSION_PREFIX, sessionItems(input)).flatMap(({ id, item }) => (ids.has(id) ? [item] : []))
}

/** One step segment; `floor` is where the agent's previous segment left off. Returns the time this one left off. */
function placeSegment(entry: TimelineCrewEntry, agent: string, role: ShipRoleId, floor: number, base: number, runEnd: number, out: Placed[]): number {
  const stepKey = stepKeyOf(entry)
  const segment = entry.segment ?? 0
  const place = (event: ShipEvent, seq: number) => out.push({ event, segment, step: stepKey, seq })

  let last = Math.max(floor, or(parse(entry.at), base))
  const phrases = phraseIds(`phrase:${stepKey}`, entry.trail?.items ?? [])
  const hiddenActions = Math.max(0, (entry.trail?.count ?? 0) - phrases.length)
  place({ kind: 'start', id: `start:${stepKey}`, t: last, agent, stepKey, i: 0, role, taskKey: entry.taskKey, segment, hiddenActions, entry }, 0)
  phrases.forEach(({ id, at, text }, seq) => {
    last = Math.max(last, or(parse(at), last))
    place({ kind: 'phrase', id, t: last, agent, stepKey, text }, seq)
  })
  if (entry.active) return last
  last = Math.max(last, or(parse(entry.endedAt), or(runEnd, last)))
  place(
    {
      kind: 'stop',
      id: `stop:${stepKey}`,
      t: last,
      agent,
      stepKey,
      gate: isUnsuccessful(entry) ? null : stepGateOf(entry.report?.gate, role),
      ...(isUnsuccessful(entry) ? { unsuccessful: true } : {}),
      next: entry.report?.next ?? null,
      short: callShort(entry),
    },
    0,
  )
  return last
}

/** Numbers the starts in list order: the sort decides it, so it holds for any arrival order. */
function numberStarts(events: ShipEvent[]): ShipEvent[] {
  let i = 0
  return events.map((event) => (event.kind === 'start' ? { ...event, i: i++ } : event))
}

/**
 * The session as events, oldest first. Steps give start, phrases and stop; task rows give task; a needs-input row
 * gives ask. The PR and the end carry no time of their own, so the PR closes the list and the end comes last.
 */
export function eventsFrom(input: ShipInput): ShipEvent[] {
  const { run, entries } = input
  const unique = uniqueEntries(entries)
  const base = baseTime(run, unique)
  const runEnd = parse(run.endedAt)
  const subagents = new Map(run.subagents.map((s) => [s.id, s]))
  const out: Placed[] = sessionPhrases(input, base)

  const agents = new Map<string, TimelineCrewEntry[]>()
  let endRow = -Infinity
  for (const entry of unique) {
    if (entry.kind === 'crew') {
      const agent = entry.agent ?? stepKeyOf(entry)
      agents.set(agent, [...(agents.get(agent) ?? []), entry])
    } else if (entry.kind === 'task') {
      const { id, taskKey, from, to } = entry
      out.push({ event: { kind: 'task', id: `task:${id}`, t: or(parse(entry.at), base), taskKey, from, to }, segment: NO_SEGMENT, step: '', seq: 0 })
    } else if (entry.kind === 'state' && entry.state === 'waiting_input') {
      out.push({ event: { kind: 'ask', id: `ask:${entry.id}`, t: or(parse(entry.at), base) }, segment: NO_SEGMENT, step: '', seq: 0 })
    } else if (entry.kind === 'state' && entry.state === 'ended') {
      endRow = Math.max(endRow, or(parse(entry.at), -Infinity))
    }
  }

  for (const [agent, segments] of agents) {
    let floor = -Infinity
    segments.sort((a, b) => compare(a.segment ?? 0, b.segment ?? 0) || compareText(stepKeyOf(a), stepKeyOf(b)))
    for (const entry of segments) {
      const sub = subagents.get(entry.id)
      floor = placeSegment(entry, agent, shipRoleOf(entry.role ?? sub?.role, sub?.type ?? entry.roleLabel), floor, base, runEnd, out)
    }
  }

  const latest = () => out.reduce((t, p) => Math.max(t, p.event.t), -Infinity)
  const tail = (event: ShipEvent) => out.push({ event, segment: NO_SEGMENT, step: '', seq: 0 })
  if (validPr(run.pr)) tail({ kind: 'pr', id: 'pr', t: or(latest(), base), pr: run.pr })
  if (isEnded(run)) tail({ kind: 'end', id: 'end', t: Math.max(or(latest(), base), or(runEnd, endRow)) })

  return numberStarts(out.sort(byKey).map((p) => p.event))
}
