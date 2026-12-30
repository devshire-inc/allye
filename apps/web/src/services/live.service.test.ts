import axios, { isAxiosError, type AxiosError } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import api from '@/services/api'
import {
  LIVE_TEXT_MAX,
  LIVE_TOOL_ACTIVITY_MAX,
  LiveApiError,
  liveService,
  liveToolSchema,
  liveTrail,
  parseLiveRequestEvent,
} from '@/services/live.service'
import { LIVE_EVENT_KINDS } from '@/types/live.types'
import {
  LIVE_HOSTILE_TEXTS,
  LIVE_RUN_UUID,
  makeLiveEvent,
  makeLiveEventsPage,
  makeLiveReportedSubagent,
  makeLiveRun,
  makeLiveSnapshot,
  makeLiveSpec,
  makeLiveStep,
  makeLiveToolPush,
  makeLiveSubagent,
} from '@/test/fixtures/live'
import {
  LIVE_REQUEST_UUID,
  LIVE_REQUEST_UUID_2,
  makeHighRiskRequest,
  makeLiveRequestChange,
  makeLiveRequestEvent,
  makeLiveRequestSecret,
  makePermissionRequest,
  makeQuestionRequest,
} from '@/test/fixtures/live-requests'

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }))

const get = vi.mocked(api.get)
const post = vi.mocked(api.post)
const del = vi.mocked(api.delete)
const reply = (data: unknown) => get.mockResolvedValueOnce({ data: { data } } as never)

beforeEach(() => vi.clearAllMocks())

describe('liveService.getSnapshot', () => {
  it('parses a valid body from the envelope data and calls GET /api/live', async () => {
    const snapshot = makeLiveSnapshot({
      runs: [makeLiveRun({ subagents: [makeLiveSubagent()], attention: 'needs_you' })],
      events: [{ id: 'e1', at: '2026-10-20T12:00:00.000Z', runId: 'run-1', kind: 'gate', gate: 'shield', taskKey: null }],
    })
    reply(snapshot)
    await expect(liveService.getSnapshot()).resolves.toEqual(snapshot)
    expect(get).toHaveBeenCalledWith('/api/live')
  })

  it('keeps a run whose shortId is null and a subagent whose type is null (ALY-209 AC-01, AC-02)', async () => {
    const snapshot = makeLiveSnapshot({
      runs: [
        makeLiveRun({ id: 'r-null', shortId: null, subagents: [makeLiveSubagent({ type: null, role: null })] }),
        makeLiveRun({ id: 'r-ok', shortId: 'c3d4' }),
      ],
    })
    reply(snapshot)
    const result = await liveService.getSnapshot()
    expect(result.runs.map((r) => r.id)).toEqual(['r-null', 'r-ok'])
    expect(result.runs[0].shortId).toBeNull()
    expect(result.runs[0].subagents[0].type).toBeNull()
  })

  it('ignores unknown extra fields', async () => {
    const snapshot = makeLiveSnapshot()
    reply({ ...snapshot, extra: 1, runs: [{ ...snapshot.runs[0], future: true }] })
    const result = await liveService.getSnapshot()
    expect(result).toEqual(snapshot)
    expect(result.runs[0]).not.toHaveProperty('future')
  })

  it.each([
    ['null binding', null],
    ['hidden binding', { hidden: true as const }],
    [
      'full binding without epic or task',
      { epic: null, spec: { key: 'ALY-2', title: 'S' }, taskKey: null, source: 'x' },
    ],
  ])('accepts %s', async (_name, binding) => {
    const snapshot = makeLiveSnapshot({ runs: [makeLiveRun({ binding })] })
    reply(snapshot)
    await expect(liveService.getSnapshot()).resolves.toEqual(snapshot)
  })

  it('accepts a hidden binding with null taskKeys on subagents and no spec', async () => {
    const snapshot = makeLiveSnapshot({
      runs: [makeLiveRun({ binding: { hidden: true }, subagents: [makeLiveSubagent({ taskKey: null })] })],
      specs: [],
      events: [{ id: 'e1', at: '2026-10-20T12:00:00.000Z', runId: 'run-1', kind: 'bind', taskKey: null }],
    })
    reply(snapshot)
    await expect(liveService.getSnapshot()).resolves.toEqual(snapshot)
  })

  it('keeps unknown endReason, event kind and subagent role instead of failing the snapshot (D-01 additive)', async () => {
    const snapshot = makeLiveSnapshot({
      runs: [makeLiveRun({ endReason: 'future_reason', subagents: [makeLiveSubagent({ role: 'future_role' })] })],
      events: [{ id: 'e1', at: '2026-10-20T12:00:00.000Z', runId: 'run-1', kind: 'future_kind' }],
    })
    reply(snapshot)
    await expect(liveService.getSnapshot()).resolves.toEqual(snapshot)
  })

  it('rejects a hidden binding flag that is not true', async () => {
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), binding: { hidden: false } }] })
    await expect(liveService.getSnapshot()).rejects.toBeInstanceOf(LiveApiError)
  })

  it.each([
    ['missing runs', (s: Record<string, unknown>) => { delete s.runs }],
    ['missing serverTime', (s: Record<string, unknown>) => { delete s.serverTime }],
    ['runs not an array', (s: Record<string, unknown>) => { s.runs = {} }],
    ['bad run role', (s: Record<string, unknown>) => { s.runs = [{ ...makeLiveRun(), role: 'boss' }] }],
    ['bad attention', (s: Record<string, unknown>) => { s.runs = [{ ...makeLiveRun(), attention: 'panic' }] }],
    ['missing run field', (s: Record<string, unknown>) => { s.runs = [{ ...makeLiveRun(), lastEventAt: undefined }] }],
    ['bad task status', (s: Record<string, unknown>) => { s.specs = [{ ...makeLiveSnapshot().specs[0], tasks: [{ key: 'k', title: 't', status: 'x', blocked: false, position: 0, dependsOn: [] }] }] }],
  ])('rejects %s', async (_name, mutate) => {
    const body = { ...makeLiveSnapshot() } as Record<string, unknown>
    mutate(body)
    reply(body)
    await expect(liveService.getSnapshot()).rejects.toBeInstanceOf(LiveApiError)
  })

  it.each([['a string', 'oops'], ['null', null], ['an array', []]])('rejects a non-object body (%s)', async (_n, body) => {
    reply(body)
    await expect(liveService.getSnapshot()).rejects.toBeInstanceOf(LiveApiError)
  })

  it('rejects a body without the envelope data', async () => {
    get.mockResolvedValueOnce({ data: makeLiveSnapshot() } as never)
    await expect(liveService.getSnapshot()).rejects.toBeInstanceOf(LiveApiError)
  })

  it('lets transport errors through unchanged', async () => {
    const err = new Error('boom')
    get.mockRejectedValueOnce(err)
    await expect(liveService.getSnapshot()).rejects.toBe(err)
  })
})

