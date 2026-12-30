// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { makeLiveRun, makeLiveSpec, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveTaskStatus, LiveTrailItem } from '@/types/live.types'
import {
  captainActive,
  captainElapsed,
  captainFinal,
  captainHeadline,
  captainNoEnd,
  captainWait,
  clarityOf,
  gateTrail,
  headlineLines,
  isHousekeeping,
  isMissionSession,
  missionSpec,
  missionSpecKey,
  stageOf,
  type ClarityInput,
  type ClarityStage,
  type ClarityStep,
  type ClarityTask,
  type StageRule,
} from '../clarity'
import { commandElapsed, COMMAND_CAP_MS, entryCommand } from '../command-state'
import { commandDuration } from '../timeline'

const task = (n: number, status: LiveTaskStatus = 'todo'): ClarityTask => ({ key: `ALY-9.${n}`, title: `Task ${n}`, status })
const step = (over: Partial<ClarityStep> = {}): ClarityStep => ({ taskKey: null, running: true, role: 'pilot', roleLabel: 'Pilot', line: null, ...over })
const input = (over: Partial<ClarityInput> = {}): ClarityInput => ({
  tasks: [task(1), task(2), task(3)],
  steps: [],
  mode: 'mission',
  watcherPassed: false,
  reopenedAfterWatcher: false,
  pr: null,
  state: 'working',
  trail: null,
  texts: false,
  ...over,
})
const done = (...others: ClarityTask[]) => [task(1, 'done'), task(2, 'done'), task(3, 'done'), ...others]

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
const item = (seconds: number, text: string, over: Partial<LiveTrailItem> = {}): LiveTrailItem => ({ at: at(seconds), text, ...over })
const trailed = (items: LiveTrailItem[], over: Partial<ClarityInput> = {}) => input({ trail: { items, count: items.length }, texts: true, ...over })

describe('stage table (AC-01, BR-02)', () => {
  // Each row cites the frame of LcTreeDesk session 5a9b (tree-clarity-golden.json) that draws it; the AC's named cases have no frame.
  const rows: [string, Partial<ClarityInput>, ClarityStage, string][] = [
    ['row 1, frame 176: ended', { tasks: done(), state: 'ended', pr: 38, watcherPassed: true }, 'ended', 'ended'],
    ['row 2, frame 170: pr after the last task', { tasks: done(), pr: 38, watcherPassed: true }, 'pr', 'PR #38 open · wrapping up'],
    ['row 3, frame 139: all done, Watcher not passed, nothing runs', { tasks: done() }, 'gates', 'final gates'],
    ['row 3, frame 145: all done with a step running', { tasks: done(), steps: [step({ role: 'shield' })] }, 'gates', 'final gates'],
    ['row 3: Watcher passed with a step still running', { tasks: done(), watcherPassed: true, steps: [step()] }, 'gates', 'final gates'],
    ['row 3: all done again after a reopen past the Watcher', { tasks: done(), watcherPassed: true, reopenedAfterWatcher: true }, 'gates', 'final gates'],
    ['row 4, frame 163: Watcher passed, nothing runs', { tasks: done(), watcherPassed: true }, 'finish', 'finishing · before the PR'],
    ['row 4: a mode with no Final gates node', { tasks: done(), mode: 'dispatch' }, 'finish', 'finishing · before the PR'],
    ['row 5, frame 1: zero tasks done, nothing live', {}, 'plan', 'planning'],
    ['row 5, frame 8: a running step with no key', { steps: [step({ role: 'armorer' })] }, 'plan', 'planning'],
    ['row 6, frame 35: a live task and a step runs', { tasks: [task(1, 'in_progress'), task(2), task(3)], steps: [step({ taskKey: 'ALY-9.1' })] }, 'build', 'building'],
    ['row 6: a keyless step beside a live task', { tasks: [task(1, 'in_review'), task(2), task(3)], steps: [step()] }, 'build', 'building'],
    ['row 7, frame 52: a live task, no step', { tasks: [task(1, 'in_progress'), task(2), task(3)] }, 'between', 'between steps'],
    ['row 7, frame 68: no live task, some done', { tasks: [task(1, 'done'), task(2), task(3)] }, 'between', 'between tasks'],
    ['a reopened task moves back to between', { tasks: [task(1, 'done'), task(2, 'in_progress'), task(3, 'done')], watcherPassed: true, reopenedAfterWatcher: true }, 'between', 'between steps'],
    ['a reopened task moves back to build', { tasks: [task(1, 'done'), task(2, 'in_progress'), task(3, 'done')], watcherPassed: true, reopenedAfterWatcher: true, steps: [step({ taskKey: 'ALY-9.2' })] }, 'build', 'building'],
    ['pr while tasks remain does not outrank build', { tasks: [task(1, 'in_progress'), task(2), task(3)], pr: 7, steps: [step()] }, 'build', 'building'],
    ['pr while tasks remain does not outrank between', { tasks: [task(1, 'done'), task(2), task(3)], pr: 7 }, 'between', 'between tasks'],
    ['every task cancelled: the stage table still answers', { tasks: [task(1, 'cancelled'), task(2, 'cancelled')] }, 'plan', 'planning'],
    ['a Watcher step makes gates expected in any mode', { tasks: done(), mode: null, steps: [step({ role: 'watcher', running: false })] }, 'gates', 'final gates'],
  ]

  it.each(rows)('%s', (_name, over, stage, word) => {
    const c = clarityOf(input(over))
    expect([c.stage, c.word]).toEqual([stage, word])
  })

  it.each(['launch', 'mission', 'repair', 'optimize', 'shield'])('%s expects gates', (mode) => {
    expect(clarityOf(input({ tasks: done(), mode })).stage).toBe('gates')
  })

  it.each(['blueprint', 'dispatch', 'survey', null])('%s expects no gates', (mode) => {
    expect(clarityOf(input({ tasks: done(), mode })).stage).toBe('finish')
  })

  it('takes the stage rule as an argument (AC-44)', () => {
    const rule: StageRule = (facts) => (facts.done === 3 ? { stage: 'build', word: 'mutated' } : stageOf(facts))
    expect(clarityOf(input({ tasks: done() }), Infinity, rule).word).toBe('mutated')
  })

  it('gives the word before the separator', () => {
    expect(clarityOf(input({ tasks: done(), watcherPassed: true })).stageShort).toBe('finishing')
    expect(clarityOf(input({ tasks: done(), pr: 38 })).stageShort).toBe('PR #38 open')
    expect(clarityOf(input()).stageShort).toBe('planning')
  })
})

