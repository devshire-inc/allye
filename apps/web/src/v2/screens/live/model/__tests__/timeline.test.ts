// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { LiveEvent, LiveEventsPage, LiveRun, LiveStep, LiveSubagent, LiveTrail } from '@/types/live.types'
import { LIVE_HOSTILE_TEXTS, LIVE_RUN_UUID, makeLiveEvent, makeLiveRun, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import {
  commandDuration,
  crewOut,
  mergeTimeline,
  runTrailEntry,
  stepChips,
  taskStatusWord,
  timelineView,
  type MergeTimelineInput,
  type TimelineCrewEntry,
  type TimelineEntry,
} from '../timeline'

// ALY-259.3: the pure timeline model (AC-05, AC-06, AC-08, AC-10, AC-23, BR-03, BR-05, BR-09, D-50, D-54).

const T0_MS = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0_MS + s * 1000).toISOString()
const page = (events: LiveEvent[], nextBefore: string | null = null): LiveEventsPage => ({ events, nextBefore })
const start = (id: string, s: number, over: Partial<LiveEvent> = {}) => makeLiveEvent({ id, at: at(s), createdAt: at(s), ...over })
const stop = (id: string, s: number, over: Partial<LiveEvent> = {}) =>
  makeLiveEvent({ id, at: at(s), createdAt: at(s), kind: 'sub_stop', desc: null, outcome: 'pass', outcomeCode: 'pass', ...over })
const taskMove = (id: string, s: number, over: Partial<LiveEvent> = {}): LiveEvent => ({
  id, at: at(s), createdAt: at(s), runId: LIVE_RUN_UUID, kind: 'task', taskKey: 'ALY-2.1', from: 'in_progress', to: 'in_review', ...over,
})
const mark = (id: string, s: number, kind: string, over: Partial<LiveEvent> = {}): LiveEvent => ({
  id, at: at(s), createdAt: at(s), runId: LIVE_RUN_UUID, kind, ...over,
})
const run = (over: Partial<LiveRun> = {}) => makeLiveRun({ id: LIVE_RUN_UUID, ...over })
const sub = (over: Partial<LiveSubagent> = {}) => makeLiveSubagent({ startedAt: at(0), ...over })
/** A one-phrase trail (a pushed phrase on a snapshot subagent, ALY-264 D-02). */
const tr = (text: string, s = 1): LiveTrail => ({ items: [{ at: at(s), text }], verbs: [], count: 1 })
const ids = (entries: readonly TimelineEntry[]) => entries.map((e) => e.id)
const crew = (entries: readonly TimelineEntry[], id = 'sub-1') => {
  const entry = entries.find((e) => e.kind === 'crew' && e.id === id)
  if (!entry || entry.kind !== 'crew') throw new Error(`no crew step ${id}`)
  return entry
}

/** True when the text holds a control, bidi, zero-width, line-separator or soft-hyphen code point. */
const hasHidden = (text: string | null | undefined) =>
  [...(text ?? '')].some((ch) => {
    const cp = ch.codePointAt(0) ?? 0
    return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0xad || cp === 0x61c || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)
  })

describe('mergeTimeline (AC-23, D-54)', () => {
  it('joins sub_start and sub_stop by subId into one crew step with START, RESULT, task key and times', () => {
    const entries = mergeTimeline({
      pages: [page([stop('e2', 60, { summary: 'Parser done, 12 tests green' }), start('e1', 0)])],
      tail: [],
      run: run(),
    })
    expect(entries).toHaveLength(1)
    expect(crew(entries)).toMatchObject({
      kind: 'crew', id: 'sub-1', at: at(0), endedAt: at(60), active: false, role: 'pilot', roleLabel: 'Engineer', taskKey: 'ALY-2.1',
      start: 'Implement the events page parser', progress: null, result: 'Parser done, 12 tests green',
      template: { start: 'Engineer launched', result: 'Engineer returned · pass' },
    })
  })

  it('de-duplicates the same event id in a page and in the SSE tail (duplicates case)', () => {
    const entries = mergeTimeline({
      pages: [page([taskMove('e3', 30), start('e1', 0)])],
      tail: [start('e1', 0), taskMove('e3', 30), stop('e2', 60)],
      run: run(),
    })
    expect(ids(entries)).toEqual(['e3', 'sub-1'])
    expect(crew(entries).active).toBe(false)
  })

  it('ended wins: an out-of-order older running live.subagent.updated after sub_stop keeps the step ended', () => {
    // The snapshot still says running (an older delta landed after the stop event).
    const stale = sub({ state: 'running', trail: tr('Running tests'), tool: 'Bash' })
    const entries = mergeTimeline({ pages: [page([start('e1', 0)])], tail: [stop('e2', 60)], run: run({ subagents: [stale] }) })
    expect(crew(entries)).toMatchObject({ active: false, progress: null, endedAt: at(60), template: { result: 'Engineer returned · pass' } })
    expect(crew(entries).chips.length + Number(crew(entries).next !== null)).toBeGreaterThan(0)
  })

  it('a late live.tool after the step ended never resurrects PROGRESS', () => {
    const ended = sub({ state: 'ended', endedAt: at(60), outcome: 'pass', outcomeCode: 'pass', trail: tr('late phrase'), tool: 'Edit' })
    const entries = mergeTimeline({ pages: [page([start('e1', 0)])], tail: [], run: run({ subagents: [ended] }) })
    expect(crew(entries)).toMatchObject({ active: false, progress: null, endedAt: at(60) })
  })

  it('an active step carries PROGRESS from the snapshot (the newest trail phrase and the tool), no chips and no result', () => {
    const running = sub({ trail: tr('Running API unit suite'), tool: 'Bash', summary: 'not yet' })
    const entries = mergeTimeline({ pages: [page([start('e1', 0)])], tail: [], run: run({ subagents: [running] }) })
    expect(crew(entries)).toMatchObject({
      active: true, endedAt: null, progress: { text: 'Running API unit suite', tool: 'Bash' }, result: null, chips: [], next: null,
      template: { start: 'Engineer launched', result: null },
    })
    const replaced = mergeTimeline({ pages: [page([start('e1', 0)])], tail: [], run: run({ subagents: [{ ...running, trail: { items: [...tr('Running API unit suite').items, { at: at(2), text: 'Applying patch' }], verbs: [], count: 2 }, tool: 'Edit' }] }) })
    expect(crew(replaced).progress).toEqual({ text: 'Applying patch', tool: 'Edit' })
  })

  it('a refetch with several pages is idempotent: overlapping pages and tail give the same rows, no duplicates', () => {
    const events = [taskMove('e6', 50), stop('e5', 40, { subId: 'sub-2', role: 'copilot' }), start('e4', 30, { subId: 'sub-2', role: 'copilot' }), taskMove('e3', 20), stop('e2', 10, { subId: 'sub-0' }), start('e1', 0, { subId: 'sub-0' })]
    const first = mergeTimeline({ pages: [page(events.slice(0, 3), 'c1'), page(events.slice(3))], tail: [events[0]], run: run() })
    // After a refetch new rows shifted the pages: the second page repeats the tail of the first.
    const refetched = mergeTimeline({ pages: [page(events.slice(0, 4), 'c1'), page(events.slice(2))], tail: events.slice(0, 2), run: run() })
    expect(refetched).toEqual(first)
    expect(mergeTimeline({ pages: [page(events.slice(0, 4), 'c1'), page(events.slice(2))], tail: events.slice(0, 2), run: run() })).toEqual(refetched)
    expect(new Set(ids(first)).size).toBe(first.length)
    expect(ids(first)).toEqual(['e6', 'sub-2', 'e3', 'sub-0'])
  })

  it('orders newest first by createdAt (else at), then id', () => {
    const entries = mergeTimeline({
      pages: [page([mark('b', 10, 'state', { state: 'error' }), mark('a', 10, 'state', { state: 'waiting_input' }), mark('c', 5, 'state', { state: 'error', createdAt: null, at: at(20) })])],
      tail: [],
      run: run(),
    })
    expect(ids(entries)).toEqual(['c', 'b', 'a'])
  })

  it('skips unknown kinds, client tool rows and malformed task rows', () => {
    const entries = mergeTimeline({
      pages: [page([
        mark('future', 9, 'future_kind'),
        mark('tool', 8, 'tool'),
        taskMove('bad-key', 7, { taskKey: '<b>x</b>' }),
        taskMove('no-key', 6, { taskKey: null }),
        taskMove('bad-status', 5, { to: 'flying' as never }),
        taskMove('ok', 4),
      ])],
      tail: [],
      run: run(),
    })
    expect(ids(entries)).toEqual(['ok'])
  })

  it('ignores events of another run (no row of a previous session)', () => {
    const entries = mergeTimeline({ pages: [page([taskMove('mine', 2), taskMove('other', 1, { runId: 'another-run' })])], tail: [], run: run() })
    expect(ids(entries)).toEqual(['mine'])
  })

  it('task-move rows come from history and remain after a refetch (AC-10, BR-09)', () => {
    const before = mergeTimeline({ pages: [page([start('e1', 0)])], tail: [taskMove('t1', 30)], run: run() })
    const after = mergeTimeline({ pages: [page([taskMove('t1', 30), start('e1', 0)])], tail: [], run: run() })
    expect(after).toEqual(before)
    expect(after[0]).toEqual({
      kind: 'task', id: 't1', at: at(30), taskKey: 'ALY-2.1', from: 'in_progress', to: 'in_review', text: 'ALY-2.1 in progress → in review',
    })
  })

  it('labels the bind and state rows of a bridge session "Bridge" and of a plain session "Session" (LtDesk role label)', () => {
    const events = page([mark('gate', 3, 'gate', { gate: 'SHIELD_CLEAR' }), mark('state', 2, 'state', { state: 'waiting_input' }), mark('bind', 1, 'bind', { taskKey: 'ALY-2.1' })])
    const label = (role: LiveRun['role']) =>
      mergeTimeline({ pages: [events], tail: [], run: run({ role }) }).map((e) => (e.kind === 'crew' || e.kind === 'task' ? null : [e.id, e.roleLabel]))
    expect(label('bridge')).toEqual([['gate', 'Session'], ['state', 'Commander'], ['bind', 'Commander']])
    expect(label('session')).toEqual([['gate', 'Session'], ['state', 'Session'], ['bind', 'Session']])
    // The template text stays the fixed one.
    expect(mergeTimeline({ pages: [events], tail: [], run: run({ role: 'bridge' }) }).find((e) => e.id === 'bind')).toMatchObject({ text: 'Session bound to ALY-2.1' })
  })

  it('parallel crews form one combined timeline ordered by start', () => {
    const entries = mergeTimeline({
      pages: [page([
        stop('p2-stop', 50, { subId: 'p2', taskKey: 'ALY-3.2' }),
        stop('p1-stop', 40, { subId: 'p1' }),
        start('p2-start', 20, { subId: 'p2', taskKey: 'ALY-3.2' }),
        start('p1-start', 10, { subId: 'p1' }),
      ])],
      tail: [],
      run: run(),
    })
    expect(ids(entries)).toEqual(['p2', 'p1'])
    expect(entries.map((e) => e.taskKey)).toEqual(['ALY-3.2', 'ALY-2.1'])
  })

  it('a running subagent without any event yet shows as the active step; ended ones without events do not', () => {
    const entries = mergeTimeline({
      pages: [],
      tail: [],
      run: run({ subagents: [sub({ id: 'live-one', role: 'medic' }), sub({ id: 'old', state: 'ended', endedAt: at(5) })] }),
    })
    expect(ids(entries)).toEqual(['live-one'])
    expect(crew(entries, 'live-one')).toMatchObject({ active: true, roleLabel: 'Inspector', template: { start: 'Inspector launched' } })
  })

  it('a step of an ended run is no longer active', () => {
    const entries = mergeTimeline({ pages: [page([start('e1', 0)])], tail: [], run: run({ endedAt: at(90), endReason: 'clear', subagents: [sub()] }) })
    expect(crew(entries)).toMatchObject({ active: false, progress: null })
  })

  it('the first sub_stop wins for one step (D-11)', () => {
    const entries = mergeTimeline({
      pages: [page([stop('late-stop', 90, { outcome: 'blocked', outcomeCode: 'blocked' }), stop('first-stop', 60), start('e1', 0)])],
      tail: [],
      run: run(),
    })
    expect(crew(entries)).toMatchObject({ endedAt: at(60), template: { result: 'Engineer returned · pass' } })
  })
})

