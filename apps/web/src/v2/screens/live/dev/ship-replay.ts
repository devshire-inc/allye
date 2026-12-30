// Replay adapter of the recorded sessions of dev/ship-board.json (ALY-267 AC-04, scrubbed). It turns the board's event
// script into what the server sends at one
// board event: the snapshot run, one events page (task, state, sub_start and sub_stop rows plus `steps[]`) and the visible
// specs. It never imports a ship or model module: the harness goes through LiveScreen and ShipLoader only (NFR-02), and the
// fidelity test feeds its output to the real model. Pure and deterministic: a frame is a function of the script, the
// session, the event count and the day base.
// Board conventions kept as the server would see them:
// - the RESULT chips drawn by the board become the report fields that produce them, never chip strings;
// - `k` (the board's pacing) and the time of `p` are phrases of the session, the one kind of event with no crew behind it;
// - a `q` holds the session on needs you until the next event, which is the board's answer;
// - a plain session's "session" call is the run-level trail, not a step.
// Imported only by screens/live/dev and its tests; never part of a build.
import {
  type LiveEvent,
  type LiveEventsPage,
  type LiveFindings,
  type LiveNextStep,
  type LiveRun,
  type LiveSpec,
  type LiveStep,
  type LiveStepGate,
  type LiveStepPhase,
  type LiveSubagent,
  type LiveSubagentRoleValue,
  type LiveTaskStatus,
  type LiveTrail,
} from '@/types/live.types'
import { BOARD_DAY_MS, replayRunId, serverVerbs } from './tree-replay'

export type ShipBoardEventKind = 's' | 'a' | 'e' | 't' | 'k' | 'q' | 'p' | 'st'
/** Event: [seconds of the day, kind, index, j]. */
export type ShipBoardEvent = [number, ShipBoardEventKind, number, number]

export interface ShipBoardCall {
  role: string
  key: string | null
  seg: number
  ts: number
  te: number | null
  desc: string
  acts: [number, string][]
  sum: string | null
  chips: [string, string][]
  short: string
  next: string | null
  agent: string
}

export interface ShipBoardAsk {
  at: number
  kind: 'question' | 'permission'
}

export interface ShipBoardSession {
  id: string
  label: string
  /** Label source as drawn: name, spec, auto title or fallback. */
  src: string
  agent: string
  mode: string | null
  role: 'bridge' | 'session'
  device: string
  cwd: string
  spec: { key: string; title: string; tasks: [string, string][] } | null
  calls: ShipBoardCall[]
  /** [t, key, to] */
  moves: [number, string, LiveTaskStatus][]
  pr: number | null
  asks: ShipBoardAsk[]
  ev: ShipBoardEvent[]
  /** The board's opening event count (may exceed the script, then clamped). */
  start: number
}

export interface ShipBoardScript {
  sessions: ShipBoardSession[]
}

const SCRIPT_HEAD = 'const D = '
const SCRIPT_TAIL = ';\nconst ST = '

/** The `const D = {...}` object literal of a ship board file (JSON, as the generator writes it). */
export function parseShipBoard(html: string): ShipBoardScript {
  const from = html.indexOf(SCRIPT_HEAD)
  const to = html.indexOf(SCRIPT_TAIL, from)
  if (from < 0 || to < 0) throw new Error('ship board: no `const D = {...}` script')
  return JSON.parse(html.slice(from + SCRIPT_HEAD.length, to)) as ShipBoardScript
}

export function shipBoardSession(script: ShipBoardScript, id: string): ShipBoardSession {
  const session = script.sessions.find((s) => s.id === id)
  if (session === undefined) throw new Error(`ship board: no session ${id}`)
  return session
}

// ---------------------------------------------------------------------------
// Report fields from the drawn chips

interface Report {
  outcomeCode?: string
  findings?: LiveFindings
  attempt?: number
  gate?: LiveStepGate
  next?: LiveNextStep
  phase?: LiveStepPhase
}

const ZERO: LiveFindings = { critical: 0, high: 0, medium: 0, low: 0, info: 0 }

const CHIP_FIELDS: Readonly<Record<string, Report>> = {
  '✓ passed': { outcomeCode: 'pass' },
  '✓ ready': { outcomeCode: 'ready' },
  '✓ advisory': { outcomeCode: 'advisory' },
  '✓ approved': { outcomeCode: 'approved' },
  '↩ returned': { outcomeCode: 'returned' },
  '! blocked': { outcomeCode: 'blocked' },
  '✓ clear': { findings: ZERO },
  '✓ round 2': { attempt: 1 },
  '✓ staged': { phase: 'stage' },
  '✓ published': { phase: 'publish' },
  '★ SHIELD_CLEAR': { gate: 'SHIELD_CLEAR' },
  '★ WATCHER_APPROVED': { gate: 'WATCHER_APPROVED' },
}