describe('an ended session stays as it stopped (ALY-284.20, AC-07, AC-08)', () => {
  const stopped = clarityOf(input({ tasks: [task(1, 'done'), task(2, 'in_progress'), task(3)], steps: [step({ taskKey: 'ALY-9.3' })], state: 'ended' }))

  it('has no live set, a step left running included', () => {
    expect(stopped.live).toEqual([])
  })

  it('keeps the task it stopped on: current, position, title and board', () => {
    expect(stopped.current).toBe('ALY-9.3')
    expect(stopped.position).toBe('ALY-9.3 +1 · 2 of 3')
    expect(stopped.title).toBe('Task 3')
    expect(stopped.board).toEqual({ key: 'ALY-9.3', nm: '2/3', stage: 'ENDED' })
  })

  it('keeps the pip of a task the data still has in progress', () => {
    expect(clarityOf(input({ tasks: [task(1, 'done'), task(2, 'in_progress'), task(3)], state: 'ended' })).pips).toEqual(['done', 'live', 'todo'])
  })
})

describe('live set and current task (AC-02, BR-03)', () => {
  it('lists running keys in dispatch order, then the open tasks in task order', () => {
    const c = clarityOf(
      input({
        tasks: [task(1, 'in_review'), task(2), task(3, 'in_progress'), task(4)],
        steps: [step({ taskKey: 'ALY-9.4' }), step({ taskKey: 'ALY-9.2' }), step({ taskKey: 'ALY-9.4' })],
      }),
    )
    expect(c.live).toEqual(['ALY-9.4', 'ALY-9.2', 'ALY-9.1', 'ALY-9.3'])
    expect(c.current).toBe('ALY-9.4')
    expect(c.position).toBe('ALY-9.4 +3 · 1 of 4')
  })

  it('never takes a foreign, unknown, cancelled or ended key', () => {
    const c = clarityOf(
      input({
        tasks: [task(1), task(2, 'cancelled')],
        steps: [step({ taskKey: 'OTHER-1.1' }), step({ taskKey: 'ALY-9.99' }), step({ taskKey: 'ALY-9.2' }), step({ taskKey: 'ALY-9.1', running: false })],
      }),
    )
    expect(c.live).toEqual([])
    expect(c.current).toBeNull()
    expect(c.next).toBe('ALY-9.1')
  })

  it('counts every running step as crew, keyed or not', () => {
    const c = clarityOf(input({ steps: [step(), step({ taskKey: 'OTHER-1.1' }), step({ running: false })] }))
    expect(c.crewOut).toBe(2)
    expect(c.solo).toBe(false)
  })

  it('is solo with no step running and not ended', () => {
    expect(clarityOf(input()).solo).toBe(true)
    expect(clarityOf(input({ state: 'ended' })).solo).toBe(false)
  })

  it('counts no crew once ended', () => {
    expect(clarityOf(input({ state: 'ended', steps: [step()] })).crewOut).toBe(0)
  })
})

describe('position, left and pips (AC-03, BR-04)', () => {
  it('reads N as done plus one, not the ordinal of the task', () => {
    const c = clarityOf(input({ tasks: [task(1), task(2, 'done'), task(3, 'done'), task(4, 'in_progress')] }))
    expect(c.position).toBe('ALY-9.4 · 3 of 4')
    expect(c.title).toBe('Task 4')
    expect(c.left).toBe(2)
    expect(c.leftText).toBe('2 left')
    expect(c.pips).toEqual(['todo', 'done', 'done', 'live'])
  })

  it('names the next task when none is live', () => {
    const c = clarityOf(input({ tasks: [task(1, 'done'), task(2), task(3)] }))
    expect(c.position).toBe('next ALY-9.2 · 2 of 3')
    expect(c.title).toBe('Next: Task 2')
    expect(c.next).toBe('ALY-9.2')
  })

  it('reads all done at the end', () => {
    const c = clarityOf(input({ tasks: done() }))
    expect(c.position).toBe('all 3 done')
    expect(c.title).toBe('All tasks done')
    expect(c.left).toBe(0)
    expect(c.leftText).toBe('none left')
    expect(c.board).toEqual({ key: 'ALL DONE', nm: '3/3', stage: 'FINAL GATES' })
  })

  it('leaves cancelled tasks out of every count', () => {
    const c = clarityOf(input({ tasks: [task(1, 'done'), task(2, 'cancelled'), task(3, 'in_review')] }))
    expect(c.total).toBe(2)
    expect(c.done).toBe(1)
    expect(c.position).toBe('ALY-9.3 · 2 of 2')
    expect(c.pips).toEqual(['done', 'live'])
  })

  it.each([
    ['no tasks', []],
    ['every task cancelled', [task(1, 'cancelled')]],
  ])('shows no progress with %s', (_name, tasks) => {
    const c = clarityOf(input({ tasks }))
    expect([c.position, c.left, c.leftText, c.title, c.board]).toEqual([null, null, null, null, null])
    expect(c.pips).toEqual([])
    expect(c.current).toBeNull()
  })

  it('draws the board with the current key, then the next one, and cuts the stage at 16', () => {
    expect(clarityOf(input({ tasks: [task(1, 'in_progress')] })).board).toEqual({ key: 'ALY-9.1', nm: '1/1', stage: 'BETWEEN STEPS' })
    expect(clarityOf(input({ tasks: [task(1, 'done'), task(2)] })).board).toEqual({ key: 'ALY-9.2', nm: '2/2', stage: 'BETWEEN TASKS' })
    expect(clarityOf(input({ tasks: done(), pr: 1234567 })).board?.stage).toBe('PR #1234567 OPEN')
    expect(clarityOf(input({ tasks: done(), pr: 12345678 })).board?.stage).toBe('PR #12345678 OPE')
  })
})

