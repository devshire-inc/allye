// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { LIVE_RUN_UUID, makeLiveEvent, makeLiveRun, makeLiveSpec, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveFindings, LiveRun, LiveStep, LiveTaskStatus } from '@/types/live.types'

import { buildShipModel } from '../../ship/model/ship-model'
import { snapshotClarity } from '../clarity-snapshot'
import { treeClarity } from '../clarity-tree'
import { nodeChips, nodeStatus } from '../summary'
import { mergeTimeline } from '../timeline'
import { buildTree } from '../tree'

// The flow of the Bridge plugin 3 (skills/bridge/flow.md of v3.0.1), invented texts: the Inspector and Shield check the plan and later
// the whole change, one Engineer builds every task in one call, and none of these calls has a task key or says its phase. The timeline,
// the selected card on the ship and the other cards must tell the same story at each step, and no phase may end before it did.

const T0 = Date.parse('2026-12-27T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()
const KEY = 'ALY-9'
const [FIRST, SECOND, DOCS] = [`${KEY}.1`, `${KEY}.2`, `${KEY}.3`]

type Move = readonly [s: number, key: string, from: LiveTaskStatus, to: LiveTaskStatus]
interface Moment {
  steps: LiveStep[]
  moves: Move[]
}

const step = (role: string, start: number, end: number | null, over: Partial<LiveStep> = {}): LiveStep => {
  const key = `${role}@${start}`
  return makeLiveStep({
    key, id: key, subId: key, agentKey: key, role, type: `allye:bridge-${role}`, taskKey: null, segment: 0, attempt: null, state: end === null ? 'running' : 'ended',
    outcome: end === null ? null : 'pass', outcomeCode: end === null ? null : 'pass', startedAt: at(start), endedAt: end === null ? null : at(end),
    desc: null, summary: null, next: null, checks: null, findings: null, gate: null, phase: null, ...over,
  })
}
const found = (over: Partial<LiveFindings> = {}): LiveFindings => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0, ...over })
const CLEAN = { findings: found(), next: 'mothership' as const }

function tell({ steps, moves }: Moment, over: Partial<LiveRun> = {}) {
  const status = (key: string) => moves.findLast((move) => move[1] === key)?.[3] ?? 'todo'
  const spec = makeLiveSpec({
    key: KEY,
    tasks: [[FIRST, 'First'], [SECOND, 'Second'], [DOCS, 'Update documentation']].map(([key, title], position) => ({ key, title, status: status(key), blocked: false, position, dependsOn: [] })),
  })
  const run = makeLiveRun({
    id: LIVE_RUN_UUID, role: 'bridge', mode: 'launch', state: 'working', attention: null, gates: [], pr: null, specKeys: [KEY], binding: { epic: null, spec: { key: KEY, title: 'Nine' }, taskKey: null, source: 'launch' },
    subagents: steps.map((one) => makeLiveSubagent({ ...one, id: one.key, state: one.endedAt === null ? 'running' : 'ended', gate: one.gate })), ...over,
  })
  const events = moves.map(([s, taskKey, from, to], i) => makeLiveEvent({ id: `m${i}`, at: at(s), createdAt: at(s), kind: 'task', taskKey, from, to }))
  const pages = [{ events, nextBefore: null, steps }]
  const entries = mergeTimeline({ pages, tail: [], run })
  const tree = buildTree({ run, entries, specs: [spec] })
  return {
    nodes: Object.fromEntries(tree.nodes.map((node) => [node.id.replace('task:', ''), nodeStatus(node, tree)])),
    chips: Object.fromEntries(tree.nodes.map((node) => [node.id.replace('task:', ''), nodeChips(node, tree, false).at(-1)!.label])),
    where: Object.fromEntries(tree.nodes.flatMap((node) => node.rows.flatMap((row) => (row.kind === 'call' ? [[row.entry.stepKey, node.id]] : [])))),
    stages: [
      treeClarity({ run, entries, specs: [spec], pages, detailedLive: true })?.clarity.word,
      buildShipModel({ run, entries, specs: [spec], clarity: true, sessionTrail: null }).clarity?.word,
      snapshotClarity({ run, specs: [spec], detailedLive: true })?.word,
    ],
    approved: buildShipModel({ run, entries, specs: [spec], clarity: true, sessionTrail: null }).gates,
  }
}
const all = (word: string) => [word, word, word]

