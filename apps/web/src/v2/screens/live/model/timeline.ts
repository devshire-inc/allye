import {
  LIVE_TASK_STATUSES,
  type LiveEvent,
  type LiveEventsPage,
  type LiveRun,
  type LiveStep,
  type LiveStepPhase,
  type LiveSubagent,
  type LiveTaskStatus,
  type LiveTrail,
  type LiveTrailItem,
} from '@/types/live.types'
import { isEnded } from './derive'
import { crewRole, isKnownRole } from './crew-names'
import { crewLabel, outcomeView, stateLabel, toolDisplay } from './format'
import { GATE_RESULTS, GATE_WORDS, gateOf, type GateName } from './gates'
import { agentText } from './safe-text'
import { callReport, reportChips, taskStatusWord, type CallReport, type CallReportFields } from './summary'

export { taskStatusWord }

// Pure timeline model of the selected session (ALY-259 BR-03, BR-05, BR-09, D-41, D-50, D-54). Events of the
// events pages and of the SSE tail become rows; the snapshot's subagents enrich the crew steps. Every word comes
// from a fixed vocabulary except the three agent texts (D-01, D-44), which go through `agentText`.

export interface StepChip {
  label: string
  tone: 'ok' | 'warn' | 'error' | 'next'
}

export interface TimelineCrewEntry {
  kind: 'crew'
  /** The subagent id (one row per crew step); the step key with `steps[]` (one row per step segment). */
  id: string
  // ALY-264 D-05, D-06 (additive): `mergeTimeline` always sets these four; they are optional only so entries built
  // by hand (component tests) stay valid.
  /**
   * Key of the step segment: with `steps[]` the server step `id` (also the row id of a segment built from its events
   * or its subagent), else the parser's fallback key; an event without `subId` is `event:<id>#0`; without `steps[]`
   * it is `${id}#0`.
   */
  stepKey?: string
  /** Step segment, 0 first (a resumed agent's later round); 0 without `steps[]`. */
  segment?: number
  phase?: LiveStepPhase | null
  /**
   * Trail of the segment: the stored one (events page) extended by the pushed phrases (the snapshot row of the same id),
   * every phrase already cleaned by `agentText` (empty ones dropped); null without one (ALY-264 AC-10, D-02, D-17).
   */
  trail?: LiveTrail | null
  /** Start time; the stop time when the start is unknown (`startKnown` false). */
  at: string
  /**
   * False when neither the sub_start nor the snapshot's subagent is known (its start sits on an older page that is
   * not loaded): `at` and the order then come from the stop time, marked as such (ALY-264 AC-02).
   */
  startKnown: boolean
  /** End time; null while active (or for a lost step without one). */
  endedAt: string | null
  active: boolean
  /** Its end was never reported: the server gave it up. */
  lost?: boolean
  /** A known crew role (own-property checked), else null. */
  role: string | null
  roleLabel: string
  taskKey: string | null
  /** START agent text, or null (the template applies). */
  start: string | null
  /**
   * PROGRESS of an active step: the newest phrase of its trail (ALY-264 AC-10, D-12) and the tool of the latest
   * `live.tool` push; null when ended or when both are empty.
   */
  progress: { text: string | null; tool: string | null } | null
  /** RESULT agent text of an ended step, or null (the template applies). */
  result: string | null
  template: { start: string; result: string | null }
  /** Reported by the agent; empty while the step is active. */
  chips: StepChip[]
  /** The "→ correction round" chip (ALY-264 AC-24), else null. */
  next: StepChip | null
  // ALY-264.13 (additive): `mergeTimeline` always sets these two; optional so entries built by hand stay valid.
  /**
   * The raw result fields of the step (enum- and range-checked by `callReport`), the same on a running step; the
   * chips, short forms, rounds and alerts are read from them (`summary.ts`), never from a chip label.
   */
  report?: CallReport
  /**
   * The agent id shared by every segment of one agent (the step's `agentKey`, else the subagent's `agentKey`, else the
   * row id); null when unknown. Rounds match the previous segment by it (D-05).
   */
  agent?: string | null
}

