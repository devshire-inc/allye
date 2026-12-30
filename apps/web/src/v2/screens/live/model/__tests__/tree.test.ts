// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { LiveEvent, LiveFindings, LiveRun, LiveSpec, LiveSpecTask, LiveStep, LiveTaskStatus } from '@/types/live.types'
import { LIVE_RUN_UUID, makeLiveRun, makeLiveSpec, makeLiveStep } from '@/test/fixtures/live'
import { activeNodeId } from '../../hooks/use-follow'
import { crewLabel } from '../format'
import { nodeChips, nodeMeta, nodeStatus, nodeSummary } from '../summary'
import { mergeTimeline, type TimelineCrewEntry, type TimelineEntry } from '../timeline'
import {
  buildTree,
  slotNodeToOpen,
  slotRowOf,
  treeRows,
  type TreeCallRow,
  type TreeModel,
  type TreeNode,
  type TreeParRow,
  type TreeRoundRow,
  type TreeRow,
  type TreeStateRow,
} from '../tree'

// ALY-264.6: the pure flight-log tree model (AC-07, AC-08, AC-13, AC-14, AC-15, BR-02, BR-04, D-10, D-16, D-19, D-21, D-22).

const T0_MS = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0_MS + s * 1000).toISOString()

/** A crew entry as `mergeTimeline` builds it (one step segment): ended unless `active` is passed. */
function call(id: string, s: number, over: Partial<TimelineCrewEntry> = {}): TimelineCrewEntry {
  const role = over.role === undefined ? 'pilot' : over.role
  const active = over.active ?? false
  const label = crewLabel(role, 'general-purpose')
  return {
    kind: 'crew',
    id,
    stepKey: `${id}#0`,
    segment: 0,
    phase: null,
    trail: null,
    at: at(s),
    startKnown: true,
    endedAt: active ? null : at(s + 10),
    active,
    role,
    roleLabel: label,
    taskKey: null,
    start: null,
    progress: null,
    result: null,
    template: { start: `${label} launched`, result: active ? null : `${label} returned` },
    chips: [],
    next: null,
    ...over,
  }
}

/** Non-crew entries go through the real merge, so their shape is exactly the one the screen passes. */
function merged(events: Partial<LiveEvent>[]): TimelineEntry[] {
  const full = events.map((e, i) => ({ id: `ev-${i}`, at: at(0), createdAt: null, runId: LIVE_RUN_UUID, kind: 'state', ...e }) as LiveEvent)
  return mergeTimeline({ pages: [{ events: full, nextBefore: null }], tail: [], run: null })
}
const stateAt = (id: string, s: number, state: string) => merged([{ id, at: at(s), kind: 'state', state }])[0]
const moveAt = (id: string, s: number, taskKey: string, from: LiveTaskStatus, to: LiveTaskStatus) =>
  merged([{ id, at: at(s), kind: 'task', taskKey, from, to }])[0]

/**
 * A stored step segment (`steps[]`) through the real merge, so its chips, next chip and result template are exactly
 * the ones the screen passes: ended at `end` (seconds) unless `end` is null (running). Defaults: a passing Pilot of
 * ALY-2.2, segment 0, no findings, no next.
 */
function stepEntry(key: string, start: number, end: number | null, over: Partial<LiveStep> = {}): TimelineCrewEntry {
  const step = makeLiveStep({
    key,
    id: key,
    subId: null,
    agentKey: null,
    role: 'pilot',
    taskKey: 'ALY-2.2',
    segment: 0,
    attempt: null,
    state: end === null ? 'running' : 'ended',
    outcome: 'pass',
    outcomeCode: 'pass',
    startedAt: at(start),
    endedAt: end === null ? null : at(end),
    desc: null,
    summary: null,
    next: null,
    checks: null,
    findings: null,
    ...over,
  })
  const [entry] = mergeTimeline({ pages: [{ events: [], nextBefore: null, steps: [step] }], tail: [], run: null })
  if (entry?.kind !== 'crew') throw new Error('not a crew entry')
  return entry
}
const findings = (over: Partial<LiveFindings> = {}): LiveFindings => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0, ...over })
/** Findings MEDIUM+ with a correction round asked: the blocking reviewer result (AC-17, AC-25). */
const blocking = (over: Partial<LiveFindings> = { medium: 1 }): Partial<LiveStep> => ({ findings: findings(over), next: 'pilot_correction' })

const task = (key: string, position: number, title = `Task ${key}`, status: LiveTaskStatus = 'todo'): LiveSpecTask => ({
  key,
  title,
  status,
  blocked: false,
  position,
  dependsOn: [],
})

const SPEC_2: LiveSpec = makeLiveSpec({
  key: 'ALY-2',
  title: 'Spec two',
  // Out of position order on purpose; 2.4 is cancelled, 2.5 is the docs task by title.
  tasks: [
    task('ALY-2.3', 3, 'Third slice'),
    task('ALY-2.1', 1, 'First slice', 'done'),
    task('ALY-2.5', 2, 'Update documentation'),
    task('ALY-2.4', 4, 'Dropped', 'cancelled'),
    task('ALY-2.2', 0, 'Zeroth slice'),
  ],
})
const SPEC_7: LiveSpec = makeLiveSpec({ key: 'ALY-7', title: 'Spec seven', tasks: [task('ALY-7.2', 2), task('ALY-7.1', 1)] })
const SPEC_9: LiveSpec = makeLiveSpec({ key: 'ALY-9', title: 'Spec nine', tasks: [task('ALY-9.1', 1)] })

const run = (over: Partial<LiveRun> = {}): LiveRun =>
  makeLiveRun({ id: LIVE_RUN_UUID, role: 'bridge', mode: 'launch', specKeys: ['ALY-2', 'ALY-7', 'ALY-9'], ...over })

const build = (entries: TimelineEntry[], over: Partial<LiveRun> = {}, specs: LiveSpec[] = [SPEC_2, SPEC_7, SPEC_9]) =>
  buildTree({ run: run(over), entries, specs })

/** A strong binding (launch or task_start) to `key`: the working-on spec of AC-06. */
const boundTo = (key: string): Pick<LiveRun, 'binding'> => ({ binding: { epic: null, spec: { key, title: key }, taskKey: null, source: 'launch' } })

const nodeIds = (model: TreeModel) => model.nodes.map((n) => n.id)
const node = (model: TreeModel, id: string): TreeNode => {
  const found = model.nodes.find((n) => n.id === id)
  if (!found) throw new Error(`no node ${id} in ${nodeIds(model).join(', ')}`)
  return found
}
const rowIds = (rows: readonly TreeRow[]) => rows.map((r) => r.id)
/** Ids of the call rows only (the parallel and round markers left out). */
const callIds = (rows: readonly TreeRow[]) => rows.filter((r) => r.kind === 'call').map((r) => r.id)
/** Node id of every call, by entry id. */
const placement = (model: TreeModel): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const n of model.nodes) for (const r of n.rows) if (r.kind === 'call') out[r.entry.id] = n.id
  return out
}
const stateRows = (rows: readonly TreeRow[]): TreeStateRow[] => rows.filter((r): r is TreeStateRow => r.kind === 'state')