describe('fixed templates (BR-05, AC-08)', () => {
  it('a step without texts uses "<Role> launched" and "<Role> returned · pass|blocked", and keeps its chips', () => {
    const pass = mergeTimeline({ pages: [page([stop('e2', 60, { summary: null, next: 'reviewers' }), start('e1', 0, { desc: null })])], tail: [], run: run() })
    expect(crew(pass)).toMatchObject({ start: null, result: null, template: { start: 'Engineer launched', result: 'Engineer returned · pass' } })
    // ALY-264 AC-24: only `pilot_correction` has a next chip.
    expect(crew(pass).next).toBeNull()
    const blocked = mergeTimeline({
      pages: [page([stop('e2', 60, { role: 'medic', summary: null, outcome: 'blocked', outcomeCode: 'blocked', findings: { critical: 0, high: 0, medium: 1, low: 0, info: 0 } }), start('e1', 0, { role: 'medic', desc: null })])],
      tail: [],
      run: run(),
    })
    expect(crew(blocked)).toMatchObject({ template: { start: 'Inspector launched', result: 'Inspector returned · blocked' }, chips: [{ label: '! 1 MEDIUM', tone: 'warn' }] })
  })

  it('an unknown outcome reads "<Role> returned" and a lost step "<Role> lost"', () => {
    const neutral = mergeTimeline({ pages: [page([stop('e2', 60, { outcome: '<i>x</i>', outcomeCode: null }), start('e1', 0)])], tail: [], run: run() })
    expect(crew(neutral).template.result).toBe('Engineer returned')
    const lost = mergeTimeline({ pages: [page([start('e1', 0)])], tail: [], run: run({ subagents: [sub({ state: 'lost' })] }) })
    expect(crew(lost)).toMatchObject({ active: false, template: { result: 'Engineer lost' } })
  })

  it('texts come from the subagent when the event has none, and blank or invisible-only texts fall back to the template', () => {
    const fromSub = mergeTimeline({
      pages: [page([start('e1', 0, { desc: null })])],
      tail: [],
      run: run({ subagents: [sub({ state: 'ended', endedAt: at(30), desc: 'From the snapshot', summary: 'Done from the snapshot', outcome: 'pass' })] }),
    })
    expect(crew(fromSub)).toMatchObject({ start: 'From the snapshot', result: 'Done from the snapshot' })
    const blank = mergeTimeline({ pages: [page([stop('e2', 60, { summary: ' \u200b\u202e ' }), start('e1', 0, { desc: '\u0000\u2066' })])], tail: [], run: run() })
    expect(crew(blank)).toMatchObject({ start: null, result: null })
  })

  it('hostile texts stay plain one-line strings without control or bidi characters', () => {
    const entries = mergeTimeline({ pages: [page([stop('e2', 60, { summary: LIVE_HOSTILE_TEXTS.control }), start('e1', 0, { desc: LIVE_HOSTILE_TEXTS.bidi })])], tail: [], run: run() })
    const step = crew(entries)
    expect(hasHidden(step.start)).toBe(false)
    expect(hasHidden(step.result)).toBe(false)
    expect(step.result).toContain('line one')
    expect(step.start).toContain('ALY-2.1')
  })

  it('omits a null task key, and treats a malformed one as null', () => {
    for (const taskKey of [null, undefined, 'aly-2.1', 'ALY-2', 'ALY-2.1 ', '<b>ALY-2.1</b>', 'ALYALYALYAL-2.1']) {
      const entries = mergeTimeline({ pages: [page([start('e1', 0, { taskKey })])], tail: [], run: run({ subagents: [sub({ taskKey: null })] }) })
      expect(crew(entries).taskKey).toBeNull()
    }
  })

  it('a resolved sub_stop task key overrides the start key (D-11)', () => {
    const entries = mergeTimeline({ pages: [page([stop('e2', 60, { taskKey: 'ALY-2.7' }), start('e1', 0, { taskKey: 'ALY-2.1' })])], tail: [], run: run() })
    expect(crew(entries).taskKey).toBe('ALY-2.7')
  })

  it('bind rows read "Session bound to KEY", or "Session bound" without a valid key', () => {
    const entries = mergeTimeline({
      pages: [page([
        mark('b3', 3, 'bind', { taskKey: '<script>' }),
        mark('b2', 2, 'bind', { taskKey: 'ALY-253' }),
        mark('b1', 1, 'bind', { taskKey: 'ALY-253.3' }),
      ])],
      tail: [],
      run: run(),
    })
    expect(entries.map((e) => [e.kind, e.taskKey, 'text' in e ? e.text : null])).toEqual([
      ['bind', null, 'Session bound'],
      ['bind', null, 'Session bound to ALY-253'],
      ['bind', 'ALY-253.3', 'Session bound to ALY-253.3'],
    ])
  })

  it('state and gate rows use the fixed vocabulary only, never a raw server string', () => {
    const entries = mergeTimeline({
      pages: [page([
        mark('g3', 6, 'gate', { gate: '<img src=x>' }),
        mark('g2', 5, 'gate', { gate: 'WATCHER_APPROVED,SHIELD_CLEAR' }),
        mark('g1', 4, 'gate', { gate: 'SHIELD_CLEAR' }),
        mark('s3', 3, 'state', { state: '<b>pwned</b>' }),
        mark('s2', 2, 'state', { state: 'error' }),
        mark('s1', 1, 'state', { state: 'waiting_input' }),
      ])],
      tail: [],
      run: run(),
    })
    expect(entries.map((e) => ('text' in e ? e.text : null))).toEqual([
      'gate update', 'gate inspector approved, shield clear', 'gate shield clear', 'state update', 'state error', 'state waiting for you',
    ])
    expect(entries.map((e) => ('chip' in e ? e.chip : undefined))).toEqual([
      null,
      { label: '★ inspector approved', tone: 'ok' },
      { label: '★ shield clear', tone: 'ok' },
      null,
      { label: '✕ error', tone: 'error' },
      { label: '? needs you', tone: 'warn' },
    ])
    expect(JSON.stringify(entries)).not.toContain('pwned')
    expect(JSON.stringify(entries)).not.toContain('<img')
  })

  it('an unknown role falls back to its type label, else "crew", and is never exposed as a role', () => {
    const typed = mergeTimeline({ pages: [page([start('e1', 0, { role: 'hacker', subType: 'general-purpose' })])], tail: [], run: run() })
    expect(crew(typed)).toMatchObject({ role: null, roleLabel: 'general-purpose', template: { start: 'general-purpose launched' } })
    const bare = mergeTimeline({ pages: [page([start('e1', 0, { role: null, subType: '<b>' })])], tail: [], run: run() })
    expect(crew(bare)).toMatchObject({ role: null, roleLabel: 'crew', template: { start: 'crew launched' } })
  })
})

