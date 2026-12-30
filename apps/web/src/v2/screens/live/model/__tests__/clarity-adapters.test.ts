import { renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import { LIVE_RUN_UUID, makeLiveEvent, makeLiveEventsPage, makeLiveReportedSubagent, makeLiveRun, makeLiveSpec, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveEventsPage, LiveRun, LiveSpec, LiveSpecTask, LiveTaskStatus, LiveTrail, LiveTrailItem } from '@/types/live.types'
import { LiveClarityContext, useLiveClarity } from '../../hooks/use-live-clarity'
import { captainElapsed, captainFinal } from '../clarity'
import { snapshotClarity } from '../clarity-snapshot'
import { treeClarity } from '../clarity-tree'
import { captainTrail, mergeTimeline, type TimelineEntry } from '../timeline'

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()

const specTask = (key: string, status: LiveTaskStatus, position: number): LiveSpecTask => ({ key, title: `Title ${key}`, status, blocked: false, position, dependsOn: [] })
const spec9 = (...statuses: LiveTaskStatus[]): LiveSpec => makeLiveSpec({ key: 'ALY-9', tasks: statuses.map((status, i) => specTask(`ALY-9.${i + 1}`, status, i)) })
const spec8 = makeLiveSpec({ key: 'ALY-8', tasks: [specTask('ALY-8.1', 'in_progress', 0), specTask('ALY-8.2', 'todo', 1)] })

const bound = { binding: { epic: null, spec: { key: 'ALY-9', title: 'Nine' }, taskKey: null, source: 'launch' }, specKeys: ['ALY-9', 'ALY-8'] }
const run = (over: Partial<LiveRun> = {}) => makeLiveRun({ id: LIVE_RUN_UUID, mode: 'mission', ...bound, ...over })
const trailOf = (items: LiveTrailItem[], count: number | null = items.length): LiveTrail => ({ items, verbs: [], count })
const phrase = (minutes: number, text: string, over: Partial<LiveTrailItem> = {}): LiveTrailItem => ({ at: at(minutes), text, ...over })

const page = (over: Partial<LiveEventsPage> = {}) => makeLiveEventsPage({ events: [], ...over })
const taskMove = (id: string, minutes: number, taskKey: string, from: LiveTaskStatus, to: LiveTaskStatus) =>
  makeLiveEvent({ id, at: at(minutes), createdAt: at(minutes), kind: 'task', taskKey, from, to })

function tree(r: LiveRun, specs: LiveSpec[], pages: LiveEventsPage[] = [], detailedLive = true) {
  const entries: TimelineEntry[] = mergeTimeline({ pages, tail: [], run: r })
  return treeClarity({ run: r, entries, specs, pages, detailedLive })?.clarity ?? null
}

describe('captainTrail (D-22)', () => {
  it('joins the stored run trail of the head page with the pushed one, cleaned', () => {
    const r = run({ trail: trailOf([phrase(2, 'Pushed \u{202E}phrase')], 2) })
    const stored = trailOf([phrase(1, 'Stored')], 1)
    expect(captainTrail({ pages: [page({ runTrail: stored })], run: r })?.items.map((i) => i.text)).toEqual(['Stored', 'Pushed phrase'])
  })

  it('is null with neither', () => {
    expect(captainTrail({ pages: [page()], run: run({ trail: null }) })).toBeNull()
  })

  it('takes the stored copy with its end once, so the elapsed time goes final (AC-05)', () => {
    const pushed = phrase(1, 'Run the tests', { tu: 'tu-1' })
    const stored = phrase(1, 'Run the tests', { tu: 'tu-1', end: at(2), ok: true })
    const r = run({ trail: trailOf([pushed]) })
    const ticking = tree(r, [spec9('in_progress')])
    const final = tree(r, [spec9('in_progress')], [page({ runTrail: trailOf([stored]) })])
    expect(ticking === null ? null : [captainFinal(ticking, T0 + 90_000), captainElapsed(ticking, T0 + 90_000)]).toEqual([false, 30_000])
    expect(final === null ? null : [final.lines.length, captainFinal(final, T0 + 600_000), captainElapsed(final, T0 + 600_000)]).toEqual([1, true, 60_000])
  })
})

describe('treeClarity', () => {
  it('is null for a session that is not a mission (D-09)', () => {
    expect(treeClarity({ run: run({ binding: null, specKeys: [] }), entries: [], specs: [spec9('todo')], pages: [], detailedLive: true })).toBeNull()
    expect(treeClarity({ run: run(), entries: [], specs: [], pages: [], detailedLive: true })).toBeNull()
  })

  it('stays when every task ends up cancelled: position and pips empty (AC-01)', () => {
    expect(tree(run(), [spec9('cancelled', 'cancelled')])).toMatchObject({ stage: 'plan', position: null, left: null, pips: [] })
  })

  it('reads the tasks in position order with the same title cleaning as the tree', () => {
    const spec = makeLiveSpec({
      key: 'ALY-9',
      tasks: [specTask('ALY-9.2', 'todo', 5), { ...specTask('ALY-9.1', 'todo', 1), title: `Fix \u{202E}this` }, specTask('not a key', 'in_progress', 0)],
    })
    expect(tree(run(), [spec])).toMatchObject({ next: 'ALY-9.1', title: 'Next: Fix this', total: 2, live: [] })
  })

  it('takes steps from the merged entries, oldest first, with the role and the newest informative line', () => {
    const pages = [
      page({
        steps: [
          makeLiveStep({ key: 'a', id: 'a', role: 'pilot', taskKey: 'ALY-9.1', state: 'running', endedAt: null, startedAt: at(1), trail: trailOf([phrase(2, 'Edit a file'), phrase(3, 'Read plan.md')]) }),
          makeLiveStep({ key: 'b', id: 'b', role: 'copilot', taskKey: null, state: 'running', endedAt: null, startedAt: at(2), trail: trailOf([phrase(3, 'Load the copilot skill')]) }),
          makeLiveStep({ key: 'c', id: 'c', role: 'medic', taskKey: 'ALY-9.2', startedAt: at(0), endedAt: at(1) }),
        ],
      }),
    ]
    const c = tree(run({ trail: trailOf([phrase(1, 'Dispatch Pilot')]) }), [spec9('in_progress', 'todo')], pages)
    expect(c).toMatchObject({
      stage: 'build',
      crewOut: 2,
      current: 'ALY-9.1',
      crewLines: [
        { role: 'Engineer', line: 'Edit a file' },
        { role: 'Inspector', line: 'starting…' },
      ],
    })
  })

  it('moves to the spec of the newest running step, across specs (AC-01)', () => {
    const pages = [
      page({
        steps: [
          makeLiveStep({ key: 'a', id: 'a', taskKey: 'ALY-9.1', state: 'running', endedAt: null, startedAt: at(1) }),
          makeLiveStep({ key: 'b', id: 'b', taskKey: 'ALY-8.1', state: 'running', endedAt: null, startedAt: at(2) }),
        ],
      }),
    ]
    expect(tree(run(), [spec9('in_progress'), spec8], pages)).toMatchObject({ current: 'ALY-8.1', live: ['ALY-8.1'], position: 'ALY-8.1 · 1 of 2' })
  })

  it('reports the stage of an ended run and a valid pr only', () => {
    expect(tree(run({ state: 'ended', endedAt: at(9), pr: 38 }), [spec9('done')])).toMatchObject({ stage: 'ended', pr: 38, ended: true })
    expect(tree(run({ pr: 38 }), [spec9('done')])).toMatchObject({ stage: 'pr', word: 'PR #38 open · wrapping up' })
    expect(tree(run({ pr: 0 }), [spec9('done')])).toMatchObject({ stage: 'gates', pr: null })
  })

  describe('Watcher gate', () => {
    const watcher = (over = {}) => makeLiveStep({ key: 'w', id: 'w', role: 'watcher', taskKey: null, startedAt: at(1), endedAt: at(2), gate: 'WATCHER_APPROVED', ...over })

    it('passes from the run gates', () => {
      expect(tree(run({ gates: ['WATCHER_APPROVED'] }), [spec9('done')])?.stage).toBe('finish')
    })

    it('passes from the Watcher report', () => {
      expect(tree(run(), [spec9('done')], [page({ steps: [watcher()] })])?.stage).toBe('finish')
    })

    it('never passes from another role reporting the gate', () => {
      expect(tree(run(), [spec9('done')], [page({ steps: [watcher({ role: 'shield' })] })])?.stage).toBe('gates')
    })

    it('goes back to the gates when a task reopened after it and all are done again', () => {
      const reopened = [page({ steps: [watcher()], events: [taskMove('m1', 3, 'ALY-9.1', 'done', 'in_progress'), taskMove('m2', 4, 'ALY-9.1', 'in_progress', 'done')] })]
      expect(tree(run(), [spec9('done')], reopened)?.stage).toBe('gates')
    })

    it('moves back to between while the reopened task is open', () => {
      const reopened = [page({ steps: [watcher()], events: [taskMove('m1', 3, 'ALY-9.1', 'done', 'in_progress')] })]
      expect(tree(run(), [spec9('in_progress')], reopened)?.stage).toBe('between')
    })

    describe('a reopen is measured from the time the gate passed', () => {
      const moves = [taskMove('m1', 3, 'ALY-9.1', 'done', 'in_progress'), taskMove('m2', 4, 'ALY-9.1', 'in_progress', 'done')]
      const second = (over = {}) => watcher({ key: 'w2', id: 'w2', agentKey: 'agent-2', startedAt: at(5), endedAt: at(6), ...over })

      it('a blocked Watcher after the reopen does not clear it', () => {
        const blocked = second({ gate: null, outcome: 'blocked', outcomeCode: 'blocked' })
        expect(tree(run(), [spec9('done')], [page({ steps: [watcher(), blocked], events: moves })])?.stage).toBe('gates')
        expect(tree(run({ gates: ['WATCHER_APPROVED'] }), [spec9('done')], [page({ steps: [watcher(), blocked], events: moves })])?.stage).toBe('gates')
      })

      it('a later approval clears it', () => {
        const blocked = second({ gate: null, outcome: 'blocked', outcomeCode: 'blocked' })
        const approved = watcher({ key: 'w3', id: 'w3', agentKey: 'agent-3', startedAt: at(7), endedAt: at(8) })
        expect(tree(run(), [spec9('done')], [page({ steps: [watcher(), blocked, approved], events: moves })])?.stage).toBe('finish')
      })

      it('uses any ended Watcher only when the run gates alone report the pass', () => {
        const unreported = watcher({ gate: null })
        const after = [page({ steps: [unreported], events: moves })]
        const before = [page({ steps: [{ ...unreported, startedAt: at(5), endedAt: at(6) }], events: moves })]
        expect(tree(run({ gates: ['WATCHER_APPROVED'] }), [spec9('done')], after)?.stage).toBe('gates')
        expect(tree(run({ gates: ['WATCHER_APPROVED'] }), [spec9('done')], before)?.stage).toBe('finish')
      })
    })

    it('ignores a reopen before the Watcher, or of another spec', () => {
      const before = [page({ steps: [watcher()], events: [taskMove('m1', 0, 'ALY-9.1', 'done', 'in_progress')] })]
      const foreign = [page({ steps: [watcher()], events: [taskMove('m1', 3, 'ALY-8.1', 'done', 'in_progress')] })]
      expect(tree(run(), [spec9('done')], before)?.stage).toBe('finish')
      expect(tree(run(), [spec9('done')], foreign)?.stage).toBe('finish')
    })
  })
})

describe('snapshotClarity', () => {
  const snapshot = (r: LiveRun, specs: LiveSpec[], detailedLive = true) => snapshotClarity({ run: r, specs, detailedLive })

  it('is null for a session that is not a mission', () => {
    expect(snapshot(run({ binding: null, specKeys: [] }), [spec9('todo')])).toBeNull()
  })

  it('is null for a session that only read a spec, a mission with a crew step on it, ended included (ALY-284.20, D-09)', () => {
    const read = { binding: null, specKeys: ['ALY-9'] }
    expect(snapshot(run(read), [spec9('todo')])).toBeNull()
    const sub = makeLiveSubagent({ taskKey: 'ALY-9.1', state: 'ended' })
    expect(snapshot(run({ ...read, subagents: [sub] }), [spec9('todo')])).not.toBeNull()
  })

  it('builds from the run alone', () => {
    const sub = makeLiveSubagent({ id: 'a', taskKey: 'ALY-9.1', role: 'pilot', startedAt: at(1), trail: trailOf([phrase(2, 'Edit a file')]) })
    const c = snapshot(run({ subagents: [sub], trail: trailOf([phrase(1, 'Dispatch Pilot')]) }), [spec9('in_progress', 'todo')])
    expect(c).toMatchObject({ stage: 'build', headline: 'Dispatch Pilot', position: 'ALY-9.1 · 1 of 2', crewLines: [{ role: 'Engineer', line: 'Edit a file' }] })
  })

  it('reads subagents in dispatch order, whatever the snapshot order', () => {
    const first = makeLiveSubagent({ id: 'a', taskKey: 'ALY-9.1', startedAt: at(1) })
    const second = makeLiveSubagent({ id: 'b', taskKey: 'ALY-9.2', startedAt: at(2) })
    expect(snapshot(run({ subagents: [second, first] }), [spec9('todo', 'todo')])?.live).toEqual(['ALY-9.1', 'ALY-9.2'])
  })

  it('moves to the spec of the newest running subagent', () => {
    const sub = makeLiveSubagent({ taskKey: 'ALY-8.1' })
    expect(snapshot(run({ subagents: [sub] }), [spec9('todo'), spec8])?.current).toBe('ALY-8.1')
  })

  it('reads the Watcher gate from the run or the Watcher subagent, and never a reopen', () => {
    const report = makeLiveReportedSubagent({ role: 'watcher', taskKey: null, gate: 'WATCHER_APPROVED' })
    expect(snapshot(run({ gates: ['WATCHER_APPROVED'] }), [spec9('done')])?.stage).toBe('finish')
    expect(snapshot(run({ subagents: [report] }), [spec9('done')])?.stage).toBe('finish')
    expect(snapshot(run({ subagents: [{ ...report, role: 'shield' }] }), [spec9('done')])?.stage).toBe('gates')
  })

  it('counts no running step on an ended run', () => {
    const sub = makeLiveSubagent({ taskKey: 'ALY-9.1' })
    expect(snapshot(run({ subagents: [sub], state: 'ended', endedAt: at(9) }), [spec9('todo')])).toMatchObject({ stage: 'ended', crewOut: 0, live: [] })
  })

  it('reports a valid pr only', () => {
    expect(snapshot(run({ pr: 12 }), [spec9('done')])?.pr).toBe(12)
    expect(snapshot(run({ pr: 1.5 }), [spec9('done')])?.pr).toBeNull()
  })
})

describe('the adapters drop the trail before any derivation (AC-42)', () => {
  const secret = 'Secret phrase'
  const items = [phrase(1, secret, { tu: 'tu-1' }), phrase(2, `Run ${secret}`)]
  const sub = makeLiveSubagent({ id: 'a', taskKey: 'ALY-9.1', role: 'pilot', trail: trailOf([phrase(2, `Crew ${secret}`)]) })
  const pages = [
    page({
      runTrail: trailOf([phrase(1, `Stored ${secret}`)], 7),
      steps: [makeLiveStep({ key: 'a', id: 'a', taskKey: 'ALY-9.1', state: 'running', endedAt: null, trail: trailOf([phrase(2, `Step ${secret}`)]) })],
    }),
  ]
  const r = run({ subagents: [sub], trail: trailOf(items, 9) })
  const spec = spec9('in_progress')

  const noPhrases = { texts: false, lines: [], headline: null, headAtMs: null, headEndMs: null, headExact: false, nameWait: false, crewLines: [] }

  it('tree, Detailed Live off: the fixture carries items, the output carries none', () => {
    const c = tree(r, [spec], pages, false)
    expect(JSON.stringify(c)).not.toContain('Secret')
    expect(c).toMatchObject({ ...noPhrases, stage: 'build', position: 'ALY-9.1 · 1 of 1', crewOut: 1, trailCount: 9 })
  })

  it('tree, Detailed Live off: the Finish model carries none either, on a session where it would list them', () => {
    const r2 = run({ trail: trailOf(items, 9), state: 'ended', endedAt: at(9) })
    const stored = [page({ runTrail: trailOf([phrase(1, `Stored ${secret}`)], 7) })]
    const finish = (detailedLive: boolean) => treeClarity({ run: r2, entries: mergeTimeline({ pages: stored, tail: [], run: r2 }), specs: [spec9('done')], pages: stored, detailedLive })?.finish
    expect(finish(true)?.lines.length).toBeGreaterThan(0)
    expect(JSON.stringify(finish(false))).not.toContain('Secret')
    expect(finish(false)).toMatchObject({ lines: [], durationMs: null, truncated: null, chip: { label: '✓ done' } })
  })

  it('snapshot, Detailed Live off: the fixture carries items, the output carries none', () => {
    const c = snapshotClarity({ run: r, specs: [spec], detailedLive: false })
    expect(JSON.stringify(c)).not.toContain('Secret')
    expect(c).toMatchObject({ ...noPhrases, stage: 'build', crewOut: 1, trailCount: 9 })
  })

  it('a withheld trail keeps its count and shows no crew line, whatever the steps carry', () => {
    const withheld = run({ subagents: [sub], trail: trailOf([], 4) })
    expect(JSON.stringify(tree(withheld, [spec]))).not.toContain('Secret')
    expect(snapshotClarity({ run: withheld, specs: [spec], detailedLive: true })).toMatchObject({ ...noPhrases, trailCount: 4 })
  })

  it('a null trail shows no count', () => {
    expect(tree(run({ subagents: [sub], trail: null }), [spec])).toMatchObject({ ...noPhrases, trailCount: null })
    expect(snapshotClarity({ run: run({ subagents: [sub], trail: null }), specs: [spec], detailedLive: true })).toMatchObject({ ...noPhrases, trailCount: null })
  })

  it('a switch back on brings the phrases back with no other input', () => {
    expect(tree(r, [spec], pages, true)?.headline).toContain(secret)
  })
})

describe('useLiveClarity (C-03)', () => {
  const inside = (value: boolean) => ({ children }: { children: ReactNode }) => createElement(LiveClarityContext.Provider, { value }, children)

  it('is off with no provider, so a test or replay without one keeps today', () => {
    expect(renderHook(() => useLiveClarity()).result.current).toBeNull()
  })

  it.each([true, false])('reads the setting from the provider: %s', (value) => {
    expect(renderHook(() => useLiveClarity(), { wrapper: inside(value) }).result.current).toBe(value)
  })
})
