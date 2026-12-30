import type { LiveEvent, LiveEventsPage, LiveNextStep, LiveRun, LiveSpec, LiveStep, LiveSubagent, LiveTaskStatus, LiveTrail, LiveTrailItem } from '@/types/live.types'
import { boardReport, replayRunId, serverVerbs, type BoardCall } from './tree-replay'

// Replay adapter of the clarity boards (ALY-284 AC-48; LcTreeDesk, LcTreePhone v163): the first `n` events of a session of
// `tree-clarity-golden.json` as the API would have served them, with the captain's phrases (`m`) carrying `tu` and, once the clock
// reaches it, `end`. It is the shape of the test driver `model/__tests__/clarity-replay/driver.ts`, which a harness file may not import,
// and dev/__tests__/clarity-replay.test.ts holds the two equal on every event. A moment can add what the golden has no frame of: a
// later clock (`at`, a silence the script spends between two events), a task status and a bridge mode. Pure and deterministic.
// Imported only by screens/live/dev and its tests; never part of a build.

export type ClarityMainItem = readonly [at: number, text: string, housekeeping: number, tu: string | null, end: number | null]
export type ClarityBoardEvent = readonly [seconds: number, kind: 's' | 'a' | 'e' | 't' | 'st' | 'g' | 'm', a: number, b: number]

export interface ClarityBoardCall extends Omit<BoardCall, 'acts' | 'tools' | 'graft' | 'next'> {
  key: string | null
  next: LiveNextStep | null
  acts: [number, string, number][]
}

export interface ClarityBoardSession {
  id: string
  label: string
  mode: string
  pr: number | null
  prAt: number | null
  spec: { key: string; title: string; tasks: [string, string][] }
  tasks: [number, string, LiveTaskStatus, LiveTaskStatus][]
  gates: [number, string][]
  states: [number, string, string][]
  calls: ClarityBoardCall[]
  main: ClarityMainItem[]
  ev: ClarityBoardEvent[]
}

export interface ClarityBoardScript {
  sessions: ClarityBoardSession[]
}

export function clarityBoardSession(script: ClarityBoardScript, id: string): ClarityBoardSession {
  const session = script.sessions.find((s) => s.id === id)
  if (session === undefined) throw new Error(`clarity board: no session ${id}`)
  return session
}

/** What a moment adds to the first `n` events. */
export interface ClarityMoment {
  /** Seconds of the board day: the clock stands here, past the last event. */
  at?: number
  status?: Readonly<Record<string, LiveTaskStatus>>
  mode?: string
}

export interface ClarityReplayFrame {
  n: number
  clock: number
  serverTime: string
  run: LiveRun
  page: LiveEventsPage
  specs: LiveSpec[]
}

const DAY = Date.UTC(2026, 9, 29)
const instant = (seconds: number, rank = 0) => DAY + seconds * 1000 + rank
const iso = (seconds: number, rank = 0) => new Date(instant(seconds, rank)).toISOString()

/** The board's own chip of the Watcher: its report's field is the gate, and the app shows that one. */
const APPROVED = '✓ approved'

const GATE_TOKENS: Record<string, string> = { shield: 'SHIELD_CLEAR', watcher: 'WATCHER_APPROVED' }

/** One Pilot per slice (ALY-264 D-05): only a later round's Pilot resumes an agent, every other call is its own. */
function agentOf(X: ClarityBoardSession, call: ClarityBoardCall): { agent: string; segment: number } {
  if (call.rnd > 0 && call.role === 'pilot') {
    const first = X.calls.find((c) => c.node === call.node && c.role === 'pilot' && c.rnd === 0)
    if (first !== undefined) return { agent: first.id, segment: call.rnd }
  }
  return { agent: call.id, segment: 0 }
}

/** The server data of the session after `n` events, in the rank order of their second. */
export function clarityFrame(script: ClarityBoardScript, sid: string, n: number, moment: ClarityMoment = {}): ClarityReplayFrame {
  const X = clarityBoardSession(script, sid)
  const applied = X.ev.slice(0, Math.max(1, Math.min(n, X.ev.length)))
  const clock = Math.max(applied[applied.length - 1][0], moment.at ?? 0)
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
    const key = `${kind}:${a}:${kind === 'a' ? b : 0}`
    order.set(key, k)
    ranks.set(key, rank)
    if (kind === 's') started.add(a)
    else if (kind === 'e') ended.add(a)
    else if (kind === 'a') acts.set(a, b + 1)
    else if (kind === 't') moves.push(a)
    else if (kind === 'g') gates.push(a)
    else if (kind === 'st') states.push(a)
    else mains.push(a)
  })

  const runId = replayRunId(X.id)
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
  for (const [key, value] of Object.entries(moment.status ?? {})) status.set(key, value)
  const pr = X.prAt !== null && clock >= X.prAt ? X.pr : null
  const zero = X.calls[0].ts

  const run: LiveRun = {
    id: runId,
    shortId: X.id,
    agentKind: 'claude-code',
    deviceName: 'dev-vps',
    role: 'bridge',
    mode: moment.mode ?? X.mode,
    state,
    stateSince: iso(last?.[0] ?? zero),
    startedAt: iso(zero),
    lastEventAt: iso(applied[applied.length - 1][0], rank),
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
  return { n: applied.length, clock, serverTime: iso(clock, moment.at === undefined ? rank : 0), run, page, specs }
}