describe('stepChips (plan decision d)', () => {
  const findings = (over: Partial<Record<'critical' | 'high' | 'medium' | 'low' | 'info', number>> = {}) => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0, ...over })

  it('orders the status chips gate, findings, checks, round, with the blue next chip only for a correction (ALY-264 AC-24)', () => {
    expect(stepChips({ gate: 'SHIELD_CLEAR', findings: findings({ low: 2 }), checks: { ok: 5, run: 5 }, attempt: 1, next: 'mothership', outcome: 'pass' }, 'shield')).toEqual({
      chips: [
        { label: '★ SHIELD CLEAR', tone: 'ok' },
        { label: '✓ 2 LOW', tone: 'ok' },
        { label: '✓ 5/5 checks', tone: 'ok' },
        { label: '✓ round 2', tone: 'ok' },
      ],
      next: null,
    })
    expect(stepChips({ findings: findings({ medium: 1 }), next: 'pilot_correction', outcome: 'blocked' }, 'medic')).toEqual({
      chips: [{ label: '! 1 MEDIUM', tone: 'warn' }],
      next: { label: '→ correction round', tone: 'next' },
    })
  })

  it('shows a step gate only for its own role and only from the enum', () => {
    expect(stepChips({ gate: 'WATCHER_APPROVED' }, 'watcher').chips).toEqual([{ label: '★ INSPECTOR APPROVED', tone: 'ok' }])
    expect(stepChips({ gate: 'SHIELD_CLEAR' }, 'pilot').chips).toEqual([])
    expect(stepChips({ gate: 'WATCHER_APPROVED' }, 'shield').chips).toEqual([])
    for (const gate of ['shield_clear', '<b>SHIELD_CLEAR</b>', 'MISSION_COMPLETE', 7]) {
      expect(stepChips({ gate: gate as never }, 'shield').chips).toEqual([])
    }
  })

  it('findings: highest non-zero severity, low/info only is ok, all zero is clear, malformed is dropped', () => {
    const chip = (f: unknown) => stepChips({ findings: f as never }, 'medic').chips
    expect(chip(findings({ critical: 1, medium: 3 }))).toEqual([{ label: '! 1 CRITICAL', tone: 'error' }])
    expect(chip(findings({ high: 2, low: 1 }))).toEqual([{ label: '! 2 HIGH', tone: 'error' }])
    expect(chip(findings({ medium: 1, low: 4 }))).toEqual([{ label: '! 1 MEDIUM', tone: 'warn' }])
    expect(chip(findings({ low: 2, info: 3 }))).toEqual([{ label: '✓ 2 LOW', tone: 'ok' }])
    expect(chip(findings({ info: 3 }))).toEqual([{ label: '✓ 3 INFO', tone: 'ok' }])
    expect(chip(findings())).toEqual([{ label: '✓ clear', tone: 'ok' }])
    expect(chip({ critical: 0, high: 0, medium: -1, low: 0, info: 0 })).toEqual([])
    expect(chip({ critical: 0 })).toEqual([])
  })

  it('checks: ok/run checks, warn under the run count, ACs for the Watcher', () => {
    expect(stepChips({ checks: { ok: 4, run: 5 } }, 'copilot').chips).toEqual([{ label: '! 4/5 checks', tone: 'warn' }])
    expect(stepChips({ checks: { ok: 31, run: 31 } }, 'watcher').chips).toEqual([{ label: '✓ 31/31 ACs', tone: 'ok' }])
    expect(stepChips({ checks: { ok: 6, run: 5 } }, 'copilot').chips).toEqual([])
    expect(stepChips({ checks: { ok: 1.5, run: 5 } as never }, 'copilot').chips).toEqual([])
  })

  it('attempt 0 adds no chip; 1 and 2 read round 2 and round 3', () => {
    expect(stepChips({ attempt: 0 }, 'pilot').chips).toEqual([])
    expect(stepChips({ attempt: 2 }, 'pilot').chips).toEqual([{ label: '✓ round 3', tone: 'ok' }])
    expect(stepChips({ attempt: 7 }, 'pilot').chips).toEqual([])
  })

  it('the outcome chip shows only when no status chip exists, from the D-20 table (ALY-264)', () => {
    expect(stepChips({ outcomeCode: 'pass' }, 'pilot').chips).toEqual([{ label: '✓ passed', tone: 'ok' }])
    expect(stepChips({ outcome: 'blocked' }, 'medic').chips).toEqual([{ label: '! blocked', tone: 'warn' }])
    expect(stepChips({ outcomeCode: 'fail' }, 'pilot').chips).toEqual([{ label: '✕ failed', tone: 'error' }])
    expect(stepChips({ outcomeCode: 'ready' }, 'dispatcher').chips).toEqual([{ label: '✓ ready', tone: 'ok' }])
    expect(stepChips({ outcomeCode: 'advisory' }, 'medic').chips).toEqual([{ label: '✓ advisory', tone: 'ok' }])
    // An unknown code is the neutral "↩ returned", never the raw string; no code, no chip.
    expect(stepChips({ outcome: '<script>' }, 'pilot').chips).toEqual([{ label: '↩ returned', tone: 'next' }])
    expect(stepChips({}, 'pilot').chips).toEqual([])
    expect(stepChips({ outcomeCode: 'pass', attempt: 1 }, 'pilot').chips).toEqual([{ label: '✓ round 2', tone: 'ok' }])
  })

  it('ALY-264 AC-24: one blue "→ correction round" chip for pilot_correction, no chip for any other next value', () => {
    const next = (value: unknown, role: string | null) => stepChips({ next: value as never }, role).next
    expect(next('pilot_correction', 'medic')).toEqual({ label: '→ correction round', tone: 'next' })
    expect(next('pilot_correction', null)).toEqual({ label: '→ correction round', tone: 'next' })
    expect(next('reviewers', 'pilot')).toBeNull()
    expect(next('reviewers', 'copilot')).toBeNull()
    expect(next('reviewers', 'navigator')).toBeNull()
    expect(next('watcher', 'shield')).toBeNull()
    expect(next('done', 'watcher')).toBeNull()
    expect(next('mothership', null)).toBeNull()
    expect(next('pr', 'pilot')).toBeNull()
    expect(next(null, 'pilot')).toBeNull()
  })
})

describe('timelineView (AC-06, D-50; ALY-264 AC-02 story order only)', () => {
  const entriesOf = (n: number, taskKeyOf: (i: number) => string | null = () => 'ALY-2.1') =>
    mergeTimeline({
      pages: [page(Array.from({ length: n }, (_, i) => taskMove(`t${String(i).padStart(2, '0')}`, i, { taskKey: taskKeyOf(i) ?? undefined })).reverse())],
      tail: [],
      run: run(),
    })

  it('returns story order (oldest at the top) from the newest-first entries, without touching them (AC-02)', () => {
    const entries = entriesOf(3)
    const frozen = JSON.stringify(entries)
    expect(ids(entries)).toEqual(['t02', 't01', 't00'])
    expect(ids(timelineView(entries).rows)).toEqual(['t00', 't01', 't02'])
    expect(JSON.stringify(entries)).toBe(frozen)
  })

  it('keeps every row, session rows included, and lists the task keys of the steps and moves (AC-06; ALY-264 AC-32)', () => {
    const entries = mergeTimeline({
      pages: [page([
        mark('gate', 9, 'gate', { gate: 'SHIELD_CLEAR' }),
        taskMove('move-b', 8, { taskKey: 'ALY-3.10' }),
        start('pb', 7, { subId: 'pb', taskKey: 'ALY-3.10' }),
        mark('bind', 6, 'bind', { taskKey: 'ALY-3.2' }),
        start('pa', 5, { subId: 'pa', taskKey: 'ALY-3.2' }),
        mark('state', 4, 'state', { state: 'error' }),
        start('pn', 3, { subId: 'pn', taskKey: null }),
        taskMove('move-a', 2, { taskKey: 'ALY-3.9' }),
      ])],
      tail: [],
      run: run(),
    })
    const all = timelineView(entries)
    expect(all.rows).toHaveLength(8)
    expect(all.taskKeys).toEqual(['ALY-3.2', 'ALY-3.9', 'ALY-3.10'])
  })

  it('keeps every row in story order and reports no hidden count: the 14-row collapse is retired (D-16)', () => {
    const entries = entriesOf(21)
    const view = timelineView(entries)
    expect(ids(view.rows)).toEqual(ids(entries).slice().reverse())
    expect(view.rows).toHaveLength(21)
    expect(Object.keys(view).sort()).toEqual(['rows', 'taskKeys'])
  })

})

