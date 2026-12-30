// Replay adapter of the binding flight-log tree boards (ALY-264 AC-31, D-09; LtTreeDesk / LtTreePhone v149). It turns
// the boards' event script (`tree-board.json`) into what the server sends under the ALY-262 contract at one board frame: the snapshot run (state,
// gates, `stateFlips`, `pr`, label fields, running subagents, the run-level trail), one events page (task, state,
// gate, sub_start and sub_stop events plus `steps[]` with segments, reports and trails) and the visible specs. It
// never reads the golden and never imports a model function: the fidelity test feeds its output to the real model and
// compares with `tree-golden.json`, and the dev harness (dev/main.tsx) seeds the real LiveScreen with it.
// Pure and deterministic: a frame is a function of the script, the session, the frame number and the day base.
// Board conventions kept as the server would see them:
// - a call `rnd` > 0 is a new step segment only for a resumed agent (the Pilot of the round, the same agent as the
//   node's first Pilot); the round's Copilot and Medic are new agents at segment 0 (ALY-264 D-05);
// - the RESULT chips drawn by the board become the report fields that produce them (D-20), never chip strings;
// - trail verbs follow the D-06 vocabulary (a first word outside it counts as Other), the full phrase list only on a
//   running or newest-per-agent segment (ALY-262 AC-15);
// - free-text state notes become note codes (the note vocabulary), and "PR #N" in a note becomes `run.pr` (D-22);
// - the working/idle noise of the boards (`n` events) is `stateFlips` only (flips are not rows, AC-03);
// - a plain session's "session" call is the run-level trail (AC-23), not a step.
// Imported only by screens/live/dev and the fidelity tests; never part of a build.
import {
  LIVE_ACTIVITY_VERBS,
  type LiveEvent,
  type LiveEventsPage,
  type LiveFindings,
  type LiveRun,
  type LiveSpec,
  type LiveStep,
  type LiveSubagent,
  type LiveTaskStatus,
  type LiveTrail,
} from '@/types/live.types'

// ---------------------------------------------------------------------------
// The board script (tree_data.py `data()`)

/** One board call: `ts`/`te` seconds of the day, `acts` [[t, phrase]], `chips` [[text, tone]] as drawn. */
export interface BoardCall {
  id: string
  node: string
  role: string
  ts: number
  te: number | null
  desc: string
  acts: [number, string][]
  sum: string | null
  chips: [string, string][]
  short: string
  rnd: number
  par: string | null
  next: string | null
  tools: number
  graft: boolean
  tone: string
}

export interface BoardNode {
  id: string
  kind: string
  label: string
  key: string | null
  title: string
}

/** Event: [t, kind, index, j]; kinds s (start), a (phrase j), e (end), t (task move), st (state), g (gate), n (flip). */
export type BoardEvent = [number, 's' | 'a' | 'e' | 't' | 'st' | 'g' | 'n', number, number]

export interface BoardSession {
  id: string
  label: string
  /** Label source as drawn: name, spec, auto title or fallback. */
  src: string
  agent: string
  mode: string | null
  role: 'bridge' | 'session'
  device: string
  nodes: BoardNode[]
  calls: BoardCall[]
  /** [t, key, from, to] */
  tasks: [number, string, LiveTaskStatus, LiveTaskStatus][]
  /** [t, state, note] */
  states: [number, string, string][]
  /** [t, gate] */
  gates: [number, string][]
  ev: BoardEvent[]
  spec: { key: string; title: string; tasks: [string, string][] } | null
  clock0: number
  /** The board's opening frame (events applied when the board loads; may exceed the script, then clamped). */
  start: number
}

export interface BoardScript {
  sessions: BoardSession[]
  roles: Record<string, string>
}

const SCRIPT_HEAD = 'const D = '
const SCRIPT_TAIL = ';\nclass Component'

/** The `const D = {...}` object literal of a tree board file (JSON, as the generator writes it). */
export function parseBoardScript(html: string): BoardScript {
  const from = html.indexOf(SCRIPT_HEAD)
  const to = html.indexOf(SCRIPT_TAIL, from)
  if (from < 0 || to < 0) throw new Error('tree board: no `const D = {...}` script')
  return JSON.parse(html.slice(from + SCRIPT_HEAD.length, to)) as BoardScript
}

