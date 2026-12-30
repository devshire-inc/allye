// The shape the API serves for a long mission (ALY-267), scrubbed: keys,
// roles, states and order are kept, every text and id is synthetic. It ran `/allye:bridge mission` with 4411 characters
// of arguments, so the plugin's bind (300 at most) never left: the run is `session` with no mode, while its steps carry
// crew roles and task keys. Raw API JSON, so it can go through the service schemas and, in e2e, the real app.

export const MISSION_RUN_ID = '0b5e7a1c-0000-4000-8000-000000008139'
export const MISSION_SPEC_KEY = 'ALY-267'
const T0 = Date.parse('2026-10-30T02:40:00.000Z')
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()

/** Long enough to reach the card, the strip and the tree the way the real title did. */
const SPEC_TITLE = 'App: Live Ship view (version B) on today\'s data'
const TASK_COUNT = 35

type Status = 'todo' | 'in_progress' | 'in_review' | 'done'

function statusOf(n: number): Status {
  if (n <= 27 || n === 32) return 'done'
  return n === 33 ? 'in_progress' : 'todo'
}

function task(n: number) {
  const key = `${MISSION_SPEC_KEY}.${n}`
  const title = n === TASK_COUNT ? 'Update documentation' : `Ship view slice ${n}`
  return { key, title, status: statusOf(n), blocked: false, position: n, dependsOn: [], refs: [] }
}

interface StepInput {
  n: number
  role: string
  task?: number
  start: number
  end: number | null
  segment?: number
  outcome?: string
  desc: string
  summary?: string
  next?: string
}

function step({ n, role, task: taskNumber, start, end, segment = 0, outcome, desc, summary, next }: StepInput) {
  const id = `0b5e7a1c-0000-4000-8000-0000000${String(10000 + n)}`
  return {
    id,
    subId: `agent-${n}`,
    agentKey: `agent-${n}`,
    role,
    type: `allye:bridge-${role}`,
    taskKey: taskNumber === undefined ? null : `${MISSION_SPEC_KEY}.${taskNumber}`,
    segment,
    state: end === null ? 'running' : 'ended',
    outcome: end === null ? null : 'pass',
    outcomeCode: end === null ? null : (outcome ?? 'passed'),
    phase: null,
    startedAt: at(start),
    endedAt: end === null ? null : at(end),
    desc,
    summary: summary ?? null,
    next: next ?? null,
    activityCount: end === null ? 3 : 12,
    activityVerbs: [{ verb: 'Read', n: 6 }, { verb: 'Load', n: 1 }],
    activity: end === null ? [{ at: at(start + 1), text: 'Inspect the navigation and the tab bar' }] : [],
  }
}

/** Planning without keys, then Pilot, Copilot and reviewers per task, a correction round, parallel reviews, one running. */
export const MISSION_STEPS = [
  step({ n: 1, role: 'armorer', start: 0, end: 2, desc: 'Preflight', summary: 'Mission preflight passed; nothing blocks.' }),
  step({ n: 2, role: 'recon', start: 1, end: 8, desc: 'Ship map', summary: 'No exporter exists; task file lists are real.' }),
  step({ n: 3, role: 'strategist', start: 9, end: 21, desc: 'DAG planning', summary: 'Validated the DAG in ordered frontiers.' }),
  step({ n: 4, role: 'pilot', task: 1, start: 22, end: 40, desc: 'ALY-267.1 tokens', summary: 'Tokens and renderer in place.' }),
  step({ n: 5, role: 'copilot', task: 1, start: 41, end: 44, desc: 'ALY-267.1 check', summary: 'Verify commands rerun, all green.' }),
  step({ n: 6, role: 'medic', task: 1, start: 45, end: 52, desc: 'ALY-267.1 review', summary: 'No regression found.' }),
  step({ n: 7, role: 'pilot', task: 27, start: 60, end: 80, desc: 'ALY-267.27 phone layout', summary: 'Phone layout in place.' }),
  step({ n: 8, role: 'copilot', task: 27, start: 81, end: 84, desc: 'ALY-267.27 check', summary: 'Verify commands rerun, all green.' }),
  step({ n: 9, role: 'optimizer', task: 27, start: 85, end: 87, outcome: 'advisory', desc: 'ALY-267.27 duplication gate', summary: 'D-17 clear, two LOW simplifications proposed.' }),
  step({ n: 10, role: 'medic', task: 27, start: 85, end: 93, outcome: 'returned', desc: 'ALY-267.27 phone review', next: 'pilot_correction' }),
  step({ n: 11, role: 'pilot', task: 27, start: 94, end: 110, segment: 1, desc: 'ALY-267.27 corrections', summary: 'Fold target fixed.' }),
  step({ n: 12, role: 'medic', task: 27, start: 111, end: 118, segment: 1, desc: 'ALY-267.27 phone review', summary: 'No regression found.' }),
  step({ n: 13, role: 'pilot', task: 32, start: 120, end: 150, desc: 'ALY-267.32 replay', summary: 'Replay in place.' }),
  step({ n: 14, role: 'pilot', task: 33, start: 800, end: null, desc: 'ALY-267.33 capture set' }),
]