// ALY-264 AC-02, D-14: crew steps are ordered by their start, never by when the server received an event.
// Reproduction of the reported "sorted by end time" order: (1) a sub_start whose createdAt (received_at) is
// later than its `at`, as when the plugin flushes the start together with the stop; (2) a stop-only step (its
// sub_start sits on an older page that is not loaded and the snapshot has no subagent for it) whose stop was
// received late. Before the fix both sorted by createdAt, i.e. by the end of the step.
describe('start-time order (ALY-264 AC-02, D-14)', () => {
  const story = (entries: readonly TimelineEntry[]) => ids(timelineView(entries).rows)

  it('orders a crew step by its sub_start `at`, not by a later createdAt (skew fixture)', () => {
    const entries = mergeTimeline({
      pages: [page([
        stop('a-stop', 100, { subId: 'a' }),
        // Received with its stop: createdAt 100, started at 0.
        start('a-start', 0, { subId: 'a', createdAt: at(100) }),
        stop('b-stop', 60, { subId: 'b', role: 'copilot' }),
        start('b-start', 50, { subId: 'b', role: 'copilot' }),
      ])],
      tail: [],
      run: run(),
    })
    expect(ids(entries)).toEqual(['b', 'a'])
    expect(story(entries)).toEqual(['a', 'b'])
    expect(crew(entries, 'a')).toMatchObject({ at: at(0), endedAt: at(100), startKnown: true })
  })

  it('a stop-only step without its subagent sorts at its stop `at`, marked startKnown false (stop-only fixture)', () => {
    const entries = mergeTimeline({
      pages: [page([
        stop('c-stop', 130, { subId: 'c' }),
        start('c-start', 120, { subId: 'c' }),
        // The stop of a step whose start is on an older page; the server received it late (createdAt 140).
        stop('a-stop', 100, { subId: 'a', createdAt: at(140) }),
        stop('b-stop', 60, { subId: 'b' }),
        start('b-start', 50, { subId: 'b' }),
      ], 'older')],
      tail: [],
      run: run({ subagents: [] }),
    })
    expect(ids(entries)).toEqual(['c', 'a', 'b'])
    expect(story(entries)).toEqual(['b', 'a', 'c'])
    expect(crew(entries, 'a')).toMatchObject({ at: at(100), endedAt: at(100), startKnown: false })
    expect(crew(entries, 'b').startKnown).toBe(true)
    expect(crew(entries, 'c').startKnown).toBe(true)
  })

  it('a stop-only step whose subagent is in the snapshot sorts at the subagent startedAt', () => {
    const entries = mergeTimeline({
      pages: [page([stop('b-stop', 60, { subId: 'b' }), start('b-start', 50, { subId: 'b' }), stop('a-stop', 100, { subId: 'a' })], 'older')],
      tail: [],
      run: run({ subagents: [sub({ id: 'a', state: 'ended', startedAt: at(10), endedAt: at(100) })] }),
    })
    expect(ids(entries)).toEqual(['b', 'a'])
    expect(crew(entries, 'a')).toMatchObject({ at: at(10), startKnown: true })
  })

  it('falls back to the start createdAt when the start `at` is malformed', () => {
    const entries = mergeTimeline({
      pages: [page([start('b-start', 50, { subId: 'b' }), start('a-start', 0, { subId: 'a', at: 'not-a-date', createdAt: at(70) })])],
      tail: [],
      run: run(),
    })
    expect(ids(entries)).toEqual(['a', 'b'])
    expect(crew(entries, 'a').startKnown).toBe(true)
  })

  it('breaks start ties by creation order (createdAt), then id', () => {
    const entries = mergeTimeline({
      pages: [page([
        start('y-start', 10, { subId: 'y', createdAt: at(11) }),
        start('x-start', 10, { subId: 'x', createdAt: at(12) }),
        start('w-start', 10, { subId: 'w', createdAt: at(11) }),
      ])],
      tail: [],
      run: run(),
    })
    expect(story(entries)).toEqual(['w', 'y', 'x'])
  })

  it('non-crew rows keep their own time and interleave with crew steps by start', () => {
    const entries = mergeTimeline({
      pages: [page([
        taskMove('move', 90),
        stop('a-stop', 100, { subId: 'a' }),
        start('a-start', 20, { subId: 'a', createdAt: at(100) }),
        mark('bind', 10, 'bind', { taskKey: 'ALY-2.1' }),
      ])],
      tail: [],
      run: run(),
    })
    expect(story(entries)).toEqual(['bind', 'a', 'move'])
  })
})

// ALY-264.3 (AC-03, BR-01, D-11): state flips are not timeline rows; the meaningful states stay.
describe('state rows (ALY-264 AC-03, BR-01)', () => {
  it('creates no row for working, idle or started flips', () => {
    const entries = mergeTimeline({
      pages: [page([
        mark('s3', 3, 'state', { state: 'working' }),
        mark('s2', 2, 'state', { state: 'idle' }),
        mark('s1', 1, 'state', { state: 'started' }),
        taskMove('move', 0),
      ])],
      tail: [mark('s4', 4, 'state', { state: 'idle' })],
      run: run(),
    })
    expect(ids(entries)).toEqual(['move'])
  })

  it('keeps needs input, error and ended rows, also while a subagent runs', () => {
    const entries = mergeTimeline({
      pages: [page([
        mark('ended', 9, 'state', { state: 'ended' }),
        mark('flip', 8, 'state', { state: 'working' }),
        mark('error', 7, 'state', { state: 'error' }),
        mark('idle', 6, 'state', { state: 'idle' }),
        mark('needs', 5, 'state', { state: 'waiting_input' }),
        start('e1', 0),
      ])],
      tail: [],
      run: run({ subagents: [sub({ state: 'running' })] }),
    })
    expect(ids(entries)).toEqual(['ended', 'error', 'needs', 'sub-1'])
    expect(crew(entries).active).toBe(true)
    expect(entries.map((e) => ('text' in e && e.kind === 'state' ? e.text : null)).filter(Boolean)).toEqual([
      'state ended', 'state error', 'state waiting for you',
    ])
  })

  // ALY-264.12 (carry-forward of the 264.6 review): the tree reads the raw state, never the row text.
  it('a state row carries its raw state; an unknown state is null', () => {
    const entries = mergeTimeline({
      pages: [page([
        mark('odd', 4, 'state', { state: '<b>pwned</b>' }),
        mark('ended', 3, 'state', { state: 'ended' }),
        mark('error', 2, 'state', { state: 'error' }),
        mark('needs', 1, 'state', { state: 'waiting_input' }),
      ])],
      tail: [],
      run: run(),
    })
    expect(entries.map((e) => [e.id, e.kind === 'state' ? e.state : 'not a state row'])).toEqual([
      ['odd', null],
      ['ended', 'ended'],
      ['error', 'error'],
      ['needs', 'waiting_input'],
    ])
  })
})

// sessionChipState moved into `sessionChip` (derive.ts, ALY-264 AC-27); its BR-01 cases live in derive.test.ts.

describe('crewOut', () => {
  it('counts the running crew of a live run, 0 once the run ended', () => {
    const subagents = [sub({ id: 'a' }), sub({ id: 'b' }), sub({ id: 'c', state: 'ended', endedAt: at(1) })]
    expect(crewOut(run({ subagents }))).toBe(2)
    expect(crewOut(run({ subagents, endedAt: at(9), endReason: 'clear' }))).toBe(0)
  })
})

// ALY-259.5 medic carry-over (LOW): a crew step with only its sub_start loaded and no subagent in the snapshot.
// Decision: it is active only while the run is not ended. Pages are newest first, so a loaded start without its
// stop means the stop has not arrived (or was lost); once the run ends, ended beats running (AC-23) and the step
// shows the neutral "<Role> returned" template with no end time and no chips.
describe('start-only crew step without its subagent (ALY-259.5)', () => {
  const entriesFor = (r: LiveRun) => mergeTimeline({ pages: [page([start('e1', 0)])], tail: [], run: r })

  it('is active, with no end time and no PROGRESS, while the run is live', () => {
    const step = crew(entriesFor(run({ subagents: [] })))
    expect(step).toMatchObject({ active: true, endedAt: null, progress: null, chips: [], next: null, template: { start: 'Engineer launched', result: null } })
  })

  it('ends with the run: not active, no end time, the neutral returned template', () => {
    const step = crew(entriesFor(run({ subagents: [], state: 'ended', endedAt: at(90), endReason: 'clear' })))
    expect(step).toMatchObject({ active: false, endedAt: null, progress: null, result: null, template: { result: 'Engineer returned' } })
    expect(step.chips).toEqual([])
    expect(step.next).toBeNull()
  })
})

describe('taskStatusWord', () => {
  it('maps every task status to its fixed word', () => {
    expect(['todo', 'in_progress', 'in_review', 'done', 'cancelled'].map((s) => taskStatusWord(s as 'todo'))).toEqual([
      'todo', 'in progress', 'in review', 'done', 'cancelled',
    ])
  })
})

// ---------------------------------------------------------------------------
// ALY-264.11 (AC-07, D-05, D-06, D-09, D-17): steps[] hydration with segments; without steps[] nothing changes.