/** The report a call returned, from the chips the board draws for it; an unknown chip fails loudly. */
export function shipReport(call: ShipBoardCall): Report {
  const report: Report = {}
  for (const [text] of call.chips) {
    const findings = /^(?:! )?(\d+) (HIGH|MEDIUM)/.exec(text)
    if (findings !== null) report.findings = { ...ZERO, [findings[2].toLowerCase()]: Number(findings[1]) }
    else if (Object.prototype.hasOwnProperty.call(CHIP_FIELDS, text)) Object.assign(report, CHIP_FIELDS[text])
    else throw new Error(`ship board: unknown chip "${text}"`)
  }
  if (call.next !== null) report.next = call.next as LiveNextStep
  return report
}

// ---------------------------------------------------------------------------
// Frame

export interface ShipReplayFrame {
  /** Events applied. */
  n: number
  serverTime: string
  run: LiveRun
  page: LiveEventsPage
  specs: LiveSpec[]
}

const SESSION_PHRASE = 'Work on the task'

const trailOf = (items: LiveTrail['items']): LiveTrail => ({ items, verbs: serverVerbs(items.map((i) => i.text)), count: items.length })

/**
 * The server data of board session `sid` after `n` applied events. `dayMs` is the epoch ms of the board day's midnight.
 * The board's clock is in whole seconds and its order is the list's, so an event's rank in its second is its millisecond.
 */