function move(n: number, taskNumber: number, from: Status, to: Status, minutes: number) {
  return {
    id: `0b5e7a1c-0000-4000-8000-0000000${String(20000 + n)}`,
    at: at(minutes),
    runId: MISSION_RUN_ID,
    kind: 'task',
    taskKey: `${MISSION_SPEC_KEY}.${taskNumber}`,
    from,
    to,
  }
}

export const MISSION_EVENTS = [
  move(1, 1, 'todo', 'in_progress', 22),
  move(2, 1, 'in_review', 'done', 52),
  move(3, 27, 'todo', 'in_progress', 60),
  move(4, 27, 'in_progress', 'in_review', 80),
  move(5, 27, 'in_review', 'in_progress', 94),
  move(6, 27, 'in_review', 'done', 118),
  move(7, 33, 'todo', 'in_progress', 800),
]

export const MISSION_SUBAGENT = {
  ...MISSION_STEPS[MISSION_STEPS.length - 1],
  tool: 'Read',
}

/** `GET /api/live`, a second plain session and an ended one beside the mission, as on the phone. */
export function missionSnapshot() {
  const base = {
    agentKind: 'claude-code',
    deviceName: 'omarchy',
    role: 'session',
    mode: null,
    stale: false,
    tool: null,
    noteCode: null,
    attention: null,
    gates: [],
    returnedCount: 0,
    labelSource: null,
    label: null,
    cwdBase: 'wt',
    stateFlips: 12,
    pr: null,
    activity: null,
    endReason: null,
  }
  return {
    serverTime: at(813),
    runs: [
      {
        ...base,
        id: MISSION_RUN_ID,
        shortId: '8139',
        state: 'working',
        stateSince: at(800),
        startedAt: at(0),
        lastEventAt: at(812),
        endedAt: null,
        binding: {
          epic: null,
          spec: { key: MISSION_SPEC_KEY, title: SPEC_TITLE },
          taskKey: null,
          source: 'mcp',
        },
        subagents: [MISSION_SUBAGENT],
        specKeys: [MISSION_SPEC_KEY],
      },
      {
        ...base,
        id: '0b5e7a1c-0000-4000-8000-000000000a1b',
        shortId: '0a1b',
        state: 'idle',
        stateSince: at(700),
        startedAt: at(650),
        lastEventAt: at(700),
        endedAt: null,
        binding: null,
        subagents: [],
        specKeys: [],
      },
    ],
    specs: [
      {
        key: MISSION_SPEC_KEY,
        title: SPEC_TITLE,
        epic: null,
        apps: ['web'],
        prLinked: false,
        tasks: Array.from({ length: TASK_COUNT }, (_, i) => task(i + 1)),
        projectKey: 'ALY',
      },
    ],
    events: [],
  }
}

/** `GET /api/live/runs/:id/events`, the head page. */
export function missionEventsPage() {
  return { events: MISSION_EVENTS, nextBefore: null, steps: MISSION_STEPS }
}