// ALY-259.1: the ALY-257 contract (D-04, D-06, D-08) parsed leniently (AC-21).
describe('liveService.getSnapshot: ALY-257 D-06 read model', () => {
  const T1 = '2026-10-20T12:01:00.000Z'

  it('parses every new field on subagents, runs, specs, tasks and events', async () => {
    const snapshot = makeLiveSnapshot({
      runs: [makeLiveRun({ specKeys: ['ALY-2', 'ALY-9'], subagents: [makeLiveReportedSubagent({ gate: 'SHIELD_CLEAR' })] })],
      specs: [makeLiveSpec({ projectKey: 'ALY', tasks: [{ ...makeLiveSpec().tasks[0], refs: ['AC-01', 'BR-02'] }] })],
      events: makeLiveEventsPage().events,
    })
    reply(snapshot)
    await expect(liveService.getSnapshot()).resolves.toEqual(snapshot)
  })

  it('knows the server task row kind', () => {
    expect(LIVE_EVENT_KINDS).toContain('task')
  })

  it('parses a payload from an older API that has none of the new fields (D-10)', async () => {
    const snapshot = makeLiveSnapshot({
      runs: [makeLiveRun({ subagents: [makeLiveSubagent()] })],
      events: [{ id: 'e1', at: T1, runId: 'run-1', kind: 'sub_start', subType: 'general-purpose', taskKey: null }],
    })
    reply(snapshot)
    const result = await liveService.getSnapshot()
    expect(result).toEqual(snapshot)
    expect(result.runs[0]).not.toHaveProperty('specKeys')
    expect(result.runs[0].subagents[0]).not.toHaveProperty('desc')
  })

  it('turns each malformed new subagent field into null instead of failing the snapshot', async () => {
    const malformed = {
      ...makeLiveSubagent(),
      desc: 42,
      summary: { html: '<b>x</b>' },
      attempt: 3,
      next: 'party',
      checks: { ok: 1 },
      findings: { critical: 0, high: 0, medium: 0, low: 0 },
      gate: 'APPROVED_BY_ME',
    }
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), subagents: [malformed] }] })
    const sub = (await liveService.getSnapshot()).runs[0].subagents[0]
    expect(sub).toMatchObject({ desc: null, summary: null, attempt: null, next: null, checks: null, findings: null, gate: null })
    expect(sub.id).toBe('sub-1')
  })

  it.each([
    ['attempt not an integer', { attempt: 1.5 }, { attempt: null }],
    ['attempt negative', { attempt: -1 }, { attempt: null }],
    ['attempt as string', { attempt: '1' }, { attempt: null }],
    ['checks out of range (all-or-nothing)', { checks: { ok: 100, run: 1 } }, { checks: null }],
    ['checks not integers', { checks: { ok: 1.2, run: 2 } }, { checks: null }],
    ['findings with a negative count', { findings: { critical: -1, high: 0, medium: 0, low: 0, info: 0 } }, { findings: null }],
    ['findings as an array', { findings: [0, 0, 0, 0, 0] }, { findings: null }],
    ['gate in lower case', { gate: 'shield_clear' }, { gate: null }],
    ['next in upper case', { next: 'DONE' }, { next: null }],
    ['explicit nulls', { desc: null, summary: null, attempt: null, next: null, checks: null, findings: null, gate: null }, { desc: null, summary: null, attempt: null, next: null, checks: null, findings: null, gate: null }],
  ])('subagent: %s', async (_name, over, expected) => {
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), subagents: [{ ...makeLiveSubagent(), ...over }] }] })
    const sub = (await liveService.getSnapshot()).runs[0].subagents[0]
    expect(sub).toMatchObject(expected)
  })

  it('keeps valid boundary chips and strips unknown keys inside them', async () => {
    const over = {
      attempt: 2,
      next: 'pilot_correction',
      checks: { ok: 99, run: 99, extra: 1 },
      findings: { critical: 99, high: 0, medium: 0, low: 0, info: 0, extra: 1 },
      gate: 'WATCHER_APPROVED',
    }
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), subagents: [{ ...makeLiveSubagent(), ...over }] }] })
    const sub = (await liveService.getSnapshot()).runs[0].subagents[0]
    expect(sub.checks).toEqual({ ok: 99, run: 99 })
    expect(sub.findings).toEqual({ critical: 99, high: 0, medium: 0, low: 0, info: 0 })
    expect(sub).toMatchObject({ attempt: 2, next: 'pilot_correction', gate: 'WATCHER_APPROVED' })
  })

  it.each([
    ['not an array', 'ALY-2', []],
    ['null', null, []],
    ['non-string items dropped', [1, 'ALY-2', null, 'ALY-3'], ['ALY-2', 'ALY-3']],
    ['capped at 8', ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7', 'A-8', 'A-9', 'A-10'], ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7', 'A-8']],
  ])('run specKeys: %s', async (_name, specKeys, expected) => {
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), specKeys }] })
    expect((await liveService.getSnapshot()).runs[0].specKeys).toEqual(expected)
  })

  // ALY-264 D-04, D-09: the session label fields are optional and lenient (absent on an older API).
  it('parses the run label, labelSource and cwdBase', async () => {
    const run = makeLiveRun({ label: 'Refactor auth', labelSource: 'explicit', cwdBase: 'allye-app' })
    reply({ ...makeLiveSnapshot(), runs: [run] })
    expect((await liveService.getSnapshot()).runs[0]).toMatchObject({ label: 'Refactor auth', labelSource: 'explicit', cwdBase: 'allye-app' })
    reply({ ...makeLiveSnapshot(), runs: [makeLiveRun({ label: 'Auto', labelSource: 'ai', cwdBase: null })] })
    expect((await liveService.getSnapshot()).runs[0]).toMatchObject({ label: 'Auto', labelSource: 'ai', cwdBase: null })
  })

  it('leaves the label fields absent for an older API', async () => {
    reply(makeLiveSnapshot())
    const run = (await liveService.getSnapshot()).runs[0]
    expect(run).not.toHaveProperty('label')
    expect(run).not.toHaveProperty('labelSource')
    expect(run).not.toHaveProperty('cwdBase')
  })

  it.each([
    ['label as a number', { label: 7 }, { label: null }],
    ['label as an object', { label: { html: '<b>x</b>' } }, { label: null }],
    ['labelSource unknown', { labelSource: 'manual' }, { labelSource: null }],
    ['labelSource in upper case', { labelSource: 'EXPLICIT' }, { labelSource: null }],
    ['cwdBase as an array', { cwdBase: ['repo'] }, { cwdBase: null }],
  ])('run label fields: %s parses as null and keeps the snapshot', async (_name, over, expected) => {
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), ...over }] })
    const run = (await liveService.getSnapshot()).runs[0]
    expect(run).toMatchObject(expected)
    expect(run.id).toBe('run-1')
  })

  it('turns a malformed spec projectKey into null and malformed task refs into an array of at most 12 strings', async () => {
    const task = makeLiveSpec().tasks[0]
    const refs = Array.from({ length: 14 }, (_, i) => `AC-${String(i + 1).padStart(2, '0')}`)
    reply({
      ...makeLiveSnapshot(),
      specs: [
        { ...makeLiveSpec(), projectKey: 7, tasks: [{ ...task, refs: 'AC-01' }, { ...task, key: 'ALY-2.2', refs: [...refs, 5] }] },
        { ...makeLiveSpec({ key: 'ALY-3' }), projectKey: null },
      ],
    })
    const { specs } = await liveService.getSnapshot()
    expect(specs[0].projectKey).toBeNull()
    expect(specs[0].tasks[0].refs).toEqual([])
    expect(specs[0].tasks[1].refs).toEqual(refs.slice(0, 12))
    expect(specs[1].projectKey).toBeNull()
  })

  it('turns malformed new event fields into null instead of failing the snapshot', async () => {
    reply({
      ...makeLiveSnapshot(),
      events: [
        {
          ...makeLiveEvent({ kind: 'sub_stop' }),
          createdAt: 'yesterday',
          subId: 9,
          role: ['pilot'],
          from: 'nowhere',
          to: 3,
          outcomeCode: {},
          desc: 1,
          summary: false,
          attempt: 7,
          next: 'later',
          checks: 'all good',
          findings: null,
          future: 'stripped',
        },
      ],
    })
    const [event] = (await liveService.getSnapshot()).events
    expect(event).toMatchObject({
      id: 'evt-1',
      kind: 'sub_stop',
      createdAt: null,
      subId: null,
      role: null,
      from: null,
      to: null,
      outcomeCode: null,
      desc: null,
      summary: null,
      attempt: null,
      next: null,
      checks: null,
      findings: null,
    })
    expect(event).not.toHaveProperty('future')
  })

  it('never keeps an `activity` field from the snapshot: a malformed one is a null trail (ALY-264 D-12)', async () => {
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), activity: 'server', subagents: [{ ...makeLiveSubagent(), activity: 'server' }] }] })
    const run = (await liveService.getSnapshot()).runs[0]
    expect(run).not.toHaveProperty('activity')
    expect(run.subagents[0]).not.toHaveProperty('activity')
    expect(run.trail).toBeNull()
    expect(run.subagents[0].trail).toBeNull()
  })

  it('counts texts in code points: 140 is kept (ASCII or astral), 141 becomes null', async () => {
    reply({
      ...makeLiveSnapshot(),
      runs: [
        {
          ...makeLiveRun(),
          subagents: [
            { ...makeLiveSubagent({ id: 's1' }), desc: LIVE_HOSTILE_TEXTS.unbroken, summary: LIVE_HOSTILE_TEXTS.astral },
            { ...makeLiveSubagent({ id: 's2' }), desc: `${LIVE_HOSTILE_TEXTS.unbroken}W`, summary: `${LIVE_HOSTILE_TEXTS.astral}x` },
          ],
        },
      ],
      events: [{ ...makeLiveEvent(), desc: `${LIVE_HOSTILE_TEXTS.unbroken}W`, summary: LIVE_HOSTILE_TEXTS.unbroken }],
    })
    const { runs, events } = await liveService.getSnapshot()
    expect(LIVE_TEXT_MAX).toBe(140)
    expect(runs[0].subagents[0]).toMatchObject({ desc: LIVE_HOSTILE_TEXTS.unbroken, summary: LIVE_HOSTILE_TEXTS.astral })
    expect(runs[0].subagents[1]).toMatchObject({ desc: null, summary: null })
    expect(events[0]).toMatchObject({ desc: null, summary: LIVE_HOSTILE_TEXTS.unbroken })
  })

  it('keeps hostile texts as inert strings (the render layer escapes and cleans them)', async () => {
    const sub = { ...makeLiveSubagent(), desc: LIVE_HOSTILE_TEXTS.markup.slice(0, 140), summary: LIVE_HOSTILE_TEXTS.bidi }
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), subagents: [sub] }] })
    const parsed = (await liveService.getSnapshot()).runs[0].subagents[0]
    expect(typeof parsed.desc).toBe('string')
    expect(parsed.summary).toBe(LIVE_HOSTILE_TEXTS.bidi)
  })
})