export interface TimelineTaskEntry {
  kind: 'task'
  id: string
  at: string
  taskKey: string
  from: LiveTaskStatus
  to: LiveTaskStatus
  /** `KEY from → to`, fixed words. */
  text: string
}

export interface TimelineMarkEntry {
  kind: 'bind' | 'state' | 'gate'
  id: string
  /** Role label of a session row: "Commander" on the bind and state rows of a bridge session (LtDesk), else "Session". */
  roleLabel: 'Commander' | 'Session'
  at: string
  taskKey: string | null
  text: string
  chip: StepChip | null
  /**
   * State rows only (ALY-264.12, additive): the raw state of the row (`mergeTimeline` keeps no flips, so one of
   * these), null for an unknown state; unset on bind and gate rows and on entries built by hand.
   */
  state?: TimelineMarkState | null
}

/** The session states that are timeline rows (ALY-264 AC-03, AC-15). */
export type TimelineMarkState = 'waiting_input' | 'error' | 'ended'
const MARK_STATES: ReadonlySet<string> = new Set<TimelineMarkState>(['waiting_input', 'error', 'ended'])

export type TimelineEntry = TimelineCrewEntry | TimelineTaskEntry | TimelineMarkEntry

// ---------------------------------------------------------------------------
// Keys: only these shapes are keys; anything else is treated as no key.

export const LIVE_TASK_KEY = /^[A-Z][A-Z0-9]{1,9}-[0-9]+\.[0-9]+$/
export const LIVE_SPEC_KEY = /^[A-Z][A-Z0-9]{1,9}-[0-9]+$/

export function safeTaskKey(value: unknown): string | null {
  return typeof value === 'string' && LIVE_TASK_KEY.test(value) ? value : null
}

export function safeSpecKey(value: unknown): string | null {
  return typeof value === 'string' && LIVE_SPEC_KEY.test(value) ? value : null
}

// ---------------------------------------------------------------------------
// Chips (plan decision d, ALY-264 D-20, AC-24)

const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)

/**
 * Chips of a crew step: the D-20 table of `reportChips` (status chips gate, findings, checks, round and phase; the
 * outcome chip only when none of those exist; the blue "→ correction round" chip only for `pilot_correction`).
 * Every value is checked against its enum or range, so a malformed field is dropped and a raw server string is
 * never shown. Outside the tree there is no task node count, so no Strategist slice chip.
 */
export function stepChips(step: CallReportFields, role: string | null): { chips: StepChip[]; next: StepChip | null } {
  return reportChips(callReport(step), role)
}

// ---------------------------------------------------------------------------
// Rows

const ms = (iso: unknown): number => {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN
  return Number.isNaN(t) ? -Infinity : t
}
/** Server creation order first (ALY-257 D-06), the event time otherwise. */
const eventTime = (e: LiveEvent) => (e.createdAt != null ? ms(e.createdAt) : ms(e.at))
/** Creation order (the tie-break of equal times); -Infinity without a valid createdAt. */
const createdTime = (e: LiveEvent | undefined) => ms(e?.createdAt)

/** Sort keys of a row: its time, then creation order, then id (ALY-264 AC-02). */
interface Keyed {
  entry: TimelineEntry
  time: number
  created: number
}
const keyed = (entry: TimelineEntry, e: LiveEvent): Keyed => ({ entry, time: eventTime(e), created: createdTime(e) })

const taskStatus = (v: unknown): LiveTaskStatus | null =>
  typeof v === 'string' && (LIVE_TASK_STATUSES as readonly string[]).includes(v) ? (v as LiveTaskStatus) : null

const KNOWN_STATES = new Set(['started', 'working', 'waiting_input', 'idle', 'error', 'ended'])
/** State flips that are never timeline rows (ALY-264 AC-03, BR-01, D-11); needs input, error and ended stay. */
const FLIP_STATES = new Set(['started', 'working', 'idle'])
const STATE_CHIPS: Record<string, StepChip> = {
  waiting_input: { label: '? needs you', tone: 'warn' },
  error: { label: '✕ error', tone: 'error' },
}

