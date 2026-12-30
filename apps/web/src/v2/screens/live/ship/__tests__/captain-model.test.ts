// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { makeLiveEvent, makeLiveRun, makeLiveSpec, makeLiveStep } from '@/test/fixtures/live'
import type { LiveEvent, LiveRun, LiveSpec, LiveStep, LiveTaskStatus, LiveTrailItem } from '@/types/live.types'

import { captainElapsed, captainFinal, captainHeadline, type Clarity } from '../../model/clarity'
import { mergeTimeline, type TimelineCrewEntry, type TimelineEntry } from '../../model/timeline'
import { eventsFrom, type ShipEvent, type ShipInput, type ShipPhraseEvent } from '../model/ship-events'
import { buildShipModel } from '../model/ship-model'
import type { ShipRoleId } from '../model/ship-roles'
import { createShipStore } from '../model/ship-store'
import { crewRow } from './helpers/board-script'

// ALY-284.8: the captain in the ship's events and model (AC-06, AC-23, AC-25, BR-10, D-13, D-21, C-11). The model is the real one,
// fed as the host feeds it: the gated captain trail in `sessionTrail`, and `clarity` on.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()
const tAt = (s: number) => T0 + s * 1000

const TASK = makeLiveSpec().tasks[0]!
const task = (key: string, status: LiveTaskStatus, position: number) => ({ ...TASK, key, title: `Task ${key}`, status, position, dependsOn: [] })
const specOf = (...statuses: LiveTaskStatus[]): LiveSpec => makeLiveSpec({ tasks: statuses.map((status, i) => task(`ALY-2.${i + 1}`, status, i)) })

function step(id: string, role: string, start: number, end: number | null, over: Partial<LiveStep> = {}): LiveStep {
  return makeLiveStep({
    key: id,
    id,
    agentKey: `agent-${id}`,
    role,
    taskKey: null,
    startedAt: at(start),
    endedAt: end === null ? null : at(end),
    state: end === null ? 'running' : 'ended',
    outcome: null,
    outcomeCode: null,
    next: null,
    checks: null,
    ...over,
  })
}

const moveRow = (s: number, taskKey: string, from: LiveEvent['from'], to: LiveEvent['to']): LiveEvent =>
  makeLiveEvent({ id: `move-${s}`, runId: 'run-1', kind: 'task', at: at(s), createdAt: at(s), subId: null, role: null, desc: null, taskKey, from, to })

const items = (...phrases: [number, string][]): LiveTrailItem[] => phrases.map(([s, text]) => ({ at: at(s), text }))

interface Script {
  run?: Partial<LiveRun>
  steps?: LiveStep[]
  events?: LiveEvent[]
  specs?: LiveSpec[]
  trail?: readonly LiveTrailItem[] | null
  count?: number
}

/** The real merge builds the entries, as the host does; the trail is what `gateTrail` lets through. */
function script({ run: over = {}, steps = [], events = [], specs = [specOf('in_progress')], trail = [], count }: Script): ShipInput {
  const run = makeLiveRun({ mode: 'launch', startedAt: at(0), ...over })
  const sessionTrail = trail === null ? null : { items: [...trail], count: count ?? trail.length }
  return { run, entries: mergeTimeline({ pages: [{ events, nextBefore: null, steps }], tail: [], run }), specs, clarity: true, sessionTrail }
}

const sessionPhrases = (events: readonly ShipEvent[]) => events.filter((e): e is ShipPhraseEvent => e.kind === 'phrase' && e.agent === null)
const clarityOfModel = (input: ShipInput, upTo?: number): Clarity => buildShipModel(input, upTo).clarity!
/** The cursor with every event up to `s` seconds applied. The PR and the end carry no time of their own (LS-09), so they stay out. */
const cursorAt = (input: ShipInput, s: number) => eventsFrom(input).filter((e) => e.t <= tAt(s) && e.kind !== 'pr' && e.kind !== 'end').length