describe('liveService.getRunEvents (ALY-257 D-08)', () => {
  const url = `/api/live/runs/${LIVE_RUN_UUID}/events`

  it('calls GET /api/live/runs/:id/events and parses the envelope', async () => {
    const page = makeLiveEventsPage()
    reply(page)
    await expect(liveService.getRunEvents(LIVE_RUN_UUID)).resolves.toEqual(page)
    expect(get).toHaveBeenCalledWith(url, { params: {} })
  })

  it('accepts a bare body through the same parsing seam', async () => {
    const page = makeLiveEventsPage({ nextBefore: null })
    get.mockResolvedValueOnce({ data: page } as never)
    await expect(liveService.getRunEvents(LIVE_RUN_UUID)).resolves.toEqual(page)
  })

  it('sends before and limit when given and omits a null cursor', async () => {
    reply(makeLiveEventsPage())
    await liveService.getRunEvents(LIVE_RUN_UUID, { before: 'eyJhIjoxfQ', limit: 50 })
    expect(get).toHaveBeenLastCalledWith(url, { params: { before: 'eyJhIjoxfQ', limit: 50 } })
    reply(makeLiveEventsPage())
    await liveService.getRunEvents(LIVE_RUN_UUID, { before: null, limit: 1 })
    expect(get).toHaveBeenLastCalledWith(url, { params: { limit: 1 } })
  })

  it.each([
    ['a non-UUID id', 'run-1', {}],
    ['a path traversal id', '../../admin', {}],
    ['an empty id', '', {}],
    ['limit 0', LIVE_RUN_UUID, { limit: 0 }],
    ['limit 101', LIVE_RUN_UUID, { limit: 101 }],
    ['a fractional limit', LIVE_RUN_UUID, { limit: 1.5 }],
    ['an empty cursor', LIVE_RUN_UUID, { before: '' }],
    ['a cursor outside base64url', LIVE_RUN_UUID, { before: 'a/b?c=d' }],
  ])('rejects %s with LiveApiError and sends nothing', async (_name, runId, params) => {
    await expect(liveService.getRunEvents(runId, params)).rejects.toBeInstanceOf(LiveApiError)
    expect(get).not.toHaveBeenCalled()
  })

  it.each([
    ['a string body', 'oops'],
    ['a null body', null],
    ['events not an array', { events: {}, nextBefore: null }],
    ['nextBefore missing', { events: [] }],
    ['nextBefore a number', { events: [], nextBefore: 3 }],
    ['an event without id', { events: [{ at: '2026-10-20T12:00:00.000Z', runId: LIVE_RUN_UUID, kind: 'bind' }], nextBefore: null }],
  ])('rejects %s with LiveApiError', async (_name, body) => {
    reply(body)
    await expect(liveService.getRunEvents(LIVE_RUN_UUID)).rejects.toBeInstanceOf(LiveApiError)
  })

  it('strips unknown keys and turns malformed new fields into null', async () => {
    reply({ events: [{ ...makeLiveEvent(), desc: 5, attempt: 'two', extra: true }], nextBefore: null, total: 9 })
    const page = await liveService.getRunEvents(LIVE_RUN_UUID)
    expect(page).not.toHaveProperty('total')
    expect(page.events[0]).not.toHaveProperty('extra')
    expect(page.events[0]).toMatchObject({ id: 'evt-1', desc: null, attempt: null })
  })

  it('lets HTTP errors (404 RUN_NOT_FOUND, 429) through unchanged', async () => {
    const err = Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: { code: 'RUN_NOT_FOUND' } } })
    get.mockRejectedValueOnce(err)
    await expect(liveService.getRunEvents(LIVE_RUN_UUID)).rejects.toBe(err)
  })
})

describe('liveToolSchema activity bound (ALY-257 D-01: 140 code points)', () => {
  const push = (activity: unknown) => ({ runId: 'run-1', subagentId: null, tool: 'Bash', activity, at: '2026-10-20T12:00:00.000Z' })

  it('accepts 140 code points, ASCII or astral', () => {
    expect(LIVE_TOOL_ACTIVITY_MAX).toBe(LIVE_TEXT_MAX)
    expect(liveToolSchema.safeParse(push(LIVE_HOSTILE_TEXTS.unbroken)).success).toBe(true)
    expect(liveToolSchema.safeParse(push(LIVE_HOSTILE_TEXTS.astral)).success).toBe(true)
  })

  it('rejects 141 code points', () => {
    expect(liveToolSchema.safeParse(push(`${LIVE_HOSTILE_TEXTS.unbroken}W`)).success).toBe(false)
    expect(liveToolSchema.safeParse(push(`${LIVE_HOSTILE_TEXTS.astral}x`)).success).toBe(false)
  })
})