const facts = step('recon', 0, 5)
const planChecks = [step('watcher', 10, 20, CLEAN), step('shield', 10, 22, CLEAN)]
const taken: Move[] = [[31, FIRST, 'todo', 'in_progress'], [40, FIRST, 'in_progress', 'in_review'], [41, SECOND, 'todo', 'in_progress']]
const built: Move[] = [...taken, [58, SECOND, 'in_progress', 'in_review']]
const checked: Move[] = [...built, [62, FIRST, 'in_review', 'done']]
const documented: Move[] = [...checked, [64, DOCS, 'todo', 'in_progress'], [70, DOCS, 'in_progress', 'in_review']]
const engineer = step('pilot', 30, 60)
const archivist = step('navigator', 63, 71, { taskKey: DOCS, phase: 'stage' })
const before = [facts, ...planChecks, engineer, archivist]
const approval = step('watcher', 80, 95, { ...CLEAN, gate: 'WATCHER_APPROVED', checks: { ok: 4, run: 4 } })
const clear = step('shield', 80, 92, { ...CLEAN, gate: 'SHIELD_CLEAR' })

describe('a launch of Bridge 3, step by step', () => {
  it('checks the plan in Planning, not in Final gates', () => {
    const { nodes, where, stages } = tell({ steps: [facts, step('watcher', 10, null), step('shield', 10, null)], moves: [] })
    expect(nodes).toEqual({ planning: 'running', [FIRST]: 'queued', [SECOND]: 'queued', [DOCS]: 'queued', gates: 'queued' })
    expect(where).toEqual({ 'recon@0': 'planning', 'watcher@10': 'planning', 'shield@10': 'planning' })
    expect(stages).toEqual(all('planning'))
  })

  it('ends Planning with the checked plan, before the Engineer starts, and approves nothing', () => {
    const { nodes, approved, stages } = tell({ steps: [facts, ...planChecks], moves: [] })
    expect(nodes).toMatchObject({ planning: 'done', gates: 'queued' })
    expect(approved).toEqual({ shield: false, watcher: false })
    expect(stages).toEqual(all('planning'))
  })

  it('keeps Planning open while a finding, a failure or the second reviewer is open', () => {
    const planning = (...steps: LiveStep[]) => tell({ steps, moves: [] }).nodes.planning
    const finding = step('watcher', 10, 20, { findings: found({ high: 1 }), next: 'mothership' })
    expect(planning(finding, planChecks[1])).toBe('waiting')
    expect(planning(step('watcher', 10, 20, { outcomeCode: 'blocked' }))).toBe('waiting')
    expect(planning(step('watcher', 10, 20, { outcome: null, outcomeCode: null }))).toBe('waiting')
    expect(planning(planChecks[1])).toBe('waiting')
    expect(planning(planChecks[0], step('shield', 10, null))).toBe('running')
    // The Pathfinder corrects it, and the one who raised it looks again.
    const corrected = step('architect', 24, 28)
    expect(planning(finding, planChecks[1], corrected)).toBe('waiting')
    expect(planning(finding, planChecks[1], corrected, step('watcher', 29, 33, CLEAN))).toBe('done')
  })

  it('does not end Planning where the owner still has to approve the spec', () => {
    const steps = [step('architect', 6, 9), ...planChecks]
    for (const mode of ['mission', 'repair', null]) expect(tell({ steps, moves: [] }, { mode }).nodes.planning).toBe('waiting')
    expect(tell({ steps: [...steps, step('pilot', 30, null)], moves: [] }, { mode: 'mission' }).nodes.planning).toBe('done')
  })

  it('has one Build for the one Engineer, and each task says how far it is', () => {
    const { nodes, chips, where, stages } = tell({ steps: [facts, ...planChecks, step('pilot', 30, null)], moves: taken })
    expect(Object.keys(nodes)).toEqual(['planning', 'build', FIRST, SECOND, DOCS, 'gates'])
    expect(where['pilot@30']).toBe('build')
    expect(chips).toEqual({ planning: '✓ done', build: '▶ running', [FIRST]: 'in review', [SECOND]: '▶ running', [DOCS]: 'queued', gates: 'queued' })
    expect(stages).toEqual(all('building'))
  })

  it('ends Build with its tasks, also at a stop point only then', () => {
    expect(tell({ steps: [...planChecks, engineer], moves: taken }).nodes.build).toBe('waiting')
    // Shield looks at the risky part in the middle: neither Build nor Final gates is over.
    const stop = tell({ steps: [...planChecks, engineer, step('shield', 61, 66, CLEAN)], moves: taken })
    expect(stop.nodes).toMatchObject({ build: 'waiting', gates: 'waiting' })
    expect(tell({ steps: [...planChecks, engineer], moves: built })).toMatchObject({ nodes: { build: 'done', gates: 'queued' }, chips: { [FIRST]: 'in review' } })
  })

  it('reviews the whole change in Final gates, on the cards too', () => {
    const { nodes, where, stages, approved } = tell({ steps: [...before, step('watcher', 80, null), step('shield', 80, null)], moves: documented })
    expect(nodes).toMatchObject({ planning: 'done', build: 'done', [FIRST]: 'done', [SECOND]: 'waiting', gates: 'running' })
    expect(where).toMatchObject({ 'watcher@10': 'planning', 'watcher@80': 'gates', 'shield@80': 'gates' })
    expect(stages).toEqual(all('final gates'))
    expect(approved).toEqual({ shield: false, watcher: false })
  })

  it('ends Final gates only with the approval, and a new correction opens it again', () => {
    const gates = (steps: LiveStep[], over?: Partial<LiveRun>) => tell({ steps: [...before, ...steps], moves: documented }, over).nodes.gates
    const open = step('watcher', 80, 95, { findings: found({ medium: 1 }), next: 'pilot_correction' })
    const passed = step('watcher', 80, 95, { findings: found({ medium: 1 }), next: 'mothership' })
    expect(gates([open, clear])).toBe('waiting')
    // Passed with something for the owner to accept is no approval; the gate the Commander writes after the yes is.
    expect(gates([passed, clear])).toBe('waiting')
    expect(gates([passed, clear], { gates: ['WATCHER_APPROVED', 'SHIELD_CLEAR'] })).toBe('done')
    expect(gates([approval, step('shield', 80, null)])).toBe('running')
    expect(gates([approval, step('shield', 80, 92, { findings: found({ high: 1 }), next: 'pilot_correction' })])).toBe('waiting')
    expect(gates([approval, clear])).toBe('done')
    // Shield passed the work on with a finding, or gave no gate: it is not clear, whatever the Inspector says.
    expect(gates([approval, step('shield', 80, 92, { findings: found({ high: 1 }), next: 'mothership' })])).toBe('waiting')
    expect(gates([approval, step('shield', 80, 92, CLEAN)])).toBe('waiting')
    const again = step('pilot', 100, 110, { segment: 1 })
    expect(gates([approval, clear, again])).toBe('waiting')
    expect(gates([approval, clear, again, step('watcher', 112, 120, { ...CLEAN, gate: 'WATCHER_APPROVED' })])).toBe('done')
  })

  it('has no plan check on a small change, and a resumed session goes on with its reviews', () => {
    expect(tell({ steps: [step('pilot', 30, null)], moves: taken }).nodes.planning).toBe('queued')
    const asFound = [[80, FIRST, 'in_review', 'in_review'], [80, SECOND, 'in_review', 'in_review']] as Move[]
    const review = step('watcher', 80, 90, { outcomeCode: 'blocked' })
    expect(tell({ steps: [step('watcher', 80, null)], moves: asFound }).where).toEqual({ 'watcher@80': 'gates' })
    // Its correction starts an Engineer: the review stays where it was.
    const back: Move[] = [[92, FIRST, 'in_review', 'in_progress'], [92, SECOND, 'in_review', 'in_progress']]
    const corrected = tell({ steps: [review, step('pilot', 91, null)], moves: back })
    expect(corrected.where).toEqual({ 'watcher@80': 'gates', 'pilot@91': 'build' })
    expect(corrected.nodes).toMatchObject({ planning: 'queued', gates: 'waiting' })
  })

  it('finishes nothing by the end of the session alone', () => {
    const over = { state: 'ended' as const, endedAt: at(200) }
    const finding = step('watcher', 80, 95, { findings: found({ high: 1 }), next: 'pilot_correction' })
    const stopped = tell({ steps: [...before, finding], moves: documented }, over)
    expect(stopped.nodes).toMatchObject({ planning: 'done', build: 'done', gates: 'waiting' })
    expect(stopped.chips.gates).toBe('ended')
    expect(tell({ steps: [...planChecks, engineer], moves: taken }, over).chips).toMatchObject({ planning: '✓ done', build: 'ended' })
    expect(tell({ steps: [step('watcher', 10, 20, { outcomeCode: 'blocked' })], moves: [] }, over).chips.planning).toBe('ended')
    expect(tell({ steps: [...before, approval, clear], moves: documented }, over).nodes.gates).toBe('done')
  })
})

describe('the other modes of Bridge 3', () => {
  it('draws the plan check of a new spec in Spec draft, and the pages of a survey in Guide', () => {
    for (const mode of ['blueprint', 'dispatch']) expect(tell({ steps: [step('architect', 0, 5), ...planChecks], moves: [] }, { mode }).where).toEqual({ 'architect@0': 'spec-draft', 'watcher@10': 'spec-draft', 'shield@10': 'spec-draft' })
    expect(tell({ steps: [facts, step('navigator', 10, 20)], moves: [] }, { mode: 'survey' }).where).toEqual({ 'recon@0': 'planning', 'navigator@10': 'guide' })
  })

  it('has one Review for an inspection, which plans and approves nothing', () => {
    expect(tell({ steps: planChecks, moves: [] }, { mode: 'inspect' }).nodes).toEqual({ review: 'waiting' })
    expect(tell({ steps: planChecks, moves: [] }, { mode: 'inspect', state: 'ended', endedAt: at(60) }).nodes).toEqual({ review: 'done' })
  })
})