/** An old-API input (no steps[], no trail fields): starts, stops, stop-only, no subId, a running subagent, rows. */
const legacyInput = (): MergeTimelineInput => ({
  pages: [
    page([
      taskMove('l-task', 70),
      stop('l-stop-b', 65, { subId: 'sub-b', role: 'copilot', summary: 'Checks rerun', checks: { ok: 4, run: 4 } }),
      mark('l-gate', 62, 'gate', { gate: 'shield' }),
      start('l-start-b', 50, { subId: 'sub-b', role: 'copilot', desc: 'Recheck the slice' }),
      mark('l-state', 45, 'state', { state: 'waiting_input' }),
      mark('l-idle', 44, 'state', { state: 'idle' }),
      stop('l-stop-a', 40, { summary: 'Parser done' }),
      stop('l-orphan', 30, { subId: null, role: 'recon' }),
      start('l-start-a', 0),
      mark('l-bind', -5, 'bind', { taskKey: 'ALY-2.1' }),
    ], 'c1'),
    page([stop('l-stop-c', 20, { subId: 'sub-c', role: 'medic', findings: { critical: 0, high: 0, medium: 1, low: 0, info: 0 } })]),
  ],
  tail: [start('l-start-d', 80, { subId: 'sub-d', role: 'shield', desc: 'Final review' })],
  run: run({
    subagents: [
      sub({ id: 'sub-e', role: 'watcher', taskKey: null, startedAt: at(90), trail: tr('Reading the diff', 91), tool: 'Read' }),
      sub({ id: 'sub-c', role: 'medic', state: 'ended', startedAt: at(10), endedAt: at(20) }),
    ],
  }),
})

/** mergeTimeline(legacyInput()) as captured from the ALY-264.5 model before ALY-264.11 (JSON form). */
// ALY-264.13 (D-20): the pass outcome chip reads "✓ passed" where the ALY-264.5 capture read "✓ pass".
const LEGACY_EXPECTED = [
  {"kind": "crew", "id": "sub-e", "at": "2026-10-20T12:01:30.000Z", "startKnown": true, "endedAt": null, "active": true, "role": "watcher", "roleLabel": "Inspector", "taskKey": null, "start": null, "progress": {"text": "Reading the diff", "tool": "Read"}, "result": null, "template": {"start": "Inspector launched", "result": null}, "chips": [], "next": null},
  {"kind": "crew", "id": "sub-d", "at": "2026-10-20T12:01:20.000Z", "startKnown": true, "endedAt": null, "active": true, "role": "shield", "roleLabel": "Shield", "taskKey": "ALY-2.1", "start": "Final review", "progress": null, "result": null, "template": {"start": "Shield launched", "result": null}, "chips": [], "next": null},
  {"kind": "task", "id": "l-task", "at": "2026-10-20T12:01:10.000Z", "taskKey": "ALY-2.1", "from": "in_progress", "to": "in_review", "text": "ALY-2.1 in progress \u2192 in review"},
  {"kind": "gate", "id": "l-gate", "roleLabel": "Session", "at": "2026-10-20T12:01:02.000Z", "taskKey": null, "text": "gate update", "chip": null},
  {"kind": "crew", "id": "sub-b", "at": "2026-10-20T12:00:50.000Z", "startKnown": true, "endedAt": "2026-10-20T12:01:05.000Z", "active": false, "role": "copilot", "roleLabel": "Inspector", "taskKey": "ALY-2.1", "start": "Recheck the slice", "progress": null, "result": "Checks rerun", "template": {"start": "Inspector launched", "result": "Inspector returned \u00b7 pass"}, "chips": [{"label": "\u2713 4/4 checks", "tone": "ok"}], "next": null},
  {"kind": "state", "id": "l-state", "roleLabel": "Commander", "at": "2026-10-20T12:00:45.000Z", "taskKey": null, "text": "state waiting for you", "chip": {"label": "? needs you", "tone": "warn"}},
  {"kind": "crew", "id": "event:l-orphan", "at": "2026-10-20T12:00:30.000Z", "startKnown": false, "endedAt": "2026-10-20T12:00:30.000Z", "active": false, "role": "recon", "roleLabel": "Scout", "taskKey": "ALY-2.1", "start": null, "progress": null, "result": null, "template": {"start": "Scout launched", "result": "Scout returned \u00b7 pass"}, "chips": [{"label": "\u2713 passed", "tone": "ok"}], "next": null},
  {"kind": "crew", "id": "sub-c", "at": "2026-10-20T12:00:10.000Z", "startKnown": true, "endedAt": "2026-10-20T12:00:20.000Z", "active": false, "role": "medic", "roleLabel": "Inspector", "taskKey": "ALY-2.1", "start": null, "progress": null, "result": null, "template": {"start": "Inspector launched", "result": "Inspector returned \u00b7 pass"}, "chips": [{"label": "! 1 MEDIUM", "tone": "warn"}], "next": null},
  {"kind": "crew", "id": "sub-1", "at": "2026-10-20T12:00:00.000Z", "startKnown": true, "endedAt": "2026-10-20T12:00:40.000Z", "active": false, "role": "pilot", "roleLabel": "Engineer", "taskKey": "ALY-2.1", "start": "Implement the events page parser", "progress": null, "result": "Parser done", "template": {"start": "Engineer launched", "result": "Engineer returned \u00b7 pass"}, "chips": [{"label": "\u2713 passed", "tone": "ok"}], "next": null},
  {"kind": "bind", "id": "l-bind", "roleLabel": "Commander", "at": "2026-10-20T11:59:55.000Z", "taskKey": "ALY-2.1", "text": "Session bound to ALY-2.1", "chip": null},
]

/**
 * A stored step segment in the final ALY-262 shape: row `id` (the events' `subId` and the subagent `id`; the key)
 * of agent `agentKey`. Defaults: row `sub-1` of `agent-1`, segment 0, ended at 60 s. A step without `id` needs `key`.
 */
const step = (over: Partial<LiveStep> = {}): LiveStep => {
  const id = over.id === undefined ? 'sub-1' : over.id
  const key = over.key ?? id
  if (key === null) throw new Error('a step without id needs a key')
  return makeLiveStep({ startedAt: at(0), endedAt: at(60), ...over, id, key })
}
const crewRows = (entries: readonly TimelineEntry[]) => entries.filter((e): e is TimelineCrewEntry => e.kind === 'crew')
const byKey = (entries: readonly TimelineEntry[], key: string) => {
  const entry = crewRows(entries).find((e) => e.stepKey === key)
  if (!entry) throw new Error(`no segment ${key}`)
  return entry
}
const stepKeys = (entries: readonly TimelineEntry[]) => crewRows(entries).map((e) => e.stepKey)

