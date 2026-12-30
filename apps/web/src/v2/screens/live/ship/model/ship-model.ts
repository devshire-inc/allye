import type { LiveRun, LiveSpecTask, LiveTaskStatus } from '@/types/live.types'
import { CLARITY_HEAD, type Clarity } from '../../model/clarity'
import { sessionSpecKeys, workingOnKey } from '../../model/derive'
import { safeTaskKey, type TimelineCrewEntry } from '../../model/timeline'
import { hasCrewOnTask } from '../../model/tree'
import { shipClarity } from './clarity-ship'
import { clampCursor } from './replay'
import { eventsFrom, type ShipEvent, type ShipInput, type ShipStartEvent, type ShipStopEvent } from './ship-events'
import { runShipGates, type ShipGate, type ShipRoleId } from './ship-roles'

// The state of a session at one point of its events (ALY-267 BR-01, D-05, D-10, D-11). Pure: no clock, no server
// data but the input, and rebuilt from the list on every change. The head of the list is the live state: there the
// server's own fields decide (`attention`, `gates`, the spec's task status). Before the head, in replay, only the
// events do, so nothing from the end of the session leaks into its past.

/** One crew member: an agent id, whatever its segments (D-11). */
export interface ShipCall {
  agent: string
  /** Order of its latest start among every start of the session. */
  i: number
  role: ShipRoleId
  taskKey: string | null
  /** Its latest segment. */
  segment: number
  running: boolean
  /** Start of its latest segment, event time. */
  startedAt: number
  /** Null while it runs. */
  endedAt: number | null
  /** Newest phrase of its latest segment; null shows typing dots. */
  phrase: string | null
  /** The merged row of its latest segment, for the detail panel. */
  entry: TimelineCrewEntry
}

export interface ShipModel {
  /** By agent id, in first-start order. */
  calls: ReadonlyMap<string, ShipCall>
  /** Agent ids out right now, in start order. */
  running: string[]
  /** Agent ids with no open segment. */
  ended: string[]
  gates: Record<ShipGate, boolean>
  pr: number | null
  sessionEnded: boolean
  /** The session is asking at this point: the scene's hand and alert. Only at the head does it wait for an answer. */
  needsYou: boolean
  /** This is the live state, the last event applied. A replay cursor behind it shows the past. */
  atHead: boolean
  /** The run's note code, at the head only. Render through `noteLabel`. */
  noteCode: string | null
  /** The session's tasks in spec order, with their status at this point. */
  tasks: ReadonlyMap<string, LiveTaskStatus>
  /** Who sits on the bridge: the Mothership, also of a mission reported as a session (the tree's rule), or the plain session itself. */
  bridgeRole: ShipRoleId
  /** Time of the newest event applied, in ms; 0 with no event. */
  clock: number
  /** ALY-284: the clarity model at this point; null or absent with the input off or for a session that is no mission. */
  clarity?: Clarity | null
}

const byPosition = (a: LiveSpecTask, b: LiveSpecTask) => a.position - b.position || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)

/**
 * The tasks with a crate, by the tree's rule: the spec the session works on, plus any other spec of the run it touched
 * (a spec it only read has none); cancelled tasks and malformed keys are out, and an unreadable spec has no tasks.
 */
function sessionTasks({ run, specs, entries }: ShipInput): LiveSpecTask[] {
  const working = workingOnKey(run)
  const readable = new Map(specs.map((spec) => [spec.key, spec]))
  const touched = new Set<string>()
  for (const e of entries) if ((e.kind === 'crew' || e.kind === 'task') && e.taskKey !== null) touched.add(e.taskKey.replace(/\.[0-9]+$/, ''))
  return sessionSpecKeys(run)
    .filter((key) => key === working || touched.has(key))
    .flatMap((key) => (readable.get(key)?.tasks ?? []).filter((task) => task.status !== 'cancelled' && safeTaskKey(task.key) !== null).sort(byPosition))
}