function taskEntry(e: LiveEvent): TimelineTaskEntry | null {
  const taskKey = safeTaskKey(e.taskKey)
  const from = taskStatus(e.from)
  const to = taskStatus(e.to)
  if (taskKey === null || from === null || to === null) return null
  return { kind: 'task', id: e.id, at: e.at, taskKey, from, to, text: `${taskKey} ${taskStatusWord(from)} → ${taskStatusWord(to)}` }
}

type SessionRowLabel = TimelineMarkEntry['roleLabel']

function bindEntry(e: LiveEvent, roleLabel: SessionRowLabel): TimelineMarkEntry {
  const taskKey = safeTaskKey(e.taskKey)
  const key = taskKey ?? safeSpecKey(e.taskKey)
  return { kind: 'bind', id: e.id, roleLabel, at: e.at, taskKey, text: key ? `Session bound to ${key}` : 'Session bound', chip: null }
}

function stateEntry(e: LiveEvent, roleLabel: SessionRowLabel): TimelineMarkEntry {
  const known = typeof e.state === 'string' && KNOWN_STATES.has(e.state)
  const state = known ? (e.state as string) : null
  return {
    kind: 'state',
    id: e.id,
    roleLabel,
    at: e.at,
    taskKey: safeTaskKey(e.taskKey),
    text: `state ${state !== null ? stateLabel(state) : 'update'}`,
    chip: state !== null && own(STATE_CHIPS, state) ? STATE_CHIPS[state] : null,
    state: state !== null && MARK_STATES.has(state) ? (state as TimelineMarkState) : null,
  }
}

function gateEntry(e: LiveEvent): TimelineMarkEntry {
  const names: GateName[] = []
  if (typeof e.gate === 'string') {
    for (const token of e.gate.split(',')) {
      const name = gateOf(token)
      if (name !== null && !names.includes(name)) names.push(name)
    }
  }
  const phrases = names.map((name) => `${GATE_WORDS[name]} ${GATE_RESULTS[name]}`)
  // `ci` stays text only: it is pending, never a passed check.
  const chipName = names.find((name) => name !== 'ci')
  return {
    kind: 'gate',
    id: e.id,
    roleLabel: 'Session',
    at: e.at,
    taskKey: safeTaskKey(e.taskKey),
    text: `gate ${phrases.length > 0 ? phrases.join(', ') : 'update'}`,
    chip: chipName ? { label: `★ ${GATE_WORDS[chipName]} ${GATE_RESULTS[chipName]}`, tone: 'ok' } : null,
  }
}

interface Step {
  id: string
  start?: LiveEvent
  stop?: LiveEvent
  /** Step-segment fields (`steps[]` mode); the legacy join leaves them unset. */
  stepKey?: string
  segment?: number
  /** The stored step segment from the events page. */
  server?: LiveStep
  /** The agent id of the step (D-05), when known. */
  agent?: string | null
}

/** The trail of a row: every phrase through `agentText` (D-44), empty ones dropped; verbs and count as parsed. */
function rowTrail(trail: LiveTrail | null | undefined): LiveTrail | null {
  if (trail === null || trail === undefined) return null
  const items = trail.items.flatMap((item) => {
    const text = agentText(item.text)
    return text === null ? [] : [{ ...item, text }]
  })
  return { items, verbs: trail.verbs, count: trail.count }
}

/** Most phrases a trail keeps, newest kept (ALY-262 AC-03; the service's LIVE_TRAIL_MAX_ITEMS, kept pure here). */
const TRAIL_MAX_ITEMS = 50

const pad2 = (n: number) => String(n).padStart(2, '0')

/** The elapsed time of a command, in whole seconds at any length, so it visibly ticks (ALY-270 AC-08). */
export function commandDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = pad2(total % 60)
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${pad2(minutes % 60)}m ${seconds}s`
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${total}s`
}