describe('steps[] hydration (ALY-264 AC-07, D-05, D-17; final ALY-262 contract: join by row id only)', () => {
  it('one crew entry per stored segment, events and subagents joined by the row id; agentKey groups the agent', () => {
    const steps = [
      step(),
      step({ id: 'sub-1b', segment: 1, state: 'running', startedAt: at(90), endedAt: null, outcome: null, outcomeCode: null, summary: null, desc: 'Fix the review findings' }),
      step({ id: 'sub-2', agentKey: 'agent-2', role: 'copilot', startedAt: at(65), endedAt: at(80), desc: 'Recheck', summary: 'All green' }),
    ]
    const entries = mergeTimeline({
      pages: [{ ...page([stop('e4', 80, { subId: 'sub-2', role: 'copilot' }), start('e3', 65, { subId: 'sub-2', role: 'copilot', desc: null }), stop('e2', 60), start('e1', 0)]), steps }],
      tail: [],
      run: run({ subagents: [sub({ id: 'sub-1b', agentKey: 'agent-1', segment: 1, startedAt: at(90), trail: tr('Editing timeline.ts', 91), tool: 'Edit' })] }),
    })
    expect(stepKeys(entries)).toEqual(['sub-1b', 'sub-2', 'sub-1'])
    expect(crewRows(entries).map((e) => e.id)).toEqual(['sub-1b', 'sub-2', 'sub-1'])
    expect(crewRows(entries).map((e) => e.agent)).toEqual(['agent-1', 'agent-2', 'agent-1'])
    expect(byKey(entries, 'sub-1b')).toMatchObject({
      segment: 1, active: true, at: at(90), start: 'Fix the review findings', progress: { text: 'Editing timeline.ts', tool: 'Edit' }, phase: null, trail: tr('Editing timeline.ts', 91),
    })
    expect(byKey(entries, 'sub-1')).toMatchObject({ segment: 0, active: false, endedAt: at(60), progress: null, result: 'Parser done, 12 tests green' })
    expect(byKey(entries, 'sub-2')).toMatchObject({ role: 'copilot', start: 'Recheck', result: 'All green', endedAt: at(80) })
  })

  it('a stored segment without any event still shows, with its chips, phase and outcome from the step', () => {
    const entries = mergeTimeline({
      pages: [{ ...page([]), steps: [step({ id: 'nav-1', role: 'navigator', phase: 'stage', outcomeCode: 'ready', attempt: 1, checks: null, next: null })] }],
      tail: [],
      run: run(),
    })
    expect(crewRows(entries)).toHaveLength(1)
    expect(byKey(entries, 'nav-1')).toMatchObject({
      role: 'navigator',
      phase: 'stage',
      active: false,
      chips: [
        { label: '✓ round 2', tone: 'ok' },
        { label: '✓ staged', tone: 'ok' },
      ],
    })
  })

  it('no adoption without id or agentKey: a key-less step keeps its fallback key and joins nothing, same role and time or not', () => {
    const keyless = (role: string | null) => step({ id: null, agentKey: null, role, desc: 'Stored', key: `${role ?? 'crew'}@${at(0)}#0` })
    for (const [role, eventRole] of [['pilot', 'pilot'], ['pilot', null], [null, 'pilot'], ['pilot', 'copilot']] as const) {
      const entries = mergeTimeline({
        pages: [{
          ...page([stop('e2', 60, { subId: 'sub-9', role: eventRole }), start('e1', 0, { subId: 'sub-9', role: eventRole, desc: 'From the event' })]),
          steps: [keyless(role), step({ id: 'srv-7', agentKey: 'agent-3', role: 'medic', startedAt: at(100), endedAt: at(110) })],
        }],
        tail: [start('e3', 100, { subId: 'srv-7', role: 'medic', desc: 'Final medic pass' })],
        // A subagent of an unknown row with the same role and start is not adopted either: ended, it adds nothing.
        run: run({ subagents: [sub({ id: 'sub-8', role: 'pilot', state: 'ended', startedAt: at(0), endedAt: at(60) })] }),
      })
      const fallback = `${role ?? 'crew'}@${at(0)}#0`
      expect([...stepKeys(entries)].sort()).toEqual(['srv-7', 'sub-9', fallback].sort())
      expect(byKey(entries, fallback)).toMatchObject({ start: 'Stored', endedAt: at(60), agent: null })
      expect(byKey(entries, 'sub-9')).toMatchObject({ start: 'From the event', endedAt: at(60) })
      expect(byKey(entries, 'srv-7')).toMatchObject({ start: 'Final medic pass', at: at(100) })
    }
  })

  it('an event subId that names an agent (not a row id) joins nothing: no time-based segment n+1', () => {
    const steps = [
      step({ id: null, agentKey: 'agent-a', key: 'agent-a#0' }),
      step({ id: null, agentKey: 'agent-a', key: 'agent-a#1', segment: 1, startedAt: at(70), endedAt: at(80) }),
    ]
    const entries = mergeTimeline({ pages: [{ ...page([]), steps }], tail: [start('e9', 100, { subId: 'agent-a', desc: 'Round 3' })], run: run() })
    expect(crewRows(entries).map((e) => [e.stepKey, e.segment])).toEqual([['agent-a', 0], ['agent-a#1', 1], ['agent-a#0', 0]])
    expect(byKey(entries, 'agent-a#0').start).toBe('Implement the events page parser')
  })

  it('a resumed agent: the new segment row from the tail is its own row; the snapshot subagent gives its segment and agent', () => {
    const input = (tail: LiveEvent[], subagents: LiveSubagent[]): MergeTimelineInput => ({
      pages: [{ ...page([stop('e2', 60), start('e1', 0)]), steps: [step()] }],
      tail,
      run: run({ subagents }),
    })
    const live = sub({ id: 'sub-1r', agentKey: 'agent-1', segment: 1, startedAt: at(99) })
    const opened = mergeTimeline(input([start('e5', 100, { subId: 'sub-1r', desc: 'Correction round' })], [live]))
    expect(crewRows(opened).map((e) => [e.stepKey, e.segment, e.active, e.agent])).toEqual([['sub-1r', 1, true, 'agent-1'], ['sub-1', 0, false, 'agent-1']])
    expect(byKey(opened, 'sub-1r')).toMatchObject({ at: at(100), start: 'Correction round' })
    const closed = mergeTimeline(
      input([start('e5', 100, { subId: 'sub-1r' }), stop('e6', 130, { subId: 'sub-1r', summary: 'Fixed' })], [{ ...live, state: 'ended', endedAt: at(130) }]),
    )
    expect(byKey(closed, 'sub-1r')).toMatchObject({ active: false, endedAt: at(130), result: 'Fixed', segment: 1 })
    expect(byKey(closed, 'sub-1')).toMatchObject({ endedAt: at(60) })
    // Without its subagent nothing is guessed: segment 0 of an agent named by the row id.
    const bare = mergeTimeline(input([start('e5', 100, { subId: 'sub-1r' })], []))
    expect(crewRows(bare).map((e) => [e.stepKey, e.segment, e.agent])).toEqual([['sub-1r', 0, 'sub-1r'], ['sub-1', 0, 'agent-1']])
  })

  it('an agent started after the page was read builds its row from its events', () => {
    const entries = mergeTimeline({
      pages: [{ ...page([]), steps: [step()] }],
      tail: [start('e7', 120, { subId: 'sub-new', role: 'shield', desc: 'Final review' })],
      run: run(),
    })
    expect(stepKeys(entries)).toEqual(['sub-new', 'sub-1'])
    expect(byKey(entries, 'sub-new')).toMatchObject({ role: 'shield', active: true, start: 'Final review' })
  })

  it('a running subagent not yet in steps[] nor in events shows as its row (its own segment number when sent); an ended one adds nothing', () => {
    const entries = mergeTimeline({
      pages: [{ ...page([]), steps: [step()] }],
      tail: [],
      run: run({
        subagents: [
          sub({ id: 'row-9', agentKey: 'agent-1', startedAt: at(200), segment: 1 }),
          sub({ id: 'sub-4', role: 'recon', startedAt: at(150) }),
          sub({ id: 'gone', role: 'medic', state: 'ended', startedAt: at(160), endedAt: at(170) }),
        ],
      }),
    })
    expect(crewRows(entries).map((e) => [e.stepKey, e.segment, e.active, e.agent])).toEqual([
      ['row-9', 1, true, 'agent-1'],
      ['sub-4', 0, true, 'sub-4'],
      ['sub-1', 0, false, 'agent-1'],
    ])
  })

  it('the head page is authoritative for a step it carries: a trail purged there does not survive from an older page', () => {
    const older = step({ trail: { items: [], verbs: [{ verb: 'Read', n: 5 }], count: 5 } })
    const head = step({ trail: null })
    const entries = mergeTimeline({ pages: [{ ...page([], 'c1'), steps: [head] }, { ...page([]), steps: [older] }], tail: [], run: run() })
    expect(byKey(entries, 'sub-1').trail).toBeNull()
    const onlyOlder = mergeTimeline({ pages: [{ ...page([], 'c1'), steps: [] }, { ...page([]), steps: [older] }], tail: [], run: run() })
    expect(byKey(onlyOlder, 'sub-1').trail).toMatchObject({ count: 5 })
  })

  it('trail texts are cleaned with agentText at model time (D-44); empty phrases dropped, verbs and count kept', () => {
    const trail = { items: [{ at: at(1), text: LIVE_HOSTILE_TEXTS.bidi }, { at: at(2), text: '\u200B\u200F' }, { at: at(3), text: 'Run vitest' }], verbs: [{ verb: 'Run' as const, n: 3 }], count: 3 }
    const entries = mergeTimeline({ pages: [{ ...page([]), steps: [step({ trail })] }], tail: [], run: run() })
    const cleaned = byKey(entries, 'sub-1').trail
    expect(cleaned?.items.map((i) => i.at)).toEqual([at(1), at(3)])
    expect(cleaned?.items.every((i) => !hasHidden(i.text))).toBe(true)
    expect(cleaned).toMatchObject({ verbs: [{ verb: 'Run', n: 3 }], count: 3 })
  })

  it('shuffled arrival (pages, tail, order) gives the same entries as in-order arrival', () => {
    const steps = [step(), step({ id: 'sub-2', agentKey: 'agent-2', role: 'copilot', startedAt: at(65), endedAt: at(80) })]
    const events = [
      start('e1', 0), stop('e2', 60), start('e3', 65, { subId: 'sub-2', role: 'copilot' }), stop('e4', 80, { subId: 'sub-2', role: 'copilot' }),
      taskMove('e5', 85), start('e6', 100, { subId: 'sub-1r', desc: 'Round 2' }), stop('e7', 130, { subId: 'sub-1r' }), start('e8', 140, { subId: 'sub-5', role: 'watcher' }),
      mark('e9', 70, 'state', { state: 'waiting_input' }),
    ]
    const subagents = [sub({ id: 'sub-1r', agentKey: 'agent-1', segment: 1, state: 'ended', startedAt: at(99), endedAt: at(130) })]
    const inOrder = mergeTimeline({ pages: [{ ...page([...events].reverse()), steps }], tail: [], run: run({ subagents }) })
    let seed = 7
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646
    for (let round = 0; round < 25; round += 1) {
      const shuffled = [...events].sort(() => random() - 0.5)
      const cut = Math.floor(random() * shuffled.length)
      const shuffledEntries = mergeTimeline({ pages: [{ ...page(shuffled.slice(0, cut)), steps }], tail: shuffled.slice(cut), run: run({ subagents }) })
      expect(shuffledEntries).toEqual(inOrder)
    }
    expect(crewRows(inOrder).map((e) => [e.stepKey, e.segment])).toEqual([['sub-5', 0], ['sub-1r', 1], ['sub-2', 0], ['sub-1', 0]])
  })

  // The API shape (ALY-262.7): a segment is a row {id, agentKey, segment}; events carry subId = that row id and
  // `at` = the client time, while the row's startedAt is the server receive time.
  it('the API shape: an event subId equal to a step id joins that row exactly; one row per segment, no duplicate', () => {
    const steps = [
      step({ id: 'row-0', agentKey: 'agent-a', startedAt: at(2), endedAt: at(62) }),
      step({ id: 'row-1', agentKey: 'agent-a', segment: 1, state: 'running', startedAt: at(92), endedAt: null, desc: 'Fix the findings' }),
    ]
    const events = [
      start('e1', 0, { subId: 'row-0' }),
      stop('e2', 65, { subId: 'row-0', summary: 'Parser done' }),
      start('e3', 95, { subId: 'row-1', desc: null }),
    ]
    const live = sub({ id: 'row-1', agentKey: 'agent-a', segment: 1, startedAt: at(92), trail: tr('Editing timeline.ts', 93), tool: 'Edit' })
    for (const tail of [[], events]) {
      const entries = mergeTimeline({ pages: [{ ...page(tail.length ? [] : [...events].reverse()), steps }], tail, run: run({ subagents: [live] }) })
      expect(crewRows(entries).map((e) => [e.stepKey, e.segment, e.active])).toEqual([['row-1', 1, true], ['row-0', 0, false]])
      expect(byKey(entries, 'row-0')).toMatchObject({ at: at(0), endedAt: at(65), result: 'Parser done', start: 'Implement the events page parser' })
      expect(byKey(entries, 'row-1')).toMatchObject({ start: 'Fix the findings', progress: { text: 'Editing timeline.ts', tool: 'Edit' } })
    }
  })

  it('the API shape: a segment opened after the page was read is one row, keyed by its row id (tail event plus snapshot)', () => {
    const steps = [step({ id: 'row-0', agentKey: 'agent-a', startedAt: at(2), endedAt: at(62) })]
    const live = sub({ id: 'row-1', agentKey: 'agent-a', segment: 1, startedAt: at(92), trail: tr('Editing timeline.ts', 93), tool: 'Edit' })
    const tail = [start('e3', 95, { subId: 'row-1', desc: 'Fix the findings' })]
    for (const input of [{ tail, subagents: [live] }, { tail: [], subagents: [live] }]) {
      const entries = mergeTimeline({ pages: [{ ...page([]), steps }], tail: input.tail, run: run({ subagents: input.subagents }) })
      expect(crewRows(entries).map((e) => [e.stepKey, e.segment, e.active, e.agent])).toEqual([['row-1', 1, true, 'agent-a'], ['row-0', 0, false, 'agent-a']])
      expect(byKey(entries, 'row-1').progress).toEqual({ text: 'Editing timeline.ts', tool: 'Edit' })
    }
  })

  // ALY-264.13: the raw result fields and the agent id ride on the entry, so the tree never reads chip labels.
  it('every crew entry carries its raw report, checked against the enums and ranges (stop event first, then the step, then the subagent; the outcome pair from one source)', () => {
    const entries = mergeTimeline({
      pages: [{
        ...page([stop('e2', 60, { outcome: 'blocked', outcomeCode: null, next: 'pilot_correction', findings: { critical: 0, high: 0, medium: 2, low: 0, info: 0 } }), start('e1', 0)]),
        steps: [step({ outcome: 'pass', outcomeCode: 'pass', attempt: 1, checks: { ok: 3, run: 3 }, gate: 'SHIELD_CLEAR', phase: 'stage', next: 'done' })],
      }],
      tail: [],
      run: run(),
    })
    expect(byKey(entries, 'sub-1').report).toEqual({
      outcome: 'blocked',
      outcomeCode: null,
      findings: { critical: 0, high: 0, medium: 2, low: 0, info: 0 },
      checks: { ok: 3, run: 3 },
      attempt: 1,
      gate: 'SHIELD_CLEAR',
      next: 'pilot_correction',
      phase: 'stage',
    })
    expect(byKey(entries, 'sub-1').template.result).toBe('Engineer returned · blocked')
    const hostile = mergeTimeline({
      pages: [{ ...page([]), steps: [step({ gate: '<b>' as never, next: 'pr' as never, phase: 'draft' as never, checks: { ok: 9, run: 3 }, findings: { critical: 0 } as never, attempt: -1 })] }],
      tail: [],
      run: run(),
    })
    expect(byKey(hostile, 'sub-1').report).toMatchObject({ gate: null, next: null, phase: null, checks: null, findings: null, attempt: null })
  })

  it('the agent id of a segment: the step agentKey, else a legacy step subId, else the subagent agentKey, else the row id; none for an event without subId', () => {
    const agents = (input: MergeTimelineInput) => crewRows(mergeTimeline(input)).map((e) => [e.stepKey, e.agent])
    expect(agents({ pages: [{ ...page([]), steps: [step(), step({ id: 'sub-2', agentKey: 'agent-2' })] }], tail: [], run: run() })).toEqual([
      ['sub-2', 'agent-2'],
      ['sub-1', 'agent-1'],
    ])
    expect(agents({ pages: [{ ...page([]), steps: [step({ id: null, agentKey: null, subId: 'legacy-a', key: 'legacy-a#0' })] }], tail: [], run: run() })).toEqual([
      ['legacy-a#0', 'legacy-a'],
    ])
    // A stored step without agentKey takes the agentKey of its subagent.
    expect(
      agents({ pages: [{ ...page([]), steps: [step({ agentKey: null, state: 'running', endedAt: null })] }], tail: [], run: run({ subagents: [sub({ agentKey: 'agent-z' })] }) }),
    ).toEqual([['sub-1', 'agent-z']])
    expect(
      agents({
        pages: [{ ...page([start('e1', 0, { subId: 'sub-9' }), stop('e5', 5, { subId: null })]), steps: [step({ id: null, agentKey: null, key: `pilot@${at(0)}#0` })] }],
        tail: [],
        run: run(),
      }),
    ).toEqual([
      ['event:e5#0', null],
      ['sub-9', 'sub-9'],
      [`pilot@${at(0)}#0`, null],
    ])
  })

  it('an empty steps[] still shows crew rows built from the events', () => {
    const entries = mergeTimeline({ pages: [{ ...page([stop('e2', 60), start('e1', 0)]), steps: [] }], tail: [], run: run() })
    expect(crewRows(entries).map((e) => [e.stepKey, e.active, e.endedAt])).toEqual([['sub-1', false, at(60)]])
  })
})

