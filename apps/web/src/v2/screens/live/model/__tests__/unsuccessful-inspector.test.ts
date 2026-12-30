// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { makeLiveRun, makeLiveSpec, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveRun, LiveStep } from '@/types/live.types'

import { eventsFrom } from '../../ship/model/ship-events'
import { buildShipModel } from '../../ship/model/ship-model'
import { snapshotClarity } from '../clarity-snapshot'
import { treeClarity } from '../clarity-tree'
import { nodeStatus } from '../summary'
import { mergeTimeline } from '../timeline'
import { buildTree } from '../tree'

// ALY-325 AC-14: an Inspector that failed or was blocked approves nothing and ends nothing, whatever gate it sends.

const base = makeLiveSpec({ key: 'ALY-2' })
const spec = { ...base, tasks: base.tasks.slice(0, 1).map((task) => ({ ...task, key: 'ALY-2.1', status: 'done' as const })) }
const runOf = (over: Partial<LiveRun> = {}) => makeLiveRun({ role: 'bridge', mode: 'mission', state: 'working', attention: null, gates: [], pr: null, specKeys: ['ALY-2'], binding: { epic: null, spec: { key: 'ALY-2', title: 'Two' }, taskKey: null, source: 'launch' }, subagents: [], ...over })
const inspector = (over: Partial<LiveStep> = {}) => makeLiveStep({ role: 'watcher', taskKey: null, state: 'ended', gate: 'WATCHER_APPROVED', ...over })

function judge(step: LiveStep, run = runOf()) {
  const pages = [{ events: [], nextBefore: null, steps: [step] }]
  const entries = mergeTimeline({ pages, tail: [], run })
  const tree = buildTree({ run, entries, specs: [spec] })
  const gates = tree.nodes.find((node) => node.kind === 'gates')
  const input = { run, entries, specs: [spec], clarity: true, sessionTrail: null }
  return {
    stage: treeClarity({ run, entries, specs: [spec], pages, detailedLive: true })?.clarity.stage,
    phase: gates && nodeStatus(gates, tree),
    ship: buildShipModel(input).gates.watcher,
    shipStage: buildShipModel(input).clarity?.stage,
    gate: eventsFrom(input).find((event) => event.kind === 'stop'),
  }
}

describe('an Inspector that did not succeed', () => {
  it('approves and closes the phase when it passed', () => {
    expect(judge(inspector({ outcome: 'success', outcomeCode: 'success' }))).toMatchObject({ stage: 'finish', phase: 'done', ship: true, shipStage: 'finish', gate: { gate: 'watcher' } })
  })

  it.each(['fail', 'blocked'])('leaves the session at its final gates when it reports %s', (code) => {
    for (const step of [inspector({ outcomeCode: code }), inspector({ outcomeCode: null, outcome: code })]) {
      expect(judge(step)).toMatchObject({ stage: 'gates', phase: 'waiting', ship: false, shipStage: 'gates', gate: { gate: null, unsuccessful: true } })
    }
  })

  it('says the same from the snapshot alone', () => {
    const stage = (outcomeCode: string) => {
      const run = runOf({ subagents: [makeLiveSubagent({ role: 'watcher', state: 'ended', taskKey: null, gate: 'WATCHER_APPROVED', outcomeCode })] })
      return snapshotClarity({ run, specs: [spec], detailedLive: true })?.stage
    }
    expect([stage('success'), stage('fail'), stage('blocked')]).toEqual(['finish', 'gates', 'gates'])
  })

  it('still counts a gate recorded on the session itself', () => {
    expect(judge(inspector({ outcomeCode: 'fail', gate: null }), runOf({ gates: ['WATCHER_APPROVED'] }))).toMatchObject({ stage: 'finish', ship: true })
  })
})