/** One phrase of two sources: a held phrase with a time and text only takes `tu`, `end` and `ok` from its copy (ALY-270 D-01). */
const withCommand = (held: LiveTrailItem, copy: LiveTrailItem): LiveTrailItem => ({
  ...held,
  ...(held.tu === undefined && copy.tu !== undefined ? { tu: copy.tu } : {}),
  ...(held.end === undefined && copy.end !== undefined ? { end: copy.end } : {}),
  ...(held.ok === undefined && copy.ok !== undefined ? { ok: copy.ok } : {}),
})

/**
 * The trail of a row (ALY-264 AC-10, D-02): the stored trail extended by the pushed phrases of the same source. The
 * pushed phrases newer than (or as old as) the newest stored one and not already stored are appended, the newest 50
 * kept; the count is the larger of the stored count plus the appended phrases and the pushed count, and the verbs come
 * with the larger count (pushes carry none, so the server ones). One `tu` is one command (ALY-270 D-01): a pushed copy adds
 * its fields to the held phrase at any age, and phrases of two `tu` are never duplicates, whatever their time and text.
 * Pure, raw texts (cleaned by `rowTrail`).
 */
function joinTrail(stored: LiveTrail | null | undefined, pushed: LiveTrail | null | undefined): LiveTrail | null {
  if (stored == null) return pushed ?? null
  if (pushed == null) return stored
  const newest = stored.items.length > 0 ? ms(stored.items[stored.items.length - 1].at) : -Infinity
  const items = stored.items.slice()
  let extra = 0
  for (const p of pushed.items) {
    const sameCommand = p.tu === undefined ? -1 : items.findIndex((i) => i.tu === p.tu)
    const copy = sameCommand >= 0 ? sameCommand : stored.items.findIndex((i) => i.at === p.at && i.text === p.text && (i.tu === undefined || p.tu === undefined))
    if (copy >= 0) items[copy] = withCommand(items[copy], p)
    else if (ms(p.at) >= newest) {
      items.push(p)
      extra += 1
    }
  }
  const storedCount = stored.count ?? stored.items.length
  const pushedCount = pushed.count ?? pushed.items.length
  const count = Math.max(storedCount + extra, pushedCount)
  return {
    items: items.slice(-TRAIL_MAX_ITEMS),
    verbs: pushedCount > storedCount && pushed.verbs.length > 0 ? pushed.verbs : stored.verbs,
    count,
  }
}

/** The newest phrase of a cleaned trail, else null. */
const newestPhrase = (trail: LiveTrail | null): string | null => (trail !== null && trail.items.length > 0 ? trail.items[trail.items.length - 1].text : null)

/** A trail with something to show: a phrase or a positive count (D-17: none, no trail and no count). */
const hasTrail = (trail: LiveTrail | null | undefined): trail is LiveTrail =>
  trail != null && (trail.items.length > 0 || (trail.count ?? 0) > 0)

/** First non-nullish value, in order. */
function pick<T>(...values: (T | null | undefined)[]): T | null {
  for (const v of values) if (v !== null && v !== undefined) return v
  return null
}

/**
 * One crew step. A step with only its `sub_start` loaded and no subagent in the snapshot stays active only while
 * the run is not ended (ALY-259.5): pages are newest first, so its stop has not arrived (or was lost), and once
 * the run ends it shows the neutral returned template with no end time.
 */