describe('without steps[] (an older API) the output is unchanged (ALY-264 D-09, D-17)', () => {
  // ALY-264.13 (additive): the raw report and the agent id of a crew row.
  const NEW_FIELDS = ['stepKey', 'segment', 'phase', 'trail', 'report', 'agent'] as const
  // ALY-264.12 (additive): the raw state of a state row.
  const NEW_STATE_FIELDS = ['state'] as const
  const drop = (e: TimelineEntry, fields: readonly string[]) => Object.fromEntries(Object.entries(e).filter(([k]) => !fields.includes(k)))
  const withoutNew = (entries: readonly TimelineEntry[]) =>
    entries.map((e) => (e.kind === 'crew' ? drop(e, NEW_FIELDS) : e.kind === 'state' ? drop(e, NEW_STATE_FIELDS) : e))

  it('matches the output captured from the ALY-264.5 model, plus default segment fields and the raw state', () => {
    const entries = mergeTimeline(legacyInput())
    expect(JSON.parse(JSON.stringify(withoutNew(entries)))).toEqual(LEGACY_EXPECTED)
    // Without steps[] the agent of a step is its subId (an event without one has none).
    expect(crewRows(entries).map((e) => [e.id, e.agent])).toEqual(crewRows(entries).map((e) => [e.id, e.id.startsWith('event:') ? null : e.id]))
    expect(crewRows(entries).map((e) => [e.stepKey, e.segment, e.phase, e.trail])).toEqual(
      // The running watcher's pushed phrase is its trail (ALY-264 D-12: the trail replaced the client activity).
      crewRows(entries).map((e) => [`${e.id}#0`, 0, null, e.id === 'sub-e' ? tr('Reading the diff', 91) : null]),
    )
    expect(entries.flatMap((e) => (e.kind === 'state' ? [[e.id, e.state]] : []))).toEqual([['l-state', 'waiting_input']])
  })
})