// ALY-264.11 (D-05, D-06, D-09, D-17, D-22; ALY-262 AC-09..AC-16): every new field optional and lenient.
describe('ALY-262 additions: steps[], trails, stateFlips, pr, phase and codes', () => {
  const T1 = '2026-10-20T12:01:00.000Z'
  const T2 = '2026-10-20T12:02:00.000Z'
  const T5 = '2026-10-20T12:05:00.000Z'
  const T0 = '2026-10-20T12:00:00.000Z'
  /** A step segment as the server sends it (final ALY-262 field names). */
  const rawStep = (over: Record<string, unknown> = {}) => ({
    id: 'sub-1',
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
    endedAt: T5,
    desc: 'Implement the events page parser',
    summary: 'Parser done, 12 tests green',
    next: 'reviewers',
    checks: { ok: 5, run: 5 },
    findings: null,
    gate: null,
    ...over,
  })
  const pageWith = (over: Record<string, unknown>) => ({ events: [], nextBefore: null, ...over })
  const stepsOf = async (steps: unknown) => {
    reply(pageWith({ steps }))
    return (await liveService.getRunEvents(LIVE_RUN_UUID)).steps
  }
  const trailOf = async (fields: Record<string, unknown>) => (await stepsOf([rawStep(fields)]))?.[0]?.trail

  it('an older API page (no steps, no run trail) parses exactly as today (D-09, D-17)', async () => {
    const page = makeLiveEventsPage()
    reply(page)
    const parsed = await liveService.getRunEvents(LIVE_RUN_UUID)
    expect(parsed).toEqual(page)
    expect(parsed).not.toHaveProperty('steps')
    expect(parsed).not.toHaveProperty('runTrail')
  })

  it('parses steps[] with every field; the server activity list becomes the client trail, never `activity`', async () => {
    const steps = await stepsOf([
      rawStep({
        activity: [{ at: T1, text: 'Read spec ALY-2' }, { at: T2, text: 'Edit live.service.ts' }],
        activityCount: 7,
        activityVerbs: [{ verb: 'Read', n: 4 }, { verb: 'Edit', n: 3 }],
        extra: 'stripped',
      }),
    ])
    expect(steps).toEqual([
      makeLiveStep({
        trail: {
          items: [{ at: T1, text: 'Read spec ALY-2' }, { at: T2, text: 'Edit live.service.ts' }],
          verbs: [{ verb: 'Read', n: 4 }, { verb: 'Edit', n: 3 }],
          count: 7,
        },
      }),
    ])
    expect(steps?.[0]).not.toHaveProperty('activity')
    expect(steps?.[0]).not.toHaveProperty('activityCount')
    expect(steps?.[0]).not.toHaveProperty('extra')
  })

  it('accepts the {items, verbs} activity shape; the count falls back to the verb sum', async () => {
    const trail = await trailOf({ activity: { items: [{ at: T1, text: 'Run vitest' }], verbs: [{ verb: 'Run', n: 2 }, { verb: 'Test', n: 1 }] } })
    expect(trail).toEqual({ items: [{ at: T1, text: 'Run vitest' }], verbs: [{ verb: 'Run', n: 2 }, { verb: 'Test', n: 1 }], count: 3 })
  })

  it('an ended segment with counts and verbs but no list has a trail without items', async () => {
    expect(await trailOf({ activityCount: 12, activityVerbs: [{ verb: 'Read', n: 12 }] })).toEqual({ items: [], verbs: [{ verb: 'Read', n: 12 }], count: 12 })
  })

  it('no activity field gives a null trail; a null activity (Detailed Live off) too', async () => {
    expect(await trailOf({})).toBeNull()
    expect(await trailOf({ activity: null })).toBeNull()
  })

  it.each([
    ['activity as a number', { activity: 42 }, null],
    ['activity as a string', { activity: 'Read a file' }, null],
    ['activity items malformed one by one', { activity: [{ at: T1, text: 'ok' }, { at: 'yesterday', text: 'bad at' }, { at: T2 }, 'bare', null, { at: T2, text: 7 }] }, { items: [{ at: T1, text: 'ok' }], verbs: [], count: null }],
    ['unknown verbs counted as Other, merged in first-occurrence order', { activityVerbs: [{ verb: 'Draft', n: 2 }, { verb: 'Read', n: 1 }, { verb: 'Scan', n: 3 }] }, { items: [], verbs: [{ verb: 'Other', n: 5 }, { verb: 'Read', n: 1 }], count: 6 }],
    ['malformed verb entries dropped', { activityVerbs: [{ verb: 'Read', n: 0 }, { verb: 'Edit', n: 1.5 }, { verb: 3, n: 1 }, { verb: 'Run', n: 2 }] }, { items: [], verbs: [{ verb: 'Run', n: 2 }], count: 2 }],
    ['a malformed count falls back to the verb sum', { activityCount: -1, activityVerbs: [{ verb: 'Read', n: 2 }] }, { items: [], verbs: [{ verb: 'Read', n: 2 }], count: 2 }],
    ['a count over 1e6 falls back to null without verbs', { activityCount: 1_000_001 }, null],
    ['a count of 0 with empty verbs (purged)', { activityCount: 0, activityVerbs: [] }, { items: [], verbs: [], count: 0 }],
  ])('trail: %s', async (_name, fields, expected) => {
    expect(await trailOf(fields)).toEqual(expected)
  })

  it('keeps the newest 50 items and cuts a text at 140 code points', async () => {
    const items = Array.from({ length: 55 }, (_, i) => ({ at: T1, text: `phrase ${i}` }))
    const trail = await trailOf({ activity: [...items, { at: T2, text: `${LIVE_HOSTILE_TEXTS.astral}x` }] })
    expect(trail?.items).toHaveLength(50)
    expect(trail?.items[0].text).toBe('phrase 6')
    expect(trail?.items[49].text).toBe(LIVE_HOSTILE_TEXTS.astral)
  })

  it('keeps hostile phrase texts as inert strings (the model cleans them with agentText)', async () => {
    const trail = await trailOf({ activity: [{ at: T1, text: LIVE_HOSTILE_TEXTS.bidi }] })
    expect(trail?.items[0].text).toBe(LIVE_HOSTILE_TEXTS.bidi)
  })

  it('step key: the server id, else agentKey#segment, else a legacy subId#segment, else role@startedAt#segment', async () => {
    const steps = await stepsOf([
      rawStep({ id: 'step-9', segment: 1 }),
      rawStep({ id: undefined, segment: 2 }),
      rawStep({ id: undefined, agentKey: undefined, subId: 'legacy-1', segment: 3 }),
      rawStep({ id: undefined, agentKey: undefined, segment: 1 }),
      rawStep({ id: null, agentKey: null, role: null }),
    ])
    expect(steps?.map((s) => s.key)).toEqual(['step-9', 'agent-1#2', 'legacy-1#3', `pilot@${T0}#1`, `crew@${T0}#0`])
  })

  // The API serves a segment as {id: row id, agentKey: agent id, segment} (ALY-262.7).
  it('parses agentKey on steps and subagents; the key is the id, else agentKey with the segment', async () => {
    const steps = await stepsOf([
      rawStep({ id: 'row-0', agentKey: 'agent-a' }),
      rawStep({ id: undefined, agentKey: 'agent-a', segment: 1 }),
      rawStep({ id: undefined, agentKey: 7, segment: 2 }),
    ])
    expect(steps?.map((s) => [s.key, s.agentKey])).toEqual([['row-0', 'agent-a'], ['agent-a#1', 'agent-a'], [`pilot@${T0}#2`, null]])
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), subagents: [{ ...makeLiveSubagent({ id: 'row-1' }), agentKey: 'agent-a', segment: 1 }, { ...makeLiveSubagent({ id: 'row-2' }), agentKey: ['x'] }] }] })
    const [a, b] = (await liveService.getSnapshot()).runs[0].subagents
    expect(a).toMatchObject({ id: 'row-1', agentKey: 'agent-a', segment: 1 })
    expect(b.agentKey).toBeNull()
  })

  it('keeps two steps of one page that share a key but differ, with an index suffix', async () => {
    const steps = await stepsOf([
      rawStep({ id: null, agentKey: null, desc: 'First pilot' }),
      rawStep({ id: null, agentKey: null, desc: 'Second pilot' }),
      rawStep({ id: null, agentKey: null, desc: 'Third pilot' }),
    ])
    expect(steps?.map((s) => [s.key, s.desc])).toEqual([
      [`pilot@${T0}#0`, 'First pilot'],
      [`pilot@${T0}#0~1`, 'Second pilot'],
      [`pilot@${T0}#0~2`, 'Third pilot'],
    ])
  })

  it.each([
    ['absent', undefined, 0],
    ['a string', '1', 0],
    ['negative', -1, 0],
    ['fractional', 1.5, 0],
    ['valid', 3, 3],
  ])('step segment: %s', async (_name, segment, expected) => {
    const steps = await stepsOf([rawStep({ segment })])
    expect(steps?.[0].segment).toBe(expected)
  })

  it('phase stage/publish and outcomeCode ready/approved are kept; an unknown phase is null', async () => {
    const steps = await stepsOf([
      rawStep({ role: 'navigator', phase: 'stage', outcomeCode: 'ready' }),
      rawStep({ role: 'navigator', segment: 1, phase: 'publish', outcomeCode: 'approved' }),
      rawStep({ segment: 2, phase: 'deploy' }),
    ])
    expect(steps?.map((s) => [s.phase, s.outcomeCode])).toEqual([['stage', 'ready'], ['publish', 'approved'], [null, 'pass']])
  })

  it('drops one malformed step and keeps the page and the other steps', async () => {
    const steps = await stepsOf([rawStep({ startedAt: 'yesterday' }), rawStep({ state: 'zombie' }), null, 'step', rawStep({ id: 'row-1', segment: 1 }), rawStep({ desc: 5, attempt: 9 })])
    expect(steps?.map((s) => s.key)).toEqual(['row-1', 'sub-1'])
    expect(steps?.[1]).toMatchObject({ desc: null, attempt: null })
  })

  it('a steps value that is not a list counts as absent (older behaviour)', async () => {
    expect(await stepsOf({ 0: rawStep() })).toBeUndefined()
    expect(await stepsOf([])).toEqual([])
  })

  it('parses the run trail of the page (run.activity) and leaves it absent when the page has none', async () => {
    reply(pageWith({ run: { activity: [{ at: T1, text: 'Reading spec context' }], activityCount: 1, activityVerbs: [{ verb: 'Read', n: 1 }] } }))
    const page = await liveService.getRunEvents(LIVE_RUN_UUID)
    expect(page.runTrail).toEqual({ items: [{ at: T1, text: 'Reading spec context' }], verbs: [{ verb: 'Read', n: 1 }], count: 1 })
    expect(page).not.toHaveProperty('run')
    reply(pageWith({ run: { activity: null } }))
    expect((await liveService.getRunEvents(LIVE_RUN_UUID)).runTrail).toBeNull()
    reply(pageWith({ run: 'x' }))
    expect(await liveService.getRunEvents(LIVE_RUN_UUID)).not.toHaveProperty('runTrail')
  })

  it('parses the run binding of the page (run.binding, the snapshot schema); malformed is null, absent stays absent', async () => {
    const binding = { epic: null, spec: { key: 'ALY-264', title: 'Live fixes' }, taskKey: 'ALY-264.11', source: 'task_start' }
    reply(pageWith({ run: { stateFlips: 2, activity: null, binding: { ...binding, extra: 'x' }, pr: null } }))
    expect((await liveService.getRunEvents(LIVE_RUN_UUID)).runBinding).toEqual(binding)
    reply(pageWith({ run: { binding: { hidden: true } } }))
    expect((await liveService.getRunEvents(LIVE_RUN_UUID)).runBinding).toEqual({ hidden: true })
    reply(pageWith({ run: { binding: null } }))
    expect((await liveService.getRunEvents(LIVE_RUN_UUID)).runBinding).toBeNull()
    reply(pageWith({ run: { binding: { spec: 'ALY-264' } } }))
    expect((await liveService.getRunEvents(LIVE_RUN_UUID)).runBinding).toBeNull()
    reply(pageWith({ run: { stateFlips: 1 } }))
    expect(await liveService.getRunEvents(LIVE_RUN_UUID)).not.toHaveProperty('runBinding')
    reply(makeLiveEventsPage())
    expect(await liveService.getRunEvents(LIVE_RUN_UUID)).not.toHaveProperty('runBinding')
  })

  it('parses a page copied from the api-reference shape, field names exactly (steps[] and run)', async () => {
    const binding = { epic: { key: 'ALY-261', title: 'Live fixes' }, spec: { key: 'ALY-264', title: 'App: Live fixes' }, taskKey: 'ALY-264.11', source: 'task_start' }
    reply({
      events: [],
      nextBefore: null,
      steps: [
        {
          id: 'row-1', agentKey: 'a1b2c3', segment: 1, type: 'allye:bridge-pilot', role: 'pilot', taskKey: 'ALY-264.11',
          state: 'running', outcome: null, outcomeCode: null, phase: null, attempt: 1, next: null, checks: null, findings: null, gate: null,
          desc: 'Align the parser', summary: null, startedAt: T1, endedAt: null,
          activity: [{ at: T2, text: 'Edit live.service.ts' }], activityCount: 3, activityVerbs: [{ verb: 'Read', n: 2 }, { verb: 'Edit', n: 1 }],
        },
        {
          id: 'row-0', agentKey: 'a1b2c3', segment: 0, type: 'allye:bridge-navigator', role: 'navigator', taskKey: null,
          state: 'ended', outcome: 'pass', outcomeCode: 'ready', phase: 'stage', attempt: 0, next: 'reviewers', checks: { ok: 2, run: 2 },
          findings: null, gate: null, desc: null, summary: null, startedAt: T0, endedAt: T1, activityCount: 0, activityVerbs: [],
        },
      ],
      run: { stateFlips: 4, activity: [{ at: T1, text: 'Read spec ALY-264' }], binding, pr: 206 },
    })
    const page = await liveService.getRunEvents(LIVE_RUN_UUID)
    expect(page.steps).toEqual([
      makeLiveStep({
        key: 'row-1', id: 'row-1', agentKey: 'a1b2c3', segment: 1, type: 'allye:bridge-pilot', taskKey: 'ALY-264.11', state: 'running',
        outcome: null, outcomeCode: null, attempt: 1, next: null, checks: null, desc: 'Align the parser', summary: null, startedAt: T1, endedAt: null,
        trail: { items: [{ at: T2, text: 'Edit live.service.ts' }], verbs: [{ verb: 'Read', n: 2 }, { verb: 'Edit', n: 1 }], count: 3 },
      }),
      makeLiveStep({
        key: 'row-0', id: 'row-0', agentKey: 'a1b2c3', segment: 0, type: 'allye:bridge-navigator', role: 'navigator', taskKey: null,
        outcomeCode: 'ready', phase: 'stage', checks: { ok: 2, run: 2 }, desc: null, summary: null, startedAt: T0, endedAt: T1,
        trail: { items: [], verbs: [], count: 0 },
      }),
    ])
    expect(page.runTrail).toEqual({ items: [{ at: T1, text: 'Read spec ALY-264' }], verbs: [], count: null })
    expect(page.runBinding).toEqual(binding)
    expect(page.nextBefore).toBeNull()
  })

  it('snapshot: run stateFlips, pr and trail parse; the server activity list never becomes the client activity', async () => {
    reply({
      ...makeLiveSnapshot(),
      runs: [{ ...makeLiveRun(), stateFlips: 14, pr: 194, activity: [{ at: T1, text: 'Reading spec context' }], activityCount: 1 }],
    })
    const run = (await liveService.getSnapshot()).runs[0]
    expect(run).toMatchObject({ stateFlips: 14, pr: 194, trail: { items: [{ at: T1, text: 'Reading spec context' }], verbs: [], count: 1 } })
    expect(run).not.toHaveProperty('activity')
  })

  it('snapshot: an older API leaves stateFlips, pr, trail, segment and phase absent', async () => {
    reply(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent()] })] }))
    const run = (await liveService.getSnapshot()).runs[0]
    for (const key of ['stateFlips', 'pr', 'trail']) expect(run).not.toHaveProperty(key)
    for (const key of ['segment', 'phase', 'trail']) expect(run.subagents[0]).not.toHaveProperty(key)
  })

  it.each([
    ['pr 0', { pr: 0 }, { pr: null }],
    ['pr 1', { pr: 1 }, { pr: 1 }],
    ['pr 9999999', { pr: 9_999_999 }, { pr: 9_999_999 }],
    ['pr 10000000', { pr: 10_000_000 }, { pr: null }],
    ['pr fractional', { pr: 12.5 }, { pr: null }],
    ['pr as a string', { pr: '194' }, { pr: null }],
    ['stateFlips negative', { stateFlips: -1 }, { stateFlips: null }],
    ['stateFlips as a string', { stateFlips: '3' }, { stateFlips: null }],
    ['stateFlips 0', { stateFlips: 0 }, { stateFlips: 0 }],
  ])('snapshot run: %s', async (_name, over, expected) => {
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), ...over }] })
    const run = (await liveService.getSnapshot()).runs[0]
    expect(run).toMatchObject(expected)
    expect(run.id).toBe('run-1')
  })

  it('snapshot subagent: segment, phase and trail parse leniently; the server activity never lands in `activity`', async () => {
    const subagents = [
      { ...makeLiveSubagent({ id: 's1' }), segment: 1, phase: 'stage', activity: [{ at: T1, text: 'Stage the docs' }] },
      { ...makeLiveSubagent({ id: 's2' }), segment: 'x', phase: 'deploy', activity: 'server text' },
    ]
    reply({ ...makeLiveSnapshot(), runs: [{ ...makeLiveRun(), subagents }] })
    const [s1, s2] = (await liveService.getSnapshot()).runs[0].subagents
    expect(s1).toMatchObject({ segment: 1, phase: 'stage', trail: { items: [{ at: T1, text: 'Stage the docs' }], verbs: [], count: null } })
    expect(s1).not.toHaveProperty('activity')
    expect(s2).toMatchObject({ phase: null, trail: null })
    expect(s2.segment ?? null).toBeNull()
    expect(s2).not.toHaveProperty('activity')
  })
})

