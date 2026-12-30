import type { LiveEvent, LiveEventsPage, LiveRun, LiveSnapshot, LiveSpec, LiveStep, LiveSubagent } from '@/types/live.types'

const T0 = '2026-10-20T12:00:00.000Z'

export function makeLiveSubagent(over: Partial<LiveSubagent> = {}): LiveSubagent {
  return {
    id: 'sub-1',
    type: 'general-purpose',
    role: 'pilot',
    taskKey: 'ALY-1.1',
    state: 'running',
    outcome: null,
    outcomeCode: null,
    startedAt: T0,
    endedAt: null,
    tool: null,
    ...over,
  }
}

export function makeLiveRun(over: Partial<LiveRun> = {}): LiveRun {
  return {
    id: 'run-1',
    shortId: 'a1b2',
    agentKind: 'claude-code',
    deviceName: 'laptop',
    role: 'bridge',
    mode: null,
    state: 'working',
    stateSince: T0,
    startedAt: T0,
    lastEventAt: T0,
    endedAt: null,
    endReason: null,
    stale: false,
    tool: null,
    noteCode: null,
    attention: null,
    binding: {
      epic: { key: 'ALY-1', title: 'Epic' },
      spec: { key: 'ALY-2', title: 'Spec' },
      taskKey: 'ALY-2.1',
      source: 'task_start',
    },
    gates: [],
    returnedCount: 0,
    subagents: [],
    ...over,
  }
}

export function makeLiveSpec(over: Partial<LiveSpec> = {}): LiveSpec {
  return {
    key: 'ALY-2',
    title: 'Spec',
    epic: { key: 'ALY-1', title: 'Epic' },
    apps: ['allye-app'],
    prLinked: false,
    tasks: [
      {
        key: 'ALY-2.1',
        title: 'First',
        status: 'in_progress',
        blocked: false,
        position: 0,
        dependsOn: [{ key: 'ALY-2.0', status: 'done' }],
      },
    ],
    ...over,
  }
}

export function makeLiveSnapshot(over: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return { serverTime: T0, runs: [makeLiveRun()], specs: [makeLiveSpec()], events: [], ...over }
}

/** A server run id (UUID): `liveService.getRunEvents` refuses anything else (ALY-257 D-08). */
export const LIVE_RUN_UUID = '3f2c9a1e-5b7d-4c8e-9f01-2a3b4c5d6e7f'

/**
 * Hostile agent texts (ALY-259 AC-21, AC-25, NFR-01). Invisible and bidi characters are written only as
 * \u escapes (source-literals guard). Each must reach the DOM as inert text, never as markup.
 */
export const LIVE_HOSTILE_TEXTS = {
  markup: '<img src=x onerror="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)">ALY-1.1</a>',
  bidi: 'Approve \u202Etxt.exe\u202C now \u2066ALY-2.1\u2069 \u200B\u200F\u061C done',
  control: 'line\u0000one\u0007\u001B[31mred\u2028two\u00ADsoft',
  /** 140 code points with no break opportunity: the longest valid text (D-01). */
  unbroken: 'W'.repeat(140),
  /** 140 astral code points (280 UTF-16 units): still valid, counted in code points. */
  astral: '\u{1F680}'.repeat(140),
} as const

/** A finished crew step carrying every ALY-257 D-06 field. */
export function makeLiveReportedSubagent(over: Partial<LiveSubagent> = {}): LiveSubagent {
  return makeLiveSubagent({
    state: 'ended',
    endedAt: '2026-10-20T12:05:00.000Z',
    outcome: 'pass',
    outcomeCode: 'pass',
    desc: 'Implement the events page parser',
    summary: 'Parser done, 12 tests green',
    attempt: 1,
    next: 'reviewers',
    checks: { ok: 4, run: 5 },
    findings: { critical: 0, high: 0, medium: 1, low: 2, info: 0 },
    gate: null,
    ...over,
  })
}

export function makeLiveEvent(over: Partial<LiveEvent> = {}): LiveEvent {
  return {
    id: 'evt-1',
    at: T0,
    createdAt: T0,
    runId: LIVE_RUN_UUID,
    kind: 'sub_start',
    subId: 'sub-1',
    role: 'pilot',
    subType: 'general-purpose',
    taskKey: 'ALY-2.1',
    desc: 'Implement the events page parser',
    ...over,
  }
}

export function makeLiveEventsPage(over: Partial<LiveEventsPage> = {}): LiveEventsPage {
  const t5 = '2026-10-20T12:05:00.000Z'
  const t6 = '2026-10-20T12:06:00.000Z'
  return {
    events: [
      { id: 'evt-3', at: t6, createdAt: t6, runId: LIVE_RUN_UUID, kind: 'task', taskKey: 'ALY-2.1', from: 'in_progress', to: 'in_review' },
      makeLiveEvent({
        id: 'evt-2',
        at: t5,
        createdAt: t5,
        kind: 'sub_stop',
        desc: null,
        outcome: 'pass',
        outcomeCode: 'pass',
        summary: 'Parser done, 12 tests green',
        attempt: 0,
        next: 'reviewers',
        checks: { ok: 5, run: 5 },
        findings: { critical: 0, high: 0, medium: 0, low: 1, info: 0 },
      }),
      makeLiveEvent(),
    ],
    nextBefore: 'eyJydW4iOiJ4In0',
    ...over,
  }
}

/**
 * One parsed step segment of the events page `steps[]` in the final ALY-262 shape: a finished pilot segment 0, row
 * id `sub-1` (the `subId` of `makeLiveEvent` and the `id` of `makeLiveSubagent`) of agent `agent-1`, keyed by its
 * id. Pass `key` with `id` changes (the parser computes it).
 */
export function makeLiveStep(over: Partial<LiveStep> = {}): LiveStep {
  return {
    key: 'sub-1',
    id: 'sub-1',
    subId: null,
    agentKey: 'agent-1',
    role: 'pilot',
    type: 'general-purpose',
    taskKey: 'ALY-2.1',
    segment: 0,
    attempt: 0,
    state: 'ended',
    outcome: 'pass',
    outcomeCode: 'pass',
    phase: null,
    startedAt: T0,
    endedAt: '2026-10-20T12:05:00.000Z',
    desc: 'Implement the events page parser',
    summary: 'Parser done, 12 tests green',
    next: 'reviewers',
    checks: { ok: 5, run: 5 },
    findings: null,
    gate: null,
    trail: null,
    ...over,
  }
}

/**
 * A `live.tool` push as the server sends it (final ALY-262 shape): a subagent push for row
 * `sub-1` of agent `agent-1`, segment 0, with the latest phrase in `activity` and the batch in `phrases`.
 */
export function makeLiveToolPush(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'run-1',
    subagentId: 'sub-1',
    agentKey: 'agent-1',
    segment: 0,
    tool: 'Edit',
    activity: 'Edit live.service.ts',
    phrases: [
      { at: '2026-10-20T12:00:01.000Z', text: 'Read live.types.ts' },
      { at: '2026-10-20T12:00:02.000Z', text: 'Edit live.service.ts' },
    ],
    at: '2026-10-20T12:00:02.000Z',
    ...over,
  }
}