describe('session phrases carry the command state (AC-23)', () => {
  const trail = [{ at: at(5), text: 'Wait for the checks', tu: 'tu-1', end: at(9), ok: true }, { at: at(7), text: 'Plain phrase' }]

  it('adds tu, end in ms and ok to the existing event, with the id of the existing scheme', () => {
    const [first, second] = sessionPhrases(eventsFrom(script({ trail })))
    expect(first).toEqual({ kind: 'phrase', id: `phrase:session:${at(5)}:Wait for the checks:0`, t: tAt(5), agent: null, stepKey: null, text: 'Wait for the checks', tu: 'tu-1', end: tAt(9), ok: true })
    expect(second).toEqual({ kind: 'phrase', id: `phrase:session:${at(7)}:Plain phrase:0`, t: tAt(7), agent: null, stepKey: null, text: 'Plain phrase' })
  })

  it('keeps the numbering of a phrase the session really repeated', () => {
    const ids = sessionPhrases(eventsFrom(script({ trail: items([5, 'Same'], [5, 'Same']) }))).map((e) => e.id)
    expect(ids).toEqual([`phrase:session:${at(5)}:Same:0`, `phrase:session:${at(5)}:Same:1`])
  })

  it('reads an unreadable end as no end', () => {
    const [phrase] = sessionPhrases(eventsFrom(script({ trail: [{ at: at(5), text: 'A', tu: 'tu-1', end: 'never' }] })))
    expect(phrase).toMatchObject({ tu: 'tu-1' })
    expect(phrase).not.toHaveProperty('end')
  })

  it('keeps a null result: a command closed without a report', () => {
    const [phrase] = sessionPhrases(eventsFrom(script({ trail: [{ at: at(5), text: 'A', tu: 'tu-1', end: at(6), ok: null }] })))
    expect(phrase).toMatchObject({ ok: null })
  })

  it('adds no second kind of event', () => {
    const kinds = new Set(eventsFrom(script({ steps: [step('s1', 'pilot', 1, 3)], trail })).map((e) => e.kind))
    expect([...kinds].sort()).toEqual(['phrase', 'start', 'stop'])
  })

  it('reads only the session trail with clarity on, and only the run trail with it off (D-21)', () => {
    const runTrail = { items: items([5, 'From the run']), verbs: [], count: 1 }
    const input = script({ run: { trail: runTrail }, trail: items([6, 'From the join']) })
    expect(sessionPhrases(eventsFrom(input)).map((e) => e.text)).toEqual(['From the join'])
    expect(sessionPhrases(eventsFrom({ ...input, sessionTrail: null }))).toEqual([])
    expect(sessionPhrases(eventsFrom({ ...input, clarity: false })).map((e) => e.text)).toEqual(['From the run'])
    expect(sessionPhrases(eventsFrom({ ...input, clarity: undefined })).map((e) => e.text)).toEqual(['From the run'])
  })

  it('orders by time, then crew before captain, then index (AC-25)', () => {
    const input = script({ steps: [step('s1', 'pilot', 2, 6)], trail: items([6, 'Second'], [6, 'Third'], [1, 'First']) })
    expect(eventsFrom(input).map((e) => (e.kind === 'phrase' ? e.text : e.kind))).toEqual(['First', 'start', 'stop', 'Second', 'Third'])
  })
})