/** Deterministic PRNG (mulberry32) for the seeded shuffles. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function shuffle<T>(list: readonly T[], seed: number): T[] {
  const out = [...list]
  const next = rng(seed)
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

const LAUNCH_SET = ['planning', 'task:ALY-2.2', 'task:ALY-2.1', 'task:ALY-2.5', 'task:ALY-2.3', 'gates']

describe('buildTree node set (AC-13, D-19)', () => {
  it.each(['launch', 'mission', 'repair', 'optimize', 'shield'])('%s: Planning, the task nodes of the working-on spec by position, Final gates', (mode) => {
    expect(nodeIds(build([], { mode }))).toEqual(LAUNCH_SET)
  })

  it('an unknown or missing mode of a bridge session uses the launch set', () => {
    expect(nodeIds(build([], { mode: 'warp-drive' }))).toEqual(LAUNCH_SET)
    expect(nodeIds(build([], { mode: null }))).toEqual(LAUNCH_SET)
  })

  it.each(['blueprint', 'dispatch'])('%s: Planning and Spec draft only', (mode) => {
    expect(nodeIds(build([], { mode }))).toEqual(['planning', 'spec-draft'])
  })

  it('survey: Planning and Guide', () => {
    expect(nodeIds(build([], { mode: 'survey' }))).toEqual(['planning', 'guide'])
  })

  it('a plain session has the root only', () => {
    expect(build([], { role: 'session', mode: null }).nodes).toEqual([])
  })

  it('task nodes: cancelled tasks omitted, short key label, task title, the docs node by title', () => {
    const model = build([])
    expect(node(model, 'task:ALY-2.2')).toMatchObject({ kind: 'task', label: '2.2', title: 'Zeroth slice', taskKey: 'ALY-2.2', rows: [] })
    expect(node(model, 'task:ALY-2.5')).toMatchObject({ kind: 'docs', label: '2.5', title: 'Update documentation' })
    expect(model.nodes.filter((n) => n.kind === 'docs')).toHaveLength(1)
    expect(nodeIds(model)).not.toContain('task:ALY-2.4')
    expect(node(model, 'planning')).toMatchObject({ kind: 'planning', label: 'Planning', taskKey: null })
    expect(node(model, 'gates')).toMatchObject({ kind: 'gates', label: 'Final gates', taskKey: null })
  })

  it('task node titles and labels are server text: bidi and zero-width stripped, capped at 120 (D-44)', () => {
    const hostile = '\u202Egnp.exe\u200B ' + 'x'.repeat(200)
    const spec = makeLiveSpec({ key: 'ALY-2', tasks: [task('ALY-2.1', 1, hostile), task('ALY-2.2', 2, '\u200B\u2066'), task('ALY-2.3', 3)] })
    const model = build([], {}, [spec])
    const titled = node(model, 'task:ALY-2.1')
    expect(titled.title).not.toMatch(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/u)
    expect(titled.title.startsWith('gnp.exe x')).toBe(true)
    expect([...titled.title]).toHaveLength(121)
    expect(titled.title.endsWith('…')).toBe(true)
    expect(titled.label).toBe('2.1')
    // Nothing visible left: the fixed fallback.
    expect(node(model, 'task:ALY-2.2').title).toBe('untitled')
  })

  it('a task whose key is not a task key yields no node', () => {
    const spec = makeLiveSpec({
      key: 'ALY-2',
      tasks: [task('ALY-2.1', 1), task('<b>x</b>', 2), task('ALY-2.\u202E3', 3), task('__proto__', 4), task('ALY-2.9', 9, 'Update documentation')],
    })
    const model = build([], {}, [spec])
    expect(nodeIds(model)).toEqual(['planning', 'task:ALY-2.1', 'task:ALY-2.9', 'gates'])
    expect(node(model, 'task:ALY-2.9').kind).toBe('docs')
  })

  it('without a documentation title the docs node is the last task by position', () => {
    const spec = makeLiveSpec({ key: 'ALY-2', tasks: [task('ALY-2.2', 2), task('ALY-2.1', 1), task('ALY-2.9', 9, 'Gone', 'cancelled')] })
    const model = build([], {}, [spec])
    expect(model.nodes.map((n) => [n.id, n.kind])).toEqual([
      ['planning', 'planning'],
      ['task:ALY-2.1', 'task'],
      ['task:ALY-2.2', 'docs'],
      ['gates', 'gates'],
    ])
  })

  it('another spec of the run adds its tasks only once it has a call or a task move in the run', () => {
    expect(nodeIds(build([]))).not.toContain('task:ALY-7.1')
    const withCall = build([call('p', 1, { taskKey: 'ALY-7.2' })])
    expect(nodeIds(withCall)).toEqual([...LAUNCH_SET.slice(0, -1), 'task:ALY-7.1', 'task:ALY-7.2', 'gates'])
    const withMove = build([moveAt('m', 1, 'ALY-9.1', 'todo', 'in_progress')])
    expect(nodeIds(withMove)).toEqual([...LAUNCH_SET.slice(0, -1), 'task:ALY-9.1', 'gates'])
  })

  it('the strong binding decides the queued task nodes, not specKeys[0] (AC-06, AC-13)', () => {
    expect(nodeIds(build([], { specKeys: ['ALY-7', 'ALY-2'] }))).toEqual(LAUNCH_SET)
    expect(nodeIds(build([], { ...boundTo('ALY-9'), specKeys: ['ALY-7', 'ALY-2'] }))).toEqual(['planning', 'task:ALY-9.1', 'gates'])
    // Bound with specKeys empty or absent: still the bound spec.
    expect(nodeIds(build([], { specKeys: [] }))).toEqual(LAUNCH_SET)
    expect(nodeIds(build([], { specKeys: undefined }))).toEqual(LAUNCH_SET)
  })

  it('specKeys[0] decides only when the binding has no spec: null, hidden or an invalid key', () => {
    const seven = ['planning', 'task:ALY-7.1', 'task:ALY-7.2', 'gates']
    expect(nodeIds(build([], { binding: null, specKeys: ['ALY-7', 'ALY-2'] }))).toEqual(seven)
    expect(nodeIds(build([], { binding: { hidden: true }, specKeys: ['ALY-7', 'ALY-2'] }))).toEqual(seven)
    expect(nodeIds(build([], { ...boundTo('aly-2'), specKeys: ['ALY-7', 'ALY-2'] }))).toEqual(seven)
  })

  it('the docs node (keyless Navigator) is the working-on spec\'s, not the docs task of specKeys[0]', () => {
    // ALY-2 has a call, so its group (docs task ALY-2.5) is shown, but the session works on ALY-7: its last task is docs.
    const model = build([call('p', 1, { taskKey: 'ALY-2.2' }), call('n', 2, { role: 'navigator' })], { ...boundTo('ALY-7'), specKeys: ['ALY-2', 'ALY-7'] })
    expect(placement(model)).toEqual({ p: 'task:ALY-2.2', n: 'task:ALY-7.2' })
    expect(node(model, 'task:ALY-7.2').kind).toBe('docs')
  })

  it('spec groups keep one order whatever the specKeys order (BR-04): spec key, numeric', () => {
    const spec10 = makeLiveSpec({ key: 'ALY-10', title: 'Spec ten', tasks: [task('ALY-10.1', 1)] })
    const specs = [SPEC_2, SPEC_7, SPEC_9, spec10]
    const entries = [call('a', 1, { taskKey: 'ALY-2.2' }), call('b', 2, { taskKey: 'ALY-10.1' }), call('c', 3, { taskKey: 'ALY-7.1' })]
    const expected = ['planning', ...LAUNCH_SET.slice(1, -1), 'task:ALY-7.1', 'task:ALY-7.2', 'task:ALY-10.1', 'gates']
    expect(nodeIds(build(entries, { specKeys: ['ALY-2', 'ALY-7', 'ALY-10'] }, specs))).toEqual(expected)
    expect(nodeIds(build(entries, { specKeys: ['ALY-2', 'ALY-10', 'ALY-7'] }, specs))).toEqual(expected)
    const twoFirst = (specKeys: string[]) => nodeIds(build([call('a', 1, { taskKey: 'ALY-2.2' }), call('c', 3, { taskKey: 'ALY-7.1' })], { specKeys }))
    expect(twoFirst(['ALY-7', 'ALY-2'])).toEqual(twoFirst(['ALY-2', 'ALY-7']))
  })

  it('a mid-mission read of another spec does not swap the queued task nodes', () => {
    // As the API sends it (D-01): specKeys by last touch, so the spec the session just read comes FIRST; the strong
    // binding stays the mission spec (ALY-7).
    const mission = ['task:ALY-7.1', 'task:ALY-7.2']
    const bound = boundTo('ALY-7')
    const read = build([call('p', 1, { taskKey: 'ALY-7.1', active: true })], { ...bound, specKeys: ['ALY-9', 'ALY-7'] })
    expect(nodeIds(read)).toEqual(['planning', ...mission, 'gates'])
    // A call on the read spec adds its group in spec-key order; the mission nodes keep their order.
    const touched = build([call('p', 1, { taskKey: 'ALY-7.1' }), call('r', 2, { taskKey: 'ALY-9.1' })], { ...bound, specKeys: ['ALY-9', 'ALY-7'] })
    expect(nodeIds(touched)).toEqual(['planning', ...mission, 'task:ALY-9.1', 'gates'])
    const lower = build([call('p', 1, { taskKey: 'ALY-7.1' }), call('r', 2, { taskKey: 'ALY-2.2' })], { ...bound, specKeys: ['ALY-2', 'ALY-7'] })
    expect(nodeIds(lower).filter((id) => id.startsWith('task:ALY-7.'))).toEqual(mission)
    expect(nodeIds(lower)).toEqual(['planning', ...LAUNCH_SET.slice(1, -1), ...mission, 'gates'])
  })

  it("reading ALY-263 mid ALY-264 mission keeps ALY-264's queued task nodes", () => {
    const s263 = makeLiveSpec({ key: 'ALY-263', title: 'API', tasks: [task('ALY-263.1', 1), task('ALY-263.2', 2, 'Update documentation')] })
    const s264 = makeLiveSpec({ key: 'ALY-264', title: 'App', tasks: [task('ALY-264.1', 1), task('ALY-264.2', 2), task('ALY-264.3', 3, 'Update documentation')] })
    const mission = ['task:ALY-264.1', 'task:ALY-264.2', 'task:ALY-264.3']
    const over = { ...boundTo('ALY-264'), specKeys: ['ALY-263', 'ALY-264'] }
    const specs = [s263, s264]
    // The read alone adds no queued nodes; the keyless Navigator goes to ALY-264's docs node.
    const read = build([call('n', 1, { role: 'navigator' })], over, specs)
    expect(nodeIds(read)).toEqual(['planning', ...mission, 'gates'])
    expect(placement(read)).toEqual({ n: 'task:ALY-264.3' })
    // A call on ALY-263 adds its group, in spec-key order (BR-04).
    const called = build([call('p', 1, { taskKey: 'ALY-264.1' }), call('r', 2, { taskKey: 'ALY-263.1' })], over, specs)
    expect(nodeIds(called)).toEqual(['planning', 'task:ALY-263.1', 'task:ALY-263.2', ...mission, 'gates'])
    expect(node(called, 'task:ALY-264.3').kind).toBe('docs')
  })

  it('a session with no bound spec and no spec keys has no task nodes', () => {
    expect(nodeIds(build([], { binding: null, specKeys: [] }))).toEqual(['planning', 'gates'])
    expect(nodeIds(build([], { binding: { hidden: true }, specKeys: [] }))).toEqual(['planning', 'gates'])
  })
})

describe('buildTree placement (AC-08, D-10, BR-02)', () => {
  it('launch set: key first, then the role map, else Other', () => {
    const model = build([
      call('dsp', 1, { role: 'dispatcher' }),
      call('rec', 2, { role: 'recon' }),
      call('str', 3, { role: 'strategist' }),
      call('arc', 4, { role: 'architect' }),
      call('arm', 5, { role: 'armorer' }),
      call('pil', 6, { role: 'pilot', taskKey: 'ALY-2.2' }),
      call('cop', 7, { role: 'copilot', taskKey: 'ALY-2.2' }),
      call('med', 8, { role: 'medic', taskKey: 'ALY-2.2' }),
      call('shi', 9, { role: 'shield', taskKey: 'ALY-2.3' }),
      call('nav', 10, { role: 'navigator', taskKey: 'ALY-2.5' }),
      call('nav0', 11, { role: 'navigator' }),
      call('medg', 12, { role: 'medic' }),
      call('shig', 13, { role: 'shield' }),
      call('wat', 14, { role: 'watcher' }),
    ])
    expect(placement(model)).toEqual({
      dsp: 'planning',
      rec: 'planning',
      str: 'planning',
      arc: 'planning',
      arm: 'planning',
      pil: 'task:ALY-2.2',
      cop: 'task:ALY-2.2',
      med: 'task:ALY-2.2',
      shi: 'task:ALY-2.3',
      nav: 'task:ALY-2.5',
      nav0: 'task:ALY-2.5',
      medg: 'gates',
      shig: 'gates',
      wat: 'gates',
    })
    expect(nodeIds(model)).not.toContain('other')
  })

  it('a keyless Engineer goes to Build; the other keyless slice roles, unknown roles and keys outside run.specKeys to Other (never grouped by description)', () => {
    const model = build([
      call('p0', 1, { role: 'pilot', start: 'Pilot slice ALY-2.2' }),
      call('c0', 2, { role: 'copilot', start: 'Copilot check ALY-2.2' }),
      call('anon', 3, { role: null }),
      call('opt', 4, { role: 'optimizer' }),
      call('ms', 5, { role: 'mothership' }),
      call('far', 6, { role: 'pilot', taskKey: 'ZED-4.1' }),
      call('medfar', 7, { role: 'medic', taskKey: 'ZED-4.1' }),
      call('gone', 8, { role: 'pilot', taskKey: 'ALY-2.4' }),
      call('unk', 9, { role: 'pilot', taskKey: 'ALY-2.77' }),
    ])
    expect(nodeIds(model)).toEqual(['planning', 'build', ...LAUNCH_SET.slice(1), 'other'])
    expect(callIds(node(model, 'build').rows)).toEqual(['p0#0'])
    expect(node(model, 'other')).toMatchObject({ kind: 'other', label: 'Other', taskKey: null })
    expect(callIds(node(model, 'other').rows)).toEqual(['c0#0', 'anon#0', 'opt#0', 'ms#0', 'far#0', 'medfar#0', 'gone#0', 'unk#0'])
  })

  it('a key whose spec is in specKeys but not readable in the snapshot goes to Other (no invented node)', () => {
    const model = build([call('p', 1, { taskKey: 'ALY-8.1' })], { specKeys: ['ALY-2', 'ALY-8'] })
    expect(placement(model)).toEqual({ p: 'other' })
    expect(nodeIds(model)).not.toContain('task:ALY-8.1')
  })

  it('a keyless Navigator goes to Other when the session has no docs node', () => {
    expect(placement(build([call('n', 1, { role: 'navigator' })], { binding: null, specKeys: [] }))).toEqual({ n: 'other' })
  })

  it.each(['blueprint', 'dispatch'])('%s: Armorer and Recon plan, the spec drafters draft, the rest is Other', (mode) => {
    const model = build(
      [
        call('arm', 1, { role: 'armorer' }),
        call('rec', 2, { role: 'recon' }),
        call('arc', 3, { role: 'architect' }),
        call('dsp', 4, { role: 'dispatcher' }),
        call('str', 5, { role: 'strategist' }),
        call('med', 6, { role: 'medic' }),
        call('shi', 7, { role: 'shield' }),
        call('opt', 8, { role: 'optimizer' }),
        call('pil', 9, { role: 'pilot', taskKey: 'ALY-2.2' }),
        call('wat', 10, { role: 'watcher' }),
      ],
      { mode },
    )
    expect(placement(model)).toEqual({
      arm: 'planning',
      rec: 'planning',
      arc: 'spec-draft',
      dsp: 'spec-draft',
      str: 'spec-draft',
      med: 'spec-draft',
      shi: 'spec-draft',
      opt: 'spec-draft',
      pil: 'other',
      wat: 'spec-draft',
    })
    expect(nodeIds(model)).toEqual(['planning', 'spec-draft', 'other'])
  })

  it('survey: the Archivist writes the pages (the Dispatcher in older sessions), Recon plans', () => {
    const model = build([call('nav', 4, { role: 'navigator' }), call('dsp', 1, { role: 'dispatcher' }), call('rec', 2, { role: 'recon' }), call('pil', 3)], { mode: 'survey' })
    expect(placement(model)).toEqual({ nav: 'guide', dsp: 'guide', rec: 'planning', pil: 'other' })
  })

  it('a plain session puts every call in Other', () => {
    const model = build([call('a', 1, { role: 'recon' }), call('b', 2, { role: null })], { role: 'session', mode: null })
    expect(nodeIds(model)).toEqual(['other'])
    expect(callIds(node(model, 'other').rows)).toEqual(['a#0', 'b#0'])
  })

  it('a task move without a node goes to Other, never dropped', () => {
    const model = build([moveAt('m', 1, 'ZED-4.1', 'todo', 'in_progress')])
    expect(node(model, 'other').rows.map((r) => r.kind)).toEqual(['task'])
  })

  it('bind and gate entries are not tree rows (KeyPeek keeps reading the flat entries)', () => {
    const model = build(merged([{ id: 'b', kind: 'bind', taskKey: 'ALY-2.1' }, { id: 'g', kind: 'gate', gate: 'SHIELD_CLEAR' }]))
    expect(model.nodes.flatMap((n) => n.rows)).toEqual([])
    expect(model.rootRows).toEqual([])
  })
})

describe('buildTree rows (AC-07, BR-04)', () => {
  it('rows of a node in dispatch order (start time), task moves inside their node, depth 2', () => {
    const entries = [
      call('cop', 30, { role: 'copilot', taskKey: 'ALY-2.2' }),
      moveAt('m2', 25, 'ALY-2.2', 'in_progress', 'in_review'),
      call('med', 30, { role: 'medic', taskKey: 'ALY-2.2' }),
      call('pil', 10, { taskKey: 'ALY-2.2' }),
      moveAt('m1', 10, 'ALY-2.2', 'todo', 'in_progress'),
    ]
    const n = node(build(entries), 'task:ALY-2.2')
    // Equal times: calls before task moves, then by id (stable whatever the arrival order); cop and med overlap.
    expect(n.rows.map((r) => [r.kind, r.kind === 'task' ? r.entry.id : r.id, r.depth])).toEqual([
      ['call', 'pil#0', 2],
      ['task', 'm1', 2],
      ['task', 'm2', 2],
      ['par', 'par:cop#0', 2],
      ['call', 'cop#0', 2],
      ['call', 'med#0', 2],
    ])
  })

  it('one row per step segment: the step key is the row id', () => {
    const n = node(
      build([call('pil', 1, { taskKey: 'ALY-2.2', stepKey: 'agent#0' }), call('pil-r', 50, { taskKey: 'ALY-2.2', stepKey: 'agent#1', segment: 1 })]),
      'task:ALY-2.2',
    )
    expect(callIds(n.rows)).toEqual(['agent#0', 'agent#1'])
  })

  it('nodes keep the mode order whatever order the calls started in', () => {
    const model = build([call('wat', 1, { role: 'watcher' }), call('pil', 2, { taskKey: 'ALY-2.3' }), call('dsp', 3, { role: 'dispatcher' })])
    expect(nodeIds(model)).toEqual(LAUNCH_SET)
  })

  it('node times: first row start; end only once every call ended', () => {
    const done = build([call('a', 10, { taskKey: 'ALY-2.2' }), call('b', 20, { taskKey: 'ALY-2.2', endedAt: at(40) })])
    expect(node(done, 'task:ALY-2.2')).toMatchObject({ startedAt: at(10), endedAt: at(40) })
    const running = build([call('a', 10, { taskKey: 'ALY-2.2' }), call('b', 20, { taskKey: 'ALY-2.2', active: true })])
    expect(node(running, 'task:ALY-2.2')).toMatchObject({ startedAt: at(10), endedAt: null })
    expect(node(running, 'gates')).toMatchObject({ startedAt: null, endedAt: null })
  })

  it('an out-of-order arrival gives the same tree (seeded shuffles of entries and spec tasks)', () => {
    const entries: TimelineEntry[] = [
      call('dsp', 1, { role: 'dispatcher' }),
      stateAt('ask', 2, 'waiting_input'),
      call('rec', 3, { role: 'recon' }),
      call('str', 5, { role: 'strategist' }),
      call('p1', 10, { taskKey: 'ALY-2.2' }),
      moveAt('m1', 10, 'ALY-2.2', 'todo', 'in_progress'),
      call('c1', 20, { role: 'copilot', taskKey: 'ALY-2.2' }),
      call('m1c', 20, { role: 'medic', taskKey: 'ALY-2.2' }),
      moveAt('m2', 30, 'ALY-2.2', 'in_review', 'done'),
      call('p2', 31, { taskKey: 'ALY-2.1', stepKey: 'p2#0' }),
      call('p2r', 41, { taskKey: 'ALY-2.1', stepKey: 'p2#1', segment: 1 }),
      call('x', 42, { role: null }),
      call('p7', 43, { taskKey: 'ALY-7.1' }),
      call('p9', 44, { taskKey: 'ALY-9.1' }),
      call('nav', 50, { role: 'navigator' }),
      stateAt('err', 55, 'error'),
      call('mg', 60, { role: 'medic' }),
      call('sg', 60, { role: 'shield' }),
      call('wg', 70, { role: 'watcher', active: true }),
      stateAt('end', 80, 'ended'),
      stepEntry('med9', 45, 48, { role: 'medic', taskKey: 'ALY-9.1', ...blocking() }),
    ]
    const over: Partial<LiveRun> = { state: 'ended', endedAt: at(80), pr: 12, gates: ['MISSION_COMPLETE'] }
    const expected = build(entries, over)
    const open = new Map(expected.nodes.map((n) => [n.id, true]))
    const kinds = expected.nodes.flatMap((n) => n.rows).map((r) => r.kind)
    expect(kinds.filter((k) => k === 'call' || k === 'task' || k === 'state')).toHaveLength(19)
    expect(node(expected, 'task:ALY-9.1').alert).toBe('1 MEDIUM')
    // Planning (dsp ∥ rec ∥ str), 2.2 (c1 ∥ m1c), 9.1 (p9 ∥ med9) and the gates (mg ∥ sg) group; 2.1 opens a round at p2r.
    expect(kinds.filter((k) => k === 'par')).toHaveLength(4)
    expect(kinds.filter((k) => k === 'round')).toHaveLength(1)
    for (let seed = 1; seed <= 25; seed++) {
      const specs = [SPEC_2, SPEC_7, SPEC_9].map((s) => ({ ...s, tasks: shuffle(s.tasks, seed * 7) }))
      // The binding (ALY-2) is the working-on spec; specKeys in any last-touch order the API may send (D-01).
      const specKeys = shuffle(['ALY-2', 'ALY-7', 'ALY-9'], seed * 17)
      const model = build(shuffle(entries, seed), { ...over, specKeys }, shuffle(specs, seed * 13))
      expect(model).toEqual(expected)
      expect(treeRows(model, open)).toEqual(treeRows(expected, open))
    }
  })
})

describe('buildTree keys arriving and starting calls (AC-14, BR-04)', () => {
  it('a keyed-role call without a key sits in Build and moves once, when its key arrives', () => {
    const frames = [
      [call('p', 1, { active: true })],
      [call('p', 1, { active: true, start: 'Pilot slice' })],
      [call('p', 1, { active: true, taskKey: 'ALY-2.3' })],
      [call('p', 1, { taskKey: 'ALY-2.3' }), call('c', 20, { role: 'copilot' })],
      [call('p', 1, { taskKey: 'ALY-2.3' }), call('c', 20, { role: 'copilot', taskKey: 'ALY-2.3' })],
    ]
    const nodesOfP = frames.map((entries) => placement(build(entries)).p)
    expect(nodesOfP).toEqual(['build', 'build', 'task:ALY-2.3', 'task:ALY-2.3', 'task:ALY-2.3'])
    const moves = nodesOfP.filter((id, i) => i > 0 && id !== nodesOfP[i - 1])
    expect(moves).toEqual(['task:ALY-2.3'])
    // Build and Other hold only what has no other place: each goes once it is empty.
    expect(nodeIds(build(frames[4]))).toEqual(LAUNCH_SET)
  })

  it('a keyless Medic is a gate review until its key arrives, then moves once to the task node', () => {
    expect(placement(build([call('m', 1, { role: 'medic', active: true })])).m).toBe('gates')
    expect(placement(build([call('m', 1, { role: 'medic', taskKey: 'ALY-2.2' })])).m).toBe('task:ALY-2.2')
  })

  it('a running call with no phrase yet shows "▸ starting…"', () => {
    const rowOf = (entry: TimelineCrewEntry) => {
      const r = node(build([entry]), 'task:ALY-2.2').rows[0]
      if (r.kind !== 'call') throw new Error('not a call')
      return r.starting
    }
    expect(rowOf(call('a', 1, { taskKey: 'ALY-2.2', active: true }))).toBe('▸ starting…')
    expect(rowOf(call('a', 1, { taskKey: 'ALY-2.2', active: true, progress: { text: null, tool: 'Bash' } }))).toBe('▸ starting…')
    expect(rowOf(call('a', 1, { taskKey: 'ALY-2.2', active: true, progress: { text: 'Read tree.ts', tool: 'Read' } }))).toBeNull()
    expect(
      rowOf(call('a', 1, { taskKey: 'ALY-2.2', active: true, trail: { items: [{ at: at(2), text: 'Read tree.ts' }], verbs: [{ verb: 'Read', n: 1 }], count: 1 } })),
    ).toBeNull()
    expect(rowOf(call('a', 1, { taskKey: 'ALY-2.2', active: true, trail: { items: [], verbs: [{ verb: 'Read', n: 3 }], count: 3 } }))).toBeNull()
    expect(rowOf(call('a', 1, { taskKey: 'ALY-2.2' }))).toBeNull()
  })
})

describe('buildTree state rows (AC-15, D-22)', () => {
  it('a needs-you row sits in the node of the latest call started before it, answered once the run moved on', () => {
    const model = build([
      call('dsp', 1, { role: 'dispatcher' }),
      call('p', 5, { taskKey: 'ALY-2.2', active: true }),
      stateAt('ask', 4, 'waiting_input'),
      call('rec', 3, { role: 'recon' }),
    ])
    const planning = node(model, 'planning')
    expect(planning.rows.map((r) => r.id)).toEqual(['par:dsp#0', 'dsp#0', 'rec#0', 'ask'])
    expect(stateRows(planning.rows)).toEqual([{ kind: 'state', id: 'ask', depth: 2, state: 'waiting_input', at: at(4), text: '? needs you', answered: true }])
    expect(model.rootRows).toEqual([])
  })

  it('the live needs-you row carries the note label and is not answered', () => {
    const entries = [call('dsp', 1, { role: 'dispatcher' }), stateAt('old', 2, 'waiting_input'), stateAt('ask', 9, 'waiting_input')]
    const rows = stateRows(node(build(entries, { state: 'waiting_input', noteCode: 'asked_question' }), 'planning').rows)
    expect(rows.map((r) => [r.id, r.text, r.answered])).toEqual([
      ['old', '? needs you', true],
      ['ask', '? needs you · asked a question', false],
    ])
    // An unknown or hostile note code reads as the fixed "update".
    const hostile = stateRows(node(build(entries, { state: 'waiting_input', noteCode: '<img src=x>' }), 'planning').rows)
    expect(hostile[1].text).toBe('? needs you · update')
  })

  it('a needs-you row at the exact start of a call sits in that call\'s node', () => {
    const model = build([call('dsp', 1, { role: 'dispatcher' }), call('p', 5, { taskKey: 'ALY-2.2' }), stateAt('ask', 5, 'waiting_input')])
    expect(rowIds(node(model, 'task:ALY-2.2').rows)).toEqual(['p#0', 'ask'])
    expect(stateRows(node(model, 'planning').rows)).toEqual([])
  })

  it('a needs-you row before any call sits at the root', () => {
    const model = build([stateAt('ask', 0, 'waiting_input'), call('dsp', 1, { role: 'dispatcher' })], { state: 'waiting_input' })
    expect(model.rootRows.map((r) => [r.id, r.depth, r.text, r.answered])).toEqual([['ask', 1, '? needs you', false]])
  })

  it('error rows sit at the root after the nodes, the current one with its note label', () => {
    const model = build([call('dsp', 1, { role: 'dispatcher' }), stateAt('e1', 5, 'error'), stateAt('e2', 9, 'error')], {
      state: 'error',
      noteCode: 'cli_error_rate_limit',
    })
    expect(model.rootRows.map((r) => [r.id, r.state, r.depth, r.text])).toEqual([
      ['e1', 'error', 1, '✕ error'],
      ['e2', 'error', 1, '✕ error · CLI error: rate limit'],
    ])
    expect(node(model, 'planning').rows.map((r) => r.kind)).toEqual(['call'])
  })

  it('the ended row is the last root row, with the end label', () => {
    const model = build([stateAt('end', 9, 'ended'), stateAt('e1', 5, 'error'), call('dsp', 1, { role: 'dispatcher' })], {
      state: 'ended',
      endedAt: at(9),
      noteCode: 'turn_ended',
    })
    expect(model.rootRows.map((r) => [r.id, r.text])).toEqual([
      ['e1', '✕ error'],
      ['end', '✓ ended · turn ended'],
    ])
  })

  it('an ended run without its ended event still gets one ended row, never two', () => {
    const ended = { state: 'ended', endedAt: at(9) }
    expect(build([call('dsp', 1, { role: 'dispatcher' })], ended).rootRows).toEqual([
      { kind: 'state', id: 'ended', depth: 1, state: 'ended', at: at(9), text: '✓ ended', answered: false },
    ])
    expect(build([stateAt('end', 9, 'ended')], ended).rootRows.map((r) => r.id)).toEqual(['end'])
  })

  it('with a PR the ended row reads "PR #N opened", plus "mission complete" with the mission gate; never "merged"', () => {
    const ended = { state: 'ended', endedAt: at(9), noteCode: 'turn_ended' }
    const text = (over: Partial<LiveRun>, entries: TimelineEntry[] = [stateAt('end', 9, 'ended')]) =>
      build(entries, { ...ended, ...over }).rootRows.map((r) => r.text)
    expect(text({ pr: 194, gates: ['MISSION_COMPLETE'] })).toEqual(['✓ ended · PR #194 opened · mission complete'])
    expect(text({ pr: 194 })).toEqual(['✓ ended · PR #194 opened'])
    expect(text({ pr: 194 }, [stateAt('end', 9, 'ended'), ...merged([{ id: 'g', kind: 'gate', gate: 'MISSION_COMPLETE' }])])).toEqual([
      '✓ ended · PR #194 opened · mission complete',
    ])
    expect(text({ pr: 0 })).toEqual(['✓ ended · turn ended'])
    expect(text({ pr: 1.5 })).toEqual(['✓ ended · turn ended'])
    expect(text({ pr: 10000000 })).toEqual(['✓ ended · turn ended'])
    expect(text({ pr: 9999999 })).toEqual(['✓ ended · PR #9999999 opened'])
    expect(text({ pr: null })).toEqual(['✓ ended · turn ended'])
    expect(text({ pr: 194, gates: ['MISSION_COMPLETE'] }).join()).not.toMatch(/merged/)
  })

  it('a run that is not ended shows no ended row from its state alone', () => {
    expect(build([call('dsp', 1, { role: 'dispatcher' })], { state: 'working' }).rootRows).toEqual([])
  })
})

describe('treeRows (AC-07, AC-13 depth)', () => {
  const model = build(
    [
      call('dsp', 1, { role: 'dispatcher' }),
      call('p', 5, { taskKey: 'ALY-2.2' }),
      moveAt('m', 6, 'ALY-2.2', 'todo', 'in_progress'),
      stateAt('end', 9, 'ended'),
    ],
    { state: 'ended', endedAt: at(9) },
  )

  it('root, then every node, then the root state rows; folded nodes hide their rows', () => {
    const rows = treeRows(model, new Map())
    expect(rows.map((r) => [r.kind, r.id, r.depth])).toEqual([
      ['root', 'root', 0],
      ...LAUNCH_SET.map((id) => ['node', id, 1]),
      ['state', 'end', 1],
    ])
    expect(rows.filter((r) => r.kind === 'node').every((r) => r.kind === 'node' && r.open === false)).toBe(true)
  })

  it('an open node shows its rows under it; depth never exceeds 3', () => {
    const rows = treeRows(model, new Map([['task:ALY-2.2', true], ['planning', false]]))
    expect(rows.map((r) => [r.kind, r.id, r.depth])).toEqual([
      ['root', 'root', 0],
      ['node', 'planning', 1],
      ['node', 'task:ALY-2.2', 1],
      ['call', 'p#0', 2],
      ['task', 'm', 2],
      ['node', 'task:ALY-2.1', 1],
      ['node', 'task:ALY-2.5', 1],
      ['node', 'task:ALY-2.3', 1],
      ['node', 'gates', 1],
      ['state', 'end', 1],
    ])
    const inside = rows.filter((r) => r.kind === 'call' || r.kind === 'task')
    expect(inside.every((r) => 'nodeId' in r && r.nodeId === 'task:ALY-2.2')).toBe(true)
    expect(Math.max(...rows.map((r) => r.depth))).toBeLessThanOrEqual(3)
  })

  it('a node marked defaultOpen is open unless the map says otherwise', () => {
    const withDefault: TreeModel = { ...model, nodes: model.nodes.map((n) => (n.id === 'planning' ? { ...n, defaultOpen: true } : n)) }
    expect(treeRows(withDefault, new Map()).map((r) => r.id)).toContain('dsp#0')
    expect(treeRows(withDefault, new Map([['planning', false]])).map((r) => r.id)).not.toContain('dsp#0')
  })

  it('a queued node never opens', () => {
    const queued: TreeModel = { ...model, nodes: model.nodes.map((n) => (n.id === 'planning' ? { ...n, queued: true } : n)) }
    const rows = treeRows(queued, new Map([['planning', true]]))
    expect(rows.map((r) => r.id)).not.toContain('dsp#0')
    expect(rows.find((r) => r.id === 'planning')).toMatchObject({ kind: 'node', open: false })
  })
})

// ---------------------------------------------------------------------------
// ALY-264.12: parallel groups (AC-16), rounds and resumes (AC-17, D-05), queued nodes (AC-18), alerts (AC-25).

const shape = (rows: readonly TreeRow[]) =>
  rows.map((r) => {
    if (r.kind === 'call') return [r.kind, r.id, r.depth, r.par]
    if (r.kind === 'par' || r.kind === 'round') return [r.kind, r.text, r.depth]
    return [r.kind, r.id, r.depth]
  })
const parRows = (rows: readonly TreeRow[]) => rows.filter((r): r is TreeParRow => r.kind === 'par')
const roundRows = (rows: readonly TreeRow[]) => rows.filter((r): r is TreeRoundRow => r.kind === 'round')
const callRow = (rows: readonly TreeRow[], id: string): TreeCallRow => {
  const r = rows.find((x): x is TreeCallRow => x.kind === 'call' && x.id === id)
  if (!r) throw new Error(`no call ${id}`)
  return r
}
const slice = (entries: TimelineEntry[], id = 'task:ALY-2.2') => node(build(entries), id)

describe('parallel groups (AC-16)', () => {
  it('the chain A[0-10], B[5-15], C[12-20] is one group of 3, marked above its first call', () => {
    const n = slice([stepEntry('C', 12, 20, { role: 'medic' }), stepEntry('A', 0, 10, { role: 'copilot' }), stepEntry('B', 5, 15, { role: 'shield' })])
    expect(shape(n.rows)).toEqual([
      ['par', '∥ 3 in parallel', 2],
      ['call', 'A', 2, true],
      ['call', 'B', 2, true],
      ['call', 'C', 2, true],
    ])
    expect(parRows(n.rows)[0]).toMatchObject({ id: 'par:A', count: 3, at: at(0) })
  })

  it('a group of one has no marker: a call that starts at the group end opens a new group', () => {
    const n = slice([stepEntry('A', 0, 10), stepEntry('B', 10, 20, { role: 'copilot' }), stepEntry('C', 25, 30, { role: 'medic' })])
    expect(shape(n.rows)).toEqual([
      ['call', 'A', 2, false],
      ['call', 'B', 2, false],
      ['call', 'C', 2, false],
    ])
  })

  it('a running call counts as ended at infinity', () => {
    const n = slice([stepEntry('A', 0, null), stepEntry('B', 600, 610, { role: 'copilot' })])
    expect(shape(n.rows)).toEqual([
      ['par', '∥ 2 in parallel', 2],
      ['call', 'A', 2, true],
      ['call', 'B', 2, true],
    ])
  })

  it('separate groups in one node each get their own marker; task moves stay in time order between them', () => {
    const n = slice([
      stepEntry('A', 0, 10, { role: 'copilot' }),
      stepEntry('B', 5, 15, { role: 'medic' }),
      moveAt('m', 16, 'ALY-2.2', 'in_review', 'done'),
      stepEntry('C', 20, 30),
      stepEntry('D', 40, 50, { role: 'copilot' }),
      stepEntry('E', 41, 45, { role: 'medic' }),
    ])
    expect(shape(n.rows)).toEqual([
      ['par', '∥ 2 in parallel', 2],
      ['call', 'A', 2, true],
      ['call', 'B', 2, true],
      ['task', 'm', 2],
      ['call', 'C', 2, false],
      ['par', '∥ 2 in parallel', 2],
      ['call', 'D', 2, true],
      ['call', 'E', 2, true],
    ])
  })

  it('3 parallel Recons in Planning', () => {
    const model = build([1, 2, 3].map((i) => stepEntry(`r${i}`, i, 30, { role: 'recon', taskKey: null })))
    expect(shape(node(model, 'planning').rows)).toEqual([
      ['par', '∥ 3 in parallel', 2],
      ['call', 'r1', 2, true],
      ['call', 'r2', 2, true],
      ['call', 'r3', 2, true],
    ])
  })
})

describe('rounds and resumes (AC-17, D-05)', () => {
  // ALY-253-style: Pilot, then Copilot ∥ Medic; the Medic asks a correction, the Copilot ends later and passes.
  const correction = [
    stepEntry('pil#0', 0, 10, { subId: 'pil' }),
    moveAt('m1', 11, 'ALY-2.2', 'in_progress', 'in_review'),
    stepEntry('cop', 12, 24, { role: 'copilot', checks: { ok: 3, run: 3 }, next: 'reviewers' }),
    stepEntry('med', 12, 22, { role: 'medic', ...blocking() }),
    moveAt('m2', 25, 'ALY-2.2', 'in_review', 'in_progress'),
    stepEntry('pil#1', 30, 40, { subId: 'pil', segment: 1, attempt: 1 }),
    stepEntry('cop2', 41, 45, { role: 'copilot' }),
    moveAt('m3', 46, 'ALY-2.2', 'in_progress', 'in_review'),
  ]

  it('a segment > 0 after a pilot_correction reviewer opens "↻ round 2 · after Inspector 1 MEDIUM"; later rows go one level deeper', () => {
    const n = slice(correction)
    expect(shape(n.rows)).toEqual([
      ['call', 'pil#0', 2, false],
      ['task', 'm1', 2],
      ['par', '∥ 2 in parallel', 2],
      ['call', 'cop', 2, true],
      ['call', 'med', 2, true],
      ['task', 'm2', 2],
      ['round', '↻ round 2 · after Inspector 1 MEDIUM', 2],
      ['call', 'pil#1', 3, false],
      ['call', 'cop2', 3, false],
      ['task', 'm3', 3],
    ])
    const [round] = roundRows(n.rows)
    expect(round).toMatchObject({ id: 'round:pil#1', segment: 1, at: at(30) })
    expect(round.reviewer?.id).toBe('med')
  })

  it('among parallel reviewers that both asked a correction, the latest to end names the round', () => {
    const n = slice([
      stepEntry('pil#0', 0, 10),
      stepEntry('med', 12, 22, { role: 'medic', ...blocking() }),
      stepEntry('shi', 13, 25, { role: 'shield', ...blocking({ high: 2 }) }),
      stepEntry('pil#1', 30, null, { segment: 1 }),
    ])
    expect(roundRows(n.rows).map((r) => r.text)).toEqual(['↻ round 2 · after Shield 2 HIGH'])
  })

  it('on an equal end the later row names the round', () => {
    const n = slice([
      stepEntry('pil#0', 0, 10),
      stepEntry('a-med', 12, 22, { role: 'medic', ...blocking() }),
      stepEntry('b-shi', 12, 22, { role: 'shield', ...blocking({ high: 1 }) }),
      stepEntry('pil#1', 30, null, { segment: 1 }),
    ])
    expect(roundRows(n.rows).map((r) => r.text)).toEqual(['↻ round 2 · after Shield 1 HIGH'])
  })

  it('"↻ resumed" without a correction: no reviewer, a passing reviewer, or a correction before the previous segment ended', () => {
    const texts = (entries: TimelineEntry[]) => roundRows(slice(entries).rows).map((r) => r.text)
    // An unblocked Pilot.
    expect(texts([stepEntry('pil#0', 0, 10, { outcome: 'blocked', outcomeCode: 'blocked' }), stepEntry('pil#1', 30, null, { segment: 1 })])).toEqual(['↻ resumed'])
    // The latest reviewer passed.
    expect(texts([stepEntry('pil#0', 0, 10), stepEntry('cop', 12, 20, { role: 'copilot', next: 'reviewers' }), stepEntry('pil#1', 30, null, { segment: 1 })])).toEqual([
      '↻ resumed',
    ])
    // The latest reviewer (not parallel with the Medic) passed after the Medic's correction.
    expect(
      texts([
        stepEntry('pil#0', 0, 10),
        stepEntry('med', 12, 20, { role: 'medic', ...blocking() }),
        stepEntry('cop', 21, 25, { role: 'copilot', next: 'done' }),
        stepEntry('pil#1', 30, null, { segment: 1 }),
      ]),
    ).toEqual(['↻ resumed'])
    // A reviewer still running at the resume does not count.
    expect(texts([stepEntry('pil#0', 0, 10), stepEntry('med', 12, null, { role: 'medic' }), stepEntry('pil#1', 30, null, { segment: 1 })])).toEqual([
      '↻ resumed',
    ])
  })

  it('round n+1 for segment n; each segment > 0 opens its own group, window from the previous segment end', () => {
    const n = slice([
      stepEntry('pil#0', 0, 10),
      stepEntry('med', 12, 20, { role: 'medic', ...blocking() }),
      stepEntry('pil#1', 30, 40, { segment: 1 }),
      stepEntry('pil#2', 50, 60, { segment: 2 }),
      stepEntry('med2', 61, 70, { role: 'medic', ...blocking({ medium: 2 }) }),
      stepEntry('pil#3', 80, null, { segment: 3 }),
    ])
    expect(shape(n.rows)).toEqual([
      ['call', 'pil#0', 2, false],
      ['call', 'med', 2, false],
      ['round', '↻ round 2 · after Inspector 1 MEDIUM', 2],
      ['call', 'pil#1', 3, false],
      // The first Medic ended before segment 1 ended: it does not name segment 2.
      ['round', '↻ resumed', 2],
      ['call', 'pil#2', 3, false],
      ['call', 'med2', 3, false],
      ['round', '↻ round 4 · after Inspector 2 MEDIUM', 2],
      ['call', 'pil#3', 3, false],
    ])
  })

  it('a docs node is never labelled a round and never nests (stage, then publish)', () => {
    const n = slice(
      [
        stepEntry('nav#0', 0, 10, { role: 'navigator', taskKey: 'ALY-2.5', phase: 'stage', outcomeCode: 'pass' }),
        stepEntry('med', 12, 20, { role: 'medic', taskKey: 'ALY-2.5', ...blocking() }),
        stepEntry('nav#1', 30, 40, { role: 'navigator', taskKey: 'ALY-2.5', segment: 1, phase: 'publish' }),
      ],
      'task:ALY-2.5',
    )
    expect(n.kind).toBe('docs')
    expect(shape(n.rows)).toEqual([
      ['call', 'nav#0', 2, false],
      ['call', 'med', 2, false],
      ['call', 'nav#1', 2, false],
    ])
  })

  it('a round closes the open parallel group; calls inside the round group among themselves', () => {
    // The long Copilot is still out when the Pilot resumes: the round starts a new group anyway.
    const n = slice([
      stepEntry('pil#0', 0, 10),
      stepEntry('cop', 2, 100, { role: 'copilot' }),
      stepEntry('med', 5, 20, { role: 'medic', ...blocking() }),
      stepEntry('pil#1', 30, 40, { segment: 1 }),
      stepEntry('cop2', 35, 45, { role: 'copilot' }),
    ])
    expect(shape(n.rows)).toEqual([
      ['par', '∥ 3 in parallel', 2],
      ['call', 'pil#0', 2, true],
      ['call', 'cop', 2, true],
      ['call', 'med', 2, true],
      ['round', '↻ round 2 · after Inspector 1 MEDIUM', 2],
      ['par', '∥ 2 in parallel', 3],
      ['call', 'pil#1', 3, true],
      ['call', 'cop2', 3, true],
    ])
  })

  it('depth never exceeds 3 in treeRows (root 0, node 1, round 2, call 3)', () => {
    const rows = treeRows(build(correction), new Map([['task:ALY-2.2', true]]))
    expect(Math.max(...rows.map((r) => r.depth))).toBe(3)
    expect(rows.filter((r) => r.kind === 'round').map((r) => r.depth)).toEqual([2])
  })
})

describe('queued nodes (AC-18)', () => {
  it('every node with no call and no task move is queued; Final gates until its first call', () => {
    const empty = build([])
    expect(empty.nodes.map((n) => [n.id, n.queued])).toEqual(LAUNCH_SET.map((id) => [id, true]))

    const moving = build([call('dsp', 1, { role: 'dispatcher' }), moveAt('m', 2, 'ALY-2.1', 'todo', 'in_progress')])
    expect(moving.nodes.map((n) => [n.id, n.queued])).toEqual([
      ['planning', false],
      ['task:ALY-2.2', true],
      ['task:ALY-2.1', false],
      ['task:ALY-2.5', true],
      ['task:ALY-2.3', true],
      ['gates', true],
    ])
    expect(node(build([call('m', 3, { role: 'medic', active: true })]), 'gates').queued).toBe(false)
  })

  it('a task added mid-run is a queued node; an unreadable spec or a cancelled task has no node to queue', () => {
    const grown = makeLiveSpec({ ...SPEC_2, tasks: [...SPEC_2.tasks, task('ALY-2.6', 9, 'Added mid-run')] })
    const model = build([call('p', 1, { taskKey: 'ALY-2.2' })], {}, [grown, SPEC_7, SPEC_9])
    expect(node(model, 'task:ALY-2.6')).toMatchObject({ queued: true, rows: [] })
    expect(nodeIds(build([], { ...boundTo('ALY-8'), specKeys: ['ALY-8'] }))).toEqual(['planning', 'gates'])
    expect(nodeIds(build([]))).not.toContain('task:ALY-2.4')
  })

  it('a queued node never opens, and Other is never queued', () => {
    const model = build([call('x', 1, { role: null })])
    expect(node(model, 'other').queued).toBe(false)
    const rows = treeRows(model, new Map(model.nodes.map((n) => [n.id, true])))
    expect(rows.filter((r) => r.kind === 'node' && r.open).map((r) => r.id)).toEqual(['other'])
  })
})

describe('findings bubbling to the node (AC-25)', () => {
  const alertOf = (entries: TimelineEntry[], id = 'task:ALY-2.2') => node(build(entries), id).alert

  it('blocking findings with a correction asked and no later round: the reviewer short form', () => {
    expect(alertOf([stepEntry('pil#0', 0, 10), stepEntry('med', 12, 20, { role: 'medic', ...blocking() })])).toBe('1 MEDIUM')
    expect(alertOf([stepEntry('shi', 12, 20, { role: 'shield', ...blocking({ critical: 1, medium: 3 }) })])).toBe('1 CRITICAL')
  })

  it('a later round clears it; a blocking result inside the last round shows again', () => {
    const base = [stepEntry('pil#0', 0, 10), stepEntry('med', 12, 20, { role: 'medic', ...blocking() })]
    expect(alertOf([...base, stepEntry('pil#1', 30, null, { segment: 1 })])).toBeNull()
    expect(alertOf([...base, stepEntry('pil#1', 30, 40, { segment: 1 }), stepEntry('med2', 41, 50, { role: 'medic', ...blocking({ high: 1 }) })])).toBe(
      '1 HIGH',
    )
    // The segment that opened the last round is not "later" than itself.
    expect(alertOf([...base, stepEntry('pil#1', 30, 40, { segment: 1, outcome: 'fail', outcomeCode: 'fail' })])).toBe('✕ failed')
  })

  it('outcome fail or blocked is blocking on its own', () => {
    expect(alertOf([stepEntry('pil#0', 0, 10, { outcome: 'fail', outcomeCode: 'fail' })])).toBe('✕ failed')
    expect(alertOf([stepEntry('pil#0', 0, 10, { outcome: 'blocked', outcomeCode: 'blocked', attempt: 1 })])).toBe('! blocked')
    expect(alertOf([stepEntry('pil#0', 0, 10, { outcome: 'blocked', outcomeCode: 'blocked' }), stepEntry('pil#1', 20, 30, { segment: 1 })])).toBeNull()
  })

  it('no alert: MEDIUM without a correction asked, LOW findings, a running call, a passing call', () => {
    expect(alertOf([stepEntry('med', 12, 20, { role: 'medic', findings: findings({ medium: 1 }), next: 'reviewers' })])).toBeNull()
    expect(alertOf([stepEntry('med', 12, 20, { role: 'medic', findings: findings({ low: 3 }), next: 'pilot_correction' })])).toBeNull()
    expect(alertOf([stepEntry('med', 12, null, { role: 'medic', ...blocking() })])).toBeNull()
    expect(alertOf([stepEntry('pil#0', 0, 10)])).toBeNull()
    expect(build([]).nodes.every((n) => n.alert === null)).toBe(true)
  })

  it('a passing gate call with MEDIUM+ findings: "N MEDIUM · disposition"', () => {
    const gates = (over: Partial<LiveStep>) =>
      alertOf([stepEntry('med', 0, 20, { role: 'medic', taskKey: null }), stepEntry('shi', 1, 30, { role: 'shield', taskKey: null, gate: 'SHIELD_CLEAR', ...over })], 'gates')
    expect(gates({ findings: findings({ medium: 1, low: 2 }) })).toBe('1 MEDIUM · disposition')
    expect(gates({ findings: findings({ low: 2 }) })).toBeNull()
    expect(gates({ findings: null })).toBeNull()
  })

  it('the alert follows the dispatch order, not the arrival order', () => {
    const entries = [
      stepEntry('pil#0', 0, 10, { outcome: 'fail', outcomeCode: 'fail' }),
      stepEntry('med', 12, 20, { role: 'medic', ...blocking() }),
    ]
    expect(alertOf(entries)).toBe('✕ failed')
    expect(alertOf([...entries].reverse())).toBe('✕ failed')
  })
})

// ---------------------------------------------------------------------------
// ALY-264.13: raw report fields (no chip-label matching), agent identity for rounds (D-05), default open, summaries,
// node chips and meta (AC-19, AC-26) on built nodes.

describe('results come from the raw report, never from chip labels (ALY-264.13)', () => {
  it('chip labels that look blocking on an entry without a report raise no alert and name no round', () => {
    const fake = call('med', 12, {
      role: 'medic',
      taskKey: 'ALY-2.2',
      chips: [{ label: '! 1 MEDIUM', tone: 'warn' }],
      next: { label: '→ correction round', tone: 'next' },
      template: { start: 'Inspector launched', result: 'Inspector returned · fail' },
    })
    const n = slice([call('pil', 0, { taskKey: 'ALY-2.2' }), fake, call('pil2', 30, { taskKey: 'ALY-2.2', segment: 1 })])
    expect(n.alert).toBeNull()
    expect(roundRows(n.rows).map((r) => r.text)).toEqual(['↻ resumed'])
  })

  it('a hand-built entry with a report is read like a merged one', () => {
    const med = call('med', 12, {
      role: 'medic',
      taskKey: 'ALY-2.2',
      report: { outcome: null, outcomeCode: 'blocked', findings: findings({ high: 1 }), checks: null, attempt: null, gate: null, next: 'pilot_correction', phase: null },
    })
    expect(slice([call('pil', 0, { taskKey: 'ALY-2.2' }), med]).alert).toBe('1 HIGH')
  })
})

describe('rounds match the previous segment by agent identity (D-05)', () => {
  // Two Pilots in one node: A ends at 10, B at 28; the Medic asks a correction at 12-20; A resumes at 30.
  const entries = (agentA: string | null) => [
    stepEntry('a#0', 0, 10, { subId: agentA }),
    stepEntry('med', 12, 20, { role: 'medic', ...blocking() }),
    stepEntry('b#0', 15, 28, { subId: 'pilot-b' }),
    stepEntry('a#1', 30, null, { subId: agentA, segment: 1 }),
  ]

  it('the same agent: the window starts at its own previous end, so the Medic names the round', () => {
    expect(roundRows(slice(entries('pilot-a')).rows).map((r) => r.text)).toEqual(['↻ round 2 · after Inspector 1 MEDIUM'])
  })

  it('without an agent id it falls back to the latest segment of the same role', () => {
    expect(roundRows(slice(entries(null)).rows).map((r) => r.text)).toEqual(['↻ resumed'])
  })
})

describe('node status, default open, chips, summary and meta (AC-19, AC-26)', () => {
  const live = (entries: TimelineEntry[], over: Partial<LiveRun> = {}, specs?: LiveSpec[]) => build(entries, over, specs)
  const opens = (model: TreeModel) => model.nodes.filter((n) => n.defaultOpen).map((n) => n.id)
  const chipsOf = (model: TreeModel, id: string, open = false) => nodeChips(node(model, id), model, open).map((c) => c.label)

  it('task nodes carry their task status; phase nodes none', () => {
    const model = live([])
    expect(model.nodes.map((n) => [n.id, n.taskStatus])).toEqual([
      ['planning', null],
      ['task:ALY-2.2', 'todo'],
      ['task:ALY-2.1', 'done'],
      ['task:ALY-2.5', 'todo'],
      ['task:ALY-2.3', 'todo'],
      ['gates', null],
    ])
  })

  it('default open: the running node; a waiting node only while nothing in the live run runs; never done, queued or after the end', () => {
    const planned = [stepEntry('dsp', 0, 10, { role: 'dispatcher', taskKey: null })]
    const pilotOut = [...planned, stepEntry('pil', 12, null)]
    expect(opens(live(pilotOut))).toEqual(['task:ALY-2.2'])
    const handOff = [...planned, stepEntry('pil', 12, 20)]
    const waiting = live(handOff)
    expect(opens(waiting)).toEqual(['task:ALY-2.2'])
    expect(waiting.running).toBe(0)
    // The Pilot of 2.2 waits while the Copilot of 2.3 runs: only the running node opens.
    expect(opens(live([...handOff, stepEntry('cop', 22, null, { role: 'copilot', taskKey: 'ALY-2.3' })]))).toEqual(['task:ALY-2.3'])
    // Ended: nothing waits any more.
    const ended = live(handOff, { state: 'ended', endedAt: at(30) })
    expect(ended).toMatchObject({ ended: true, running: 0 })
    expect(opens(ended)).toEqual([])
    // treeRows uses it when there is no manual state.
    expect(treeRows(live(pilotOut), new Map()).filter((r) => r.kind === 'node' && r.open).map((r) => r.id)).toEqual(['task:ALY-2.2'])
  })

  it('node chips: "▶ running", "back with the Commander", "✓ done", "queued"; the status chip only while folded, the alert always', () => {
    const model = live([
      stepEntry('dsp', 0, 10, { role: 'dispatcher', taskKey: null }),
      stepEntry('pil', 12, 20),
      stepEntry('med', 21, 30, { role: 'medic', ...blocking() }),
      stepEntry('cop', 22, null, { role: 'copilot', taskKey: 'ALY-2.3' }),
    ])
    expect(chipsOf(model, 'planning')).toEqual(['✓ done'])
    expect(chipsOf(model, 'task:ALY-2.2')).toEqual(['1 MEDIUM', 'back with the Commander'])
    expect(chipsOf(model, 'task:ALY-2.2', true)).toEqual(['1 MEDIUM'])
    expect(chipsOf(model, 'task:ALY-2.3')).toEqual(['▶ running'])
    expect(chipsOf(model, 'task:ALY-2.3', true)).toEqual([])
    expect(chipsOf(model, 'gates', true)).toEqual(['queued'])
    expect(nodeChips(node(model, 'task:ALY-2.3'), model, false)).toEqual([{ label: '▶ running', tone: 'accent', dashed: false }])
    expect(nodeChips(node(model, 'gates'), model, false)).toEqual([{ label: 'queued', tone: 'muted', dashed: true }])
    // A task node is done when its task is, a phase node when every call it has returned.
    const done = makeLiveSpec({ ...SPEC_2, tasks: SPEC_2.tasks.map((t) => (t.key === 'ALY-2.2' ? { ...t, status: 'done' as const } : t)) })
    expect(chipsOf(live([stepEntry('pil', 12, 20)], {}, [done, SPEC_7, SPEC_9]), 'task:ALY-2.2')).toEqual(['✓ done'])
  })

  it('a phase node whose calls returned waits until the flow moves on (d): a later node that is not queued', () => {
    const dsp = stepEntry('dsp', 0, 10, { role: 'dispatcher', taskKey: null })
    const waiting = live([dsp])
    const plan = node(waiting, 'planning')
    expect(nodeStatus(plan, waiting)).toBe('waiting')
    expect(chipsOf(waiting, 'planning')).toEqual(['back with the Commander'])
    expect(plan.defaultOpen).toBe(true)
    expect(nodeMeta(plan, waiting)).toEqual({ startedAt: at(0), ms: null, active: true })
    // The Pilot of 2.2 starts: Planning is done.
    const moved = live([dsp, stepEntry('pil', 12, null)])
    expect(nodeStatus(node(moved, 'planning'), moved)).toBe('done')
    expect(nodeMeta(node(moved, 'planning'), moved)).toEqual({ startedAt: at(0), ms: 10_000, active: false })
    // Survey: the Guide node getting a call ends Planning; Final gates waits for the Inspector's approval (c).
    const survey = live([stepEntry('rec', 0, 10, { role: 'recon', taskKey: null })], { mode: 'survey' })
    expect(nodeStatus(node(survey, 'planning'), survey)).toBe('waiting')
    const guided = live([stepEntry('rec', 0, 10, { role: 'recon', taskKey: null }), stepEntry('dsp', 12, null, { role: 'dispatcher', taskKey: null })], { mode: 'survey' })
    expect(nodeStatus(node(guided, 'planning'), guided)).toBe('done')
    const gates = live([stepEntry('med', 0, 10, { role: 'medic', taskKey: null })])
    expect(nodeStatus(node(gates, 'gates'), gates)).toBe('waiting')
    const looked = live([stepEntry('med', 0, 10, { role: 'medic', taskKey: null }), stepEntry('wat', 12, 20, { role: 'watcher', taskKey: null })])
    expect(nodeStatus(node(looked, 'gates'), looked)).toBe('waiting')
    const approved = live([stepEntry('med', 0, 10, { role: 'medic', taskKey: null }), stepEntry('wat', 12, 20, { role: 'watcher', taskKey: null, gate: 'WATCHER_APPROVED' })])
    expect(nodeStatus(node(approved, 'gates'), approved)).toBe('done')
    // Other keeps the plain rule: done once every call returned.
    const other = build([stepEntry('x', 0, 10, { role: null, taskKey: null })], { role: 'session', mode: null })
    expect(nodeStatus(node(other, 'other'), other)).toBe('done')
  })

  it('a phase node whose calls returned is done once the run ended (a)', () => {
    const ended = live([stepEntry('dsp', 0, 10, { role: 'dispatcher', taskKey: null })], { state: 'ended', endedAt: at(30) })
    expect(nodeStatus(node(ended, 'planning'), ended)).toBe('done')
    expect(chipsOf(ended, 'planning')).toEqual(['✓ done'])
    expect(nodeMeta(node(ended, 'planning'), ended)).toEqual({ startedAt: at(0), ms: 10_000, active: false })
  })

  it('the docs node reads "staged · publish after gates" once its Navigator staged and its task is not done', () => {
    const stage = stepEntry('nav', 0, 10, { role: 'navigator', taskKey: 'ALY-2.5', phase: 'stage' })
    expect(chipsOf(live([stage]), 'task:ALY-2.5')).toEqual(['staged · publish after gates'])
    const staged = live([stage])
    expect(nodeChips(node(staged, 'task:ALY-2.5'), staged, false)[0]).toMatchObject({ tone: 'next', dashed: true })
    // Without a stage, or a failed stage: back with the Commander.
    expect(chipsOf(live([stepEntry('nav', 0, 10, { role: 'navigator', taskKey: 'ALY-2.5' })]), 'task:ALY-2.5')).toEqual(['back with the Commander'])
    expect(chipsOf(live([stepEntry('nav', 0, 10, { role: 'navigator', taskKey: 'ALY-2.5', phase: 'stage', outcomeCode: 'fail' })]), 'task:ALY-2.5')).toEqual([
      '✕ failed',
      'back with the Commander',
    ])
  })

  // ALY-282: nothing handed back on a node with no call, so it never reads "back with the Commander" (ALY-284 AC-07, D-07).
  const STARTING = { label: '▶ starting', tone: 'accent', dashed: false }
  const SPECS_IN_PROGRESS = [
    makeLiveSpec({ ...SPEC_2, tasks: SPEC_2.tasks.map((t) => (t.key === 'ALY-2.2' ? { ...t, status: 'in_progress' as const } : t)) }),
    SPEC_7,
    SPEC_9,
  ]
  const started = moveAt('m', 1, 'ALY-2.2', 'todo', 'in_progress')

  it('a task in progress with no call placed reads "▶ starting", and its status stays waiting (AC-01, BR-02)', () => {
    const model = live([started], {}, SPECS_IN_PROGRESS)
    const n = node(model, 'task:ALY-2.2')
    expect(nodeStatus(n, model)).toBe('waiting')
    expect(nodeChips(n, model, false)).toEqual([STARTING])
    expect(chipsOf(model, 'task:ALY-2.2')).not.toContain('back with the Commander')
  })

  it('an Other node holding only a task move reads "queued": no call and no task of its own (BR-01)', () => {
    const model = build([moveAt('m', 1, 'ZED-4.1', 'todo', 'in_progress')])
    expect(nodeChips(node(model, 'other'), model, false)).toEqual([{ label: 'queued', tone: 'muted', dashed: true }])
  })

  it('a task in progress reads "back with the Commander", not "▶ starting", once a call returned on it (AC-02, BR-01)', () => {
    const model = live([started, stepEntry('pil', 2, 12)], {}, SPECS_IN_PROGRESS)
    expect(chipsOf(model, 'task:ALY-2.2')).toEqual(['back with the Commander'])
  })

  it('an open no-call node shows no "▶ starting" chip, like every status chip but queued (AC-03)', () => {
    const model = live([started], {}, SPECS_IN_PROGRESS)
    expect(nodeChips(node(model, 'task:ALY-2.2'), model, true)).toEqual([])
  })

  it('a no-call node of an ended run falls to "queued": nothing is starting any more (ALY-284.20)', () => {
    const model = live([started], { state: 'ended', endedAt: at(30) }, SPECS_IN_PROGRESS)
    expect(model.ended).toBe(true)
    expect(nodeChips(node(model, 'task:ALY-2.2'), model, false)).toEqual([{ label: 'queued', tone: 'muted', dashed: true }])
  })

  it('a task left in progress keeps "back with the Commander" on an ended run (ALY-284.20, not part of the decision)', () => {
    const model = live([started, stepEntry('pil', 2, 12)], { state: 'ended', endedAt: at(30) }, SPECS_IN_PROGRESS)
    expect(chipsOf(model, 'task:ALY-2.2')).toEqual(['back with the Commander'])
  })

  it('a done task with no rows reads "✓ done", not "queued" (AC-03)', () => {
    expect(chipsOf(live([]), 'task:ALY-2.1')).toEqual(['✓ done'])
  })

  it('a done task with a done move and no call reads "✓ done", not "▶ starting" (AC-03)', () => {
    const done = makeLiveSpec({ ...SPEC_2, tasks: SPEC_2.tasks.map((t) => (t.key === 'ALY-2.2' ? { ...t, status: 'done' as const } : t)) })
    const model = live([moveAt('m', 1, 'ALY-2.2', 'in_review', 'done')], {}, [done, SPEC_7, SPEC_9])
    expect(chipsOf(model, 'task:ALY-2.2')).toEqual(['✓ done'])
  })

  it('an in-progress task with no move row reads "▶ starting", not "queued" (ALY-284 AC-07)', () => {
    expect(chipsOf(live([], {}, SPECS_IN_PROGRESS), 'task:ALY-2.2')).toEqual(['▶ starting'])
  })

  it('a keyless call whose description names the task stays out of its node, which still reads "▶ starting" (AC-05)', () => {
    const model = live([started, stepEntry('cop', 2, 12, { role: 'copilot', taskKey: null, desc: 'Check ALY-2.2' })], {}, SPECS_IN_PROGRESS)
    expect(node(model, 'other').rows.map((r) => r.kind)).toEqual(['call'])
    expect(node(model, 'task:ALY-2.2').rows.map((r) => r.kind)).toEqual(['task'])
    expect(nodeChips(node(model, 'task:ALY-2.2'), model, false)).toEqual([STARTING])
  })

  it('summaries: round-0 calls as "<Role> <short>", " ∥ " inside a group, "…" while running, then the round; no call: the status word', () => {
    const slice22 = (entries: TimelineEntry[]) => {
      const model = live(entries)
      return nodeSummary(node(model, 'task:ALY-2.2'), model)
    }
    const base = [
      stepEntry('pil#0', 0, 10, { subId: 'pil' }),
      stepEntry('cop', 12, 24, { role: 'copilot', checks: { ok: 3, run: 3 } }),
      stepEntry('med', 12, 22, { role: 'medic', ...blocking() }),
    ]
    expect(slice22(base)).toBe('Engineer ✓ · Inspector ✓ 3/3 ∥ Inspector 1 MEDIUM')
    expect(slice22([...base, stepEntry('pil#1', 30, null, { subId: 'pil', segment: 1, attempt: 1 })])).toBe(
      'Engineer ✓ · Inspector ✓ 3/3 ∥ Inspector 1 MEDIUM → round 2 …',
    )
    expect(slice22([...base, stepEntry('pil#1', 30, 40, { subId: 'pil', segment: 1, attempt: 1 })])).toBe('Engineer ✓ · Inspector ✓ 3/3 ∥ Inspector 1 MEDIUM → round 2 ✓')
    expect(slice22([...base, stepEntry('pil#1', 30, 40, { subId: 'pil', segment: 1, outcomeCode: 'fail' })])).toBe(
      'Engineer ✓ · Inspector ✓ 3/3 ∥ Inspector 1 MEDIUM → round 2 …',
    )
    expect(slice22([stepEntry('pil', 0, null)])).toBe('Engineer …')
    expect(slice22([moveAt('m', 1, 'ALY-2.2', 'todo', 'in_progress')])).toBe('todo')
    // Planning counts the task nodes for the Strategist.
    const model = live([stepEntry('str', 0, 10, { role: 'strategist', taskKey: null })])
    expect(nodeSummary(node(model, 'planning'), model)).toBe('Pathfinder ✓ 4 slices')
    // A node with no call and no key: its title.
    const other = build([moveAt('m', 1, 'ALY-8.1', 'todo', 'in_progress')])
    expect(nodeSummary(node(other, 'other'), other)).toBe('Steps without a known place')
  })

  it('meta: first start to last end once done; ticking (active) while running or waiting; fixed once the run ended; none without a call', () => {
    const entries = [stepEntry('pil', 12, 20), stepEntry('cop', 25, 40, { role: 'copilot' })]
    const model = live([stepEntry('dsp', 0, 10, { role: 'dispatcher', taskKey: null }), ...entries])
    expect(nodeMeta(node(model, 'planning'), model)).toEqual({ startedAt: at(0), ms: 10_000, active: false })
    expect(nodeMeta(node(model, 'task:ALY-2.2'), model)).toEqual({ startedAt: at(12), ms: null, active: true })
    const ended = live(entries, { state: 'ended', endedAt: at(50) })
    expect(nodeMeta(node(ended, 'task:ALY-2.2'), ended)).toEqual({ startedAt: at(12), ms: 28_000, active: false })
    expect(nodeMeta(node(model, 'gates'), model)).toBeNull()
  })
})

describe('the answer slot of the newest needs-you row (ALY-270 AC-10)', () => {
  const WAITING = { state: 'waiting_input' } as const
  const SPECS = [SPEC_2, SPEC_7, SPEC_9]
  const withRequest = (entries: TimelineEntry[], over: Partial<LiveRun> = {}) => buildTree({ run: run(over), entries, specs: SPECS, requestShowing: true })
  const slots = (model: TreeModel) => [...model.nodes.flatMap((n) => stateRows(n.rows)), ...model.rootRows].filter((r) => r.answerSlot === true).map((r) => r.id)

  it('leaves every row as it was without a request showing: the key is not even there', () => {
    const entries = [call('dsp', 1, { role: 'dispatcher' }), stateAt('ask', 4, 'waiting_input')]
    const base = build(entries, WAITING)
    expect(stateRows(node(base, 'planning').rows).some((r) => 'answerSlot' in r)).toBe(false)
    expect(buildTree({ run: run(WAITING), entries, specs: SPECS, requestShowing: false })).toEqual(base)
  })

  it('marks only the newest needs-you row of the session, wherever the older ones sit', () => {
    const entries = [stateAt('first', 0, 'waiting_input'), call('dsp', 1, { role: 'dispatcher' }), stateAt('old', 2, 'waiting_input'), call('p', 5, { taskKey: 'ALY-2.2' }), stateAt('ask', 9, 'waiting_input')]
    expect(slots(withRequest(entries, WAITING))).toEqual(['ask'])
  })

  it('marks a needs-you row at the root, keeping it there', () => {
    const model = withRequest([stateAt('ask', 0, 'waiting_input'), call('dsp', 1, { role: 'dispatcher' })], WAITING)
    expect(model.rootRows.map((r) => [r.id, r.depth, r.answerSlot])).toEqual([['ask', 1, true]])
  })

  it('stays on the row once the session moved on, the row reading as answered (AC-05)', () => {
    const model = withRequest([call('dsp', 1, { role: 'dispatcher' }), stateAt('ask', 4, 'waiting_input')], { state: 'working' })
    const [row] = stateRows(node(model, 'planning').rows)
    expect([row.answered, row.answerSlot]).toEqual([true, true])
  })

  it('marks nothing on a session with no needs-you row, and no error or ended row', () => {
    const entries = [call('dsp', 1, { role: 'dispatcher' }), stateAt('e', 4, 'error')]
    expect(slots(withRequest(entries, { state: 'error' }))).toEqual([])
  })

  it('leaves the default open of every node, and so what follow mode keeps in view, as it was', () => {
    // A Pilot still running on 2.2 while a needs-you row lands in the later node 2.3: 2.3 is folded by default.
    const entries = [call('p', 1, { taskKey: 'ALY-2.2', active: true }), call('q', 3, { taskKey: 'ALY-2.3' }), stateAt('ask', 5, 'waiting_input')]
    const base = build(entries, WAITING)
    const model = withRequest(entries, WAITING)
    expect(model.nodes.map((n) => n.defaultOpen)).toEqual(base.nodes.map((n) => n.defaultOpen))
    expect(activeNodeId(model)).toBe('task:ALY-2.2')
    expect(activeNodeId(model)).toBe(activeNodeId(base))
  })

  describe('the pinned row (slotRowId)', () => {
    const twoAsks = [call('dsp', 1, { role: 'dispatcher' }), stateAt('old', 2, 'waiting_input'), stateAt('ask', 9, 'waiting_input')]
    const pinned = (slotRowId: string | null) => buildTree({ run: run(WAITING), entries: twoAsks, specs: SPECS, requestShowing: true, slotRowId })

    it('keeps the slot on the pinned row, though a newer one exists', () => {
      expect(slots(pinned('old'))).toEqual(['old'])
      expect(slotRowOf(pinned('old'))).toBe('old')
    })

    it('goes to the newest row without a pin, or when the pinned row is gone', () => {
      expect(slots(pinned(null))).toEqual(['ask'])
      expect(slots(pinned('gone'))).toEqual(['ask'])
    })

    it('never pins a row that is not a needs-you row', () => {
      const entries = [...twoAsks, stateAt('e', 12, 'error')]
      expect(slots(buildTree({ run: run(WAITING), entries, specs: SPECS, requestShowing: true, slotRowId: 'e' }))).toEqual(['ask'])
    })

    it('changes nothing with no request showing, whatever the pin says', () => {
      expect(buildTree({ run: run(WAITING), entries: twoAsks, specs: SPECS, slotRowId: 'old' })).toEqual(build(twoAsks, WAITING))
    })

    it('reads a slot at the root, and null without one', () => {
      expect(slotRowOf(withRequest([stateAt('ask', 0, 'waiting_input')], WAITING))).toBe('ask')
      expect(slotRowOf(build(twoAsks, WAITING))).toBeNull()
    })
  })

  describe('slotNodeToOpen', () => {
    const NONE: ReadonlyMap<string, boolean> = new Map()
    const folded = [call('p', 1, { taskKey: 'ALY-2.2', active: true }), call('q', 3, { taskKey: 'ALY-2.3' }), stateAt('ask', 5, 'waiting_input')]

    it('names the node of the slot when it is folded by default', () => {
      expect(slotNodeToOpen(withRequest(folded, WAITING), NONE)).toBe('task:ALY-2.3')
    })

    it('names no node when the default already opens it', () => {
      const model = withRequest([call('dsp', 1, { role: 'dispatcher' }), stateAt('ask', 4, 'waiting_input')], WAITING)
      expect(node(model, 'planning').defaultOpen).toBe(true)
      expect(slotNodeToOpen(model, NONE)).toBeNull()
    })

    it('names no node once the owner set its open state by hand: a manual fold wins', () => {
      expect(slotNodeToOpen(withRequest(folded, WAITING), new Map([['task:ALY-2.3', false]]))).toBeNull()
    })

    it('names no node for a slot at the root, or without a slot', () => {
      expect(slotNodeToOpen(withRequest([stateAt('ask', 0, 'waiting_input')], WAITING), NONE)).toBeNull()
      expect(slotNodeToOpen(build(folded, WAITING), NONE)).toBeNull()
    })
  })
})