describe('liveToolSchema: the final ALY-262 push (phrases, agentKey, segment)', () => {
  const at = '2026-10-20T12:00:00.000Z'
  const later = '2026-10-20T12:00:01.000Z'
  const parse = (over: Record<string, unknown>) => liveToolSchema.safeParse({ runId: 'run-1', subagentId: 'sub-1', tool: 'Bash', at, ...over })

  it('parses a push copied from the api-reference shape, field names exactly', () => {
    const parsed = liveToolSchema.safeParse(makeLiveToolPush({ extra: 'stripped' }))
    expect(parsed.success && parsed.data).toEqual({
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
    })
  })

  it('a main-session push has no agentKey nor segment', () => {
    const { agentKey: _agentKey, segment: _segment, ...main } = makeLiveToolPush({ subagentId: null })
    const parsed = liveToolSchema.safeParse(main)
    if (!parsed.success) throw new Error('rejected')
    expect(parsed.data.subagentId).toBeNull()
    expect(parsed.data).not.toHaveProperty('agentKey')
    expect(parsed.data).not.toHaveProperty('segment')
  })

  it('an older server (activity only): the string is the one phrase at the push time and stays the activity', () => {
    const parsed = parse({ activity: 'Run vitest' })
    expect(parsed.success && parsed.data).toMatchObject({ activity: 'Run vitest', phrases: [{ at, text: 'Run vitest' }] })
  })

  it('phrases keep their order and times (the push time when malformed), cut texts at 140 and keep the newest 50', () => {
    const many = Array.from({ length: 52 }, (_, i) => ({ at: later, text: `p${i}` }))
    const parsed = parse({ activity: 'p51', phrases: [...many, { at: 'nope', text: `${'z'.repeat(140)}TAIL` }, { text: 5 }, null] })
    if (!parsed.success) throw new Error('rejected')
    expect(parsed.data.phrases).toHaveLength(50)
    expect(parsed.data.phrases?.[0]).toEqual({ at: later, text: 'p3' })
    expect(parsed.data.phrases?.[49]).toEqual({ at, text: 'z'.repeat(140) })
    expect(parsed.data.activity).toBe('p51')
  })

  it('without activity the newest phrase is the activity; a malformed phrases list counts as absent', () => {
    const parsed = parse({ activity: null, phrases: [{ at, text: 'Read a' }, { at: later, text: 'Edit b' }] })
    expect(parsed.success && parsed.data.activity).toBe('Edit b')
    const malformed = parse({ activity: 'Run vitest', phrases: 'Run vitest' })
    expect(malformed.success && malformed.data.phrases).toEqual([{ at, text: 'Run vitest' }])
  })

  it('a malformed agentKey is null and a malformed segment is absent; the push still parses', () => {
    const parsed = parse({ activity: 'x', agentKey: 7, segment: -1 })
    if (!parsed.success) throw new Error('rejected')
    expect(parsed.data.agentKey).toBeNull()
    expect(parsed.data.segment).toBeUndefined()
  })

  it('null, absent and empty phrases carry no phrase (Detailed Live off)', () => {
    for (const over of [{ activity: null }, {}, { activity: null, phrases: [] }]) {
      const parsed = parse(over)
      expect(parsed.success && (parsed.data.activity ?? null)).toBeNull()
      expect(parsed.success && parsed.data.phrases).toEqual([])
    }
  })

  it('rejects a non-string activity whole (a list is not the contract)', () => {
    expect(parse({ activity: 42 }).success).toBe(false)
    expect(parse({ activity: { text: 'x' } }).success).toBe(false)
    expect(parse({ activity: ['Read a'] }).success).toBe(false)
  })
})