describe('the clarity input (D-21)', () => {
  const steps = [step('s1', 'pilot', 1, null, { taskKey: 'ALY-2.1' })]

  it('is off when absent or false: no model, and the session phrases stay the run trail', () => {
    expect(buildShipModel({ ...script({ steps }), clarity: undefined }).clarity ?? null).toBeNull()
    expect(buildShipModel({ ...script({ steps }), clarity: false }).clarity ?? null).toBeNull()
  })

  it('gives no model for a session that is no mission', () => {
    expect(buildShipModel(script({ steps, specs: [] })).clarity).toBeNull()
    expect(buildShipModel(script({ steps, specs: [makeLiveSpec({ tasks: [] })] })).clarity).toBeNull()
  })

  it('gives no model for a session that only read a spec, and one from its first crew step, ended included (ALY-284.20, D-09)', () => {
    const lost = { binding: null, specKeys: ['ALY-2'] }
    expect(buildShipModel(script({ run: lost })).clarity).toBeNull()
    const ended = makeLiveRun({ ...lost, state: 'ended', endedAt: at(30) })
    expect(buildShipModel(script({ run: { ...ended }, steps })).clarity).not.toBeNull()
  })

  it('reads the model at the head as the live state', () => {
    const c = clarityOfModel(script({ steps, trail: items([2, 'Dispatch the Pilot']) }))
    expect(c).toMatchObject({ stage: 'build', word: 'building', position: 'ALY-2.1 · 1 of 1', left: 1, live: ['ALY-2.1'], crewOut: 1, texts: true, trailCount: 1 })
    expect(captainHeadline(c, tAt(3))).toBe('Dispatch the Pilot')
  })

  it('drops every phrase with no items, and keeps the count (AC-42)', () => {
    const c = clarityOfModel(script({ steps: [step('s1', 'pilot', 1, null, { taskKey: 'ALY-2.1', trail: { items: items([2, 'Crew phrase']), verbs: [], count: 1 } })], trail: [], count: 9 }))
    expect(c).toMatchObject({ texts: false, lines: [], crewLines: [], trailCount: 9, headline: null, stage: 'build' })
  })

  it('takes a null trail as no count', () => {
    expect(clarityOfModel(script({ steps, trail: null }))).toMatchObject({ texts: false, trailCount: null })
  })
})