describe('housekeeping (D-10)', () => {
  it.each([
    'Load the pilot skill',
    'Read plan.md',
    'Read packet-rules.md',
    'Read workflow.md',
    'Read delegation.md',
    'Read state-contract.md',
    'Read log.md',
    'Read memory.md',
    'Read discovery.md',
    'Read publish.md',
    'Read spec-lint.md',
    'Read crew.md',
    'Read SKILL.md',
    'Find files',
    'Find .ts files',
    'Update the mission log',
    'Update task DEM-129.2',
    'Update a task',
    'Set up the mission',
  ])('%s is housekeeping', (text) => {
    expect(isHousekeeping(text)).toBe(true)
  })

  it.each([
    'Read spec DEM-129',
    'Read a file',
    'Read plan.md and fix it',
    'Read other.md',
    'Load the skill',
    'Find the bug',
    'Find .ts files now',
    'Update task',
    'Update task DEM-129',
    'Update the docs',
    'Run a command',
    'Dispatch Pilot DEM-129.1',
    '',
  ])('%j is not', (text) => {
    expect(isHousekeeping(text)).toBe(false)
  })
})

describe('headline (AC-04, BR-05)', () => {
  const headline = (...items: LiveTrailItem[]) => clarityOf(trailed(items)).headline

  it('has none with no lines', () => {
    expect(clarityOf(trailed([])).headline).toBeNull()
  })

  it('skips housekeeping, and keeps it in the lines and the count', () => {
    const c = clarityOf(trailed([item(1, 'Dispatch Pilot'), item(2, 'Read plan.md')]))
    expect(c.headline).toBe('Dispatch Pilot')
    expect(c.lines.map((l) => [l.text, l.housekeeping])).toEqual([
      ['Dispatch Pilot', false],
      ['Read plan.md', true],
    ])
    expect(c.trailCount).toBe(2)
  })

  it('takes the newest line when all are housekeeping', () => {
    expect(headline(item(1, 'Read plan.md'), item(2, 'Read log.md'))).toBe('Read log.md')
  })

  it('never lets Run a command take an informative line under 20 s old', () => {
    expect(headline(item(0, 'Open the PR'), item(19, 'Run a command'))).toBe('Open the PR')
    expect(headline(item(0, 'Open the PR'), item(3, 'Run a command'), item(19, 'Run a command'))).toBe('Open the PR')
    expect(headline(item(0, 'Open the PR'), item(20, 'Run a command'))).toBe('Run a command')
    expect(headline(item(0, 'Read plan.md'), item(1, 'Run a command'))).toBe('Run a command')
  })

  describe('the hold releases at 20 s of the informative line (AC-04)', () => {
    const lines = [item(0, 'Open the PR'), item(5, 'Run a command', { tu: 'tu-1' })]
    const NEWER = T0 + 200_000

    it('holds to +20 s, then the Run line is the headline with its exact state', () => {
      const c = clarityOf(trailed(lines))
      expect(c.held).toEqual({ headline: 'Run a command', headAtMs: T0 + 5000, headEndMs: null, headExact: true, nameWait: false, releaseAtMs: T0 + 20_000 })
      expect([captainHeadline(c, T0 + 5000), captainElapsed(c, T0 + 5000)]).toEqual(['Open the PR', 5000])
      expect([captainHeadline(c, T0 + 19_999), captainElapsed(c, T0 + 19_999)]).toEqual(['Open the PR', 19_999])
      expect([captainHeadline(c, T0 + 20_000), captainElapsed(c, T0 + 20_000)]).toEqual(['Run a command', 15_000])
      expect([captainHeadline(c, NEWER), captainElapsed(c, NEWER)]).toEqual(['Run a command', 195_000])
    })

    it('a command running 3 minutes reads as one: elapsed, wait and activity all follow the Run line', () => {
      const c = clarityOf(trailed(lines))
      expect(captainFinal(c, NEWER)).toBe(false)
      expect(captainWait(c, T0 + 19_999)).toBe('none')
      expect(captainWait(c, T0 + 50_000)).toBe('none')
      expect(captainWait(c, T0 + 50_001)).toBe('exact')
      expect(captainActive(c, T0 + 95_000)).toBe(true)
      expect(captainActive(c, T0 + 95_001)).toBe(false)
    })

    it('a Run line with its end known goes final at the release, not before', () => {
      const c = clarityOf(trailed([lines[0], item(5, 'Run a command', { tu: 'tu-1', end: at(8) })]))
      expect([captainElapsed(c, T0 + 15_000), captainFinal(c, T0 + 15_000)]).toEqual([15_000, false])
      expect([captainElapsed(c, T0 + 20_000), captainFinal(c, T0 + 20_000)]).toEqual([3000, true])
      expect(captainWait(c, NEWER)).toBe('none')
    })

    it('a Run line with no command state waits by its name once released', () => {
      const c = clarityOf(trailed([lines[0], item(5, 'Run a command')]))
      expect(c.held?.nameWait).toBe(true)
      expect(captainWait(c, T0 + 50_000)).toBe('none')
      expect(captainWait(c, T0 + 50_001)).toBe('age')
    })

    it('takes the newest of several Run lines', () => {
      const c = clarityOf(trailed([lines[0], item(3, 'Run a command'), item(15, 'Run a command', { tu: 'tu-2' })]))
      expect([c.held?.headAtMs, c.held?.releaseAtMs]).toEqual([T0 + 15_000, T0 + 20_000])
    })

    it('a Run line behind newer housekeeping keeps only its age, as any line that is not the newest', () => {
      const c = clarityOf(trailed([...lines, item(6, 'Read plan.md')]))
      expect([c.held?.headline, c.held?.headExact]).toEqual(['Run a command', false])
      expect(captainElapsed(c, T0 + 30_000)).toBe(25_000)
    })

    it('changes nothing for a Run line 25 s after', () => {
      const c = clarityOf(trailed([lines[0], item(25, 'Run a command', { tu: 'tu-1' })]))
      expect(c.held).toBeNull()
      expect([c.headline, c.headExact, captainHeadline(c, T0 + 25_000), captainElapsed(c, T0 + 30_000)]).toEqual(['Run a command', true, 'Run a command', 5000])
    })

    it('holds nothing when a newer informative line takes over', () => {
      const c = clarityOf(trailed([...lines, item(7, 'Dispatch Pilot')]))
      expect(c.held).toBeNull()
      expect(captainHeadline(c, NEWER)).toBe('Dispatch Pilot')
    })

    it('holds nothing with no informative line', () => {
      expect(clarityOf(trailed([item(5, 'Run a command')])).held).toBeNull()
      expect(clarityOf(input()).held).toBeNull()
    })

    it('reads the same at a replay cursor as live at that time', () => {
      const later = item(40, 'Dispatch Pilot')
      for (const seconds of [6, 19, 20, 30]) {
        const cursor = T0 + seconds * 1000
        const replay = clarityOf(trailed([...lines, later]), cursor)
        const live = clarityOf(trailed(lines))
        expect([captainHeadline(replay, cursor), captainElapsed(replay, cursor), captainWait(replay, cursor)]).toEqual([
          captainHeadline(live, cursor),
          captainElapsed(live, cursor),
          captainWait(live, cursor),
        ])
      }
    })

    it('never reads a command end later than the cursor in the held line', () => {
      const c = clarityOf(trailed([lines[0], item(5, 'Run a command', { tu: 'tu-1', end: at(30) })]), T0 + 21_000)
      expect([c.held?.headEndMs, captainHeadline(c, T0 + 21_000), captainElapsed(c, T0 + 21_000), captainFinal(c, T0 + 21_000)]).toEqual([null, 'Run a command', 16_000, false])
    })
  })

  it('orders by time, whatever the arrival order', () => {
    expect(headline(item(9, 'Newest'), item(1, 'Oldest'))).toBe('Newest')
    expect(clarityOf(trailed([item(9, 'Newest'), item(1, 'Oldest')])).lines.map((l) => l.text)).toEqual(['Oldest', 'Newest'])
  })

  it('cleans every phrase and drops an empty or undated one', () => {
    const c = clarityOf(
      trailed([item(1, `Fix \u{202E}the\u{200B} bug`), item(2, '\u{200B}'), { at: 'not a date', text: 'Undated' }, item(3, 'x'.repeat(1000))]),
    )
    expect(c.lines.map((l) => l.text)).toEqual(['Fix the bug', 'x'.repeat(140)])
  })

  it('keeps the headline-class lines, newest last, up to the limit', () => {
    const c = clarityOf(trailed([item(1, 'One'), item(2, 'Read plan.md'), item(3, 'Two'), item(4, 'Three')]))
    expect(headlineLines(c, 2).map((l) => l.text)).toEqual(['Two', 'Three'])
  })

  it('stays on an ended session, the strip reads it (frame 176)', () => {
    expect(clarityOf(trailed([item(1, 'Send a message')], { state: 'ended' })).headline).toBe('Send a message')
  })
})

