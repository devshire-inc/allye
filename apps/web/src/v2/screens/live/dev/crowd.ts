import type { QueryClient } from '@tanstack/react-query'

import { queryKeys } from '@/lib/query-keys'
import type { LiveEventsPage, LiveRun, LiveSnapshot, LiveSpec, LiveSubagent, LiveTaskStatus } from '@/types/live.types'

// Dev-only sessions side by side (ALY-325 AC-01, AC-02, NFR-01): `?crowd=<sessions>` fills the ship with that many live sessions and
// one that ended, all made up here, so nothing in it is a record of anybody's work. With `play` the crew starts, returns and asks in
// turn. Imported only by dev/main.tsx; never part of a build.

const NAMES = ['Invoices', 'Login page', 'Search bar', 'Team invites', 'Price list', 'Export to PDF', 'Weekly report', 'Phone menu']
const ROLES = ['recon', 'architect', 'shield', 'pilot', 'watcher', 'navigator', 'pilot'] as const
const LINES: Record<(typeof ROLES)[number], string[]> = {
  recon: ['Search the code', 'Map the files'],
  architect: ['Write the plan', 'Split the work'],
  shield: ['Check who has access', 'Look for leaks'],
  pilot: ['Build the form', 'Write a test'],
  watcher: ['Check the tests', 'Read the change'],
  navigator: ['Update the guide', 'Add an example'],
}
export const CROWD_MAX = 12
const PLAY_MS = 2600

const uuid = (i: number) => `00000000-0000-4000-8000-${String(700000000000 + i)}`
const iso = (ms: number) => new Date(ms).toISOString()

interface Helper {
  role: (typeof ROLES)[number]
  since: number
  ended: number | null
  n: number
}

interface Session {
  helpers: Helper[]
  asks: boolean
}

export function parseCrowd(value: string | null): number | null {
  const n = value === null || !/^\d{1,2}$/.test(value) ? NaN : Number(value)
  return n >= 1 && n <= CROWD_MAX ? n : null
}

