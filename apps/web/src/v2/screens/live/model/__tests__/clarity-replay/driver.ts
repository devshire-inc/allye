import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { LiveEvent, LiveEventsPage, LiveNextStep, LiveRun, LiveSpec, LiveStep, LiveSubagent, LiveTaskStatus, LiveTrail, LiveTrailItem } from '@/types/live.types'
import { boardReport, serverVerbs, type BoardCall } from '../../../dev/tree-replay'

// ALY-284 AC-44: the first `n` events of a session of `tree-clarity-golden.json` as the API would have served them. Read with `fs`,
// never imported. It reads the script of the golden and no frame, and calls no model function, so nothing the model answers reaches
// what it is compared with. The board script is new, so `replayFrame` of the v149 boards is not reused: this one adds the captain's
// phrases (`m`), each with `tu` and with `end` once the clock reaches it, and the PR by `prAt` against the clock.

export type GoldenMain = readonly [at: number, text: string, housekeeping: number, tu: string | null, end: number | null]
export type GoldenEvent = readonly [seconds: number, kind: 's' | 'a' | 'e' | 't' | 'st' | 'g' | 'm', a: number, b: number]

export interface GoldenCall extends Omit<BoardCall, 'acts' | 'tools' | 'graft' | 'next'> {
  key: string | null
  next: LiveNextStep | null
  acts: [number, string, number][]
}

export interface GoldenRow {
  t: 'root' | 'cap' | 'node' | 'call' | 'task' | 'state' | 'par' | 'round'
  id?: string
  label?: string
  chip?: string | null
  txt?: string
  open?: boolean
  queued?: boolean
  chips?: string[]
  meta?: string
  role?: string
  desc?: string
  running?: boolean
  trail?: string[]
  more?: string | null
  wait?: string | null
  result?: string | null
  next?: string | null
  fold?: string | null
  title?: string
  pinned?: boolean
  live?: boolean
  headline?: string | null
  elapsed?: string
  position?: string | null
  left?: string | null
  taskTitle?: string | null
  pips?: string[] | null
  sub?: string
}

export interface GoldenCard {
  now: string | null
  left: string
  title: string
  gates: string[]
}

export interface GoldenStrip {
  label: string
  chip: string
  now: string | null
  level: string
}

export interface GoldenFrame {
  n: number
  clock: string
  chip: string
  stats: string
  card: GoldenCard
  strip: GoldenStrip[]
  jump: string
  rows: GoldenRow[]
  phone?: { rows: GoldenRow[] }
}

export interface GoldenSession {
  id: string
  label: string
  mode: string
  pr: number | null
  prAt: number | null
  spec: { key: string; title: string; tasks: [string, string][] }
  nodes: { id: string; kind: string; label: string; key: string | null; title: string }[]
  tasks: [number, string, LiveTaskStatus, LiveTaskStatus][]
  gates: [number, string][]
  states: [number, string, string][]
  calls: GoldenCall[]
  main: GoldenMain[]
  ev: GoldenEvent[]
  frames: GoldenFrame[]
}

export interface GoldenFile {
  source: { boards: string[]; canvasVersion: number; sha256: { desk: string; phone: string } }
  overlays: { ref: string; note: string }[]
  sessions: GoldenSession[]
}

const GOLDENS = join(import.meta.dirname, '../goldens')

export const readClarityGolden = (): GoldenFile => JSON.parse(readFileSync(join(GOLDENS, 'tree-clarity-golden.json'), 'utf8')) as GoldenFile

const DAY = Date.UTC(2026, 9, 29)
/** The script's clock is in whole seconds; the rank in a second keeps the order of the list, as real times do. */
export const instant = (seconds: number, rank = 0) => DAY + seconds * 1000 + rank
const iso = (seconds: number, rank = 0) => new Date(instant(seconds, rank)).toISOString()

/** The board's own chip of the Watcher: its report's field is the gate, and the app shows that one. */
const APPROVED = '✓ approved'

const GATE_TOKENS: Record<string, string> = { shield: 'SHIELD_CLEAR', watcher: 'WATCHER_APPROVED' }

export interface ClarityFrame {
  session: GoldenSession
  n: number
  clock: number
  nowMs: number
  run: LiveRun
  page: LiveEventsPage
  specs: LiveSpec[]
}

