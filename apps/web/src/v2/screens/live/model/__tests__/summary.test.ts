// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { LiveEvent, LiveFindings, LiveRun, LiveSpec, LiveStep, LiveTaskStatus } from '@/types/live.types'
import { LIVE_RUN_UUID, makeLiveRun, makeLiveSpec, makeLiveStep } from '@/test/fixtures/live'
import { formatDuration } from '../format'
import {
  callChips,
  callReport,
  callShort,
  defaultOpen,
  nodeChips,
  nodeMeta,
  nodeStatus,
  nodeSummary,
  reportChips,
  taskNodeCount,
  verbsLine,
} from '../summary'
import { mergeTimeline, type TimelineCrewEntry, type TimelineEntry } from '../timeline'
import { buildTree, type TreeModel } from '../tree'

// ALY-264.13: the D-20 chip and short-form table, the AC-19 fold summary, the AC-26 node chips, meta and default
// open, driven from the LtTreeDesk v149 board script (`dev/tree-board.json`) and its golden (`tree-golden.json`, D-09).

interface BoardCall {
  node: string
  role: string
  ts: number
  te: number | null
  chips: [string, string][]
  short: string
  next: string | null
  rnd: number
}
interface BoardNode {
  id: string
  label: string
  key: string | null
}
interface BoardSession {
  id: string
  mode: string
  nodes: BoardNode[]
  calls: BoardCall[]
  tasks: [number, string, LiveTaskStatus, LiveTaskStatus][]
  states: [number, string, string][]
  ev: [number, string, number, number][]
  spec: { key: string; tasks: [string, string][] } | null
}
interface GoldenNode {
  t: 'node'
  id: string
  label: string
  txt: string
  open: boolean
  queued: boolean
  chips: string[]
  meta: string
}
interface GoldenFrame {
  n: number
  clock: string
  rows: ({ t: string } & Partial<GoldenNode>)[]
}

const BOARD = JSON.parse(readFileSync(join(__dirname, '../../dev/tree-board.json'), 'utf8')) as { sessions: BoardSession[] }
const GOLDEN = JSON.parse(readFileSync(join(__dirname, 'goldens/tree-golden.json'), 'utf8')) as { sessions: { id: string; frames: GoldenFrame[] }[] }
/** The board's fixed words by the names on screen (ALY-323 D-03): the golden itself keeps the design's. */
const NEW_NAMES: Record<string, string> = {
  Armorer: 'Scout', Strategist: 'Pathfinder', Dispatcher: 'Pathfinder', Copilot: 'Inspector', Medic: 'Inspector', Optimizer: 'Inspector',
  Recon: 'Scout', Architect: 'Pathfinder', Pilot: 'Engineer', Watcher: 'Inspector', Navigator: 'Archivist', captain: 'Commander',
}
const renamed = (text: string) => text.replace('★ SHIELD_CLEAR', '★ SHIELD CLEAR').replace('★ WATCHER_APPROVED', '★ INSPECTOR APPROVED').replace(new RegExp(`\\b(${Object.keys(NEW_NAMES).join('|')})\\b`, 'g'), (word) => NEW_NAMES[word])
const S731 = BOARD.sessions.find((s) => s.id === '731f') as BoardSession
const FRAMES_731 = GOLDEN.sessions.find((s) => s.id === '731f')?.frames ?? []

const T0_MS = Date.parse('2026-10-20T00:00:00.000Z')
const at = (s: number) => new Date(T0_MS + s * 1000).toISOString()
const findings = (over: Partial<LiveFindings> = {}): LiveFindings => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0, ...over })

/**
 * What each crew call of session 731f reports (the raw API fields behind the board's pre-rendered chips), by call
 * index; `agent` and `segment` give the D-05 step segment (the 260.3 Pilot resumes as segment 1).
 */
