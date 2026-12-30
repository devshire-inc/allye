// @vitest-environment node
import { describe, expect, it } from 'vitest'

import type { LiveTaskStatus, LiveTrailItem } from '@/types/live.types'
import { clarityOf, type ClarityInput } from '../clarity'
import { finishOf } from '../clarity-finish'
import type { TimelineCrewEntry } from '../timeline'

// ALY-284 AC-17, AC-18, AC-42. Golden rows of `tree-clarity-golden.json`, session 5a9b: frame 1 queued, 139 finishing
// with no line, 140 the first line, 170 to 175 the PR with the chip still finishing (F-1), 176 done.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const line = (s: number, text: string): LiveTrailItem => ({ at: at(s), text })
const statuses = (...list: LiveTaskStatus[]) => list.map((status, i) => ({ key: `ALY-9.${i + 1}`, title: `Task ${i + 1}`, status }))

const running = { taskKey: 'ALY-9.1', running: true, role: 'pilot', roleLabel: 'Pilot', line: null }

function clarity(over: Partial<ClarityInput> = {}) {
  const items = [line(1, 'Dispatch Pilot'), line(20, 'Commit to git'), line(30, 'Update the mission log'), line(40, 'Open the PR')]
  return clarityOf({ tasks: statuses('done', 'done'), steps: [], mode: 'mission', watcherPassed: false, reopenedAfterWatcher: false, pr: null, state: 'working', trail: { items, count: items.length }, texts: true, ...over })
}

const crew = (end: number | null): TimelineCrewEntry => ({ kind: 'crew', id: `c${end}`, at: at(0), endedAt: end === null ? null : at(end) }) as TimelineCrewEntry

const REPORT = [crew(5), crew(10)]

describe('the chip, first match (AC-17)', () => {
  it.each([
    ['all done, no step, not ended (frame 139, the stage still final gates)', {}, { label: '▶ finishing', tone: 'accent', dashed: false }],
    ['the PR reported, not ended: still finishing (frames 170 to 175, F-1)', { pr: 38 }, { label: '▶ finishing', tone: 'accent', dashed: false }],
    ['ended (frame 176)', { state: 'ended' as const }, { label: '✓ done', tone: 'ok', dashed: false }],
    ['ended with tasks open', { state: 'ended' as const, tasks: statuses('done', 'todo') }, { label: '✓ done', tone: 'ok', dashed: false }],
    ['a PR while tasks remain', { pr: 38, tasks: statuses('done', 'in_progress') }, { label: '✓ done', tone: 'ok', dashed: false }],
    ['a PR, all done, a step running', { pr: 38, steps: [running] }, { label: '✓ done', tone: 'ok', dashed: false }],
    ['tasks open (frame 1)', { tasks: statuses('done', 'todo') }, { label: 'queued', tone: 'muted', dashed: true }],
    ['all done, a step running', { steps: [running] }, { label: 'queued', tone: 'muted', dashed: true }],
    ['no task left after a cancel', { tasks: statuses('cancelled') }, { label: 'queued', tone: 'muted', dashed: true }],
  ])('%s', (_name, over, chip) => {
    expect(finishOf(clarity(over), REPORT).chip).toEqual(chip)
  })

  it('is live only while it reads finishing', () => {
    expect(finishOf(clarity(), REPORT).live).toBe(true)
    expect(finishOf(clarity({ pr: 38 }), REPORT).live).toBe(true)
    expect(finishOf(clarity({ state: 'ended' }), REPORT).live).toBe(false)
    expect(finishOf(clarity({ steps: [running] }), REPORT).live).toBe(false)
  })
})

describe('the text (AC-17)', () => {
  it.each([
    ['no PR', {}, 'Final tests · push · PR'],
    ['ended with no PR', { state: 'ended' as const }, 'Final tests · push · PR'],
    ['tasks open', { tasks: statuses('todo') }, 'Final tests · push · PR'],
    ['a PR reported', { pr: 38 }, 'Final tests ✓ · PR #38 opened'],
    ['ended with a PR', { pr: 38, state: 'ended' as const }, 'Final tests ✓ · PR #38 opened'],
  ])('%s', (_name, over, text) => {
    expect(finishOf(clarity(over), REPORT).text).toBe(text)
  })
})