describe('liveService.getRunRequests (ALY-270)', () => {
  const body = (requests: unknown[]) => ({ data: { data: { requests } } }) as never

  it('reads GET /api/live/runs/:id/requests and returns the wire rows from the envelope', async () => {
    const rows = [makeQuestionRequest(), makePermissionRequest({ id: LIVE_REQUEST_UUID_2 }), makeHighRiskRequest()]
    get.mockResolvedValueOnce(body(rows))
    await expect(liveService.getRunRequests(LIVE_RUN_UUID)).resolves.toEqual(rows)
    expect(get).toHaveBeenCalledWith(`/api/live/runs/${LIVE_RUN_UUID}/requests`)
  })

  it('drops an unknown or malformed row and keeps the others, without throwing (AC-13)', async () => {
    const good = makePermissionRequest()
    get.mockResolvedValueOnce(
      body([
        null,
        'x',
        { id: 'not-a-uuid' },
        makePermissionRequest({ state: 'future' as never }),
        makePermissionRequest({ kind: 'future' as never }),
        makeQuestionRequest({ questions: [{ question: 'No options', options: 'x' as never }] }),
        good,
      ]),
    )
    await expect(liveService.getRunRequests(LIVE_RUN_UUID)).resolves.toEqual([good])
  })

  it('keeps a row whose optional parts are absent or malformed: lenient decision, audit, nonce and hash (D-06)', async () => {
    const row = makePermissionRequest({
      decision: 'x' as never,
      audit: [{ event: 'future' }, null, { event: 'opened', at: '2026-10-30T12:00:00.000Z', actor: 'plugin', device: 7, latencyMs: 'x', clientKind: 'web' }] as never,
      nonce: 5 as never,
      hash: 'short',
    })
    get.mockResolvedValueOnce(body([row]))
    const [parsed] = await liveService.getRunRequests(LIVE_RUN_UUID)
    expect(parsed.decision).toEqual({ summary: null })
    expect(parsed.audit).toEqual([{ event: 'opened', at: '2026-10-30T12:00:00.000Z', actor: 'plugin', device: null, latencyMs: null, clientKind: 'web' }])
    expect(parsed.nonce).toBeUndefined()
    expect(parsed.hash).toBeUndefined()
  })

  it('keeps options, optionsPartial and decision.option from the list (ALY-291 AC-13)', async () => {
    const chosen = { id: 'allow_once', label: 'Yes', scope: 'once' }
    const row = makePermissionRequest({ options: [chosen, { id: 'x', label: 'Other', scope: 'a-new-scope' }], optionsPartial: true, decision: { summary: 'allow', option: chosen } })
    get.mockResolvedValueOnce(body([row]))
    const [parsed] = await liveService.getRunRequests(LIVE_RUN_UUID)
    expect(parsed.options).toEqual(row.options)
    expect(parsed.optionsPartial).toBe(true)
    expect(parsed.decision).toEqual({ summary: 'allow', option: chosen })
  })

  it('keeps options null as null, and leaves an absent field absent', async () => {
    get.mockResolvedValueOnce(body([makePermissionRequest({ options: null }), makePermissionRequest()]))
    const [a, b] = await liveService.getRunRequests(LIVE_RUN_UUID)
    expect(a.options).toBeNull()
    expect('options' in b && b.options !== undefined).toBe(false)
    expect(b.optionsPartial).toBeUndefined()
  })

  it('drops a malformed options field or entry without dropping the row (AC-13)', async () => {
    const good = { id: 'deny', label: 'No', scope: 'once' }
    get.mockResolvedValueOnce(
      body([
        makePermissionRequest({ options: 'x' as never }),
        makePermissionRequest({ options: [good, { id: 1, label: 'x', scope: 's' }, null, { id: 'a', label: 'b' }] as never }),
      ]),
    )
    const [a, b] = await liveService.getRunRequests(LIVE_RUN_UUID)
    expect(a.options).toBeUndefined()
    expect(b.options).toEqual([good])
  })

  it('drops a malformed optionsPartial, and a malformed decision.option keeps decision.summary (AC-13)', async () => {
    get.mockResolvedValueOnce(
      body([
        makePermissionRequest({ optionsPartial: 'yes' as never, decision: { summary: 'allow', option: { id: 'a', label: 7, scope: 's' } } as never }),
        makePermissionRequest({ decision: { summary: 'deny', option: 'x' } as never }),
      ]),
    )
    const [a, b] = await liveService.getRunRequests(LIVE_RUN_UUID)
    expect(a.optionsPartial).toBeUndefined()
    expect(a.decision).toEqual({ summary: 'allow' })
    expect(b.decision).toEqual({ summary: 'deny' })
  })

  it('keeps decision.option when decision.summary is malformed', async () => {
    const chosen = { id: 'deny', label: 'No', scope: 'once' }
    get.mockResolvedValueOnce(body([makePermissionRequest({ decision: { summary: 5, option: chosen } as never })]))
    const [parsed] = await liveService.getRunRequests(LIVE_RUN_UUID)
    expect(parsed.decision).toEqual({ summary: null, option: chosen })
  })

  it('never keeps a nonce inside an audit entry', async () => {
    get.mockResolvedValueOnce(
      body([makePermissionRequest({ audit: [{ event: 'opened', at: '2026-10-30T12:00:00.000Z', actor: 'plugin', device: null, latencyMs: null, nonce: 'leak' }] as never })]),
    )
    const [parsed] = await liveService.getRunRequests(LIVE_RUN_UUID)
    expect(JSON.stringify(parsed.audit)).not.toContain('leak')
  })

  it('refuses a body with no list, and a non-UUID run id before any request', async () => {
    get.mockResolvedValueOnce({ data: '<html>' } as never)
    await expect(liveService.getRunRequests(LIVE_RUN_UUID)).rejects.toBeInstanceOf(LiveApiError)
    get.mockClear()
    await expect(liveService.getRunRequests('../users')).rejects.toBeInstanceOf(LiveApiError)
    expect(get).not.toHaveBeenCalled()
  })

  it('propagates an HTTP error unchanged', async () => {
    const error = { response: { status: 404 } }
    get.mockRejectedValueOnce(error)
    await expect(liveService.getRunRequests(LIVE_RUN_UUID)).rejects.toBe(error)
  })
})