const RAW_731: Record<number, Partial<LiveStep> & { agent?: string }> = {
  0: { outcomeCode: 'ready' },
  1: { outcomeCode: 'pass' },
  2: { outcomeCode: 'pass' },
  3: { outcomeCode: 'pass' },
  4: { outcomeCode: 'pass', checks: { ok: 2, run: 2 } },
  5: { outcomeCode: 'advisory' },
  6: { outcomeCode: 'pass' },
  7: { outcomeCode: 'pass', checks: { ok: 4, run: 4 } },
  8: { outcomeCode: 'pass', findings: findings() },
  9: { outcomeCode: 'pass', agent: 'pilot-s3' },
  10: { outcomeCode: 'pass', checks: { ok: 3, run: 3 } },
  11: { outcomeCode: 'blocked', findings: findings({ medium: 1 }), next: 'pilot_correction' },
  12: { outcomeCode: 'pass', attempt: 1, agent: 'pilot-s3', segment: 1 },
  13: { outcomeCode: 'pass', checks: { ok: 3, run: 3 } },
  14: { outcomeCode: 'pass', findings: findings() },
  15: { outcomeCode: 'pass' },
  16: { outcomeCode: 'pass', checks: { ok: 2, run: 2 } },
  17: { outcomeCode: 'pass', phase: 'stage' },
  18: { outcomeCode: 'pass', findings: findings() },
  19: { outcomeCode: 'pass', gate: 'SHIELD_CLEAR', findings: findings({ medium: 1 }) },
  20: { outcomeCode: 'approved', gate: 'WATCHER_APPROVED', checks: { ok: 8, run: 8 } },
  21: { outcomeCode: 'pass', phase: 'publish' },
}

/** One stored step segment of a board call, through the real merge. */
function boardStep(i: number, ended: boolean): LiveStep {
  const c = S731.calls[i]
  const { agent = `${c.role}-${i}`, ...raw } = RAW_731[i]
  const node = S731.nodes.find((n) => n.id === c.node)
  return makeLiveStep({
    key: `${agent}#${raw.segment ?? 0}`,
    id: null,
    subId: agent,
    agentKey: null,
    role: c.role as LiveStep['role'],
    taskKey: node?.key ?? null,
    segment: 0,
    attempt: null,
    state: ended ? 'ended' : 'running',
    outcome: null,
    startedAt: at(c.ts),
    endedAt: ended && c.te !== null ? at(c.te) : null,
    desc: null,
    summary: null,
    next: null,
    checks: null,
    findings: null,
    gate: null,
    phase: null,
    ...raw,
  })
}

/** The board's model after `n` events of session 731f, as the API would serve it. */
function frame731(n: number): { model: TreeModel; entries: TimelineEntry[]; clock: number } {
  const started = new Set<number>()
  const ended = new Set<number>()
  const status: Record<string, LiveTaskStatus> = {}
  const moves: LiveEvent[] = []
  let clock = 0
  let state = 'working'
  for (const [t, kind, idx] of S731.ev.slice(0, n)) {
    clock = t
    if (kind === 's') started.add(idx)
    else if (kind === 'e') ended.add(idx)
    else if (kind === 't') {
      const [tt, key, from, to] = S731.tasks[idx]
      status[key] = to
      moves.push({ id: `t${idx}`, at: at(tt), createdAt: at(tt), runId: LIVE_RUN_UUID, kind: 'task', taskKey: key, from, to })
    } else if (kind === 'st') state = S731.states[idx][1]
  }
  const run: LiveRun = makeLiveRun({
    id: LIVE_RUN_UUID,
    role: 'bridge',
    mode: 'launch',
    state: state as LiveRun['state'],
    endedAt: state === 'ended' ? at(clock) : null,
    specKeys: ['DEM-110'],
    binding: { epic: null, spec: { key: 'DEM-110', title: 'Shop checkout leftovers' }, taskKey: null, source: 'launch' },
  })
  const steps = [...started].map((i) => boardStep(i, ended.has(i)))
  const entries = mergeTimeline({ pages: [{ events: moves, nextBefore: null, steps }], tail: [], run })
  const spec: LiveSpec = makeLiveSpec({
    key: 'DEM-110',
    title: 'Shop checkout leftovers',
    tasks: (S731.spec?.tasks ?? []).map(([key, title], position) => ({ key, title, status: status[key] ?? 'todo', blocked: false, position, dependsOn: [] })),
  })
  return { model: buildTree({ run, entries, specs: [spec] }), entries, clock }
}

