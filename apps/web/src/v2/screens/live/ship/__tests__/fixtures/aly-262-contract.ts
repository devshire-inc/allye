import type { LiveEventsPage, LiveRun, LiveSpec, LiveStep, LiveSubagent } from '@/types/live.types'

// Synthetic fixture of the Live timeline contract (ALY-262, parsed shapes of `types/live.types.ts`), for ALY-267 AC-55.
// Every object is typed by the contract, so a field beyond it fails the typecheck; `ship-model.test.ts` also walks the
// keys at run time. Ids, keys and phrases are invented: nothing here comes from a session (AC-71).

const at = (minute: number, second = 0) => `2026-01-15T09:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`

const STEP_BASE = {
  subId: null,
  type: 'general-purpose',
  taskKey: null,
  segment: 0,
  attempt: null,
  outcome: 'pass',
  outcomeCode: 'pass',
  phase: null,
  desc: null,
  summary: null,
  next: null,
  checks: null,
  findings: null,
  gate: null,
  trail: null,
} satisfies Partial<LiveStep>

export const CONTRACT_STEPS: LiveStep[] = [
  {
    ...STEP_BASE,
    key: 'row-recon',
    id: 'row-recon',
    agentKey: 'agent-recon',
    role: 'recon',
    state: 'ended',
    startedAt: at(0),
    endedAt: at(2),
    desc: 'Map the code',
    summary: 'Map ready',
    trail: {
      items: [
        { at: at(0, 30), text: 'Read a file' },
        { at: at(1), text: 'Search the code' },
      ],
      verbs: [
        { verb: 'Read', n: 1 },
        { verb: 'Search', n: 1 },
      ],
      count: 2,
    },
  },
  {
    ...STEP_BASE,
    key: 'row-pilot-0',
    id: 'row-pilot-0',
    agentKey: 'agent-pilot',
    role: 'pilot',
    taskKey: 'SAMPLE-7.1',
    state: 'ended',
    startedAt: at(3),
    endedAt: at(6),
    attempt: 0,
    next: 'reviewers',
    checks: { ok: 3, run: 3 },
    trail: { items: [{ at: at(4), text: 'Edit a file' }], verbs: [{ verb: 'Edit', n: 1 }], count: 1 },
  },
  {
    ...STEP_BASE,
    key: 'row-shield-0',
    id: 'row-shield-0',
    agentKey: 'agent-shield',
    role: 'shield',
    taskKey: 'SAMPLE-7.1',
    state: 'ended',
    startedAt: at(6),
    endedAt: at(8),
    next: 'pilot_correction',
    findings: { critical: 0, high: 0, medium: 1, low: 0, info: 0 },
  },
  {
    ...STEP_BASE,
    key: 'row-pilot-1',
    id: 'row-pilot-1',
    agentKey: 'agent-pilot',
    role: 'pilot',
    taskKey: 'SAMPLE-7.1',
    segment: 1,
    attempt: 1,
    state: 'ended',
    startedAt: at(8),
    endedAt: at(10),
    checks: { ok: 3, run: 3 },
    trail: { items: [{ at: at(9), text: 'Run the tests' }], verbs: [{ verb: 'Test', n: 1 }], count: 1 },
  },
  {
    ...STEP_BASE,
    key: 'row-shield-1',
    id: 'row-shield-1',
    agentKey: 'agent-shield',
    role: 'shield',
    segment: 1,
    state: 'ended',
    startedAt: at(11),
    endedAt: at(13),
    gate: 'SHIELD_CLEAR',
  },
  {
    ...STEP_BASE,
    key: 'row-watcher',
    id: 'row-watcher',
    agentKey: 'agent-watcher',
    role: 'watcher',
    state: 'ended',
    startedAt: at(13),
    endedAt: at(15),
    gate: 'WATCHER_APPROVED',
  },
  {
    ...STEP_BASE,
    key: 'row-navigator',
    id: 'row-navigator',
    agentKey: 'agent-navigator',
    role: 'navigator',
    state: 'ended',
    startedAt: at(15),
    endedAt: at(17),
    phase: 'publish',
    outcomeCode: 'ready',
    // An older segment: the API serves its counts, not its phrases.
    trail: { items: [], verbs: [{ verb: 'Publish', n: 4 }], count: 4 },
  },
]