function crewEntry(step: Step, sub: LiveSubagent | undefined, runEnded: boolean, runRole: string | null): Keyed {
  const { start, stop, server } = step
  // Ended beats running: a stop event, an ended stored segment, a non-running subagent or an ended run all end
  // the step (AC-23).
  const ended =
    stop !== undefined ||
    (server !== undefined && (server.state !== 'running' || server.endedAt !== null)) ||
    (sub !== undefined && sub.state !== 'running') ||
    runEnded
  const type = pick<string>(stop?.subType, start?.subType, server?.type, sub?.type)
  const dispatched = pick(start?.desc, server?.desc, sub?.desc)
  const rawRole = crewRole(pick<string>(stop?.role, start?.role, server?.role, sub?.role), { type, desc: dispatched }, runRole)
  const role = isKnownRole(rawRole) ? rawRole : null
  const label = crewLabel(rawRole, type)
  const taskKey = pick(safeTaskKey(stop?.taskKey), safeTaskKey(start?.taskKey), safeTaskKey(server?.taskKey), safeTaskKey(sub?.taskKey))
  // The outcome pair comes from the first source that reports one (stop, then step, then subagent), so the code
  // that decides (`outcomeCode ?? outcome`) is the one the result template has always used.
  const said = [stop, server, sub].find((x) => x !== undefined && (x.outcomeCode != null || x.outcome != null))
  const report = callReport({
    outcome: said?.outcome,
    outcomeCode: said?.outcomeCode,
    gate: pick<string>(stop?.gate, server?.gate, sub?.gate),
    findings: pick(stop?.findings, server?.findings, sub?.findings),
    checks: pick(stop?.checks, server?.checks, sub?.checks),
    attempt: pick(stop?.attempt, server?.attempt, sub?.attempt),
    next: pick(stop?.next, server?.next, sub?.next),
    phase: pick<LiveStepPhase>(server?.phase, sub?.phase),
  })
  const outcome = report.outcomeCode ?? report.outcome

  const lost = ended && stop === undefined && pick<string>(server?.state, sub?.state) === 'lost'
  let resultTemplate: string | null = null
  if (ended) {
    const view = outcomeView(outcome)
    if (lost) resultTemplate = `${label} lost`
    else resultTemplate = view.word === 'returned' ? `${label} returned` : `${label} returned · ${view.word}`
  }

  const trail = rowTrail(joinTrail(server?.trail, sub?.trail))
  let progress: TimelineCrewEntry['progress'] = null
  if (!ended) {
    // PROGRESS is the newest phrase of the trail (ALY-264 D-12); the tool is the latest push's.
    const text = newestPhrase(trail)
    const tool = toolDisplay(sub?.tool)
    progress = text === null && tool === null ? null : { text, tool }
  }

  const { chips, next } = ended ? reportChips(report, role) : { chips: [], next: null }

  // Order by start (ALY-264 AC-02, D-14): the sub_start `at`, else the subagent's startedAt, else the start's
  // createdAt, else the stop time marked as such; never a later receive time of the start.
  const startTimes = [start?.at, server?.startedAt, sub?.startedAt, start?.createdAt]
  const startAt = startTimes.find((t) => ms(t) !== -Infinity)
  const stopAt = ms(stop?.at) !== -Infinity ? stop?.at : stop?.createdAt
  const startKnown = startAt != null
  const time = ms(startKnown ? startAt : stopAt)
  const at = start?.at ?? server?.startedAt ?? sub?.startedAt ?? (stop as LiveEvent).at
  return {
    time,
    created: start ? createdTime(start) : createdTime(stop),
    entry: {
      kind: 'crew',
      id: step.id,
      stepKey: step.stepKey ?? `${step.id}#0`,
      segment: step.segment ?? 0,
      phase: pick<LiveStepPhase>(server?.phase, sub?.phase),
      trail,
      at,
      startKnown,
      ...(lost ? { lost } : {}),
      endedAt: ended ? pick(stop?.at, server?.endedAt, sub?.endedAt) : null,
      active: !ended,
      role,
      roleLabel: label,
      taskKey,
      start: agentText(dispatched),
      progress,
      result: ended ? agentText(pick(stop?.summary, server?.summary, sub?.summary)) : null,
      template: { start: `${label} launched`, result: resultTemplate },
      chips,
      next,
      report,
      agent: step.agent ?? (typeof sub?.agentKey === 'string' && sub.agentKey !== '' ? sub.agentKey : null),
    },
  }
}

/** Descending compare that treats two -Infinity keys as equal (no NaN from -Infinity - -Infinity). */
const desc = (a: number, b: number) => (a === b ? 0 : b > a ? 1 : -1)

export interface MergeTimelineInput {
  /** Pages of the events query, each newest first. */
  pages: readonly LiveEventsPage[]
  /** `live.event` rows received since the pages were fetched (any order). */
  tail: readonly LiveEvent[]
  /** The selected run from the snapshot (subagents enrich the crew steps), or null. */
  run: LiveRun | null
}