describe('elapsed and waiting (AC-05, BR-06, D-14)', () => {
  const NOW = T0 + 100_000
  const exact = (end?: string, over: Partial<ClarityInput> = {}) => clarityOf(trailed([item(0, 'Run the tests', { tu: 'tu-1', ...(end === undefined ? {} : { end }) })], over))

  it('ticks while the command runs', () => {
    const c = exact()
    expect([c.headExact, c.headAtMs, c.headEndMs]).toEqual([true, T0, null])
    expect(captainElapsed(c, NOW)).toBe(100_000)
    expect(captainElapsed(c, NOW + 1000)).toBe(101_000)
    expect(captainFinal(c, NOW)).toBe(false)
  })

  it('is final with an end', () => {
    const c = exact(at(7))
    expect(captainElapsed(c, NOW)).toBe(7000)
    expect(captainElapsed(c, NOW + 60_000)).toBe(7000)
    expect(captainFinal(c, NOW)).toBe(true)
    expect(captainWait(c, NOW)).toBe('none')
  })

  it('reads the age of a line with no command state', () => {
    const c = clarityOf(trailed([item(0, 'Think')]))
    expect([c.headExact, c.headEndMs, c.nameWait]).toEqual([false, null, false])
    expect(captainElapsed(c, T0 + 5000)).toBe(5000)
    expect(captainFinal(c, T0 + 5000)).toBe(false)
  })

  it('takes the exact state only from a headline that is the newest line', () => {
    const c = clarityOf(trailed([item(0, 'Dispatch Pilot', { tu: 'tu-1' }), item(5, 'Read plan.md')]))
    expect(c.headline).toBe('Dispatch Pilot')
    expect(c.headExact).toBe(false)
    expect(captainElapsed(c, T0 + 9000)).toBe(9000)
    expect(captainWait(c, T0 + 60_000)).toBe('none')
  })

  it('clamps negative and NaN values to 0', () => {
    expect(captainElapsed(exact(at(-50)), NOW)).toBe(0)
    expect(captainElapsed(exact(), T0 - 5000)).toBe(0)
    expect(captainElapsed(exact(), NaN)).toBe(0)
    expect(captainElapsed(clarityOf(trailed([item(0, 'Think')])), T0 - 5000)).toBe(0)
    expect(captainElapsed(clarityOf(input()), NOW)).toBe(0)
    expect(captainElapsed(exact('not a date'), NOW)).toBe(100_000)
  })

  it.each([
    ['running', {}, 90_000],
    ['running at the cap', {}, COMMAND_CAP_MS + 5000],
    ['ended by the command', { end: at(7) }, 90_000],
    ['an end before its start', { end: at(-9) }, 90_000],
  ] as [string, Partial<LiveTrailItem>, number][])('agrees with commandElapsed: %s', (_name, fields, offset) => {
    const items = [item(0, 'Run the tests', { tu: 'tu-1', ...fields })]
    const command = entryCommand({ trail: { items }, active: true })
    expect(command).not.toBeNull()
    expect(captainElapsed(clarityOf(trailed(items)), T0 + offset)).toBe(commandElapsed(command!, T0 + offset).ms)
  })

  it('reads a command of an ended run as final with no time', () => {
    const c = exact(undefined, { state: 'ended' })
    expect(commandElapsed(entryCommand({ trail: { items: [item(0, 'Run the tests', { tu: 'tu-1' })] }, active: false })!, NOW).ms).toBeNull()
    expect(captainElapsed(c, NOW)).toBe(0)
    expect(captainFinal(c, NOW)).toBe(true)
  })

  it('has no time to show only for a command of an ended run with no end reported, as commandElapsed', () => {
    expect(captainNoEnd(exact(undefined, { state: 'ended' }), NOW)).toBe(true)
    expect(captainNoEnd(exact('not a date', { state: 'ended' }), NOW)).toBe(true)
    expect(captainNoEnd(exact(), NOW)).toBe(false)
    expect(captainNoEnd(exact(at(7), { state: 'ended' }), NOW)).toBe(false)
    expect(captainNoEnd(clarityOf(trailed([item(0, 'Think')], { state: 'ended' })), NOW)).toBe(false)
    expect(captainNoEnd(clarityOf(input({ state: 'ended' })), NOW)).toBe(false)
  })

  it('reads the line in force for that: a hold released to a command with no end', () => {
    const c = clarityOf(trailed([item(0, 'Dispatch Pilot'), item(5, 'Run a command', { tu: 'tu-1' })], { state: 'ended' }))
    expect(captainNoEnd(c, T0 + 19_999)).toBe(false)
    expect(captainNoEnd(c, T0 + 20_000)).toBe(true)
  })

  it('never steps back as the clock moves up to the end, and goes final once', () => {
    const running = exact()
    const ended = exact(at(10))
    const ticks = [0, 4, 9, 10].map((s) => captainElapsed(running, T0 + s * 1000))
    const finals = [10, 11, 60].map((s) => captainElapsed(ended, T0 + s * 1000))
    expect(ticks).toEqual([0, 4000, 9000, 10_000])
    expect(finals).toEqual([10_000, 10_000, 10_000])
  })

  it('waits by the exact state after 45 s', () => {
    const c = exact()
    expect(captainWait(c, T0 + 45_000)).toBe('none')
    expect(captainWait(c, T0 + 45_001)).toBe('exact')
  })

  it('stops waiting at the cap, where a command reads as no end reported', () => {
    expect(captainWait(exact(), T0 + COMMAND_CAP_MS)).toBe('none')
  })

  it.each(['Wait for CI', 'Run the tests', 'Test the hook', 'Lint web', 'Typecheck web', 'Build web'])('%s waits by name, as text only', (text) => {
    const c = clarityOf(trailed([item(0, text)]))
    expect(c.nameWait).toBe(true)
    expect(captainWait(c, T0 + 45_000)).toBe('none')
    expect(captainWait(c, T0 + 46_000)).toBe('age')
  })

  it.each(['Check the PR', 'Runner notes', 'Open the PR'])('%s never waits by name', (text) => {
    const c = clarityOf(trailed([item(0, text)]))
    expect(c.nameWait).toBe(false)
    expect(captainWait(c, T0 + 60_000)).toBe('none')
  })

  it('never waits by name on a line with an `end`: a malformed `tu` is dropped by the service and the end stays (AC-29)', () => {
    const c = clarityOf(trailed([item(0, 'Run the tests', { end: at(7) })]))
    expect(c.nameWait).toBe(false)
    expect(captainWait(c, T0 + 60_000)).toBe('none')
  })

  it('never waits on an ended run or with no headline', () => {
    expect(captainWait(exact(undefined, { state: 'ended' }), NOW)).toBe('none')
    expect(captainWait(clarityOf(input()), NOW)).toBe('none')
  })

  it('is active only alone, with a headline at most 90 s old and at most 5 s ahead', () => {
    const c = clarityOf(trailed([item(0, 'Think')]))
    expect(captainActive(c, T0 + 90_000)).toBe(true)
    expect(captainActive(c, T0 + 90_001)).toBe(false)
    expect(captainActive(c, T0 - 5000)).toBe(true)
    expect(captainActive(c, T0 - 5001)).toBe(false)
    expect(captainActive(clarityOf(input()), T0)).toBe(false)
    expect(captainActive(clarityOf(trailed([item(0, 'Think')], { steps: [step()] })), T0)).toBe(false)
    expect(captainActive(clarityOf(trailed([item(0, 'Think')], { state: 'ended' })), T0)).toBe(false)
  })
})