const RUN_BASE = {
  shortId: 'c0de',
  agentKind: 'claude-code',
  deviceName: 'dev-laptop',
  stale: false,
  tool: null,
  noteCode: null,
  attention: null,
  returnedCount: 0,
  subagents: [],
  gates: [],
  label: 'Sample session',
  labelSource: 'explicit',
  cwdBase: 'sample-app',
  stateFlips: 2,
  pr: null,
  trail: null,
} satisfies Partial<LiveRun>

const BINDING: LiveRun['binding'] = {
  epic: null,
  spec: { key: 'SAMPLE-7', title: 'Sample spec' },
  taskKey: 'SAMPLE-7.1',
  source: 'task_start',
}

/** A finished Bridge mission: rounds, both gates, a PR and a needs-input row. */
export const CONTRACT_ENDED_RUN: LiveRun = {
  ...RUN_BASE,
  id: 'run-ended',
  role: 'bridge',
  mode: 'mission',
  state: 'ended',
  stateSince: at(20),
  startedAt: at(0),
  lastEventAt: at(20),
  endedAt: at(20),
  endReason: 'clear',
  noteCode: 'turn_ended',
  binding: BINDING,
  specKeys: ['SAMPLE-7'],
  gates: ['SHIELD_CLEAR', 'WATCHER_APPROVED', 'MISSION_COMPLETE'],
  pr: 512,
}

/** The events of that mission, newest first. */
export const CONTRACT_PAGE: LiveEventsPage = {
  events: [
    { id: 'evt-end', at: at(20), createdAt: at(20), runId: 'run-ended', kind: 'state', state: 'ended' },
    { id: 'evt-gate', at: at(13), createdAt: at(13), runId: 'run-ended', kind: 'gate', gate: 'SHIELD_CLEAR' },
    { id: 'evt-move-3', at: at(12), createdAt: at(12), runId: 'run-ended', kind: 'task', taskKey: 'SAMPLE-7.1', from: 'in_review', to: 'done' },
    { id: 'evt-move-2', at: at(6), createdAt: at(6), runId: 'run-ended', kind: 'task', taskKey: 'SAMPLE-7.1', from: 'in_progress', to: 'in_review' },
    { id: 'evt-ask', at: at(5), createdAt: at(5), runId: 'run-ended', kind: 'state', state: 'waiting_input' },
    { id: 'evt-working', at: at(5, 30), createdAt: at(5, 30), runId: 'run-ended', kind: 'state', state: 'working' },
    { id: 'evt-move-1', at: at(3), createdAt: at(3), runId: 'run-ended', kind: 'task', taskKey: 'SAMPLE-7.1', from: 'todo', to: 'in_progress' },
    { id: 'evt-bind', at: at(0), createdAt: at(0), runId: 'run-ended', kind: 'bind', taskKey: 'SAMPLE-7' },
  ],
  nextBefore: null,
  steps: CONTRACT_STEPS,
  runTrail: null,
  runBinding: BINDING,
}

export const CONTRACT_SPECS: LiveSpec[] = [
  {
    key: 'SAMPLE-7',
    title: 'Sample spec',
    epic: null,
    apps: ['sample-app'],
    prLinked: true,
    projectKey: 'SAMPLE',
    tasks: [
      { key: 'SAMPLE-7.1', title: 'First task', status: 'done', blocked: false, position: 0, dependsOn: [], refs: ['AC-01'] },
      { key: 'SAMPLE-7.2', title: 'Second task', status: 'todo', blocked: false, position: 1, dependsOn: [{ key: 'SAMPLE-7.1', status: 'done' }] },
    ],
  },
]