/** A usable subId, else null (the event is then a step of its own, `event:<id>`). */
const subIdOf = (e: LiveEvent): string | null => (typeof e.subId === 'string' && e.subId !== '' ? e.subId : null)

/** Joins sub_start/sub_stop by `subId` into one step each (no `steps[]`, the pre-ALY-262 behaviour, unchanged). */
function eventSteps(subEvents: readonly LiveEvent[], subs: ReadonlyMap<string, LiveSubagent>): Step[] {
  const steps = new Map<string, Step>()
  for (const e of subEvents) {
    const id = subIdOf(e) ?? `event:${e.id}`
    const step = steps.get(id) ?? { id, agent: subIdOf(e) }
    const slot = e.kind === 'sub_start' ? 'start' : 'stop'
    const held = step[slot]
    if (held === undefined || eventTime(e) < eventTime(held)) step[slot] = e
    steps.set(id, step)
  }
  for (const s of subs.values()) {
    if (s.state === 'running' && !steps.has(s.id)) steps.set(s.id, { id: s.id, agent: s.agentKey ?? s.id })
  }
  return [...steps.values()]
}

/** Ascending compare that treats two -Infinity keys as equal. */
const asc = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1)
/** Time of an event for the join order: its `at`, else its `createdAt`. */
const eventAt = (e: LiveEvent) => (ms(e.at) !== -Infinity ? ms(e.at) : ms(e.createdAt))

/** One step segment while joining (ALY-264 D-05). */
interface Segment extends Step {
  stepKey: string
  segment: number
  sub?: LiveSubagent
}

/** The agent id of a stored segment: `agentKey` (ALY-262.7), else a legacy `subId`; it groups, it never joins. */
const agentOf = (s: LiveStep): string | null => s.agentKey ?? s.subId ?? null

/**
 * Crew segments with `steps[]` (final ALY-262 contract, ALY-264 D-05, D-17), pure and independent of arrival order:
 * - the stored segments are authoritative (one row each); a key read on several pages keeps its first read in page
 *   order: the head page (`pages[0]`, refreshed on resync) wins, so a trail purged on the server does not survive
 *   from an older page; the key is the step `id` (else the parser's fallback key, `~n` on a repeat inside one page);
 * - the ONLY join is the segment row id: a sub_start/sub_stop whose `subId`, or a snapshot subagent whose `id`, equals a
 *   step `id` belongs to that row (`live.tool` pushes reach it through the subagent of that id). Times and roles are
 *   never compared, so a step without an `id` keeps its fallback key and nothing joins it;
 * - an event or a running subagent of an unknown row id builds that row (a segment opened after the page was read),
 *   keyed by the row id; the snapshot subagent of that id gives its segment number and agent (`agentKey`), else it is
 *   segment 0 of an agent named by the row id; an ended subagent of an unknown row adds nothing;
 * - `agentKey` only groups the segments of one agent (the entry's `agent`, read by the rounds of the tree).
 */