describe('an ended session at the cursor (AC-25)', () => {
  const ENDED = script({
    run: { state: 'ended', endedAt: at(80), pr: 7, gates: ['SHIELD_CLEAR', 'WATCHER_APPROVED'] },
    specs: [specOf('done', 'done')],
    steps: [
      step('p1', 'pilot', 10, 20, { taskKey: 'ALY-2.1' }),
      step('p2', 'pilot', 30, 40, { taskKey: 'ALY-2.2' }),
      step('sh', 'shield', 50, 55, { gate: 'SHIELD_CLEAR' }),
      step('wa', 'watcher', 60, 65, { gate: 'WATCHER_APPROVED' }),
    ],
    events: [moveRow(9, 'ALY-2.1', 'todo', 'in_progress'), moveRow(21, 'ALY-2.1', 'in_progress', 'done'), moveRow(29, 'ALY-2.2', 'todo', 'in_progress'), moveRow(41, 'ALY-2.2', 'in_progress', 'done')],
    trail: items([5, 'Read the spec'], [25, 'Check the report'], [45, 'Open the gates'], [70, 'Push the branch']),
    count: 4,
  })

  it.each<[number, string, string, string | null, number, boolean, boolean, string | null]>([
    [6, 'plan', 'planning', 'next ALY-2.1 · 1 of 2', 2, false, false, 'Read the spec'],
    [15, 'build', 'building', 'ALY-2.1 · 1 of 2', 2, false, false, 'Read the spec'],
    [25, 'between', 'between tasks', 'next ALY-2.2 · 2 of 2', 1, false, false, 'Check the report'],
    [45, 'gates', 'final gates', 'all 2 done', 0, false, false, 'Open the gates'],
    [56, 'gates', 'final gates', 'all 2 done', 0, true, false, 'Open the gates'],
    [66, 'finish', 'finishing · before the PR', 'all 2 done', 0, true, true, 'Open the gates'],
    [71, 'finish', 'finishing · before the PR', 'all 2 done', 0, true, true, 'Push the branch'],
  ])('at %i s: stage %s', (s, stage, word, position, left, shield, watcher, headline) => {
    const upTo = cursorAt(ENDED, s)
    const model = buildShipModel(ENDED, upTo)
    expect(model.clarity).toMatchObject({ stage, word, position, left, pr: null, ended: false })
    expect(model.gates).toEqual({ shield, watcher })
    expect(captainHeadline(model.clarity!, tAt(s))).toBe(headline)
  })

  it('shows the PR only at the tail, which holds it (LS-09)', () => {
    const total = eventsFrom(ENDED).length
    expect(eventsFrom(ENDED).slice(-2).map((e) => e.kind)).toEqual(['pr', 'end'])
    expect(clarityOfModel(ENDED, total - 2)).toMatchObject({ stage: 'finish', pr: null })
    expect(clarityOfModel(ENDED, total - 1)).toMatchObject({ stage: 'pr', word: 'PR #7 open · wrapping up', pr: 7, ended: false })
    expect(clarityOfModel(ENDED, total)).toMatchObject({ stage: 'ended', pr: 7, ended: true })
  })

  it('stands on the running steps of the cursor, never the state of the final snapshot', () => {
    expect(clarityOfModel(ENDED, cursorAt(ENDED, 15))).toMatchObject({ crewOut: 1, solo: false, ended: false })
    expect(clarityOfModel(ENDED, cursorAt(ENDED, 25))).toMatchObject({ crewOut: 0, solo: true, ended: false })
    expect(clarityOfModel(ENDED)).toMatchObject({ crewOut: 0, solo: false, ended: true })
  })

  it('counts only what the cursor reached', () => {
    expect(clarityOfModel(ENDED, cursorAt(ENDED, 26)).trailCount).toBe(2)
    expect(clarityOfModel(ENDED).trailCount).toBe(4)
  })

  it('holds the same model for the same cursor, whatever was asked before', () => {
    const upTo = cursorAt(ENDED, 45)
    const once = clarityOfModel(ENDED, upTo)
    clarityOfModel(ENDED)
    expect(clarityOfModel(ENDED, upTo)).toEqual(once)
  })

  it('goes back when a task is reopened after the Watcher, and only from that moment', () => {
    const reopened = script({
      run: { state: 'ended', endedAt: at(60) },
      specs: [specOf('done')],
      steps: [step('wa', 'watcher', 10, 20, { gate: 'WATCHER_APPROVED' })],
      events: [moveRow(5, 'ALY-2.1', 'todo', 'done'), moveRow(30, 'ALY-2.1', 'done', 'in_progress'), moveRow(40, 'ALY-2.1', 'in_progress', 'done')],
    })
    expect(clarityOfModel(reopened, cursorAt(reopened, 21)).stage).toBe('finish')
    expect(clarityOfModel(reopened, cursorAt(reopened, 31))).toMatchObject({ stage: 'between', word: 'between steps' })
    expect(clarityOfModel(reopened, cursorAt(reopened, 41))).toMatchObject({ stage: 'gates', word: 'final gates' })
  })

  describe('a task cancelled later in the session (AC-06)', () => {
    const TO_WORK = moveRow(10, 'ALY-2.2', 'todo', 'in_progress')
    const TO_CANCELLED = moveRow(20, 'ALY-2.2', 'in_progress', 'cancelled')
    const TRAIL = items([5, 'Read the spec'], [12, 'Wait for the Pilot'], [21, 'Drop the task'])
    const WHOLE = script({
      run: { state: 'ended', endedAt: at(30) },
      specs: [specOf('todo', 'cancelled')],
      steps: [step('p1', 'pilot', 11, 15, { taskKey: 'ALY-2.2' })],
      events: [TO_WORK, TO_CANCELLED],
      trail: TRAIL,
    })
    const fields = (c: Clarity) => ({ stage: c.stage, word: c.word, position: c.position, left: c.left, live: c.live, total: c.total, done: c.done, pips: c.pips })

    it.each<[number, string, LiveTaskStatus, LiveEvent[], number | null, Partial<Clarity>]>([
      [5, 'before its first move', 'todo', [], null, { position: 'next ALY-2.1 · 1 of 2', total: 2, live: [] }],
      [12, 'before the cancel', 'in_progress', [TO_WORK], null, { stage: 'build', position: 'ALY-2.2 · 1 of 2', left: 2, total: 2, live: ['ALY-2.2'] }],
      [21, 'after the cancel', 'cancelled', [TO_WORK, TO_CANCELLED], 15, { position: 'next ALY-2.1 · 1 of 1', left: 1, total: 1, live: [] }],
    ])('at %i s, %s: as the head cut there', (s, _, status, events, end, want) => {
      const cut = script({
        specs: [specOf('todo', status)],
        steps: s < 11 ? [] : [step('p1', 'pilot', 11, end, { taskKey: 'ALY-2.2' })],
        events,
        trail: TRAIL.filter((item) => Date.parse(item.at) <= tAt(s)),
      })
      const replay = clarityOfModel(WHOLE, cursorAt(WHOLE, s))
      expect(fields(replay)).toEqual(fields(clarityOfModel(cut)))
      expect(replay).toMatchObject(want)
    })

    it('keeps the final status at the head, and the crates as they were', () => {
      expect(clarityOfModel(WHOLE)).toMatchObject({ total: 1, left: 1 })
      expect(buildShipModel(WHOLE, cursorAt(WHOLE, 12)).tasks).toEqual(new Map([['ALY-2.1', 'todo']]))
      expect(buildShipModel(WHOLE).tasks).toEqual(new Map([['ALY-2.1', 'todo']]))
    })

    it('leaves out a task cancelled with no move at any cursor', () => {
      const silent = script({ run: { state: 'ended', endedAt: at(30) }, specs: [specOf('todo', 'cancelled')], trail: items([5, 'Read the spec']) })
      expect(clarityOfModel(silent, 1)).toMatchObject({ total: 1, position: 'next ALY-2.1 · 1 of 1' })
    })
  })

  it('takes the pass of a Watcher the run gates alone report, at the head', () => {
    const input = script({
      run: { gates: ['WATCHER_APPROVED'] },
      specs: [specOf('in_progress')],
      steps: [step('wa', 'watcher', 10, 20)],
      events: [moveRow(5, 'ALY-2.1', 'todo', 'done'), moveRow(30, 'ALY-2.1', 'done', 'in_progress')],
    })
    expect(clarityOfModel(input)).toMatchObject({ stage: 'between', word: 'between steps' })
    expect(buildShipModel(input).gates.watcher).toBe(true)
  })

  it('reads a crew line as far as the cursor, and leaves housekeeping out', () => {
    const trail = { items: items([2, 'Open the file'], [3, 'Find files'], [20, 'The future']), verbs: [], count: 3 }
    const input = script({
      run: { state: 'ended', endedAt: at(30) },
      steps: [step('p1', 'pilot', 1, 25, { taskKey: 'ALY-2.1', trail })],
      trail: items([10, 'Wait for the Pilot']),
    })
    expect(clarityOfModel(input, cursorAt(input, 10)).crewLines).toEqual([{ role: 'Engineer', line: 'Open the file' }])
  })
})