const ROLE_OF: Record<string, string> = { plan: 'planning', gates: 'gates' }
const nodeIdOf = (boardId: string) => ROLE_OF[boardId] ?? `task:${S731.nodes.find((n) => n.id === boardId)?.key}`

const crewOf = (entries: TimelineEntry[], i: number): TimelineCrewEntry => {
  const c = S731.calls[i]
  const found = entries.find(
    (e): e is TimelineCrewEntry => e.kind === 'crew' && e.role === c.role && e.at === at(c.ts) && e.segment === (RAW_731[i].segment ?? 0),
  )
  if (!found) throw new Error(`no entry for call ${i}`)
  return found
}

describe('D-20 chip table and short forms against the LtTreeDesk calls of 731f (AC-24)', () => {
  const { entries, model } = frame731(S731.ev.length)
  const opts = { taskNodeCount: taskNodeCount(model) }

  it('has five task nodes (the Strategist slice count)', () => {
    expect(opts.taskNodeCount).toBe(5)
  })

  it.each(S731.calls.map((c, i) => [i, c.role, c] as const))('call %i (%s): the board chips, next chip and short form', (i, _role, c) => {
    const entry = crewOf(entries, i)
    const { chips, next } = callChips(entry, opts)
    expect(chips.map((chip) => chip.label)).toEqual(c.chips.map(([txt]) => renamed(txt)))
    expect(chips.map((chip) => chip.tone)).toEqual(c.chips.map(([, tone]) => (tone === 'g' ? 'ok' : tone)))
    expect(next?.label ?? null).toBe(c.next)
    expect(callShort(entry, opts)).toBe(c.short)
  })

  it('a running call has no chips and the short form "…"', () => {
    const { entries: live } = frame731(S731.ev.findIndex(([, kind, idx]) => kind === 'e' && idx === 0))
    const running = crewOf(live, 0)
    expect(running.active).toBe(true)
    expect(callChips(running, opts)).toEqual({ chips: [], next: null })
    expect(callShort(running, opts)).toBe('…')
  })
})