/** Every task at the start of the replay: the `from` of its first move, else the status it has now. */
function firstStatuses(tasks: readonly LiveSpecTask[], events: readonly ShipEvent[]): Map<string, LiveTaskStatus> {
  const first = new Map<string, LiveTaskStatus>()
  for (const e of events) if (e.kind === 'task' && !first.has(e.taskKey)) first.set(e.taskKey, e.from)
  return new Map(tasks.map((task) => [task.key, first.get(task.key) ?? task.status]))
}

function started(calls: Map<string, ShipCall>, open: Map<string, Set<string>>, e: ShipStartEvent) {
  calls.set(e.agent, {
    agent: e.agent,
    i: e.i,
    role: e.role,
    taskKey: e.taskKey,
    segment: e.segment,
    running: true,
    startedAt: e.t,
    endedAt: null,
    phrase: null,
    entry: e.entry,
  })
  open.set(e.agent, (open.get(e.agent) ?? new Set()).add(e.stepKey))
}

function stopped(call: ShipCall, open: Set<string> | undefined, e: ShipStopEvent) {
  open?.delete(e.stepKey)
  if (open !== undefined && open.size > 0) return
  call.running = false
  call.endedAt = e.t
}

/**
 * The model of a session. `upTo` is the number of leading events applied (the replay cursor, the board's `n`), clamped
 * to the list; without it the whole list, which is the live state.
 */
export function buildShipModel(input: ShipInput, upTo?: number): ShipModel {
  const { run } = input
  const events = eventsFrom(input)
  const count = upTo === undefined ? events.length : clampCursor(upTo, events.length)
  const atHead = count === events.length
  const applied = events.slice(0, count)

  const tasksOfSession = sessionTasks(input)
  const tasks = firstStatuses(tasksOfSession, events)
  const calls = new Map<string, ShipCall>()
  const open = new Map<string, Set<string>>()
  const gates = { shield: false, watcher: false }
  let pr: number | null = null
  let sessionEnded = false
  let asked = false

  for (const e of applied) {
    // Any sign of life after a question means the session moved on.
    if (e.kind !== 'pr') asked = e.kind === 'ask'
    switch (e.kind) {
      case 'start':
        started(calls, open, e)
        break
      case 'phrase': {
        const call = e.agent === null ? undefined : calls.get(e.agent)
        if (call !== undefined) call.phrase = e.text
        break
      }
      case 'stop': {
        const call = calls.get(e.agent)
        if (call === undefined) break
        stopped(call, open.get(e.agent), e)
        if (e.gate !== null) gates[e.gate] = true
        break
      }
      case 'task':
        if (tasks.has(e.taskKey)) tasks.set(e.taskKey, e.to)
        break
      case 'pr':
        pr = e.pr
        break
      case 'end':
        sessionEnded = true
        for (const call of calls.values()) {
          if (!call.running) continue
          call.running = false
          call.endedAt = e.t
        }
        break
      case 'ask':
        break
    }
  }

  if (atHead) {
    for (const task of tasksOfSession) tasks.set(task.key, task.status)
    const reported = runShipGates(run.gates)
    gates.shield ||= reported.shield
    gates.watcher ||= reported.watcher
  }

  const all = [...calls.values()]
  const clock = count > 0 ? events[count - 1].t : (events[0]?.t ?? 0)
  return {
    calls,
    running: all
      .filter((call) => call.running)
      .sort((a, b) => a.i - b.i)
      .map((call) => call.agent),
    ended: all.filter((call) => !call.running).map((call) => call.agent),
    gates,
    pr,
    sessionEnded,
    needsYou: !sessionEnded && (atHead ? run.attention === 'needs_you' : asked),
    atHead,
    noteCode: atHead ? run.noteCode : null,
    tasks,
    bridgeRole: run.role === 'bridge' || hasCrewOnTask(input.entries) ? 'mothership' : 'session',
    clock,
    clarity: input.clarity === true ? shipClarity(input, { events, applied, calls, tasks, gates, pr, sessionEnded, atHead }, atHead ? CLARITY_HEAD : clock) : null,
  }
}

/** Time from the session's start to the given clock; before its start, or with an unreadable start, 0. */
export function sessionMs(run: Pick<LiveRun, 'startedAt'>, clock: number): number {
  const elapsed = clock - Date.parse(run.startedAt)
  return elapsed > 0 ? elapsed : 0
}