// ALY-264.9 (AC-10, AC-23, D-02, D-12, D-17): the trail of a row is the stored one (the events page) extended by the
// pushed phrases (the snapshot row of the same id); the run trail sits at the root only without crew calls.
describe('trails: stored plus pushed, and the run trail (ALY-264 AC-10, AC-23)', () => {
  describe('command fields (ALY-270 D-01, AC-08)', () => {
    const open = (s: number, tu: string, text = 'Run vitest') => ({ at: at(s), text, tu })
    const trailOf = (...items: LiveTrail['items']): LiveTrail => ({ items, verbs: [], count: items.length })

    it('keeps tu, end and ok through the row trail', () => {
      const item = { at: at(1), text: 'Run vitest', tu: 'toolu_1', end: at(4), ok: true }
      expect(entryOf(trailOf(item)).trail?.items).toEqual([item])
    })

    it('a snapshot refresh delivers `end` onto the stored phrase, with no second phrase', () => {
      const e = entryOf(trailOf(open(1, 'toolu_1')), trailOf({ ...open(1, 'toolu_1'), end: at(4), ok: true }))
      expect(e.trail?.items).toEqual([{ ...open(1, 'toolu_1'), end: at(4), ok: true }])
      expect(e.trail?.count).toBe(1)
    })

    it('takes `end` from a copy older than the newest stored phrase', () => {
      const e = entryOf(trailOf(open(1, 'toolu_1'), { at: at(9), text: 'Edit tree.ts' }), trailOf({ ...open(1, 'toolu_1'), end: at(4) }))
      expect(e.trail?.items[0]).toEqual({ ...open(1, 'toolu_1'), end: at(4) })
      expect(e.trail?.items).toHaveLength(2)
    })

    it('takes `tu` from a copy onto a phrase held without it', () => {
      const e = entryOf(trailOf({ at: at(1), text: 'Run vitest' }), trailOf(open(1, 'toolu_1')))
      expect(e.trail?.items).toEqual([open(1, 'toolu_1')])
    })

    it('keeps the reported end when the copy has none, and never drops it', () => {
      const e = entryOf(trailOf({ ...open(1, 'toolu_1'), end: at(4), ok: false }), trailOf(open(1, 'toolu_1')))
      expect(e.trail?.items).toEqual([{ ...open(1, 'toolu_1'), end: at(4), ok: false }])
    })

    it('never treats two `tu` as duplicates, even with the same time and text', () => {
      const e = entryOf(trailOf(open(1, 'toolu_1')), trailOf(open(1, 'toolu_2'), open(2, 'toolu_3')))
      expect(e.trail?.items.map((i) => i.tu)).toEqual(['toolu_1', 'toolu_2', 'toolu_3'])
      expect(e.trail?.count).toBe(3)
    })

    it('leaves the dedupe of phrases without `tu` as it was', () => {
      const phrase = { at: at(3), text: 'Edit tree.ts' }
      const e = entryOf(trailOf(phrase), trailOf(phrase, { at: at(5), text: 'Run vitest' }, { at: at(5), text: 'Run vitest' }))
      expect(e.trail?.items.map((i) => i.text)).toEqual(['Edit tree.ts', 'Run vitest', 'Run vitest'])
    })

    it('the events page keeps the final time once a run end nulled the snapshot trails', () => {
      const closed = { ...open(1, 'toolu_1'), end: at(4), ok: true }
      const ended = run({ endedAt: at(9), state: 'ended', subagents: [sub({ id: 'row-1', agentKey: 'agent-1', state: 'running', trail: null })] })
      const entries = mergeTimeline({ pages: [{ ...page([]), steps: [runningStep(trailOf(closed))] }], tail: [], run: ended })
      expect(crew(entries, 'row-1').trail?.items).toEqual([closed])
    })
  })

  describe('commandDuration (ALY-270 AC-08)', () => {
    it.each([
      [0, '0s'],
      [-1_000, '0s'],
      [999, '0s'],
      [59_000, '59s'],
      [60_000, '1m 00s'],
      [185_000, '3m 05s'],
      [3_600_000, '1h 00m 00s'],
      [3_725_000, '1h 02m 05s'],
    ])('reads %d ms as %s', (ms, text) => {
      expect(commandDuration(ms)).toBe(text)
    })
  })

  const stored: LiveTrail = { items: [{ at: at(1), text: 'Read tree.ts' }, { at: at(2), text: 'Edit tree.ts' }], verbs: [{ verb: 'Read', n: 1 }, { verb: 'Edit', n: 1 }], count: 9 }
  const runningStep = (trail: LiveTrail | null) =>
    makeLiveStep({ key: 'row-1', id: 'row-1', agentKey: 'agent-1', state: 'running', endedAt: null, outcome: null, outcomeCode: null, summary: null, trail })
  const entryOf = (trail: LiveTrail | null, subTrail?: LiveTrail | null) => {
    const subagents = subTrail === undefined ? [] : [sub({ id: 'row-1', agentKey: 'agent-1', trail: subTrail })]
    const entries = mergeTimeline({ pages: [{ ...page([]), steps: [runningStep(trail)] }], tail: [], run: run({ subagents }) })
    return crew(entries, 'row-1')
  }

  it('appends the pushed phrases newer than the stored ones; a phrase both hold is kept once; the count follows', () => {
    const pushed: LiveTrail = { items: [stored.items[1], { at: at(5), text: 'Run vitest' }], verbs: [], count: 2 }
    const e = entryOf(stored, pushed)
    expect(e.trail?.items.map((i) => i.text)).toEqual(['Read tree.ts', 'Edit tree.ts', 'Run vitest'])
    expect(e.trail).toMatchObject({ count: 10, verbs: stored.verbs })
    expect(e.progress).toEqual({ text: 'Run vitest', tool: null })
  })

  it('takes the pushed trail alone without a stored one, and the stored one alone without pushes', () => {
    expect(entryOf(null, tr('Run vitest')).trail).toEqual(tr('Run vitest'))
    expect(entryOf(stored).trail).toEqual(stored)
    expect(entryOf(null).trail).toBeNull()
  })

  it('keeps the larger count when the snapshot row is ahead of the page, and its verbs then', () => {
    const ahead: LiveTrail = { items: [...stored.items, { at: at(7), text: 'Run vitest' }], verbs: [{ verb: 'Run', n: 20 }], count: 20 }
    const e = entryOf(stored, ahead)
    expect(e.trail).toMatchObject({ count: 20, verbs: [{ verb: 'Run', n: 20 }] })
    expect(e.trail?.items.map((i) => i.text)).toEqual(['Read tree.ts', 'Edit tree.ts', 'Run vitest'])
  })

  it('keeps the newest 50 phrases of the join', () => {
    const many: LiveTrail = { items: Array.from({ length: 50 }, (_, i) => ({ at: at(i), text: `p${i}` })), verbs: [], count: 50 }
    const e = entryOf(many, { items: [{ at: at(60), text: 'newest' }], verbs: [], count: 1 })
    expect(e.trail?.items).toHaveLength(50)
    expect(e.trail?.items[0].text).toBe('p1')
    expect(e.trail?.items[49].text).toBe('newest')
    expect(e.trail?.count).toBe(51)
  })

  it('cleans the pushed phrases with agentText (D-44)', () => {
    const e = entryOf(null, { items: [{ at: at(1), text: LIVE_HOSTILE_TEXTS.bidi }, { at: at(2), text: '\u200B' }], verbs: [], count: 2 })
    expect(e.trail?.items).toHaveLength(1)
    expect(hasHidden(e.trail?.items[0].text)).toBe(false)
    expect(hasHidden(e.progress?.text)).toBe(false)
  })

  describe('runTrailEntry', () => {
    const plain = (over: Partial<LiveRun> = {}) => run({ role: 'session', mode: null, binding: null, ...over })
    const pages = (runTrail?: LiveTrail | null): LiveEventsPage[] => [{ ...page([]), ...(runTrail !== undefined ? { runTrail } : {}) }]

    it('is the session row of a run without crew calls: fixed words, the joined trail, PROGRESS while it works', () => {
      const r = plain({ trail: { items: [{ at: at(9), text: 'Commit the fix' }], verbs: [], count: 1 }, tool: 'Bash' })
      const entry = runTrailEntry({ pages: pages(stored), run: r, entries: [] })
      expect(entry).toMatchObject({
        kind: 'crew', id: 'session', role: 'mothership', roleLabel: 'Session', taskKey: null, active: true, endedAt: null,
        start: null, result: null, template: { start: 'Main session · no crew', result: null }, chips: [], next: null,
        progress: { text: 'Commit the fix', tool: 'Bash' }, at: r.startedAt, startKnown: true,
      })
      expect(entry?.trail?.items.map((i) => i.text)).toEqual(['Read tree.ts', 'Edit tree.ts', 'Commit the fix'])
      expect(entry?.trail?.count).toBe(10)
    })

    it('reads the head page run trail first and folds once the run ended', () => {
      const older: LiveEventsPage = { ...page([]), runTrail: { items: [], verbs: [], count: 99 } }
      const entry = runTrailEntry({ pages: [...pages(stored), older], run: plain({ endedAt: at(60), endReason: 'clear', state: 'ended' }), entries: [] })
      expect(entry).toMatchObject({ active: false, endedAt: at(60), progress: null, trail: { count: 9 } })
    })

    it('is null with crew calls (entries or subagents), and without a usable trail (D-17)', () => {
      const crewEntries = mergeTimeline({ pages: [page([start('e1', 0)])], tail: [], run: plain() })
      expect(runTrailEntry({ pages: pages(stored), run: plain(), entries: crewEntries })).toBeNull()
      expect(runTrailEntry({ pages: pages(stored), run: plain({ subagents: [sub()] }), entries: [] })).toBeNull()
      expect(runTrailEntry({ pages: pages(null), run: plain({ trail: null }), entries: [] })).toBeNull()
      expect(runTrailEntry({ pages: pages(), run: plain(), entries: [] })).toBeNull()
      expect(runTrailEntry({ pages: pages({ items: [], verbs: [], count: 0 }), run: plain(), entries: [] })).toBeNull()
    })
  })
})