describe('reportChips (D-20, AC-24)', () => {
  const chips = (fields: Parameters<typeof callReport>[0], role: string | null = 'pilot', taskNodeCount?: number) =>
    reportChips(callReport(fields), role, { taskNodeCount })

  it('outcome chips: passed, ready, advisory, failed, blocked; an unknown code reads "↩ returned"; no code, no chip', () => {
    expect(chips({ outcomeCode: 'pass' }).chips).toEqual([{ label: '✓ passed', tone: 'ok' }])
    expect(chips({ outcome: 'success' }).chips).toEqual([{ label: '✓ passed', tone: 'ok' }])
    expect(chips({ outcomeCode: 'ready' }, 'dispatcher').chips).toEqual([{ label: '✓ ready', tone: 'ok' }])
    expect(chips({ outcomeCode: 'advisory' }, 'medic').chips).toEqual([{ label: '✓ advisory', tone: 'ok' }])
    expect(chips({ outcomeCode: 'fail' }).chips).toEqual([{ label: '✕ failed', tone: 'error' }])
    expect(chips({ outcome: 'blocked' }, 'medic').chips).toEqual([{ label: '! blocked', tone: 'warn' }])
    expect(chips({ outcomeCode: 'something-new' }).chips).toEqual([{ label: '↩ returned', tone: 'next' }])
    expect(chips({ outcome: '<script>alert(1)</script>' }).chips).toEqual([{ label: '↩ returned', tone: 'next' }])
    expect(chips({}).chips).toEqual([])
    // outcomeCode decides over outcome.
    expect(chips({ outcomeCode: 'ready', outcome: 'fail' }, 'armorer').chips).toEqual([{ label: '✓ ready', tone: 'ok' }])
  })

  it('AC-24: a "→ correction round" chip only for next = pilot_correction, no chip for the other next values', () => {
    expect(chips({ next: 'pilot_correction' }, 'medic').next).toEqual({ label: '→ correction round', tone: 'next' })
    for (const next of ['reviewers', 'watcher', 'done', 'mothership', 'pr', null, 7]) {
      for (const role of ['pilot', 'copilot', 'shield', 'watcher', null]) expect(chips({ next }, role).next).toBeNull()
    }
  })

  it('findings: null, empty, wrong casing and out-of-range shapes give no chip; zero is "✓ clear"', () => {
    for (const bad of [null, undefined, {}, [], 'medium', { CRITICAL: 0, HIGH: 0, MEDIUM: 1, LOW: 0, INFO: 0 }, { ...findings(), medium: 100 }, { ...findings(), high: -1 }, { ...findings(), low: 1.5 }]) {
      expect(chips({ findings: bad }, 'medic').chips).toEqual([])
    }
    expect(chips({ findings: findings() }, 'medic').chips).toEqual([{ label: '✓ clear', tone: 'ok' }])
    expect(chips({ findings: findings({ critical: 1, medium: 3 }) }, 'shield').chips).toEqual([{ label: '! 1 CRITICAL', tone: 'error' }])
    expect(chips({ findings: findings({ medium: 2 }) }, 'medic').chips).toEqual([{ label: '! 2 MEDIUM', tone: 'warn' }])
  })

  it('a passing gate with MEDIUM+ findings reads "N MEDIUM · disposition"; with a correction asked it stays blocking', () => {
    expect(chips({ gate: 'SHIELD_CLEAR', findings: findings({ medium: 1, low: 2 }) }, 'shield').chips).toEqual([
      { label: '★ SHIELD CLEAR', tone: 'ok' },
      { label: '1 MEDIUM · disposition', tone: 'warn' },
    ])
    expect(chips({ gate: 'SHIELD_CLEAR', findings: findings({ high: 1 }), next: 'pilot_correction' }, 'shield').chips).toEqual([
      { label: '★ SHIELD CLEAR', tone: 'ok' },
      { label: '! 1 HIGH', tone: 'error' },
    ])
    // A failed or blocked gate call is not passing: its findings stay a blocking chip, as the node alert reads it.
    expect(chips({ gate: 'SHIELD_CLEAR', findings: findings({ medium: 1 }), outcomeCode: 'blocked' }, 'shield').chips).toEqual([
      { label: '★ SHIELD CLEAR', tone: 'ok' },
      { label: '! 1 MEDIUM', tone: 'warn' },
    ])
    expect(chips({ gate: 'SHIELD_CLEAR', findings: findings({ high: 2 }), outcome: 'fail' }, 'shield').chips[1]).toEqual({ label: '! 2 HIGH', tone: 'error' })
    // A gate the role may not report is dropped, so the findings stay a blocking chip.
    expect(chips({ gate: 'SHIELD_CLEAR', findings: findings({ medium: 1 }) }, 'medic').chips).toEqual([{ label: '! 1 MEDIUM', tone: 'warn' }])
  })

  it('checks read "✓ ok/run checks" (Watcher "ACs"), rounds "✓ round N+1", phases "✓ staged" / "✓ published"', () => {
    expect(chips({ checks: { ok: 4, run: 4 } }, 'copilot').chips).toEqual([{ label: '✓ 4/4 checks', tone: 'ok' }])
    expect(chips({ checks: { ok: 7, run: 8 } }, 'watcher').chips).toEqual([{ label: '! 7/8 ACs', tone: 'warn' }])
    expect(chips({ attempt: 1, outcomeCode: 'pass' }).chips).toEqual([{ label: '✓ round 2', tone: 'ok' }])
    expect(chips({ attempt: 2 }).chips).toEqual([{ label: '✓ round 3', tone: 'ok' }])
    expect(chips({ attempt: 0, outcomeCode: 'pass' }).chips).toEqual([{ label: '✓ passed', tone: 'ok' }])
    expect(chips({ phase: 'stage', outcomeCode: 'pass' }, 'navigator').chips).toEqual([{ label: '✓ staged', tone: 'ok' }])
    expect(chips({ phase: 'publish' }, 'navigator').chips).toEqual([{ label: '✓ published', tone: 'ok' }])
    expect(chips({ phase: 'stage', outcomeCode: 'fail' }, 'navigator').chips).toEqual([{ label: '✕ failed', tone: 'error' }])
    expect(chips({ phase: 'draft' }, 'navigator').chips).toEqual([])
  })

  it('the Strategist reports the task node count: "✓ N slices", none outside the tree or without task nodes', () => {
    expect(chips({ outcomeCode: 'pass' }, 'strategist', 5).chips).toEqual([{ label: '✓ 5 slices', tone: 'ok' }])
    expect(chips({ outcomeCode: 'pass' }, 'strategist', 1).chips).toEqual([{ label: '✓ 1 slice', tone: 'ok' }])
    expect(chips({ outcomeCode: 'pass' }, 'strategist').chips).toEqual([{ label: '✓ passed', tone: 'ok' }])
    expect(chips({ outcomeCode: 'pass' }, 'strategist', 0).chips).toEqual([{ label: '✓ passed', tone: 'ok' }])
    expect(chips({ outcomeCode: 'pass' }, 'architect', 5).chips).toEqual([{ label: '✓ passed', tone: 'ok' }])
  })
})