describe('moments older than the kept trail (AC-23, D-13)', () => {
  const STEPS = [step('p1', 'pilot', 1, 5, { taskKey: 'ALY-2.1' })]
  const OLD = script({ run: { state: 'ended', endedAt: at(30) }, steps: STEPS, specs: [specOf('in_progress')], trail: items([10, 'The oldest kept']), count: 40 })

  it('shows the stage and no line, and no count of the lost actions yet', () => {
    const c = clarityOfModel(OLD, cursorAt(OLD, 6))
    expect(c).toMatchObject({ stage: 'between', texts: true, lines: [], headline: null, held: null, trailCount: 0 })
    expect(captainHeadline(c, tAt(6))).toBeNull()
  })

  it('shows the line and the count from the oldest kept item on', () => {
    const c = clarityOfModel(OLD, cursorAt(OLD, 10))
    expect(captainHeadline(c, tAt(10))).toBe('The oldest kept')
    expect(c.trailCount).toBe(40)
  })

  it.each<[string, number]>([
    ['every phrase served', 120],
    ['the newest 50 the API keeps', 50],
  ])('replays a 120-item trail from 0, %s', (_, kept) => {
    const all = Array.from({ length: 120 }, (__, i): [number, string] => [100 + i, `Phrase ${i}`]).slice(-kept)
    const input = script({ run: { state: 'ended', endedAt: at(300) }, steps: [step('p1', 'pilot', 1, 5, { taskKey: 'ALY-2.1' })], trail: items(...all), count: 120 })
    const events = eventsFrom(input)
    const seen: (string | null)[] = []
    for (let upTo = 0; upTo <= events.length; upTo += 1) {
      const c = clarityOfModel(input, upTo)
      const applied = sessionPhrases(events.slice(0, upTo))
      const now = events[upTo - 1]?.t ?? 0
      expect(c.lines).toHaveLength(applied.length)
      seen.push(captainHeadline(c, now))
    }
    expect(seen.slice(0, 3)).toEqual([null, null, null])
    expect(seen.filter((line, i) => line !== null && line !== seen[i - 1])).toEqual(all.map(([, text]) => text))
    expect(clarityOfModel(input).trailCount).toBe(120)
  })
})