describe('data clock', () => {
  const items = [item(0, 'One'), item(10, 'Two', { tu: 'tu-1', end: at(30) }), item(20, 'Three')]

  it('shows no line later than the cursor, and trims the count by what it cut', () => {
    const c = clarityOf({ ...trailed(items), trail: { items, count: 90 } }, T0 + 5000)
    expect(c.lines.map((l) => l.text)).toEqual(['One'])
    expect(c.trailCount).toBe(88)
  })

  it('does not know an end later than the cursor', () => {
    const c = clarityOf(trailed(items), T0 + 15_000)
    expect([c.headline, c.headExact, c.headEndMs]).toEqual(['Two', true, null])
    expect(captainFinal(c, T0 + 15_000)).toBe(false)
    const known = clarityOf(trailed([items[1]]), T0 + 30_000)
    expect([known.headEndMs, captainElapsed(known, T0 + 30_000)]).toEqual([T0 + 30_000, 20_000])
  })
})

describe('texts gate (AC-42, D-12)', () => {
  const items = [item(0, 'Secret phrase', { tu: 'tu-1' })]

  it('passes the items only with Detailed Live on and items present', () => {
    const trail = { items, verbs: [], count: 4 }
    expect(gateTrail(trail, true)).toEqual({ trail: { items, count: 4 }, texts: true })
  })

  it('falls back to the items when no count is known', () => {
    expect(gateTrail({ items, verbs: [], count: null }, true).trail?.count).toBe(1)
  })

  it.each([
    ['Detailed Live off', { items, verbs: [], count: 4 }, false, { trail: { items: [], count: 4 }, texts: false }],
    ['withheld items', { items: [], verbs: [], count: 4 }, true, { trail: { items: [], count: 4 }, texts: false }],
    ['no count and no items', { items: [], verbs: [], count: null }, true, { trail: null, texts: false }],
    ['a zero count', { items: [], verbs: [], count: 0 }, true, { trail: null, texts: false }],
    ['Detailed Live off, no count', { items, verbs: [], count: null }, false, { trail: null, texts: false }],
    ['a null trail', null, true, { trail: null, texts: false }],
    ['an absent trail', undefined, false, { trail: null, texts: false }],
  ])('drops every phrase with %s', (_name, trail, detailed, out) => {
    expect(gateTrail(trail, detailed)).toEqual(out)
  })

  it('derives nothing from items that reach the model while texts is false', () => {
    const c = clarityOf(input({ trail: { items, count: 1 }, texts: false, steps: [step({ line: 'Secret crew line' })] }))
    expect(JSON.stringify(c)).not.toContain('Secret')
    expect(c).toMatchObject({ texts: false, lines: [], headline: null, headAtMs: null, headEndMs: null, headExact: false, nameWait: false, held: null, crewLines: [], trailCount: 1 })
    expect(captainHeadline(c, T0 + 60_000)).toBeNull()
    expect(captainWait(c, T0 + 60_000)).toBe('none')
    expect(captainActive(c, T0)).toBe(false)
    expect(captainElapsed(c, T0 + 60_000)).toBe(0)
  })

  it('holds no line while texts is false', () => {
    const lines = [item(0, 'Open the PR'), item(5, 'Run a command', { tu: 'tu-1' })]
    const c = clarityOf(input({ trail: { items: lines, count: 2 }, texts: false }))
    expect(c.held).toBeNull()
    expect(JSON.stringify(c)).not.toContain('Run a command')
  })

  it('keeps the structure with no phrase', () => {
    const c = clarityOf(input({ tasks: [task(1, 'in_progress')], steps: [step({ taskKey: 'ALY-9.1' })] }))
    expect(c).toMatchObject({ stage: 'build', position: 'ALY-9.1 · 1 of 1', crewOut: 1, trailCount: null, crewLines: [] })
  })
})