describe('AC-19 fold summaries, AC-26 node chips, meta and default open, frame by frame against the golden of 731f', () => {
  const frames = FRAMES_731.map((f) => ({ golden: f, ...frame731(f.n) }))
  const goldenNodes = (f: GoldenFrame) => f.rows.filter((r): r is GoldenNode => r.t === 'node')
  const clockOf = (hms: string) => hms.split(':').reduce((a, v) => a * 60 + Number(v), 0)

  it('replays every golden frame', () => {
    expect(frames.length).toBe(182)
    for (const { golden, clock } of frames) expect(clockOf(golden.clock)).toBe(clock)
  })

  it('every folded, started node reads the golden summary', () => {
    let checked = 0
    for (const { golden, model } of frames) {
      for (const g of goldenNodes(golden)) {
        if (g.open || g.queued) continue
        const node = model.nodes.find((n) => n.id === nodeIdOf(g.id.slice(1)))
        expect(node && nodeSummary(node, model), `frame ${golden.n} ${g.label}`).toBe(renamed(g.txt))
        checked += 1
      }
    }
    expect(checked).toBeGreaterThan(300)
  })

  it('every node: the golden chips, open state, queued state and meta in every frame', () => {
    for (const { golden, model, clock } of frames) {
      for (const g of goldenNodes(golden)) {
        const node = model.nodes.find((n) => n.id === nodeIdOf(g.id.slice(1)))
        if (!node) throw new Error(`no node ${g.id}`)
        const open = defaultOpen(node, model) && node.queued !== true
        const where = `frame ${golden.n} ${g.label}`
        expect(open, where).toBe(g.open)
        expect(node.queued, where).toBe(g.queued)
        expect(nodeChips(node, model, open).map((c) => c.label), where).toEqual(g.chips.map(renamed))
        const meta = nodeMeta(node, model)
        const shown = meta === null ? '' : formatDuration(meta.active ? T0_MS + clock * 1000 - Date.parse(meta.startedAt) : (meta.ms ?? 0))
        expect(shown, where).toBe(g.meta)
      }
    }
  })

  it('a phase node waits between its calls: Final gates after Medic ∥ Shield, before the Watcher (f191); Planning is done after the Strategist (f36)', () => {
    const at191 = frames.find(({ golden }) => golden.n === 191)
    const at36 = frames.find(({ golden }) => golden.n === 36)
    if (!at191 || !at36) throw new Error('missing frame')
    const gates = at191.model.nodes.find((n) => n.id === 'gates')
    if (!gates) throw new Error('no Final gates')
    expect(nodeStatus(gates, at191.model)).toBe('waiting')
    expect(defaultOpen(gates, at191.model)).toBe(true)
    expect(nodeChips(gates, at191.model, true).map((c) => c.label)).toEqual(['1 MEDIUM · disposition'])
    expect(nodeMeta(gates, at191.model)).toMatchObject({ active: true, ms: null })
    const plan = at36.model.nodes[0]
    expect(plan.id).toBe('planning')
    expect(nodeStatus(plan, at36.model)).toBe('done')
    expect(nodeChips(plan, at36.model, false).map((c) => c.label)).toEqual(['✓ done'])
    expect(nodeMeta(plan, at36.model)).toMatchObject({ active: false, ms: 399_000 })
  })

  it('Planning in the final frame: summary, "✓ done" and the duration', () => {
    const last = frames[frames.length - 1]
    const plan = last.model.nodes[0]
    expect(nodeSummary(plan, last.model)).toBe('Pathfinder ✓ · Scout ✓ · Pathfinder ✓ 5 slices')
    expect(nodeChips(plan, last.model, false)).toEqual([{ label: '✓ done', tone: 'ok', dashed: false }])
    expect(nodeMeta(plan, last.model)).toMatchObject({ active: false, ms: 399_000 })
    expect(defaultOpen(plan, last.model)).toBe(false)
  })
})