describe('the exact command state at the cursor (AC-25, BR-10)', () => {
  const INPUT = script({
    run: { state: 'ended', endedAt: at(90) },
    steps: [step('p1', 'pilot', 30, 60, { taskKey: 'ALY-2.1' })],
    trail: [{ at: at(10), text: 'Wait for the checks', tu: 'tu-1', end: at(50), ok: true }],
  })

  it('hides an end beyond the cursor, and shows it once the clock reaches it', () => {
    const before = clarityOfModel(INPUT, cursorAt(INPUT, 30))
    expect(captainFinal(before, tAt(30))).toBe(false)
    expect(captainElapsed(before, tAt(30))).toBe(20_000)
    const after = clarityOfModel(INPUT, cursorAt(INPUT, 60))
    expect(captainFinal(after, tAt(60))).toBe(true)
    expect(captainElapsed(after, tAt(60))).toBe(40_000)
  })

  it('gives the store no end or result beyond the cursor', () => {
    const store = createShipStore()
    store.setData(INPUT)
    store.setReplay({ upTo: cursorAt(INPUT, 30), now: tAt(30) })
    expect(sessionPhrases(store.getSnapshot().events)).toEqual([expect.not.objectContaining({ end: expect.anything() })])
    expect(sessionPhrases(store.getSnapshot().events)[0]).not.toHaveProperty('ok')
    store.setReplay({ upTo: cursorAt(INPUT, 60), now: tAt(60) })
    expect(sessionPhrases(store.getSnapshot().events)[0]).toMatchObject({ tu: 'tu-1', end: tAt(50), ok: true })
  })

  it('takes "Run a command" over from the data time, after its 20 s (AC-04)', () => {
    const input = script({ run: { state: 'ended', endedAt: at(90) }, steps: [step('p1', 'pilot', 60, 70)], trail: items([10, 'Read the plan'], [15, 'Run a command']) })
    const c = clarityOfModel(input, cursorAt(input, 15))
    expect(captainHeadline(c, tAt(15))).toBe('Read the plan')
    expect(captainHeadline(c, tAt(29))).toBe('Read the plan')
    expect(captainHeadline(c, tAt(30))).toBe('Run a command')
  })
})