/** One Pilot per slice (ALY-264 D-05): only a later round's Pilot resumes an agent, every other call is its own. */
function agentOf(X: GoldenSession, call: GoldenCall): { agent: string; segment: number } {
  if (call.rnd > 0 && call.role === 'pilot') {
    const first = X.calls.find((c) => c.node === call.node && c.role === 'pilot' && c.rnd === 0)
    if (first !== undefined) return { agent: first.id, segment: call.rnd }
  }
  return { agent: call.id, segment: 0 }
}

/** The board's `clock0`: its session time starts at the first crew call, even with the captain's phrases before it. */
const clockZero = (X: GoldenSession) => X.calls[0].ts

export function clarityFrame(X: GoldenSession, n: number): ClarityFrame {
  const applied = X.ev.slice(0, n)
  const clock = applied[applied.length - 1][0]
  const order = new Map<string, number>()
  const ranks = new Map<string, number>()
  const started = new Set<number>()
  const ended = new Set<number>()
  const acts = new Map<number, number>()
  const moves: number[] = []
  const gates: number[] = []
  const states: number[] = []
  const mains: number[] = []
  let rank = 0
  applied.forEach(([seconds, kind, a, b], k) => {
    rank = k > 0 && applied[k - 1][0] === seconds ? rank + 1 : 0
    order.set(`${kind}:${a}:${kind === 'a' ? b : 0}`, k)
    ranks.set(`${kind}:${a}:${kind === 'a' ? b : 0}`, rank)
    if (kind === 's') started.add(a)
    else if (kind === 'e') ended.add(a)
    else if (kind === 'a') acts.set(a, b + 1)
    else if (kind === 't') moves.push(a)
    else if (kind === 'g') gates.push(a)
    else if (kind === 'st') states.push(a)
    else mains.push(a)
  })

  const runId = `00000000-0000-4000-8000-${X.id.padStart(12, '0')}`
  const newest = new Map<string, number>()
  X.calls.forEach((call, i) => {
    if (!started.has(i)) return
    const { agent, segment } = agentOf(X, call)
    newest.set(agent, Math.max(newest.get(agent) ?? 0, segment))
  })

  const steps: LiveStep[] = []
  const subagents: LiveSubagent[] = []
  const ordered: (LiveEvent & { order: number })[] = []
  const stamp = (key: string, t: number) => iso(t, ranks.get(key) ?? 0)
  const at = (key: string, t: number) => ({ at: stamp(key, t), createdAt: stamp(key, t), order: order.get(key) ?? 0 })
  X.calls.forEach((call, i) => {
    if (!started.has(i)) return
    const id = `${X.id}-${call.id}`
    const { agent, segment } = agentOf(X, call)
    const stopped = ended.has(i)
    const phrases = call.acts.slice(0, acts.get(i) ?? 0)
    const full = !stopped || newest.get(agent) === segment
    const trail: LiveTrail = { items: full ? phrases.map(([t, text], j) => ({ at: stamp(`a:${i}:${j}`, t), text })) : [], verbs: serverVerbs(phrases.map(([, text]) => text)), count: phrases.length }
    const report = stopped ? boardReport({ ...call, chips: call.chips.filter(([chip]) => chip !== APPROVED), next: null, acts: [], tools: 0, graft: false }) : {}
    const next = stopped ? call.next : null
    const step: LiveStep = {
      key: id,
      id,
      subId: null,
      agentKey: `${X.id}-${agent}`,
      role: call.role,
      type: `bridge-${call.role}`,
      taskKey: call.key,
      segment,
      attempt: report.attempt ?? null,
      state: stopped ? 'ended' : 'running',
      outcome: report.outcome ?? null,
      outcomeCode: report.outcomeCode ?? null,
      phase: report.phase ?? null,
      startedAt: stamp(`s:${i}:0`, call.ts),
      endedAt: stopped ? stamp(`e:${i}:0`, call.te ?? clock) : null,
      desc: call.desc,
      summary: stopped ? call.sum : null,
      next,
      checks: report.checks ?? null,
      findings: report.findings ?? null,
      gate: report.gate ?? null,
      trail,
    }
    steps.push(step)
    const subType = `bridge-${call.role}`
    ordered.push({ id: `${X.id}-s${i}`, runId, kind: 'sub_start', subId: id, role: call.role, subType, taskKey: call.key, desc: call.desc, ...at(`s:${i}:0`, call.ts) })
    if (stopped) {
      ordered.push({
        id: `${X.id}-e${i}`,
        runId,
        kind: 'sub_stop',
        subId: id,
        role: call.role,
        subType,
        taskKey: call.key,
        outcome: report.outcome,
        outcomeCode: report.outcomeCode ?? null,
        summary: call.sum,
        attempt: report.attempt ?? null,
        next,
        checks: report.checks ?? null,
        findings: report.findings ?? null,
        gate: report.gate,
        ...at(`e:${i}:0`, call.te ?? clock),
      })
    }
    subagents.push({
      id,
      type: step.type,
      role: call.role,
      taskKey: call.key,
      state: step.state,
      outcome: step.outcome,
      outcomeCode: step.outcomeCode,
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      tool: null,
      desc: step.desc,
      summary: step.summary,
      attempt: step.attempt,
      next: step.next,
      checks: step.checks,
      findings: step.findings,
      gate: step.gate,
      agentKey: step.agentKey,
      segment,
      phase: step.phase,
      trail,
    })
  })
  for (const i of moves) {
    const [t, key, from, to] = X.tasks[i]
    ordered.push({ id: `${X.id}-t${i}`, runId, kind: 'task', taskKey: key, from, to, ...at(`t:${i}:0`, t) })
  }
  for (const i of states) ordered.push({ id: `${X.id}-st${i}`, runId, kind: 'state', state: X.states[i][1], ...at(`st:${i}:0`, X.states[i][0]) })
  for (const i of gates) ordered.push({ id: `${X.id}-g${i}`, runId, kind: 'gate', gate: GATE_TOKENS[X.gates[i][1]], ...at(`g:${i}:0`, X.gates[i][0]) })
  const events = ordered.sort((a, b) => b.order - a.order).map(({ order: _order, ...event }): LiveEvent => event)

  const items = mains.map((i): LiveTrailItem => {
    const [t, text, , tu, end] = X.main[i]
    return { at: stamp(`m:${i}:0`, t), text, ...(tu === null ? {} : { tu }), ...(end !== null && end <= clock ? { end: iso(end) } : {}) }
  })
  const stored: LiveTrail = { items, verbs: serverVerbs(items.map((item) => item.text)), count: items.length }

  const last = states.length > 0 ? X.states[states[states.length - 1]] : null
  const state = last?.[1] ?? 'working'
  const endedAt = state === 'ended' && last !== null ? stamp(`st:${states[states.length - 1]}:0`, last[0]) : null
  const running = subagents.filter((s) => s.state === 'running')
  const finished = subagents.filter((s) => s.state !== 'running').sort((a, b) => Date.parse(b.endedAt ?? '') - Date.parse(a.endedAt ?? '')).slice(0, 3)
  const status = new Map(moves.map((i) => [X.tasks[i][1], X.tasks[i][3]]))
  const pr = X.prAt !== null && clock >= X.prAt ? X.pr : null

  const run: LiveRun = {
    id: runId,
    shortId: X.id,
    agentKind: 'claude-code',
    deviceName: 'dev-vps',
    role: 'bridge',
    mode: X.mode,
    state,
    stateSince: iso(last?.[0] ?? clockZero(X)),
    startedAt: iso(clockZero(X)),
    lastEventAt: iso(clock, rank),
    endedAt,
    endReason: endedAt === null ? null : 'other',
    stale: false,
    tool: null,
    noteCode: null,
    attention: null,
    binding: { epic: null, spec: { key: X.spec.key, title: X.spec.title }, taskKey: null, source: 'launch' },
    gates: gates.map((i) => GATE_TOKENS[X.gates[i][1]]),
    returnedCount: subagents.length - running.length,
    subagents: [...running, ...finished],
    specKeys: [X.spec.key],
    label: X.label,
    labelSource: 'explicit',
    cwdBase: null,
    stateFlips: 0,
    pr,
    // The run-ended delta nulls the run's trail (use-live-realtime.ts), and only the stored page keeps it.
    trail: endedAt === null ? stored : null,
  }
  const page: LiveEventsPage = { events, nextBefore: null, steps, runTrail: stored }
  const specs: LiveSpec[] = [
    {
      key: X.spec.key,
      title: X.spec.title,
      epic: null,
      apps: ['store-app'],
      prLinked: pr !== null,
      projectKey: X.spec.key.split('-')[0],
      tasks: X.spec.tasks.map(([key, title], position) => ({ key, title, status: status.get(key) ?? 'todo', blocked: false, position, dependsOn: [] })),
    },
  ]
  return { session: X, n, clock, nowMs: instant(clock, rank), run, page, specs }
}