function segmentSteps(
  pageSteps: readonly (readonly LiveStep[])[],
  subEvents: readonly LiveEvent[],
  subs: ReadonlyMap<string, LiveSubagent>,
): Segment[] {
  const merged = new Map<string, LiveStep>()
  for (const steps of pageSteps) for (const s of steps) if (!merged.has(s.key)) merged.set(s.key, s)
  const all: Segment[] = []
  const rows = new Map<string, Segment>()
  const own: Segment[] = []
  for (const server of merged.values()) {
    const seg: Segment = { id: server.key, stepKey: server.key, segment: server.segment, server, agent: agentOf(server) }
    all.push(seg)
    if (server.id !== null && !rows.has(server.id)) rows.set(server.id, seg)
  }
  /** The row of a segment row id, built when no stored step carries it. */
  const row = (id: string): Segment => {
    const held = rows.get(id)
    if (held !== undefined) return held
    const seg: Segment = { id, stepKey: id, segment: 0, agent: id }
    rows.set(id, seg)
    all.push(seg)
    return seg
  }

  // A fixed order, so the earliest-event rule below breaks ties the same way for any arrival order.
  const events = [...subEvents].sort((a, b) => asc(eventAt(a), eventAt(b)) || asc(createdTime(a), createdTime(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const e of events) {
    const slot = e.kind === 'sub_start' ? 'start' : 'stop'
    const subId = subIdOf(e)
    if (subId === null) {
      const key = `event:${e.id}`
      own.push(slot === 'start' ? { id: key, stepKey: `${key}#0`, segment: 0, start: e } : { id: key, stepKey: `${key}#0`, segment: 0, stop: e })
      continue
    }
    const target = row(subId)
    const held = target[slot]
    if (held === undefined || eventTime(e) < eventTime(held)) target[slot] = e
  }

  for (const sub of subs.values()) {
    const target = rows.get(sub.id) ?? (sub.state === 'running' ? row(sub.id) : undefined)
    if (target === undefined) continue
    target.sub = sub
    const agentKey = typeof sub.agentKey === 'string' && sub.agentKey !== '' ? sub.agentKey : null
    if (target.server !== undefined) {
      target.agent ??= agentKey
      continue
    }
    if (sub.segment !== undefined) target.segment = sub.segment
    if (agentKey !== null) target.agent = agentKey
  }
  return [...all, ...own]
}

/**
 * The one merge of pages and SSE rows (D-54), pure and idempotent: de-duplicated by event id (pages first), only
 * events of `run`, unknown kinds skipped, ended beats running, PROGRESS only on active steps, and a running subagent
 * without an event yet still shows as its step; working, idle and started state flips make no row (ALY-264 AC-03).
 * Crew rows: when a page carries `steps[]` (ALY-262 AC-15) one row per stored step segment, joined by row id only
 * (`segmentSteps`);
 * without it (an older API, ALY-264 D-09, D-17) `sub_start` and `sub_stop` are joined by `subId` into one crew step
 * (the first stop wins, D-11), exactly as before. Newest first (KeyPeek and the rise baseline rely on it): a crew
 * step by its start (see `crewEntry`, ALY-264 AC-02), any other row by `createdAt ?? at`; ties by creation order
 * (`createdAt`), then id.
 */
export function mergeTimeline({ pages, tail, run }: MergeTimelineInput): TimelineEntry[] {
  const seen = new Set<string>()
  const rows: Keyed[] = []
  const sessionLabel: SessionRowLabel = run?.role === 'bridge' ? 'Commander' : 'Session'
  const subEvents: LiveEvent[] = []

  const add = (e: LiveEvent) => {
    if (typeof e?.id !== 'string' || seen.has(e.id)) return
    if (run !== null && e.runId !== run.id) return
    seen.add(e.id)
    switch (e.kind) {
      case 'sub_start':
      case 'sub_stop':
        subEvents.push(e)
        return
      case 'task': {
        const entry = taskEntry(e)
        if (entry) rows.push(keyed(entry, e))
        return
      }
      case 'bind':
        rows.push(keyed(bindEntry(e, sessionLabel), e))
        return
      case 'state':
        // Working, idle and started flips are not rows (ALY-264 AC-03, D-11).
        if (typeof e.state === 'string' && FLIP_STATES.has(e.state)) return
        rows.push(keyed(stateEntry(e, sessionLabel), e))
        return
      case 'gate':
        rows.push(keyed(gateEntry(e), e))
        return
      default:
        return
    }
  }
  for (const p of pages) for (const e of p.events) add(e)
  for (const e of tail) add(e)

  const subs = new Map((run?.subagents ?? []).map((s) => [s.id, s]))
  const runEnded = run !== null && isEnded(run)
  const runRole = run?.role ?? null
  const stepPages = pages.filter((p) => Array.isArray(p.steps))
  if (stepPages.length > 0) {
    for (const seg of segmentSteps(stepPages.map((p) => p.steps ?? []), subEvents, subs)) rows.push(crewEntry(seg, seg.sub, runEnded, runRole))
  } else {
    for (const step of eventSteps(subEvents, subs)) rows.push(crewEntry(step, subs.get(step.id), runEnded, runRole))
  }

  return rows
    .sort((a, b) => desc(a.time, b.time) || desc(a.created, b.created) || (a.entry.id < b.entry.id ? 1 : a.entry.id > b.entry.id ? -1 : 0))
    .map((r) => r.entry)
}

// ---------------------------------------------------------------------------
// View

export interface TimelineView {
  rows: TimelineEntry[]
  /** Task keys of the crew steps and task moves, for the task filter (natural order). */
  taskKeys: string[]
}

/**
 * Display view of merged entries (newest first in, story order out: oldest at the top, ALY-264 AC-02; there is no
 * order toggle and, since the tree, no collapse: D-16): every row (the task filter hides nothing since ALY-264.16,
 * AC-32: it scrolls to its node) and the task keys.
 */
export function timelineView(entries: readonly TimelineEntry[]): TimelineView {
  const keys = new Set<string>()
  for (const e of entries) if ((e.kind === 'crew' || e.kind === 'task') && e.taskKey !== null) keys.add(e.taskKey)
  const taskKeys = [...keys].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  return { rows: entries.slice().reverse(), taskKeys }
}

// ---------------------------------------------------------------------------
// Run-level trail (ALY-264 AC-23)

export interface RunTrailInput {
  /** Pages of the events query, newest first: the head page carrying `runTrail` is the stored run trail. */
  pages: readonly LiveEventsPage[]
  run: LiveRun
  /** `mergeTimeline` of the run. */
  entries: readonly TimelineEntry[]
}

/** Fixed START words of the session row (LtTreeDesk: the plain session's root call). */
const SESSION_TRAIL_START = 'Main session · no crew'

/**
 * The captain's list (ALY-284 D-22): the stored run trail of the head page (`runTrail`) joined with the snapshot run
 * trail (its pushed phrases), same rules as a call, every phrase cleaned.
 */
export function captainTrail({ pages, run }: Pick<RunTrailInput, 'pages' | 'run'>): LiveTrail | null {
  const stored = pages.find((p) => p.runTrail !== undefined)?.runTrail
  return rowTrail(joinTrail(stored, run.trail))
}

/**
 * The session row under the root of a run without crew calls (ALY-264 AC-23; LtTreeDesk draws it as the plain
 * session's root call "Session · Main session · no crew"): the stored run trail of the head page (`runTrail`) joined
 * with the snapshot run trail (its pushed phrases), same rules as a call. Null when the run has a crew call (an entry
 * or a subagent) or no trail to show (D-17). Every word but the phrases is fixed vocabulary; it reports no result.
 */
export function runTrailEntry({ pages, run, entries }: RunTrailInput): TimelineCrewEntry | null {
  if (run.subagents.length > 0 || entries.some((e) => e.kind === 'crew')) return null
  const trail = captainTrail({ pages, run })
  if (!hasTrail(trail)) return null
  const active = !isEnded(run)
  const text = active ? newestPhrase(trail) : null
  const tool = active ? toolDisplay(run.tool) : null
  return {
    kind: 'crew',
    id: 'session',
    stepKey: 'session',
    segment: 0,
    phase: null,
    trail,
    at: run.startedAt,
    startKnown: true,
    endedAt: active ? null : run.endedAt,
    active,
    role: 'mothership',
    roleLabel: 'Session',
    taskKey: null,
    start: null,
    progress: text === null && tool === null ? null : { text, tool },
    result: null,
    template: { start: SESSION_TRAIL_START, result: null },
    chips: [],
    next: null,
    agent: null,
  }
}

/** Crew out right now: running subagents of a live run (board "crew out N"). */
export function crewOut(run: LiveRun): number {
  return isEnded(run) ? 0 : run.subagents.filter((s) => s.state === 'running').length
}

// The session chip the card, the strip card and the now marker show is `sessionChip` in derive.ts (ALY-264 AC-27).