// ── AC-06: the replay of an ended session against the snapshot cut at the same frame ─────────────────

interface GoldenCall {
  readonly role: ShipRoleId
  readonly key: string | null
  readonly seg: number
  readonly acts: readonly (readonly [number, string, number])[]
  readonly chips: readonly (readonly [string, string])[]
  readonly agent: string
}

type GoldenEvent = readonly [seconds: number, kind: 'm' | 'a' | 's' | 'e' | 't' | 'k' | 'p' | 'st', a: number, b: number]
type GoldenMain = readonly [at: number, text: string, housekeeping: number, tu: string | null, end: number | null]

interface GoldenCheckpoint {
  readonly n: number
  readonly clock: number
  readonly stage: string
  readonly word: string
  readonly position: string | null
  readonly left: number | null
  readonly live: readonly string[]
  readonly headline: string | null
}

interface GoldenSession {
  readonly id: string
  readonly mode: string
  readonly role: 'bridge' | 'session'
  readonly pr: number | null
  readonly spec: { readonly key: string; readonly title: string; readonly tasks: readonly (readonly [string, string])[] }
  readonly calls: readonly GoldenCall[]
  readonly moves: readonly (readonly [number, string, LiveTaskStatus])[]
  readonly main: readonly GoldenMain[]
  readonly ev: readonly GoldenEvent[]
  readonly checkpoints: readonly GoldenCheckpoint[]
}

const GOLDEN_PATH = join(import.meta.dirname, '../../model/__tests__/goldens/ship-clarity-golden.json')
const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as { sessions: readonly GoldenSession[] }
const sessionOf = (id: string) => golden.sessions.find((X) => X.id === id)!

const DAY = Date.UTC(2026, 9, 20)
/** The board's clock is in whole seconds; the rank in a second keeps the order of the list. */
const instant = (seconds: number, rank = 0) => DAY + seconds * 1000 + rank
const iso = (seconds: number, rank = 0) => new Date(instant(seconds, rank)).toISOString()
const gateOf = ({ chips }: GoldenCall) => chips.find(([chip]) => chip.startsWith('★'))?.[0].slice(2) as 'SHIELD_CLEAR' | 'WATCHER_APPROVED' | undefined

/**
 * The first `n` events of a board session as the API would have served them. `cut` is the snapshot of that moment: no closing
 * event, and an `end` only once the clock has reached it; the whole list is the ended session a replay reads. A `k` is a clock
 * tick with no server row, so it adds nothing here.
 */