const SUBAGENT_BASE = {
  type: 'general-purpose',
  outcome: null,
  outcomeCode: null,
  tool: null,
} satisfies Partial<LiveSubagent>

/** A live session with no events page yet: only the snapshot's subagents, and it needs its owner. */
export const CONTRACT_LIVE_RUN: LiveRun = {
  ...RUN_BASE,
  id: 'run-live',
  role: 'bridge',
  mode: 'mission',
  state: 'waiting_input',
  stateSince: at(4),
  startedAt: at(0),
  lastEventAt: at(4),
  endedAt: null,
  endReason: null,
  noteCode: 'permission_prompt',
  attention: 'needs_you',
  binding: BINDING,
  subagents: [
    {
      ...SUBAGENT_BASE,
      id: 'row-live-pilot',
      role: 'pilot',
      taskKey: 'SAMPLE-7.2',
      state: 'running',
      startedAt: at(1),
      endedAt: null,
      agentKey: 'agent-live-pilot',
      segment: 0,
      trail: { items: [{ at: at(2), text: 'Run the build' }], verbs: [{ verb: 'Build', n: 1 }], count: 1 },
    },
  ],
}

/** A plain session: no Bridge, no crew, no spec, its own phrases only. */
export const CONTRACT_PLAIN_RUN: LiveRun = {
  ...RUN_BASE,
  id: 'run-plain',
  role: 'session',
  mode: null,
  state: 'working',
  stateSince: at(1),
  startedAt: at(0),
  lastEventAt: at(2),
  endedAt: null,
  endReason: null,
  binding: null,
  specKeys: [],
  trail: { items: [{ at: at(2), text: 'Edit a file' }], verbs: [{ verb: 'Edit', n: 1 }], count: 1 },
}

const CONTRACT_KEYS = {
  run: 'id shortId agentKind deviceName role mode state stateSince startedAt lastEventAt endedAt endReason stale tool noteCode attention binding gates returnedCount subagents specKeys label labelSource cwdBase stateFlips pr trail'.split(' '),
  step: 'key id subId agentKey role type taskKey segment attempt state outcome outcomeCode phase startedAt endedAt desc summary next checks findings gate trail'.split(' '),
  subagent: 'id type role taskKey state outcome outcomeCode startedAt endedAt tool desc summary attempt next checks findings gate agentKey segment phase trail'.split(' '),
  event: 'id at runId kind state subType outcome taskKey gate tool createdAt subId role from to outcomeCode desc summary attempt next checks findings'.split(' '),
  page: 'events nextBefore steps runTrail runBinding'.split(' '),
  spec: 'key title epic apps prLinked tasks projectKey'.split(' '),
  task: 'key title status blocked position dependsOn refs'.split(' '),
} satisfies Record<string, readonly string[]>

/** Keys the contract does not list, walked at run time: what a test serves is what the API can serve (AC-55). */
export function fieldsBeyondContract({ runs, page, specs }: { runs: readonly LiveRun[]; page: LiveEventsPage; specs: readonly LiveSpec[] }): string[] {
  const extra = (kind: keyof typeof CONTRACT_KEYS, object: object) =>
    Object.keys(object)
      .filter((key) => !CONTRACT_KEYS[kind].includes(key))
      .map((key) => `${kind}.${key}`)
  return [
    ...runs.flatMap((run) => [...extra('run', run), ...run.subagents.flatMap((sub) => extra('subagent', sub))]),
    ...extra('page', page),
    ...(page.steps ?? []).flatMap((step) => extra('step', step)),
    ...page.events.flatMap((event) => extra('event', event)),
    ...specs.flatMap((spec) => [...extra('spec', spec), ...spec.tasks.flatMap((task) => extra('task', task))]),
  ]
}