describe('liveService.decide (ALY-270)', () => {
  const decision = { behavior: 'allow' } as const

  it('POSTs exactly {hash, nonce, decision} to the decision route and returns {id, state}', async () => {
    post.mockResolvedValueOnce({ data: { data: { id: LIVE_REQUEST_UUID, state: 'answered' } } } as never)
    const secret = makeLiveRequestSecret()
    const extra = { ...secret, decision, remember: true }
    await expect(liveService.decide(LIVE_REQUEST_UUID, extra)).resolves.toEqual({ id: LIVE_REQUEST_UUID, state: 'answered' })
    expect(post).toHaveBeenCalledTimes(1)
    const [url, sent] = post.mock.calls[0]
    expect(url).toBe(`/api/live/requests/${LIVE_REQUEST_UUID}/decision`)
    expect(sent).toStrictEqual({ ...secret, decision })
  })

  it('rethrows the same error, for toUserError', async () => {
    const error = { response: { status: 409, data: { error: { message: { code: 'already_answered', by: 'terminal' } } } } }
    post.mockRejectedValueOnce(error)
    await expect(liveService.decide(LIVE_REQUEST_UUID, { ...makeLiveRequestSecret(), decision })).rejects.toBe(error)
  })

  it('refuses a non-UUID request id before any request, and a 200 that is not a result', async () => {
    await expect(liveService.decide('../x', { ...makeLiveRequestSecret(), decision })).rejects.toBeInstanceOf(LiveApiError)
    expect(post).not.toHaveBeenCalled()
    post.mockResolvedValueOnce({ data: { data: {} } } as never)
    await expect(liveService.decide(LIVE_REQUEST_UUID, { ...makeLiveRequestSecret(), decision })).rejects.toBeInstanceOf(LiveApiError)
  })
})

describe('liveService.decide: the device name of the audit (ALY-270.16)', () => {
  const body = { ...makeLiveRequestSecret(), decision: { behavior: 'deny', message: 'private free text' } } as const
  const accepted = { data: { data: { id: LIVE_REQUEST_UUID, state: 'answered' } } } as never

  afterEach(() => vi.unstubAllGlobals())

  it("sends the constant 'web' from a browser, as the only config", async () => {
    post.mockResolvedValueOnce(accepted)
    await liveService.decide(LIVE_REQUEST_UUID, body)
    expect(post.mock.calls[0][2]).toStrictEqual({ headers: { 'x-device-name': 'web' } })
  })

  it("sends the constant 'desktop' from Electron, as the only config", async () => {
    vi.stubGlobal('electronAPI', { platform: 'linux' })
    post.mockResolvedValueOnce(accepted)
    await liveService.decide(LIVE_REQUEST_UUID, body)
    expect(post.mock.calls[0][2]).toStrictEqual({ headers: { 'x-device-name': 'desktop' } })
  })

  it('a retry sends the same header and the same body, and the header stays out of the body', async () => {
    post.mockResolvedValue(accepted)
    await liveService.decide(LIVE_REQUEST_UUID, body)
    await liveService.decide(LIVE_REQUEST_UUID, body)
    const [first, second] = post.mock.calls
    expect(second).toStrictEqual(first)
    expect(first[1]).toStrictEqual(body)
    post.mockReset()
  })

  it('reading the requests of a run sends no such header', async () => {
    get.mockResolvedValueOnce({ data: { data: { requests: [] } } } as never)
    await liveService.getRunRequests(LIVE_RUN_UUID)
    expect(get.mock.calls[0]).toStrictEqual([`/api/live/runs/${LIVE_RUN_UUID}/requests`])
  })
})

describe('liveService.decide: a failed call keeps no secret (ALY-270)', () => {
  const message = 'private free text'
  const body = { ...makeLiveRequestSecret(), decision: { behavior: 'deny', message } } as const
  const errorBody = { error: { statusCode: 409, message: { code: 'already_answered', by: 'terminal' } } }

  /** The browser transport under real axios: `end` picks how the call finishes. */
  function stubXhr(end: (xhr: { onloadend: (() => void) | null; onerror: ((event: unknown) => void) | null }) => void) {
    class FakeXhr {
      onloadend: (() => void) | null = null
      onerror: ((event: unknown) => void) | null = null
      status = 409
      statusText = 'Conflict'
      responseText = JSON.stringify(errorBody)
      responseURL = ''
      open() {}
      setRequestHeader() {}
      getAllResponseHeaders() {
        return ''
      }
      send() {
        queueMicrotask(() => end(this))
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
  }

  /** `api.post` backed by a real axios instance over the fake transport. */
  async function failedDecide(): Promise<AxiosError> {
    const real = axios.create({ adapter: 'xhr' })
    post.mockImplementationOnce((url, data) => real.post(url, data))
    const error: unknown = await liveService.decide(LIVE_REQUEST_UUID, body).catch((reason: unknown) => reason)
    if (!isAxiosError(error)) throw new Error('expected an AxiosError')
    return error
  }

  const expectNoSecret = (text: string) => {
    expect(text).not.toContain(body.nonce)
    expect(text).not.toContain(body.hash)
    expect(text).not.toContain(message)
  }

  afterEach(() => vi.unstubAllGlobals())

  it('scrubs the request body from an HTTP error and keeps what toUserError reads', async () => {
    stubXhr((xhr) => xhr.onloadend?.())
    const error = await failedDecide()
    expectNoSecret(JSON.stringify(error))
    expect(error.response?.config.data).toBeUndefined()
    expectNoSecret(JSON.stringify(error.response?.config))
    expect(error.response?.status).toBe(409)
    expect(error.response?.data).toEqual(errorBody)
    expect(error.config?.url).toBe(`/api/live/requests/${LIVE_REQUEST_UUID}/decision`)
    expect(error.config?.method).toBe('post')
  })

  it('scrubs the request body from a network error', async () => {
    stubXhr((xhr) => xhr.onerror?.({}))
    const error = await failedDecide()
    expect(error.response).toBeUndefined()
    expectNoSecret(JSON.stringify(error))
  })
})

describe('parseLiveRequestEvent (ALY-270)', () => {
  it('parses the event announcing a pending request, with its nonce and hash', () => {
    const event = makeLiveRequestEvent()
    expect(parseLiveRequestEvent(event)).toEqual(event)
  })

  it('parses a later change, which has no texts, nonce or hash', () => {
    const change = makeLiveRequestChange('delivered')
    expect(parseLiveRequestEvent(change)).toEqual(change)
  })

  it('strips what it does not know and drops a malformed optional part', () => {
    const parsed = parseLiveRequestEvent({ ...makeLiveRequestEvent(), future: 1, nonce: 5, questions: 'x', expiresAt: 'soon' })
    expect(parsed).not.toHaveProperty('future')
    expect(parsed?.nonce).toBeUndefined()
    expect(parsed?.questions ?? null).toBeNull()
    expect(parsed?.expiresAt).toBeUndefined()
  })

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['no id', { ...makeLiveRequestEvent(), id: undefined }],
    ['no run', { ...makeLiveRequestEvent(), runId: 'x' }],
    ['an unknown state', { ...makeLiveRequestEvent(), state: 'future' }],
  ])('returns null for %s', (_label, payload) => {
    expect(parseLiveRequestEvent(payload)).toBeNull()
  })
})