function goldenInput(X: GoldenSession, n: number, cut: boolean): ShipInput {
  const closing = (e: GoldenEvent) => cut && (e[1] === 'p' || e[1] === 'st')
  let rank = 0
  const list = X.ev.slice(0, n).map((e, j) => {
    rank = j > 0 && X.ev[j - 1]![0] === e[0] ? rank + 1 : 0
    return { e, rank }
  })
  const applied = list.filter(({ e }) => e[1] !== 'k' && !closing(e))
  const last = applied[applied.length - 1]
  const lastAt = last === undefined ? -Infinity : instant(last.e[0], last.rank)
  const crew = new Map<number, TimelineCrewEntry>()
  const marks: TimelineEntry[] = []
  const status = new Map<string, LiveTaskStatus>()
  const trail: LiveTrailItem[] = []
  let pr: number | null = null
  let endedAt: string | null = null

  for (const { e, rank: place } of applied) {
    const [seconds, kind, a] = e
    const stamp = iso(seconds, place)
    if (kind === 's') {
      const call = X.calls[a]!
      const gate = gateOf(call)
      crew.set(a, crewRow({ id: `${X.id}:${a}`, agent: call.agent, role: call.role, at: stamp, segment: call.seg, taskKey: call.key, report: gate === undefined ? {} : { gate } }))
    } else if (kind === 'a') {
      const entry = crew.get(a)!
      const items = [...entry.trail!.items, { at: stamp, text: X.calls[a]!.acts[entry.trail!.items.length]![1] }]
      entry.trail = { items, verbs: [], count: items.length }
    } else if (kind === 'e') Object.assign(crew.get(a)!, { endedAt: stamp, active: false })
    else if (kind === 't') {
      const [, taskKey, to] = X.moves[a]!
      marks.push({ kind: 'task', id: `${X.id}:move:${a}`, at: stamp, taskKey, from: status.get(taskKey) ?? 'todo', to, text: '' })
      status.set(taskKey, to)
    } else if (kind === 'm') {
      const [, text, , tu, end] = X.main[a]!
      const known = end !== null && (!cut || instant(end) <= lastAt)
      trail.push({ at: stamp, text, ...(tu === null ? {} : { tu }), ...(known ? { end: iso(end) } : {}) })
    } else if (kind === 'p') pr = X.pr
    else if (kind === 'st') endedAt = stamp
  }

  const run = makeLiveRun({
    id: X.id,
    role: X.role,
    mode: X.mode,
    state: endedAt === null ? 'working' : 'ended',
    startedAt: iso(X.ev[0]![0]),
    endedAt,
    pr,
    binding: { epic: null, spec: { key: X.spec.key, title: X.spec.title }, taskKey: null, source: 'task_start' },
  })
  const specs = [makeLiveSpec({ key: X.spec.key, tasks: X.spec.tasks.map(([key], i) => task(key, status.get(key) ?? 'todo', i)) })]
  return { run, entries: [...crew.values(), ...marks], specs, clarity: true, sessionTrail: { items: trail, count: trail.length } }
}

const fieldsOf = (c: Clarity, now: number) => ({ stage: c.stage, word: c.word, position: c.position, left: c.left, live: c.live, headline: captainHeadline(c, now) })

describe('the replay equals the snapshot cut at the same frame (AC-06, C-11)', () => {
  it.each(golden.sessions.map((X) => [X.id, X] as const))('%s: frame by frame, closing events excluded', (_, X) => {
    const whole = goldenInput(X, X.ev.length, false)
    let compared = 0
    X.ev.forEach((e, j) => {
      if (e[1] === 'k') return
      const cut = goldenInput(X, j + 1, true)
      const live = buildShipModel(cut)
      const replay = buildShipModel(whole, eventsFrom(cut).length)
      expect(replay.clock).toBe(live.clock)
      expect([j, fieldsOf(replay.clarity!, live.clock)]).toEqual([j, fieldsOf(live.clarity!, live.clock)])
      compared += 1
    })
    expect(compared).toBe(X.ev.filter((e) => e[1] !== 'k').length)
  })

  it('reads as the golden frames do, up to the PR', () => {
    const X = sessionOf('5a9b')
    const whole = goldenInput(X, X.ev.length, false)
    const pr = X.ev.findIndex((e) => e[1] === 'p')
    const frames = X.checkpoints.filter((cp) => cp.n <= pr && X.ev[cp.n - 1]?.[1] !== 'k')
    expect(frames.length).toBeGreaterThan(100)
    for (const cp of frames) {
      const c = buildShipModel(whole, eventsFrom(goldenInput(X, cp.n, true)).length).clarity!
      expect([cp.n, fieldsOf(c, instant(cp.clock))]).toEqual([cp.n, { stage: cp.stage, word: cp.word, position: cp.position, left: cp.left, live: cp.live, headline: cp.headline }])
    }
  })

  it('notices a replay that leaks the final snapshot', () => {
    const X = sessionOf('5a9b')
    const whole = goldenInput(X, X.ev.length, false)
    const atFive = goldenInput(X, 60, true)
    const live = buildShipModel(atFive)
    const leaked = buildShipModel(whole)
    expect(fieldsOf(leaked.clarity!, live.clock)).not.toEqual(fieldsOf(live.clarity!, live.clock))
  })
})