export function boardSession(script: BoardScript, id: string): BoardSession {
  const s = script.sessions.find((x) => x.id === id)
  if (s === undefined) throw new Error(`tree board: no session ${id}`)
  return s
}

/**
 * The frame numbers the golden exports (`golden_tree.js`): one per applied event, `n` (flip noise) events skipped
 * except the last one of the script.
 */
export function boardFrameNumbers(session: BoardSession): number[] {
  const out: number[] = []
  for (let n = 1; n <= session.ev.length; n++) if (session.ev[n - 1][1] !== 'n' || n === session.ev.length) out.push(n)
  return out
}

// ---------------------------------------------------------------------------
// Times

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n))

/** `HH:MM:SS` of a board time (seconds of the day). */
export const boardClock = (t: number) => `${pad2(Math.floor(t / 3600))}:${pad2(Math.floor(t / 60) % 60)}:${pad2(t % 60)}`

/** Local midnight of the board day (2026-10-29): board times are wall-clock times of that day. */
export const BOARD_DAY_MS = new Date(2026, 9, 29).getTime()

// ---------------------------------------------------------------------------
// Report fields from the drawn chips (D-20 read backwards)

interface Report {
  outcome?: string
  outcomeCode?: string
  findings?: LiveFindings
  checks?: { ok: number; run: number }
  attempt?: number
  gate?: 'SHIELD_CLEAR' | 'WATCHER_APPROVED'
  next?: 'pilot_correction'
  phase?: 'stage' | 'publish'
}

const ZERO: LiveFindings = { critical: 0, high: 0, medium: 0, low: 0, info: 0 }

/** The report a call returned, from the chips the board draws for it; an unknown chip fails loudly. */
export function boardReport(call: BoardCall): Report {
  const r: Report = {}
  for (const [text] of call.chips) {
    let m: RegExpExecArray | null
    if (text === '✓ ready') r.outcomeCode = 'ready'
    else if (text === '✓ passed') r.outcome = 'pass'
    else if (text === '✓ advisory') r.outcomeCode = 'advisory'
    else if (text === '✓ clear') r.findings = { ...ZERO }
    else if (text === '✓ staged') r.phase = 'stage'
    else if (text === '✓ published') r.phase = 'publish'
    else if ((m = /^✓ (\d+)\/(\d+) (?:checks|ACs)$/.exec(text))) r.checks = { ok: Number(m[1]), run: Number(m[2]) }
    else if ((m = /^! (\d+) (CRITICAL|HIGH|MEDIUM)$/.exec(text))) r.findings = { ...ZERO, [m[2].toLowerCase()]: Number(m[1]) }
    else if ((m = /^(\d+) MEDIUM · disposition$/.exec(text))) r.findings = { ...ZERO, medium: Number(m[1]) }
    else if ((m = /^★ (SHIELD_CLEAR|WATCHER_APPROVED)$/.exec(text))) r.gate = m[1] as Report['gate']
    else if ((m = /^✓ round (\d+)$/.exec(text))) r.attempt = Number(m[1]) - 1
    else if (/^✓ \d+ slices?$/.test(text)) r.outcome = 'pass'
    else throw new Error(`tree board: unknown chip "${text}" on ${call.id}`)
  }
  if (call.next === '→ correction round') r.next = 'pilot_correction'
  return r
}

// ---------------------------------------------------------------------------
// Trails (D-06)

const VERBS: ReadonlySet<string> = new Set(LIVE_ACTIVITY_VERBS)

/** `[{verb, n}]` in first-occurrence order, the first word of each phrase, Other outside the D-06 vocabulary. */
export function serverVerbs(phrases: readonly string[]): LiveTrail['verbs'] {
  const verbs: LiveTrail['verbs'] = []
  for (const p of phrases) {
    const first = p.split(' ')[0]
    const verb = (VERBS.has(first) ? first : 'Other') as LiveTrail['verbs'][number]['verb']
    const held = verbs.find((v) => v.verb === verb)
    if (held) held.n += 1
    else verbs.push({ verb, n: 1 })
  }
  return verbs
}