export function shipFrame(script: ShipBoardScript, sid: string, n: number, dayMs: number = BOARD_DAY_MS): ShipReplayFrame {
  const s = shipBoardSession(script, sid)
  const iso = (ms: number) => new Date(dayMs + ms).toISOString()
  const runId = replayRunId(sid)
  const applied = s.ev.slice(0, Math.max(0, Math.min(n, s.ev.length)))

  const startedAt = new Map<number, string>()
  const endedAt = new Map<number, string>()
  const phrases = new Map<number, LiveTrail['items']>()
  const sessionItems: LiveTrail['items'] = []
  const status = new Map<string, LiveTaskStatus>()
  const events: LiveEvent[] = []
  let pr: number | null = null
  let ended: string | null = null
  let asking: ShipBoardAsk | null = null
  let lastSeconds = -1
  let rank = 0
  let at = iso((s.ev[0]?.[0] ?? 0) * 1000)

  for (const [seconds, kind, i, j] of applied) {
    rank = seconds === lastSeconds ? rank + 1 : 0
    lastSeconds = seconds
    at = iso(seconds * 1000 + rank)
    const stamp = { at, createdAt: at }
    const call = s.calls[i]
    asking = null
    switch (kind) {
      case 's':
        startedAt.set(i, at)
        if (call.role !== 'session') events.push(startEvent(sid, runId, call, i, stamp))
        break
      case 'a': {
        const item = { at, text: call.acts[j][1] }
        if (call.role === 'session') sessionItems.push(item)
        else phrases.set(i, [...(phrases.get(i) ?? []), item])
        break
      }
      case 'e':
        endedAt.set(i, at)
        if (call.role !== 'session') events.push(stopEvent(sid, runId, call, i, stamp))
        break
      case 't': {
        const [, taskKey, to] = s.moves[i]
        events.push({ id: `${sid}-t${i}`, runId, kind: 'task', taskKey, from: status.get(taskKey) ?? 'todo', to, ...stamp })
        status.set(taskKey, to)
        break
      }
      case 'k':
        sessionItems.push({ at, text: SESSION_PHRASE })
        break
      case 'q':
        asking = s.asks[i]
        events.push({ id: `${sid}-q${i}`, runId, kind: 'state', state: 'waiting_input', ...stamp })
        break
      case 'p':
        pr = s.pr
        sessionItems.push({ at, text: SESSION_PHRASE })
        break
      case 'st':
        ended = at
        events.push({ id: `${sid}-st${i}`, runId, kind: 'state', state: 'ended', ...stamp })
        break
    }
  }

  // The agent's newest segment carries its phrases; an older ended one only counts them.
  const newest = new Map<string, number>()
  for (const i of startedAt.keys()) newest.set(s.calls[i].agent, Math.max(newest.get(s.calls[i].agent) ?? 0, s.calls[i].seg))

  const steps: LiveStep[] = []
  const subagents: LiveSubagent[] = []
  for (const [i, start] of startedAt) {
    const call = s.calls[i]
    if (call.role === 'session') continue
    const done = endedAt.get(i) ?? null
    const items = phrases.get(i) ?? []
    const report = done !== null ? shipReport(call) : {}
    const id = stepId(sid, i)
    const trail: LiveTrail = { ...trailOf(done === null || newest.get(call.agent) === call.seg ? items : []), verbs: serverVerbs(items.map((p) => p.text)), count: items.length }
    const role = call.role as LiveSubagentRoleValue
    const type = `bridge-${call.role}`
    const shared = {
      role,
      type,
      taskKey: call.key,
      agentKey: `${sid}-${call.agent}`,
      segment: call.seg,
      state: done === null ? 'running' : 'ended',
      outcome: null,
      outcomeCode: report.outcomeCode ?? null,
      phase: report.phase ?? null,
      startedAt: start,
      endedAt: done,
      desc: call.desc,
      summary: done === null ? null : call.sum,
      attempt: report.attempt ?? null,
      next: report.next ?? null,
      checks: null,
      findings: report.findings ?? null,
      gate: report.gate ?? null,
      trail,
    } as const
    steps.push({ key: id, id, subId: null, ...shared })
    subagents.push({ id, tool: null, ...shared })
  }

  const running = subagents.filter((x) => x.state === 'running')
  const finished = subagents
    .filter((x) => x.state !== 'running')
    .sort((x, y) => Date.parse(y.endedAt ?? '') - Date.parse(x.endedAt ?? ''))
    .slice(0, 3)
  const gates = steps.flatMap((step) => (step.gate === null ? [] : [step.gate]))
  const runTrail = sessionItems.length > 0 ? trailOf(sessionItems) : null
  const state = ended !== null ? 'ended' : asking !== null ? 'waiting_input' : 'working'

  const run: LiveRun = {
    id: runId,
    shortId: sid,
    agentKind: s.agent,
    deviceName: s.device,
    role: s.role,
    mode: s.mode,
    state,
    stateSince: at,
    startedAt: iso((s.ev[0]?.[0] ?? 0) * 1000),
    lastEventAt: at,
    endedAt: ended,
    endReason: ended !== null ? 'other' : null,
    stale: false,
    tool: null,
    noteCode: asking === null ? null : asking.kind === 'question' ? 'asked_question' : 'permission_prompt',
    attention: asking !== null ? 'needs_you' : null,
    binding: s.spec !== null ? { epic: null, spec: { key: s.spec.key, title: s.spec.title }, taskKey: null, source: 'launch' } : null,
    gates: [...new Set(gates)],
    returnedCount: subagents.length - running.length,
    subagents: [...running, ...finished],
    specKeys: s.spec !== null ? [s.spec.key] : [],
    label: s.src === 'name' || s.src === 'auto title' ? s.label : null,
    labelSource: s.src === 'name' ? 'explicit' : s.src === 'auto title' ? 'ai' : null,
    cwdBase: s.cwd,
    stateFlips: 0,
    pr,
    ...(runTrail !== null ? { trail: runTrail } : {}),
  }

  const specs: LiveSpec[] =
    s.spec === null
      ? []
      : [
          {
            key: s.spec.key,
            title: s.spec.title,
            epic: null,
            apps: [s.spec.key.split('-')[0]],
            prLinked: pr !== null,
            projectKey: s.spec.key.split('-')[0],
            tasks: s.spec.tasks.map(([key, title], position) => ({ key, title, status: status.get(key) ?? 'todo', blocked: false, position, dependsOn: [] })),
          },
        ]

  // Newest first, as the endpoint pages them.
  const page: LiveEventsPage = { events: [...events].reverse(), nextBefore: null, steps, ...(runTrail !== null ? { runTrail } : {}) }
  return { n: applied.length, serverTime: at, run, page, specs }
}

const stepId = (sid: string, i: number) => `${sid}-c${i}`

function startEvent(sid: string, runId: string, call: ShipBoardCall, i: number, stamp: { at: string; createdAt: string }): LiveEvent {
  return {
    id: `${sid}-s${i}`,
    runId,
    kind: 'sub_start',
    subId: stepId(sid, i),
    role: call.role as LiveSubagentRoleValue,
    subType: `bridge-${call.role}`,
    taskKey: call.key,
    desc: call.desc,
    ...stamp,
  }
}

function stopEvent(sid: string, runId: string, call: ShipBoardCall, i: number, stamp: { at: string; createdAt: string }): LiveEvent {
  const report = shipReport(call)
  return {
    id: `${sid}-e${i}`,
    runId,
    kind: 'sub_stop',
    subId: stepId(sid, i),
    role: call.role as LiveSubagentRoleValue,
    subType: `bridge-${call.role}`,
    taskKey: call.key,
    outcomeCode: report.outcomeCode ?? null,
    summary: call.sum,
    attempt: report.attempt ?? null,
    next: report.next ?? null,
    checks: null,
    findings: report.findings ?? null,
    gate: report.gate,
    ...stamp,
  }
}
