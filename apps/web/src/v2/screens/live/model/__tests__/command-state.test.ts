// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { makeLiveEventsPage, makeLiveRun, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveTrail, LiveTrailItem } from '@/types/live.types'
import { COMMAND_CAP_MS, commandElapsed, entryCommand, type CommandState } from '../command-state'
import { mergeTimeline, type TimelineCrewEntry } from '../timeline'

const T0 = Date.parse('2026-10-20T12:10:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()
const at = (offset: number) => iso(T0 + offset)

const trail = (...items: LiveTrailItem[]): LiveTrail => ({ items, verbs: [], count: items.length })
const phrase = (offset: number, extra: Partial<LiveTrailItem> = {}): LiveTrailItem => ({ at: at(offset), text: 'Run the tests', ...extra })

function crew(over: Partial<TimelineCrewEntry> = {}): TimelineCrewEntry {
  return {
    kind: 'crew',
    id: 'row-1',
    stepKey: 'row-1',
    segment: 0,
    agent: 'agent-1',
    trail: null,
    at: at(0),
    startKnown: true,
    endedAt: null,
    active: true,
    role: 'pilot',
    roleLabel: 'Pilot',
    taskKey: null,
    start: null,
    progress: null,
    result: null,
    template: { start: 'Engineer launched', result: null },
    chips: [],
    next: null,
    ...over,
  }
}

const run = makeLiveRun()
const running = (offset: number): CommandState => ({ state: 'running', atMs: T0 + offset, endMs: null })
const ended = (offset: number, end: number | null): CommandState => ({ state: 'ended', atMs: T0 + offset, endMs: end === null ? null : T0 + end })

describe('entryCommand (AC-08, D-11)', () => {
  it('has no command without `tu`, or without a trail', () => {
    expect(entryCommand(crew())).toBeNull()
    expect(entryCommand({ active: true })).toBeNull()
    expect(entryCommand(crew({ trail: trail(phrase(0), phrase(1_000)) }))).toBeNull()
  })

  it('runs while the entry is active, and stops with no end known when it is not', () => {
    const open = trail(phrase(0, { tu: 'toolu_1' }))
    expect(entryCommand(crew({ trail: open }))).toEqual(running(0))
    expect(entryCommand(crew({ trail: open, active: false }))).toEqual(ended(0, null))
  })

  it('takes the reported end, else a strictly newer phrase closes it', () => {
    expect(entryCommand(crew({ trail: trail(phrase(0, { tu: 'toolu_1', end: at(7_000), ok: true })) }))).toEqual(ended(0, 7_000))
    expect(entryCommand(crew({ trail: trail(phrase(0, { tu: 'toolu_1' }), phrase(3_000)) }))).toEqual(ended(0, 3_000))
  })

})

describe('the newest command of an entry (AC-08, D-11)', () => {
  it('runs while the newest item has a tu and no end, and the run and agent still run', () => {
    expect(entryCommand(crew({ trail: trail(phrase(0), phrase(2_000, { tu: 'toolu_1' })) }))).toEqual(running(2_000))
  })

  it('shows the final time when the end arrives', () => {
    expect(entryCommand(crew({ trail: trail(phrase(0, { tu: 'toolu_1', end: at(7_000), ok: true })) }))).toEqual(ended(0, 7_000))
  })

  it('keeps the exact end of a finished agent or run', () => {
    const closed = trail(phrase(0, { tu: 'toolu_1', end: at(7_000), ok: false }))
    expect(entryCommand(crew({ active: false, trail: closed }))).toEqual(ended(0, 7_000))
  })

  it('closes an open command at the time of the next phrase of the same agent', () => {
    expect(entryCommand(crew({ trail: trail(phrase(0, { tu: 'toolu_1' }), phrase(3_000), phrase(5_000)) }))).toEqual(ended(0, 3_000))
  })

  it('follows the newest command of the agent', () => {
    expect(entryCommand(crew({ trail: trail(phrase(0, { tu: 'toolu_1' }), phrase(3_000, { tu: 'toolu_2' })) }))).toEqual(running(3_000))
  })

  it('reads the items by time, not by their position', () => {
    expect(entryCommand(crew({ trail: trail(phrase(3_000, { tu: 'toolu_2' }), phrase(0, { tu: 'toolu_1' })) }))).toEqual(running(3_000))
  })

  it('never gives a negative final time, and skips an item with an unreadable time', () => {
    expect(entryCommand(crew({ trail: trail(phrase(5_000, { tu: 'toolu_1', end: at(1_000) })) }))).toEqual(ended(5_000, 5_000))
    expect(entryCommand(crew({ trail: trail({ at: 'not a date', text: 'x', tu: 'toolu_1' }) }))).toBeNull()
  })

})

describe('commandElapsed (AC-08)', () => {
  it('counts a running command from the time passed in, exact after a 61 s jump', () => {
    expect(commandElapsed(running(0), T0 + 1_000)).toEqual({ ms: 1_000, noEndReported: false })
    expect(commandElapsed(running(0), T0 + 62_000)).toEqual({ ms: 62_000, noEndReported: false })
  })

  it('never counts below zero on a clock behind the event', () => {
    expect(commandElapsed(running(5_000), T0)).toEqual({ ms: 0, noEndReported: false })
  })

  it('caps a running command at 24 h with no end reported', () => {
    expect(COMMAND_CAP_MS).toBe(86_400_000)
    expect(commandElapsed(running(0), T0 + COMMAND_CAP_MS - 1)).toEqual({ ms: COMMAND_CAP_MS - 1, noEndReported: false })
    expect(commandElapsed(running(0), T0 + COMMAND_CAP_MS)).toEqual({ ms: COMMAND_CAP_MS, noEndReported: true })
    expect(commandElapsed(running(0), T0 + 3 * COMMAND_CAP_MS)).toEqual({ ms: COMMAND_CAP_MS, noEndReported: true })
  })

  it('shows the final time of an ended command, whatever the clock says', () => {
    expect(commandElapsed(ended(0, 7_000), T0 + 3 * COMMAND_CAP_MS)).toEqual({ ms: 7_000, noEndReported: false })
    expect(commandElapsed(ended(0, 2 * COMMAND_CAP_MS), T0)).toEqual({ ms: 2 * COMMAND_CAP_MS, noEndReported: false })
  })

  it('reports no time for a command that stopped running with no end', () => {
    expect(commandElapsed(ended(0, null), T0 + 5_000)).toEqual({ ms: null, noEndReported: true })
  })
})