// ---------------------------------------------------------------------------
// Notes (free text on the boards, codes on the wire)

const NOTE_CODES: Record<string, string> = {
  'approve the spec': 'asked_question',
  'permission prompt · Bash': 'permission_prompt',
  'turn ended': 'turn_ended',
}

/** The note code the plugin sends for a board note; a "PR #N" ending note carries no code (`run.pr` speaks). */
function noteCode(note: string): string | null {
  if (note === '') return null
  if (Object.prototype.hasOwnProperty.call(NOTE_CODES, note)) return NOTE_CODES[note]
  if (/PR #\d+/.test(note)) return null
  throw new Error(`tree board: no note code for "${note}"`)
}

const GATE_TOKENS: Record<string, string> = { shield: 'SHIELD_CLEAR', watcher: 'WATCHER_APPROVED', mission: 'MISSION_COMPLETE' }

// ---------------------------------------------------------------------------
// Frame

export interface ReplayFrame {
  session: BoardSession
  /** Events applied (the golden's `n`). */
  n: number
  /** Board time of the last applied event (the frame's "now"). */
  clock: number
  /** `clock` on the day base, epoch ms. */
  nowMs: number
  serverTime: string
  run: LiveRun
  page: LiveEventsPage
  specs: LiveSpec[]
}

/** Deterministic UUID run id per session (the events endpoint takes a UUID). */
export const replayRunId = (sid: string) => `00000000-0000-4000-8000-${sid.padStart(12, '0')}`

/** The board's applied state after `n` events (tree_engine `model`). */
interface Applied {
  started: Set<number>
  ended: Set<number>
  /** Phrases applied per call. */
  acts: Map<number, number>
  tasks: Set<number>
  states: Set<number>
  gates: Set<number>
  flips: number
  clock: number
  /** Event index of each applied event, by `${kind}:${index}:${j}`. */
  order: Map<string, number>
}

function apply(s: BoardSession, n: number): Applied {
  const a: Applied = { started: new Set(), ended: new Set(), acts: new Map(), tasks: new Set(), states: new Set(), gates: new Set(), flips: 0, clock: s.clock0, order: new Map() }
  s.ev.slice(0, n).forEach(([t, kind, i, j], k) => {
    a.clock = t
    a.order.set(`${kind}:${i}:${j}`, k)
    if (kind === 's') a.started.add(i)
    else if (kind === 'e') a.ended.add(i)
    else if (kind === 'a') a.acts.set(i, j + 1)
    else if (kind === 't') a.tasks.add(i)
    else if (kind === 'st') a.states.add(i)
    else if (kind === 'g') a.gates.add(i)
    else a.flips += 1
  })
  return a
}

/**
 * The agent of each call (D-05): a call of a later round (`rnd` > 0) whose role already ran in its node at round 0 is
 * that agent resumed (one Pilot per slice) only for the Pilot; every other call is an agent of its own.
 */
function agentOf(s: BoardSession, call: BoardCall): { agent: string; segment: number } {
  if (call.rnd > 0 && call.role === 'pilot') {
    const first = s.calls.find((c) => c.node === call.node && c.role === 'pilot' && c.rnd === 0)
    if (first !== undefined) return { agent: first.id, segment: call.rnd }
  }
  return { agent: call.id, segment: 0 }
}

/**
 * The server data of board session `sid` after `n` applied events. `dayMs` is the epoch ms of the board day's
 * midnight (default: local 2026-10-29), so every board time is that day's wall-clock time.
 */
export function replayFrame(script: BoardScript, sid: string, n: number, dayMs: number = BOARD_DAY_MS): ReplayFrame {
  const s = boardSession(script, sid)
  const a = apply(s, n)
  const iso = (t: number) => new Date(dayMs + t * 1000).toISOString()
  const runId = replayRunId(sid)
  const nodeKey = new Map(s.nodes.map((nd) => [nd.id, nd.key]))
  const isCrew = (c: BoardCall) => c.role !== 'session'

  // Run state: the last applied state row (`working` before any); ended from the ended row.
  const states = [...a.states].sort((x, y) => x - y).map((i) => s.states[i])
  const last = states[states.length - 1]
  const state = last?.[1] ?? 'working'
  const endedAt = state === 'ended' ? iso(last[0]) : null
  const gateTokens = [...a.gates].sort((x, y) => x - y).map((i) => GATE_TOKENS[s.gates[i][1]] ?? s.gates[i][1].toUpperCase())
  const prNote = s.states.map((x) => /PR #(\d+)/.exec(x[2])).find((m) => m !== null)
  const pr = prNote && gateTokens.includes('MISSION_COMPLETE') ? Number(prNote[1]) : null

  // Steps (one per crew call started), newest-per-agent segments carry the full phrase list.
  const steps: LiveStep[] = []
  const subagents: LiveSubagent[] = []
  const events: LiveEvent[] = []
  const at = (key: string, t: number) => ({ at: iso(t), createdAt: iso(t), order: a.order.get(key) ?? 0 })
  const ordered: (LiveEvent & { order: number })[] = []
  const newestSegment = new Map<string, number>()
  s.calls.forEach((call, i) => {
    if (!a.started.has(i) || !isCrew(call)) return
    const { agent, segment } = agentOf(s, call)
    newestSegment.set(agent, Math.max(newestSegment.get(agent) ?? 0, segment))
  })
  s.calls.forEach((call, i) => {
    if (!a.started.has(i) || !isCrew(call)) return
    const id = `${sid}-${call.id}`
    const { agent, segment } = agentOf(s, call)
    const ended = a.ended.has(i)
    const phrases = call.acts.slice(0, a.acts.get(i) ?? 0)
    const full = !ended || newestSegment.get(agent) === segment
    const trail: LiveTrail = {
      items: full ? phrases.map(([t, text]) => ({ at: iso(t), text })) : [],
      verbs: serverVerbs(phrases.map(([, p]) => p)),
      count: phrases.length,
    }
    const report = ended ? boardReport(call) : {}
    const taskKey = nodeKey.get(call.node) ?? null
    const step: LiveStep = {
      key: id,
      id,
      subId: null,
      agentKey: `${sid}-${agent}`,
      role: call.role,
      type: `bridge-${call.role}`,
      taskKey,
      segment,
      attempt: report.attempt ?? null,
      state: ended ? 'ended' : 'running',
      outcome: report.outcome ?? null,
      outcomeCode: report.outcomeCode ?? null,
      phase: report.phase ?? null,
      startedAt: iso(call.ts),
      endedAt: ended && call.te !== null ? iso(call.te) : null,
      desc: call.desc,
      summary: ended ? call.sum : null,
      next: report.next ?? null,
      checks: report.checks ?? null,
      findings: report.findings ?? null,
      gate: report.gate ?? null,
      trail,
    }
    steps.push(step)
    ordered.push({
      id: `${sid}-s${i}`,
      runId,
      kind: 'sub_start',
      subId: id,
      role: call.role,
      subType: step.type ?? undefined,
      taskKey,
      desc: call.desc,
      ...at(`s:${i}:0`, call.ts),
    })
    if (ended && call.te !== null) {
      ordered.push({
        id: `${sid}-e${i}`,
        runId,
        kind: 'sub_stop',
        subId: id,
        role: call.role,
        subType: step.type ?? undefined,
        taskKey,
        outcome: report.outcome,
        outcomeCode: report.outcomeCode ?? null,
        summary: call.sum,
        attempt: report.attempt ?? null,
        next: report.next ?? null,
        checks: report.checks ?? null,
        findings: report.findings ?? null,
        gate: report.gate,
        ...at(`e:${i}:0`, call.te),
      })
    }
    subagents.push({
      id,
      type: step.type,
      role: call.role,
      taskKey,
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
  for (const i of a.tasks) {
    const [t, key, from, to] = s.tasks[i]
    ordered.push({ id: `${sid}-t${i}`, runId, kind: 'task', taskKey: key, from, to, ...at(`t:${i}:0`, t) })
  }
  for (const i of a.states) {
    const [t, st] = s.states[i]
    ordered.push({ id: `${sid}-st${i}`, runId, kind: 'state', state: st, ...at(`st:${i}:0`, t) })
  }
  for (const i of a.gates) {
    const [t, g] = s.gates[i]
    ordered.push({ id: `${sid}-g${i}`, runId, kind: 'gate', gate: GATE_TOKENS[g] ?? g.toUpperCase(), ...at(`g:${i}:0`, t) })
  }
  // Newest first, as the endpoint pages them.
  for (const e of ordered.sort((x, y) => y.order - x.order)) {
    const { order: _order, ...event } = e
    events.push(event)
  }

  // The snapshot keeps the running steps plus the last 3 finished (ALY-262).
  const running = subagents.filter((x) => x.state === 'running')
  const finished = subagents
    .filter((x) => x.state !== 'running')
    .sort((x, y) => Date.parse(y.endedAt ?? '') - Date.parse(x.endedAt ?? ''))
    .slice(0, 3)

  // The run-level trail: a plain session's own phrases (the board's "session" call).
  const own = s.calls.findIndex((c) => !isCrew(c))
  let runTrail: LiveTrail | null = null
  if (own >= 0) {
    const phrases = s.calls[own].acts.slice(0, a.acts.get(own) ?? 0)
    runTrail = { items: phrases.map(([t, text]) => ({ at: iso(t), text })), verbs: serverVerbs(phrases.map(([, p]) => p)), count: phrases.length }
  }

  const label = s.src === 'name' || s.src === 'auto title' ? s.label : null
  const run: LiveRun = {
    id: runId,
    shortId: sid,
    agentKind: s.agent,
    deviceName: s.device,
    role: s.role,
    mode: s.mode,
    state,
    stateSince: iso(last?.[0] ?? s.clock0),
    startedAt: iso(s.clock0),
    lastEventAt: iso(a.clock),
    endedAt,
    endReason: endedAt !== null ? 'other' : null,
    stale: false,
    tool: null,
    noteCode: last !== undefined ? noteCode(last[2]) : null,
    attention: endedAt === null && state === 'waiting_input' ? 'needs_you' : null,
    binding: s.spec !== null ? { epic: null, spec: { key: s.spec.key, title: s.spec.title }, taskKey: null, source: 'launch' } : null,
    gates: gateTokens,
    returnedCount: subagents.filter((x) => x.state !== 'running').length,
    subagents: [...running, ...finished],
    specKeys: s.spec !== null ? [s.spec.key] : [],
    label,
    labelSource: s.src === 'name' ? 'explicit' : s.src === 'auto title' ? 'ai' : null,
    // The fallback label is "<agent> · <cwd basename> · <start>": the board names the basename in it.
    cwdBase: s.src === 'fallback' ? (s.label.split(' · ')[1] ?? null) : null,
    stateFlips: a.flips,
    pr,
    ...(runTrail !== null ? { trail: runTrail } : {}),
  }

  const page: LiveEventsPage = { events, nextBefore: null, steps, ...(runTrail !== null ? { runTrail } : {}) }

  const specs: LiveSpec[] = []
  if (s.spec !== null) {
    const status = new Map<string, LiveTaskStatus>()
    for (const i of [...a.tasks].sort((x, y) => x - y)) status.set(s.tasks[i][1], s.tasks[i][3])
    specs.push({
      key: s.spec.key,
      title: s.spec.title,
      epic: null,
      apps: ['store-app'],
      prLinked: pr !== null,
      projectKey: s.spec.key.split('-')[0],
      tasks: s.spec.tasks.map(([key, title], position) => ({
        key,
        title,
        status: status.get(key) ?? 'todo',
        blocked: false,
        position,
        dependsOn: [],
      })),
    })
  }

  return { session: s, n, clock: a.clock, nowMs: dayMs + a.clock * 1000, serverTime: iso(a.clock), run, page, specs }
}