describe('command fields of a trail phrase (ALY-270 D-01)', () => {
  const at = '2026-10-30T12:00:00.000Z'
  const end = '2026-10-30T12:00:05.000Z'
  const items = (activity: unknown[]) => liveTrail(activity)?.items

  it('keeps tu, end and ok', () => {
    expect(items([{ at, text: 'Run tests', tu: 'toolu_01', end, ok: true }])).toEqual([{ at, text: 'Run tests', tu: 'toolu_01', end, ok: true }])
    expect(items([{ at, text: 'Run tests', tu: 'toolu_01', end, ok: null }])).toEqual([{ at, text: 'Run tests', tu: 'toolu_01', end, ok: null }])
  })

  it('a phrase without them parses as before, with no extra key (D-06)', () => {
    expect(items([{ at, text: 'Read file' }])).toEqual([{ at, text: 'Read file' }])
  })

  it('a null end means no end yet', () => {
    expect(items([{ at, text: 'Run tests', tu: 'toolu_01', end: null }])).toEqual([{ at, text: 'Run tests', tu: 'toolu_01' }])
  })

  it('drops a malformed tu or ok and keeps the phrase', () => {
    expect(items([{ at, text: 'Run tests', tu: 'has space', ok: 'yes' }])).toEqual([{ at, text: 'Run tests' }])
  })

  it('a malformed end drops the command fields, so the phrase never reads as running forever', () => {
    expect(items([{ at, text: 'Run tests', tu: 'toolu_01', end: 'soon', ok: true }])).toEqual([{ at, text: 'Run tests' }])
  })

  it('the phrases of a live.tool push carry them too', () => {
    const parsed = liveToolSchema.parse(makeLiveToolPush({ phrases: [{ at, text: 'Run tests', tu: 'toolu_01', end, ok: false }] }))
    expect(parsed.phrases).toEqual([{ at, text: 'Run tests', tu: 'toolu_01', end, ok: false }])
  })
})

describe('liveService push calls (ALY-275 D-01, D-04)', () => {
  const sub = { endpoint: 'https://push.example/send/ENDPOINT-SECRET', keys: { p256dh: 'P256DH-SECRET', auth: 'AUTH-SECRET' } }
  const noContent = { status: 204, data: '' } as never

  it('getPushVapidKey reads GET /api/live/push/vapid-key and returns the key, with or without the envelope', async () => {
    get.mockResolvedValueOnce({ data: { key: 'BKey' } } as never)
    await expect(liveService.getPushVapidKey()).resolves.toBe('BKey')
    expect(get.mock.calls[0]).toStrictEqual(['/api/live/push/vapid-key'])
    get.mockResolvedValueOnce({ data: { data: { key: 'BKey2' } } } as never)
    await expect(liveService.getPushVapidKey()).resolves.toBe('BKey2')
  })

  it('getPushVapidKey refuses a body without a usable key', async () => {
    for (const data of [{}, { key: '' }, { key: 5 }, { data: {} }, null, 'x']) {
      get.mockResolvedValueOnce({ data } as never)
      await expect(liveService.getPushVapidKey()).rejects.toBeInstanceOf(LiveApiError)
    }
  })

  it('subscribePush POSTs exactly {endpoint, keys: {p256dh, auth}} to the subscriptions route', async () => {
    post.mockResolvedValueOnce(noContent)
    await expect(liveService.subscribePush({ ...sub, expirationTime: null, extra: 1 } as typeof sub)).resolves.toBeUndefined()
    expect(post).toHaveBeenCalledTimes(1)
    const [url, sent, config] = post.mock.calls[0]
    expect(url).toBe('/api/live/push/subscriptions')
    expect(sent).toStrictEqual(sub)
    expect(config).toBeUndefined()
  })

  it('unsubscribePush DELETEs the same body and keeps auth recovery by default (an in-session Disable)', async () => {
    del.mockResolvedValueOnce(noContent)
    await expect(liveService.unsubscribePush(sub)).resolves.toBeUndefined()
    expect(del).toHaveBeenCalledTimes(1)
    expect(del.mock.calls[0]).toStrictEqual(['/api/live/push/subscriptions', { data: sub }])
  })

  it('unsubscribePush sends skipAuthRecovery only when asked (the logout cleanup, D-09)', async () => {
    del.mockResolvedValueOnce(noContent)
    await expect(liveService.unsubscribePush(sub, { skipAuthRecovery: true })).resolves.toBeUndefined()
    expect(del.mock.calls[0]).toStrictEqual(['/api/live/push/subscriptions', { data: sub, skipAuthRecovery: true }])
    del.mockResolvedValueOnce(noContent)
    await liveService.unsubscribePush(sub, { skipAuthRecovery: false })
    expect(del.mock.calls[1]).toStrictEqual(['/api/live/push/subscriptions', { data: sub }])
  })

  it('rethrows the same error, so the invalid_subscription code stays readable for the caller', async () => {
    const error = { response: { status: 400, data: { error: { message: { code: 'invalid_subscription' } } } } }
    post.mockRejectedValueOnce(error)
    await expect(liveService.subscribePush(sub)).rejects.toBe(error)
  })
})

describe('liveService push calls: a failed call keeps no endpoint or key (ALY-275 D-01)', () => {
  const sub = { endpoint: 'https://push.example/send/ENDPOINT-SECRET', keys: { p256dh: 'P256DH-SECRET', auth: 'AUTH-SECRET' } }
  const errorBody = { error: { statusCode: 400, message: { code: 'invalid_subscription' } } }

  function stubXhr(end: (xhr: { onloadend: (() => void) | null; onerror: ((event: unknown) => void) | null }) => void) {
    class FakeXhr {
      onloadend: (() => void) | null = null
      onerror: ((event: unknown) => void) | null = null
      status = 400
      statusText = 'Bad Request'
      responseText = JSON.stringify(errorBody)
      responseURL = ''
      open() {}
      setRequestHeader() {}
      getAllResponseHeaders() {
        return ''
      }
      send() {
        queueMicrotask(() => end(this))
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
  }

  const expectNoSecret = (text: string) => {
    expect(text).not.toContain('ENDPOINT-SECRET')
    expect(text).not.toContain('P256DH-SECRET')
    expect(text).not.toContain('AUTH-SECRET')
  }

  async function failed(call: () => Promise<void>): Promise<AxiosError> {
    const error: unknown = await call().catch((reason: unknown) => reason)
    if (!isAxiosError(error)) throw new Error('expected an AxiosError')
    return error
  }

  const real = () => axios.create({ adapter: 'xhr' })

  afterEach(() => vi.unstubAllGlobals())

  it('subscribePush scrubs an HTTP error and keeps status, code and the route', async () => {
    stubXhr((xhr) => xhr.onloadend?.())
    const client = real()
    post.mockImplementationOnce((url, data) => client.post(url, data))
    const error = await failed(() => liveService.subscribePush(sub))
    expectNoSecret(JSON.stringify(error))
    expect(error.response?.config.data).toBeUndefined()
    expectNoSecret(JSON.stringify(error.response?.config))
    expect(error.response?.status).toBe(400)
    expect(error.response?.data).toEqual(errorBody)
    expect(error.config?.url).toBe('/api/live/push/subscriptions')
    expect(error.config?.method).toBe('post')
  })

  it('subscribePush scrubs a network error', async () => {
    stubXhr((xhr) => xhr.onerror?.({}))
    const client = real()
    post.mockImplementationOnce((url, data) => client.post(url, data))
    const error = await failed(() => liveService.subscribePush(sub))
    expect(error.response).toBeUndefined()
    expectNoSecret(JSON.stringify(error))
  })

  it('unsubscribePush scrubs an HTTP error and a network error', async () => {
    const client = real()
    stubXhr((xhr) => xhr.onloadend?.())
    del.mockImplementationOnce((url, config) => client.delete(url, config))
    const http = await failed(() => liveService.unsubscribePush(sub))
    expectNoSecret(JSON.stringify(http))
    expect(http.response?.config.data).toBeUndefined()
    expectNoSecret(JSON.stringify(http.response?.config))
    expect(http.config?.method).toBe('delete')
    stubXhr((xhr) => xhr.onerror?.({}))
    del.mockImplementationOnce((url, config) => client.delete(url, config))
    const network = await failed(() => liveService.unsubscribePush(sub))
    expectNoSecret(JSON.stringify(network))
  })

  it('getPushVapidKey sends and scrubs nothing it does not hold: a failure propagates', async () => {
    const error = { response: { status: 404 } }
    get.mockRejectedValueOnce(error)
    await expect(liveService.getPushVapidKey()).rejects.toBe(error)
  })
})