describe('the captain list (AC-18)', () => {
  const texts = (over: Partial<ClarityInput>, entries = REPORT) => finishOf(clarity(over), entries).lines.map((l) => l.text)

  it('holds every line after the last crew report ended, housekeeping included, oldest first', () => {
    expect(texts({})).toEqual(['Commit to git', 'Update the mission log', 'Open the PR'])
  })

  it('reads the newest end, whatever the order of the entries', () => {
    expect(texts({}, [crew(25), crew(5)])).toEqual(['Update the mission log', 'Open the PR'])
  })

  it('takes a line at the very end of the report as before it (board: strictly later)', () => {
    expect(texts({}, [crew(20)])).toEqual(['Update the mission log', 'Open the PR'])
  })

  it('takes the whole trail with no ended report, and a step with a broken end changes nothing', () => {
    expect(texts({}, [])).toHaveLength(4)
    expect(texts({}, [{ ...crew(5), endedAt: 'not a date' }])).toHaveLength(4)
  })

  it('is empty before the tasks are done', () => {
    expect(texts({ tasks: statuses('done', 'in_progress') })).toEqual([])
  })

  it('is empty while a step runs', () => {
    expect(texts({ steps: [running] })).toEqual([])
  })

  it('is empty when no line came after the last report (frame 139)', () => {
    expect(texts({}, [crew(99)])).toEqual([])
  })

  it('stays on an ended session, which runs no step whatever a stale entry says', () => {
    expect(texts({ state: 'ended', steps: [running] })).toEqual(['Commit to git', 'Update the mission log', 'Open the PR'])
  })
})

describe('the duration (AC-18)', () => {
  it('goes to now while finishing: the model reads no clock', () => {
    expect(finishOf(clarity(), REPORT).durationMs).toBeNull()
  })

  it('goes to the last line once done: ended, or a PR reported (frames 170 to 176)', () => {
    expect(finishOf(clarity({ state: 'ended' }), REPORT).durationMs).toBe(20_000)
    expect(finishOf(clarity({ pr: 38 }), REPORT).durationMs).toBe(20_000)
  })

  it('is zero on one line of a done session', () => {
    expect(finishOf(clarity({ state: 'ended' }), [crew(35)]).durationMs).toBe(0)
  })
})

describe('a trail the API cut (AC-18)', () => {
  const cut = (count: number, entries = REPORT) => {
    const items = [line(20, 'Commit to git'), line(30, 'Open the PR')]
    return finishOf(clarity({ trail: { items, count } }), entries)
  }

  it('reports the newest it shows of the whole count', () => {
    expect(cut(120).truncated).toEqual({ shown: 2, count: 120 })
  })

  it('compares the count with the kept items, not with the list', () => {
    expect(cut(2, [crew(25)]).lines).toHaveLength(1)
    expect(cut(2, [crew(25)]).truncated).toBeNull()
  })

  it('reports nothing when the count fits or there is no line', () => {
    expect(cut(2).truncated).toBeNull()
    expect(cut(120, [crew(99)]).truncated).toBeNull()
  })
})

describe('without texts (AC-42)', () => {
  const secret = 'Run the secret suite'
  const carried = { items: [line(20, secret)], count: 120 }

  it.each([
    ['a fixture still carrying items, texts false', { trail: carried, texts: false }],
    ['a withheld trail', { trail: { items: [], count: 120 }, texts: false }],
    ['a null trail', { trail: null, texts: false }],
  ])('%s: the structure, no line, no duration, no cut', (_name, over) => {
    const finish = finishOf(clarity(over), REPORT)
    expect(finish).toMatchObject({ lines: [], truncated: null, chip: { label: '▶ finishing' }, text: 'Final tests · push · PR' })
    expect(JSON.stringify(finish)).not.toContain('secret')
  })

  it('keeps the PR, a structure fact', () => {
    expect(finishOf(clarity({ trail: carried, texts: false, pr: 38 }), REPORT).text).toBe('Final tests ✓ · PR #38 opened')
  })
})