describe('crew lines (AC-13)', () => {
  it('lists the last two running steps', () => {
    const c = clarityOf(
      trailed([item(0, 'Dispatch')], {
        steps: [step({ roleLabel: 'Pilot', line: 'Old' }), step({ roleLabel: 'Copilot', line: 'Run the tests' }), step({ roleLabel: 'Medic', running: false }), step({ roleLabel: 'Shield' })],
      }),
    )
    expect(c.crewLines).toEqual([
      { role: 'Copilot', line: 'Run the tests' },
      { role: 'Shield', line: 'starting…' },
    ])
  })
})

describe('mission session (D-09)', () => {
  const spec = makeLiveSpec({ key: 'ALY-9', tasks: [{ key: 'ALY-9.1', title: 'One', status: 'todo', blocked: false, position: 1, dependsOn: [] }] })
  const other = makeLiveSpec({ key: 'ALY-8', tasks: [{ key: 'ALY-8.1', title: 'Other', status: 'todo', blocked: false, position: 1, dependsOn: [] }] })
  const bound = { binding: { epic: null, spec: { key: 'ALY-9', title: 'Nine' }, taskKey: null, source: 'launch' } }

  it('takes the spec of the newest running keyed step, else the strong binding', () => {
    const run = makeLiveRun({ ...bound, specKeys: ['ALY-9', 'ALY-8'] })
    expect(missionSpecKey(run, [spec, other], [])).toBe('ALY-9')
    expect(missionSpecKey(run, [spec, other], ['ALY-9.1', 'ALY-8.1'])).toBe('ALY-8')
    expect(missionSpecKey(run, [spec, other], ['ALY-8.1', 'ALY-9.1'])).toBe('ALY-9')
  })

  it('takes the strong binding over an ended step on another spec of the session', () => {
    const run = makeLiveRun({ ...bound, specKeys: ['ALY-9', 'ALY-8'] })
    expect(missionSpecKey(run, [spec, other], [], ['ALY-8.1'])).toBe('ALY-9')
  })

  it('never lets a spec of another session take over', () => {
    expect(missionSpecKey(makeLiveRun({ ...bound, specKeys: ['ALY-9'] }), [spec, other], ['ALY-8.1'])).toBe('ALY-9')
  })

  it('falls back to the first spec key, else no spec', () => {
    expect(missionSpecKey(makeLiveRun({ binding: null, specKeys: ['ALY-9'] }), [spec], [])).toBe('ALY-9')
    expect(missionSpecKey(makeLiveRun({ binding: null, specKeys: [] }), [spec], [])).toBeNull()
  })

  it('is a mission with a readable spec that has a task', () => {
    expect(isMissionSession(makeLiveRun(bound), [spec])).toBe(true)
  })

  describe('a spec the session only read (ALY-284.20, D-09)', () => {
    const read = { binding: null, specKeys: ['ALY-9'] }

    it('is no mission: `specKeys` goes by last touch', () => {
      expect(isMissionSession(makeLiveRun(read), [spec])).toBe(false)
    })

    it('is no mission behind a hidden binding either', () => {
      expect(isMissionSession(makeLiveRun({ ...read, binding: { hidden: true } }), [spec])).toBe(false)
    })

    it('is no mission on a crew step of another spec', () => {
      expect(isMissionSession(makeLiveRun({ ...read, subagents: [makeLiveSubagent({ taskKey: 'ALY-8.1' })] }), [spec, other])).toBe(false)
    })

    it.each(['running', 'ended'] as const)('is a mission with a %s crew step keyed to its task (LV-152)', (state) => {
      expect(isMissionSession(makeLiveRun({ ...read, subagents: [makeLiveSubagent({ taskKey: 'ALY-9.1', state })] }), [spec])).toBe(true)
    })

    it('stays one when it then reads another spec: the crew step decides, not the last touch', () => {
      const run = makeLiveRun({ binding: null, specKeys: ['ALY-8', 'ALY-9'], subagents: [makeLiveSubagent({ taskKey: 'ALY-9.1', state: 'ended' })] })
      expect(missionSpec(run, [spec, other], [], ['ALY-9.1'])?.key).toBe('ALY-9')
    })

    it('stays a mission once the strong binding is lost and a crew step ended, every task cancelled', () => {
      const cancelled = makeLiveSpec({ key: 'ALY-9', tasks: spec.tasks.map((t) => ({ ...t, status: 'cancelled' as const })) })
      expect(isMissionSession(makeLiveRun({ ...read, subagents: [makeLiveSubagent({ taskKey: 'ALY-9.1', state: 'ended' })] }), [cancelled])).toBe(true)
    })
  })

  it('reads the running steps of the run', () => {
    const empty = makeLiveSpec({ key: 'ALY-7', tasks: [] })
    const run = { binding: null, specKeys: ['ALY-7', 'ALY-9'] }
    expect(isMissionSession(makeLiveRun({ ...run, subagents: [makeLiveSubagent({ taskKey: 'ALY-9.1' })] }), [empty, spec])).toBe(true)
    expect(isMissionSession(makeLiveRun(run), [empty, spec])).toBe(false)
  })

  it.each([
    ['no spec', makeLiveRun({ binding: null, specKeys: [] }), [spec]],
    ['an unreadable spec', makeLiveRun(bound), [other]],
    ['a spec with no tasks', makeLiveRun(bound), [makeLiveSpec({ key: 'ALY-9', tasks: [] })]],
  ])('is not a mission with %s', (_name, run, specs) => {
    expect(isMissionSession(run, specs)).toBe(false)
  })

  it('stays a mission when every task ends up cancelled (AC-01)', () => {
    const cancelled = makeLiveSpec({ key: 'ALY-9', tasks: spec.tasks.map((t) => ({ ...t, status: 'cancelled' as const })) })
    expect(isMissionSession(makeLiveRun(bound), [cancelled])).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// The pinned goldens, replayed through the model only: the tree and the ship own their row and scene replays (AC-44, AC-45).

const GOLDEN_DIR = join(__dirname, 'goldens')
const readGolden = <T,>(file: string) => JSON.parse(readFileSync(join(GOLDEN_DIR, file), 'utf8')) as T

type GoldenEvent = [number, string, number, number]
type GoldenAct = [number, string, number]
type GoldenMain = [number, string, number, string | null, number | null]
interface GoldenCall {
  key: string | null
  role: string
  acts: GoldenAct[]
}
interface GoldenSession {
  id: string
  mode: string
  pr: number | null
  prAt: number | null
  spec: { tasks: [string, string][] }
  calls: GoldenCall[]
  main: GoldenMain[]
  ev: GoldenEvent[]
}
interface CapRow {
  t: 'cap'
  chip: string
  headline: string | null
  elapsed: string
  position: string
  left: string
  taskTitle: string
  pips: string[]
  sub: string
  live: boolean
}
interface TreeFrame {
  n: number
  rows: ({ t: string } | CapRow)[]
}
interface TreeSession extends GoldenSession {
  tasks: [number, string, LiveTaskStatus, LiveTaskStatus][]
  gates: [number, string][]
  states: [number, string, string][]
  frames: TreeFrame[]
}
interface ShipCheckpoint {
  n: number
  clock: number
  stage: string
  word: string
  position: string
  left: number
  live: string[]
  crewOut: number
  pr: boolean
  ended: boolean
  gates: { watcher: boolean }
  headline: string | null
  elapsed: number
  waiting: boolean
  board: { key: string; nm: string; stage: string; pips: string[] }
}
interface ShipSession extends GoldenSession {
  moves: [number, string, LiveTaskStatus][]
  checkpoints: ShipCheckpoint[]
}

const titleCase = (role: string) => role.charAt(0).toUpperCase() + role.slice(1)
const iso = (seconds: number) => new Date(seconds * 1000).toISOString()

/** The model input after `n` events; `move` applies a task event, the two goldens index theirs differently. */
function replayInput(s: GoldenSession, n: number, move: (status: Map<string, LiveTaskStatus>, index: number) => void) {
  const status = new Map<string, LiveTaskStatus>()
  const running: number[] = []
  const acts = new Map<number, number>()
  let mainN = 0
  let clock = 0
  for (const [time, kind, index, sub] of s.ev.slice(0, n)) {
    clock = time
    if (kind === 's') running.push(index)
    if (kind === 'e') running.splice(running.indexOf(index), 1)
    if (kind === 'a') acts.set(index, sub + 1)
    if (kind === 'm') mainN = index + 1
    if (kind === 't') move(status, index)
  }
  const steps = running.map((index): ClarityStep => {
    const call = s.calls[index]
    const clean = call.acts.slice(0, acts.get(index) ?? 0).filter((a) => a[2] === 0)
    return { taskKey: call.key, running: true, role: call.role, roleLabel: titleCase(call.role), line: clean.length > 0 ? clean[clean.length - 1][1] : null }
  })
  const items = s.main.slice(0, mainN).map(([time, text, , tu, end]): LiveTrailItem => ({
    at: iso(time),
    text,
    ...(tu === null ? {} : { tu }),
    ...(end === null ? {} : { end: iso(end) }),
  }))
  return {
    clock,
    input: input({
      tasks: s.spec.tasks.map(([key, title]) => ({ key, title, status: status.get(key) ?? 'todo' })),
      steps,
      mode: s.mode,
      trail: { items, count: items.length },
      texts: true,
    }),
  }
}

describe('housekeeping against the golden flags (D-10)', () => {
  const tree = readGolden<{ sessions: GoldenSession[] }>('tree-clarity-golden.json')
  const ship = readGolden<{ sessions: GoldenSession[] }>('ship-clarity-golden.json')

  it('agrees with every flag of both goldens', () => {
    const lines = [...tree.sessions, ...ship.sessions].flatMap((s) => [...s.main, ...s.calls.flatMap((c) => c.acts)])
    expect(lines.length).toBeGreaterThan(1000)
    expect(lines.filter(([, text, flag]) => isHousekeeping(text) !== (flag === 1)).map(([, text]) => text)).toEqual([])
  })
})

describe('tree golden, Captain card fields (LcTreeDesk, AC-01 to AC-05)', () => {
  const { sessions } = readGolden<{ sessions: TreeSession[] }>('tree-clarity-golden.json')

  it.each(sessions.map((s) => [s.id, s] as const))('matches every frame of %s', (_id, s) => {
    expect(s.frames.length).toBeGreaterThan(100)
    const diffs: unknown[] = []
    for (const frame of s.frames) {
      const cap = frame.rows.find((r): r is CapRow => r.t === 'cap')
      if (cap === undefined) throw new Error('every frame has a Captain card')
      const { input: base, clock } = replayInput(s, frame.n, (status, index) => status.set(s.tasks[index][1], s.tasks[index][3]))
      const seen = s.ev.slice(0, frame.n)
      const stateAt = seen.filter((e) => e[1] === 'st').map((e) => s.states[e[2]][1])
      const c = clarityOf(
        {
          ...base,
          watcherPassed: seen.some((e) => e[1] === 'g' && s.gates[e[2]][1] === 'watcher'),
          pr: s.prAt !== null && clock >= s.prAt ? s.pr : null,
          state: stateAt[stateAt.length - 1] ?? 'working',
        },
        clock * 1000,
      )
      const sub = c.ended ? '' : c.crewOut > 0 ? `crew out ${c.crewOut}:  ${c.crewLines.map((l) => `${l.role} · ${l.line}`).join('   ')}` : `${c.trailCount} actions so far`
      const got = {
        chip: c.word,
        headline: c.ended ? null : captainHeadline(c, clock * 1000),
        elapsed: c.ended || captainHeadline(c, clock * 1000) === null ? '' : commandDuration(captainElapsed(c, clock * 1000)),
        position: c.position,
        left: c.leftText,
        taskTitle: c.title,
        pips: c.pips,
        sub,
      }
      const want = { chip: cap.chip, headline: cap.headline, elapsed: cap.elapsed, position: cap.position, left: cap.left, taskTitle: cap.taskTitle, pips: cap.pips, sub: cap.sub }
      if (JSON.stringify(got) !== JSON.stringify(want)) diffs.push({ n: frame.n, got, want })
    }
    expect(diffs.slice(0, 3)).toEqual([])
  })
})

describe('ship golden, model fields (LcShipDesk, AC-01 to AC-05, AC-28, AC-29)', () => {
  const { sessions } = readGolden<{ sessions: ShipSession[] }>('ship-clarity-golden.json')

  it.each(sessions.map((s) => [s.id, s] as const))('matches every checkpoint of %s', (_id, s) => {
    expect(s.checkpoints.length).toBeGreaterThan(100)
    const diffs: unknown[] = []
    for (const cp of s.checkpoints) {
      const { input: base } = replayInput(s, cp.n, (status, index) => status.set(s.moves[index][1], s.moves[index][2]))
      const now = cp.clock * 1000
      const c = clarityOf({ ...base, watcherPassed: cp.gates.watcher, pr: cp.pr ? s.pr : null, state: cp.ended ? 'ended' : 'working' }, now)
      const elapsed = captainElapsed(c, now) / 1000
      const got = {
        stage: c.stage,
        word: c.word,
        position: c.position,
        left: c.left,
        live: c.live,
        crewOut: c.crewOut,
        headline: captainHeadline(c, now),
        elapsed: captainHeadline(c, now) === null ? cp.elapsed : elapsed,
        slowWait: captainWait(c, now),
        board: { ...c.board, pips: c.pips },
      }
      const want = {
        stage: cp.stage,
        word: cp.word,
        position: cp.position,
        left: cp.left,
        live: cp.live,
        crewOut: cp.crewOut,
        headline: cp.headline,
        elapsed: cp.elapsed,
        slowWait: cp.waiting && cp.elapsed > 45 ? (c.headExact ? 'exact' : 'age') : 'none',
        board: cp.board,
      }
      if (JSON.stringify(got) !== JSON.stringify(want)) diffs.push({ n: cp.n, got, want })
    }
    expect(diffs.slice(0, 3)).toEqual([])
  })
})