describe('verbsLine (AC-10)', () => {
  it('reads "Read ×3 · Edit ×3 · Run", ×n only when n > 1, in the given order', () => {
    expect(verbsLine([{ verb: 'Read', n: 3 }, { verb: 'Edit', n: 3 }, { verb: 'Run', n: 1 }])).toBe('Read ×3 · Edit ×3 · Run')
    expect(verbsLine([])).toBe('')
    expect(verbsLine([{ verb: 'Test', n: 0 }, { verb: 'Lint', n: 2 }])).toBe('Lint ×2')
  })
})

// ALY-264.13 carry-forward (ALY-264.7): "Other" has no place in the flow, so a call persisting there never
// tells a phase node that the flow moved on (phaseDone rule d).
describe('phaseDone (d) skips "Other" (AC-26)', () => {
  it('a launch run with a keyless Copilot persisting in Other and a returned Medic keeps Final gates waiting', () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, role: 'bridge', mode: 'launch', specKeys: ['ALY-2'] })
    const steps = [
      makeLiveStep({ key: 'medic', id: 'medic', agentKey: 'agent-medic', role: 'medic', taskKey: null, startedAt: at(10), endedAt: at(20), checks: null, findings: findings() }),
      makeLiveStep({ key: 'copilot', id: 'copilot', agentKey: 'agent-copilot', role: 'copilot', taskKey: null, startedAt: at(30), endedAt: at(40) }),
    ]
    const entries = mergeTimeline({ pages: [{ events: [], nextBefore: null, steps }], tail: [], run })
    const model = buildTree({ run, entries, specs: [makeLiveSpec()] })
    const gates = model.nodes.find((n) => n.id === 'gates')
    const other = model.nodes.find((n) => n.id === 'other')
    if (!gates || !other) throw new Error('missing node')
    expect(model.nodes.indexOf(other)).toBeGreaterThan(model.nodes.indexOf(gates))
    expect(other.rows.map((r) => r.kind)).toEqual(['call'])
    expect(nodeStatus(gates, model)).toBe('waiting')
    expect(nodeChips(gates, model, false).map((c) => c.label)).toEqual(['back with the Commander'])
  })
})