export function createCrowdController(queryClient: QueryClient, count: number) {
  const start = Date.now()
  const sessions: Session[] = Array.from({ length: count }, (_, i) => ({
    asks: i === 1,
    helpers: Array.from({ length: count > 4 ? 5 : 4 - (i % 2) }, (__, k) => ({ role: ROLES[(i * 2 + k) % ROLES.length], since: start - (40 + i * 70 + k * 55) * 1000, ended: null, n: k })),
  }))
  const waves = { at: 0, pr: false }

  function helperOf(i: number, h: Helper): LiveSubagent {
    const id = uuid(1000 + i * 100 + h.n)
    const line = LINES[h.role][h.n % 2]
    return {
      id, agentKey: id, segment: 0, type: `bridge-${h.role}`, role: h.role, taskKey: `ALY-${900 + i}.${(h.n % 5) + 1}`, state: h.ended === null ? 'running' : 'ended',
      outcome: h.ended === null ? null : 'success', outcomeCode: null, startedAt: iso(h.since), endedAt: h.ended === null ? null : iso(h.ended), tool: null,
      desc: line, summary: h.ended === null ? null : 'All checked, nothing open', trail: { items: [{ at: iso(h.since + 1000), text: line, ...(h.ended === null && h.n === 1 ? { tu: `tu-${id}` } : {}) }], verbs: [{ verb: 'Read', n: 3 }], count: 3 },
    }
  }

  const specOf = (i: number): LiveSpec => ({
    key: `ALY-${900 + i}`, title: NAMES[i % NAMES.length], epic: null, apps: [], prLinked: false, projectKey: 'ALY',
    tasks: Array.from({ length: 3 + (i % 4) }, (_, k) => {
      const status: LiveTaskStatus = k < (i % 3) + 1 ? 'done' : k === (i % 3) + 1 ? 'in_progress' : 'todo'
      return { key: `ALY-${900 + i}.${k + 1}`, title: `Part ${k + 1}`, status, blocked: false, position: k, dependsOn: [], refs: [] }
    }),
  })

  function runOf(i: number, ended = false): LiveRun {
    const { helpers, asks } = ended ? { helpers: [], asks: false } : sessions[i]
    const plain = !ended && count > 2 && i === count - 1
    const since = start - (300 + i * 90) * 1000
    return {
      id: uuid(i), shortId: uuid(i).slice(-4), agentKind: 'claude-code', deviceName: 'demo', role: plain ? 'session' : 'bridge', mode: plain ? null : 'mission',
      state: ended ? 'ended' : asks ? 'waiting_input' : 'working', stateSince: iso(since), startedAt: iso(since), lastEventAt: iso(Date.now()), endedAt: ended ? iso(start - 60_000) : null,
      endReason: ended ? 'other' : null, stale: false, tool: null, noteCode: asks ? 'permission_prompt' : null, attention: asks ? 'needs_you' : null,
      binding: plain ? null : { epic: null, spec: { key: `ALY-${900 + i}`, title: NAMES[i % NAMES.length] }, taskKey: null, source: 'launch' },
      gates: [], returnedCount: helpers.filter((h) => h.ended !== null).length, specKeys: plain ? [] : [`ALY-${900 + i}`],
      label: NAMES[i % NAMES.length], labelSource: 'explicit', cwdBase: null, stateFlips: 0, pr: ended ? 41 : waves.pr && i === 0 ? 42 : null,
      subagents: plain
        ? helpers.slice(0, 2).map((h) => ({ ...helperOf(i, h), role: null, type: 'general-purpose', taskKey: null }))
        : helpers.map((h) => helperOf(i, h)),
      trail: { items: [{ at: iso(Date.now() - 9000), text: 'Read the last report' }], verbs: [{ verb: 'Read', n: 8 }], count: 8 },
    }
  }

  const snapshot = (): LiveSnapshot => ({
    serverTime: iso(Date.now()),
    runs: [...sessions.map((_, i) => runOf(i)), runOf(count, true)],
    specs: Array.from({ length: count + 1 }, (_, i) => specOf(i)),
    events: [],
  })
  const write = () => queryClient.setQueryData(queryKeys.live.snapshot(), snapshot())

  /** Something happens in one session after another: a member returns, the next one starts, the question is answered or asked. */
  function advance() {
    waves.at += 1
    const session = sessions[waves.at % count]
    const running = session.helpers.filter((h) => h.ended === null)
    if (waves.at === 3) waves.pr = true
    if (waves.at % 5 === 0) sessions[1 % count].asks = !sessions[1 % count].asks
    else if (waves.at % 2 === 1 && running.length > 1) running[0].ended = Date.now()
    else session.helpers = [...session.helpers.slice(-6), { role: ROLES[waves.at % ROLES.length], since: Date.now(), ended: null, n: session.helpers.length + waves.at }]
    write()
  }

  let timer: ReturnType<typeof setInterval> | null = null
  const pause = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  return {
    current: snapshot,
    runEvents: (runId: string): LiveEventsPage => {
      const run = snapshot().runs.find((candidate) => candidate.id === runId)
      return { events: [], nextBefore: null, steps: run?.subagents.map((s) => ({ key: s.id, id: s.id, subId: null, agentKey: s.agentKey ?? null, role: s.role, type: s.type, taskKey: s.taskKey, segment: 0, attempt: null, state: s.state, outcome: s.outcome, outcomeCode: null, phase: null, startedAt: s.startedAt, endedAt: s.endedAt, desc: s.desc ?? null, summary: s.summary ?? null, next: null, checks: null, findings: null, gate: null, trail: s.trail ?? null })), runTrail: run?.trail ?? null }
    },
    frame: () => waves.at,
    /** One event more, or the answer: `n` is how many to add. */
    seek: async (n: number) => {
      for (let i = 0; i < n; i += 1) advance()
    },
    play: () => {
      if (timer === null) timer = setInterval(advance, PLAY_MS)
    },
    pause,
  }
}
