// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  makeLiveRun,
  makeLiveSnapshot,
  makeLiveSpec,
  makeLiveSubagent,
} from '@/test/fixtures/live'
import type { LiveEventsPage, LiveRun, LiveSpecTask, LiveTaskStatus, LiveTrail } from '@/types/live.types'
import {
  cardStats,
  compareRuns,
  flipsHidden,
  isEnded,
  orderRuns,
  runLevel,
  stableOrder,
  runRank,
  runSpecKeys,
  sessionChip,
  sessionLine,
  sessionSpecKeys,
  specLevel,
  specsByKey,
  taskView,
  whoIsOnTask,
  workingOnKey,
} from '../derive'
import type { TimelineCrewEntry, TimelineEntry } from '../timeline'
import { sessionCardStats } from '../clarity-tree'
import { clockTime, formatDuration, formatSince, roleLabel, shortKey, stateLabel } from '../format'

const run = (id: string, over: Partial<LiveRun> = {}) =>
  makeLiveRun({ id, shortId: id, ...over })
const task = (key: string, status: LiveTaskStatus, blocked = false): LiveSpecTask => ({
  key,
  title: key,
  status,
  blocked,
  position: 0,
  dependsOn: [],
})
const ended = { endedAt: '2026-10-20T12:30:00.000Z', endReason: 'clear' } as const

describe('formatDuration', () => {
  it.each([
    [0, '0s'],
    [-5000, '0s'],
    [999, '1s'],
    [59_000, '59s'],
    [60_000, '1m 00s'],
    [125_000, '2m 05s'],
    [3_599_000, '59m 59s'],
    [3_600_000, '1h 00m'],
    [3_900_000, '1h 05m'],
    [90_000_000, '25h 00m'],
  ])('%i ms -> %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text)
  })

  it('formatSince uses the explicit now and tolerates bad input', () => {
    const now = Date.parse('2026-10-20T12:02:05.000Z')
    expect(formatSince('2026-10-20T12:00:00.000Z', now)).toBe('2m 05s')
    expect(formatSince(null, now)).toBe('—')
    expect(formatSince('nope', now)).toBe('—')
  })
})

describe('format helpers', () => {
  it.each([
    ['ALY-204.3', '204.3'],
    ['DEMO-22', '22'],
    ['', ''],
  ])('shortKey(%s) = %s', (key, out) => expect(shortKey(key)).toBe(out))
  it('shortKey tolerates null', () => expect(shortKey(null)).toBe(''))
  it('labels', () => {
    expect(stateLabel('waiting_input')).toBe('waiting for you')
    expect(stateLabel('weird')).toBe('weird')
    expect(stateLabel('constructor')).toBe('constructor')
    expect(roleLabel('toString', 'general-purpose')).toBe('general-purpose')
    expect(roleLabel('mothership', 'x')).toBe('Commander')
    expect(roleLabel(null, 'general-purpose')).toBe('general-purpose')
    expect(roleLabel(null, null)).toBe('subagent')
    expect(roleLabel('toString', null)).toBe('subagent')
    expect(roleLabel('pilot', null)).toBe('Engineer')
  })
})

describe('runs without a short id (ALY-209 BR-02)', () => {
  it('sort after every run with an id, in a stable order', () => {
    const t = '2026-10-20T12:00:00.000Z'
    const runs = [
      makeLiveRun({ id: 'n1', shortId: null, lastEventAt: t }),
      makeLiveRun({ id: 'z', shortId: 'ffff', lastEventAt: t }),
      makeLiveRun({ id: 'n2', shortId: null, lastEventAt: t }),
      makeLiveRun({ id: 'a', shortId: 'aaaa', lastEventAt: t }),
    ]
    expect(orderRuns(runs).map((r) => r.id)).toEqual(['a', 'z', 'n1', 'n2'])
    const ended = makeLiveRun({ id: 'e', shortId: 'eeee', role: 'session', endedAt: t, endReason: 'clear', lastEventAt: t })
    expect(orderRuns([makeLiveRun({ id: 'n', shortId: null, attention: 'error' }), ended]).map((r) => r.id)).toEqual(['e', 'n'])
    expect(orderRuns([...runs].reverse()).map((r) => r.id)).toEqual(['a', 'z', 'n2', 'n1'])
  })
})

describe('rank and order', () => {
  it.each<[string, Partial<LiveRun>, number]>([
    ['bridge', {}, 0],
    ['bridge attention', { attention: 'error' }, -1],
    ['session', { role: 'session' }, 2],
    ['session attention', { role: 'session', attention: 'needs_you' }, 1],
    ['ended bridge', { ...ended }, 4],
    ['ended session', { role: 'session', ...ended }, 6],
    ['ended by state only', { state: 'ended' }, 4],
    ['ended bridge attention', { ...ended, attention: 'blocked' }, 3],
  ])('rank %s', (_n, over, rank) => {
    expect(runRank(makeLiveRun(over))).toBe(rank)
  })

  it('isEnded reads endedAt or state', () => {
    expect(isEnded(makeLiveRun())).toBe(false)
    expect(isEnded(makeLiveRun({ state: 'ended' }))).toBe(true)
  })

  // ALY-264 AC-05, D-15: the base order is rank, then start time ascending (so an arrival appends), then shortId;
  // the last event never moves a card.
  it('orders by rank, then startedAt ascending, then shortId, never by lastEventAt', () => {
    const runs = [
      run('s-old', { role: 'session', startedAt: '2026-10-20T08:00:00.000Z', lastEventAt: '2026-10-20T12:00:00.000Z' }),
      run('end', { ...ended }),
      run('s-att', { role: 'session', attention: 'error' }),
      run('b-b', { startedAt: '2026-10-20T10:05:00.000Z', lastEventAt: '2026-10-20T12:01:00.000Z' }),
      run('b-a', { startedAt: '2026-10-20T10:05:00.000Z', lastEventAt: '2026-10-20T12:00:00.000Z' }),
      run('b-new', { startedAt: '2026-10-20T10:09:00.000Z', lastEventAt: '2026-10-20T12:30:00.000Z' }),
      run('b-old', { startedAt: '2026-10-20T09:00:00.000Z', lastEventAt: '2026-10-20T10:00:00.000Z' }),
      run('b-att', { attention: 'needs_you', startedAt: '2026-10-20T11:00:00.000Z' }),
    ]
    // s-att has rank 1 and ties nothing with rank 0 runs; s-old rank 2; end rank 4
    expect(orderRuns(runs).map((r) => r.id)).toEqual(['b-att', 'b-old', 'b-a', 'b-b', 'b-new', 's-att', 's-old', 'end'])
  })

  it('does not move a run when only its last event changes', () => {
    const a = run('aaaa', { startedAt: '2026-10-20T09:00:00.000Z', lastEventAt: '2026-10-20T09:00:00.000Z' })
    const b = run('bbbb', { startedAt: '2026-10-20T10:00:00.000Z', lastEventAt: '2026-10-20T10:00:00.000Z' })
    expect(orderRuns([a, b]).map((r) => r.id)).toEqual(['aaaa', 'bbbb'])
    expect(orderRuns([{ ...a, lastEventAt: '2026-10-20T08:00:00.000Z' }, { ...b, lastEventAt: '2026-10-20T13:00:00.000Z' }]).map((r) => r.id)).toEqual(['aaaa', 'bbbb'])
    expect(compareRuns(a, b)).toBeLessThan(0)
  })

  it('treats an unreadable startedAt as the epoch, still ordered and antisymmetric', () => {
    const bad = run('bad1', { startedAt: 'nope' })
    const good = run('good', { startedAt: '2026-10-20T09:00:00.000Z' })
    expect(orderRuns([good, bad]).map((r) => r.id)).toEqual(['bad1', 'good'])
    expect(compareRuns(bad, good)).toBe(-compareRuns(good, bad))
  })

  it('does not mutate its input and compareRuns is antisymmetric on ties', () => {
    const a = run('a')
    const b = run('b')
    const input = [b, a]
    expect(orderRuns(input).map((r) => r.id)).toEqual(['a', 'b'])
    expect(input.map((r) => r.id)).toEqual(['b', 'a'])
    expect(compareRuns(a, b)).toBe(-compareRuns(b, a))
    expect(compareRuns(a, a)).toBe(0)
  })

  it('never recomputes attention: a blocked-looking idle bridge without the field keeps rank 0', () => {
    expect(runRank(makeLiveRun({ state: 'idle', noteCode: 'frontier_blocked', attention: null }))).toBe(0)
  })
})

describe('level and task view', () => {
  it.each<[string, LiveSpecTask[], number, number, number]>([
    ['empty spec', [], 0, 0, 0],
    ['all cancelled', [task('a', 'cancelled')], 0, 0, 0],
    ['cancelled excluded', [task('a', 'done'), task('b', 'cancelled'), task('c', 'todo')], 1, 2, 0.5],
    ['all done', [task('a', 'done'), task('b', 'done')], 2, 2, 1],
    ['none done', [task('a', 'in_review'), task('b', 'in_progress')], 0, 2, 0],
  ])('%s', (_n, tasks, done, total, ratio) => {
    expect(specLevel({ tasks })).toEqual({ done, total, ratio })
  })

  it.each<[LiveTaskStatus, boolean, string]>([
    ['todo', true, 'blocked'],
    ['todo', false, 'todo'],
    ['in_progress', true, 'in_progress'],
    ['in_review', true, 'in_review'],
    ['done', true, 'done'],
    ['cancelled', true, 'cancelled'],
  ])('taskView(%s, blocked=%s) = %s', (status, blocked, view) => {
    expect(taskView({ status, blocked })).toBe(view)
  })

  it('runLevel is null without a readable spec', () => {
    const snap = makeLiveSnapshot()
    const specs = specsByKey(snap)
    expect(runLevel(snap.runs[0], specs)?.total).toBe(1)
    expect(runLevel(run('x', { binding: null }), specs)).toBeNull()
    expect(runLevel(run('x', { binding: { hidden: true } }), specs)).toBeNull()
    const other = run('x', {
      binding: { epic: null, spec: { key: 'NOPE-1', title: 't' }, taskKey: null, source: 's' },
    })
    expect(runLevel(other, specs)).toBeNull()
  })
})

// ALY-264 AC-06 (amended), D-01 app clause: "working on" is the strong binding's spec
// (`run.binding.spec`, launch or task_start); `specKeys[0]` only when the binding has no spec (null, hidden or an
// invalid key); "no spec" only when both are empty. A spec the session only read never takes over.
describe('working on (ALY-264 AC-06)', () => {
  const bound = { binding: makeLiveRun().binding }
  const boundTo = (key: string) => ({ binding: { epic: null, spec: { key, title: key }, taskKey: null, source: 'launch' } })

  it('is the bound spec even when specKeys[0] differs', () => {
    const r = run('x', { ...bound, specKeys: ['ALY-7', 'ALY-2'] })
    expect(workingOnKey(r)).toBe('ALY-2')
    expect(workingOnKey(run('x', { ...boundTo('ALY-11'), specKeys: ['ALY-7'] }))).toBe('ALY-11')
    // runSpecKeys keeps the API order; sessionSpecKeys (strip line, peek) leads with the working-on spec.
    expect(runSpecKeys(r)).toEqual(['ALY-7', 'ALY-2'])
  })

  it("a read of ALY-263 in the middle of an ALY-264 mission does not take over", () => {
    // The real API order: the read is the latest touch, so it comes first; the strong binding stays the mission.
    const r = run('x', { ...boundTo('ALY-264'), specKeys: ['ALY-263', 'ALY-264'] })
    expect(workingOnKey(r)).toBe('ALY-264')
  })

  it('is the bound spec when specKeys is empty or absent', () => {
    expect(workingOnKey(run('x', { ...bound, specKeys: [] }))).toBe('ALY-2')
    expect(workingOnKey(run('x', bound))).toBe('ALY-2')
    expect(runSpecKeys(run('x', { ...bound, specKeys: [] }))).toEqual([])
    expect(runSpecKeys(run('x', bound))).toEqual(['ALY-2'])
  })

  it('falls back to specKeys[0] when the binding has no spec: null, hidden or an invalid key', () => {
    expect(workingOnKey(run('x', { binding: null, specKeys: ['ALY-7', 'ALY-2'] }))).toBe('ALY-7')
    expect(workingOnKey(run('x', { binding: { hidden: true }, specKeys: ['ALY-7', 'ALY-2'] }))).toBe('ALY-7')
    expect(workingOnKey(run('x', { ...boundTo('<b>x</b>'), specKeys: ['ALY-7'] }))).toBe('ALY-7')
    expect(workingOnKey(run('x', { ...boundTo('ALY-2.1'), specKeys: ['ALY-7'] }))).toBe('ALY-7')
    expect(workingOnKey(run('x', { ...boundTo('__proto__'), specKeys: [] }))).toBeNull()
  })

  it('is null ("no spec") only when both are empty', () => {
    expect(workingOnKey(run('x', { binding: null, specKeys: [] }))).toBeNull()
    expect(workingOnKey(run('x', { binding: null }))).toBeNull()
    expect(workingOnKey(run('x', { binding: { hidden: true } }))).toBeNull()
    expect(workingOnKey(run('x', { binding: { hidden: true }, specKeys: [] }))).toBeNull()
  })

  it('sessionSpecKeys leads with the working-on spec, keeps a bound spec specKeys lacks, and is empty only when both are', () => {
    expect(sessionSpecKeys(run('x', { ...boundTo('ALY-264'), specKeys: ['ALY-263', 'ALY-264'] }))).toEqual(['ALY-264', 'ALY-263'])
    expect(sessionSpecKeys(run('x', { ...boundTo('ALY-5'), specKeys: [] }))).toEqual(['ALY-5'])
    expect(sessionSpecKeys(run('x', { ...boundTo('ALY-9'), specKeys: ['ALY-7', 'ALY-8'] }))).toEqual(['ALY-9', 'ALY-7', 'ALY-8'])
    expect(sessionSpecKeys(run('x', { binding: null, specKeys: ['ALY-7', 'ALY-2'] }))).toEqual(['ALY-7', 'ALY-2'])
    expect(sessionSpecKeys(run('x', { binding: { hidden: true }, specKeys: [] }))).toEqual([])
    expect(sessionSpecKeys(run('x', { binding: null, specKeys: [] }))).toEqual([])
  })

  it('skips specKeys that are not spec keys, and is null when none is left', () => {
    expect(workingOnKey(run('x', { binding: null, specKeys: ['<b>', 'ALY-3.1', 'ALY-9'] }))).toBe('ALY-9')
    expect(workingOnKey(run('x', { binding: null, specKeys: ['bad', '__proto__'] }))).toBeNull()
  })
})

describe('sessionLine', () => {
  it.each<[string, Partial<LiveRun>, string]>([
    [
      'working bridge with task, crew and tool',
      {
        mode: 'mission',
        tool: 'Edit',
        subagents: [makeLiveSubagent(), makeLiveSubagent({ id: 's2' }), makeLiveSubagent({ id: 's3', state: 'ended' })],
      },
      'working · bridge mission · 2.1 · 2 crew out · Edit',
    ],
    ['bridge without mode', { binding: null }, 'working · bridge'],
    ['plain session', { role: 'session', binding: null, tool: 'Bash' }, 'working · Bash'],
    [
      'waiting shows the note, not the tool',
      { role: 'session', binding: null, state: 'waiting_input', noteCode: 'permission', tool: 'Bash' },
      'waiting for you · permission',
    ],
    ['idle without note', { role: 'session', binding: null, state: 'idle', tool: 'Bash' }, 'idle'],
    [
      'error with note',
      { role: 'session', binding: null, state: 'error', noteCode: 'boom' },
      'error · boom',
    ],
    [
      'ended run says ended',
      { role: 'session', binding: null, ...ended, state: 'working', tool: 'Bash' },
      'ended · Bash',
    ],
    ['hidden binding has no task', { role: 'session', binding: { hidden: true } }, 'working'],
  ])('%s', (_n, over, line) => {
    expect(sessionLine(makeLiveRun(over))).toBe(line)
  })
})

describe('whoIsOnTask', () => {
  it('running subagent beats the bound live run; ended runs and ended subagents do not count', () => {
    const runs = [
      run('r1', {
        agentKind: 'claude-code',
        subagents: [
          makeLiveSubagent({ taskKey: 'ALY-2.1', role: 'pilot' }),
          makeLiveSubagent({ id: 'e', taskKey: 'ALY-2.9', state: 'ended' }),
          makeLiveSubagent({ id: 'n', taskKey: null }),
          makeLiveSubagent({ id: 'u', taskKey: 'ALY-2.4', role: null, type: 'Explore' }),
        ],
      }),
      run('r2', {
        role: 'session',
        agentKind: 'codex',
        binding: {
          epic: null,
          spec: { key: 'ALY-2', title: 's' },
          taskKey: 'ALY-2.1',
          source: 'x',
        },
      }),
      run('r3', {
        role: 'session',
        agentKind: 'codex',
        binding: {
          epic: null,
          spec: { key: 'ALY-2', title: 's' },
          taskKey: 'ALY-2.2',
          source: 'x',
        },
      }),
      run('r4', {
        ...ended,
        binding: {
          epic: null,
          spec: { key: 'ALY-2', title: 's' },
          taskKey: 'ALY-2.3',
          source: 'x',
        },
      }),
    ]
    expect(whoIsOnTask(runs)).toEqual({
      'ALY-2.1': 'engineer · r1',
      'ALY-2.4': 'scout · r1',
      'ALY-2.2': 'codex · r3',
    })
  })

  it('ignores running subagents of ended runs', () => {
    const runs = [run('r1', { ...ended, subagents: [makeLiveSubagent({ taskKey: 'ALY-2.7', state: 'running' })] })]
    expect(whoIsOnTask(runs)).toEqual({})
  })

  it('is empty for an empty snapshot', () => {
    expect(whoIsOnTask([])).toEqual({})
  })
})

describe('clockTime (ALY-259.5 row times, "as of HH:MM")', () => {
  it('formats an ISO instant or epoch ms as local HH:MM, null when missing or not a date', () => {
    const local = new Date(2026, 0, 5, 9, 4, 30)
    expect(clockTime(local.getTime())).toBe('09:04')
    expect(clockTime(local.toISOString())).toBe('09:04')
    expect(clockTime(new Date(2026, 0, 5, 14, 32).getTime())).toBe('14:32')
    for (const bad of [null, undefined, '', 'nope', Number.NaN]) expect(clockTime(bad)).toBeNull()
  })
})

// ALY-264 AC-05, D-15: while the strip is held (pointer over it or keyboard focus-visible inside), the previous id
// order is kept for the runs still in the snapshot (with their new data), arrivals append in base order and a run
// that ended keeps its slot; released, the base order comes back. No state machine: a pure function of its inputs.
describe('stableOrder (AC-05, D-15)', () => {
  const at = (h: number) => `2026-10-20T${String(h).padStart(2, '0')}:00:00.000Z`
  const a = run('aaaa', { startedAt: at(8) })
  const b = run('bbbb', { startedAt: at(9) })
  const c = run('cccc', { startedAt: at(10) })
  const ids = (runs: readonly LiveRun[]) => runs.map((r) => r.id)

  it('is the base order when not frozen, whatever the previous ids', () => {
    expect(ids(stableOrder(null, [c, a, b], false))).toEqual(['aaaa', 'bbbb', 'cccc'])
    expect(ids(stableOrder(['cccc', 'bbbb', 'aaaa'], [c, a, b], false))).toEqual(['aaaa', 'bbbb', 'cccc'])
  })

  it('is the base order when frozen without previous ids (the hold starts from what is shown)', () => {
    expect(ids(stableOrder(null, [c, b, a], true))).toEqual(['aaaa', 'bbbb', 'cccc'])
  })

  it('keeps the previous order when a rank change would move a card, with the new data', () => {
    const cNeeds = { ...c, attention: 'needs_you' as const, state: 'waiting_input' as const }
    expect(ids(orderRuns([a, b, cNeeds]))).toEqual(['cccc', 'aaaa', 'bbbb'])
    const held = stableOrder(['aaaa', 'bbbb', 'cccc'], [a, b, cNeeds], true)
    expect(ids(held)).toEqual(['aaaa', 'bbbb', 'cccc'])
    expect(held[2]).toBe(cNeeds)
  })

  it('appends arrivals at the end in base order', () => {
    const d = run('dddd', { startedAt: at(11) })
    const early = run('eeee', { startedAt: at(7), attention: 'needs_you' })
    expect(ids(stableOrder(['cccc', 'aaaa'], [a, c, d, early], true))).toEqual(['cccc', 'aaaa', 'eeee', 'dddd'])
  })

  it('keeps an ended run in its slot while frozen and moves it on release', () => {
    const aEnded = { ...a, ...ended, state: 'ended' as const }
    expect(ids(stableOrder(['aaaa', 'bbbb', 'cccc'], [aEnded, b, c], true))).toEqual(['aaaa', 'bbbb', 'cccc'])
    expect(ids(stableOrder(['aaaa', 'bbbb', 'cccc'], [aEnded, b, c], false))).toEqual(['bbbb', 'cccc', 'aaaa'])
  })

  it('drops ids that are no longer in the snapshot and ignores repeated ids', () => {
    expect(ids(stableOrder(['zzzz', 'cccc', 'cccc', 'aaaa'], [a, c], true))).toEqual(['cccc', 'aaaa'])
    expect(stableOrder(['aaaa'], [], true)).toEqual([])
  })

  it('does not mutate its inputs', () => {
    const prev = ['bbbb', 'aaaa']
    const runs = [a, b]
    stableOrder(prev, runs, true)
    stableOrder(prev, runs, false)
    expect(prev).toEqual(['bbbb', 'aaaa'])
    expect(ids(runs)).toEqual(['aaaa', 'bbbb'])
  })
})

// ALY-264 AC-27, BR-01, D-11 (Q-01, Q-03): one session chip for the root, the card, the strip and the now marker.
describe('sessionChip (ALY-264 AC-27, BR-01)', () => {
  const crew = (n: number) => Array.from({ length: n }, (_, i) => makeLiveSubagent({ id: `c${i}`, state: 'running' }))
  const finished = [makeLiveSubagent({ id: 'done', state: 'ended', endedAt: '2026-10-20T12:05:00.000Z' })]
  const chip = (over: Partial<LiveRun>) => {
    const c = sessionChip(makeLiveRun(over))
    return `${c.kind}|${c.label}|${c.tone}`
  }

  // state x crew out 0 / 1 / 2 in a live run.
  it.each([
    ['working', 0, 'working|▶ working|accent'],
    ['working', 1, 'crew_out|▶ crew out 1|accent'],
    ['working', 2, 'crew_out|▶ crew out 2|accent'],
    ['idle', 0, 'working|▶ working|accent'],
    ['idle', 1, 'crew_out|▶ crew out 1|accent'],
    ['started', 0, 'working|▶ working|accent'],
    ['started', 2, 'crew_out|▶ crew out 2|accent'],
    ['waiting_input', 0, 'needs_you|? needs you|warn'],
    ['waiting_input', 1, 'needs_you|? needs you|warn'],
    ['waiting_input', 2, 'needs_you|? needs you|warn'],
    ['error', 0, 'error|✕ error|red'],
    ['error', 2, 'error|✕ error|red'],
  ] as const)('%s with %i crew out reads %s', (state, n, expected) => {
    expect(chip({ state, subagents: [...crew(n), ...finished] })).toBe(expected)
  })

  it('never reads idle: an idle plain session reads working (Q-03)', () => {
    expect(chip({ role: 'session', binding: null, state: 'idle', subagents: [] })).toBe('working|▶ working|accent')
  })

  it('reads ended once the run ended, whatever its state; an orphan running step never keeps it active', () => {
    const endedAt = '2026-10-20T13:00:00.000Z'
    for (const state of ['working', 'idle', 'waiting_input', 'error', 'ended'] as const) {
      expect(chip({ state, endedAt, endReason: 'clear', subagents: crew(2) })).toBe('ended|✓ ended|muted')
    }
    expect(chip({ state: 'ended', endedAt: null, subagents: crew(1) })).toBe('ended|✓ ended|muted')
  })

  it('reads working for an unknown state code and never renders it', () => {
    const c = sessionChip(makeLiveRun({ state: '<b>x</b>' as LiveRun['state'], subagents: [] }))
    expect(c.label).toBe('▶ working')
    expect(`${c.glyph} ${c.word}`).toBe(c.label)
  })

  it('splits the label into glyph and word', () => {
    expect(sessionChip(makeLiveRun({ subagents: crew(3) }))).toMatchObject({ glyph: '▶', word: 'crew out 3', label: '▶ crew out 3' })
    expect(sessionChip(makeLiveRun({ state: 'waiting_input' }))).toMatchObject({ glyph: '?', word: 'needs you' })
  })

  // ALY-284 AC-19: `stageShort` is the mission's word; every chip above it keeps ALY-264 AC-27's precedence.
  describe('the captain chip (ALY-284 AC-19, C-04)', () => {
    const withStage = (over: Partial<LiveRun>, stage?: string | null) => {
      const c = sessionChip(makeLiveRun(over), stage)
      return `${c.kind}|${c.label}|${c.tone}`
    }
    const endedAt = '2026-10-20T13:00:00.000Z'

    it.each(['planning', 'building', 'between steps', 'final gates', 'PR #38 open'])('reads "▶ commander · %s" with no step running', (stage) => {
      expect(withStage({ state: 'working', subagents: finished }, stage)).toBe(`captain|▶ commander · ${stage}|accent`)
    })

    it('reads the captain from an idle run too: never idle', () => {
      expect(withStage({ state: 'idle', subagents: [] }, 'planning')).toBe('captain|▶ commander · planning|accent')
    })

    it.each([
      ['ended', { state: 'working', endedAt, subagents: crew(1) }, 'ended|✓ ended|muted'],
      ['error', { state: 'error', subagents: crew(1) }, 'error|✕ error|red'],
      ['needs you', { state: 'waiting_input', subagents: crew(1) }, 'needs_you|? needs you|warn'],
      ['crew out', { state: 'working', subagents: crew(2) }, 'crew_out|▶ crew out 2|accent'],
    ] as const)('%s keeps its place above it', (_name, over, expected) => {
      expect(withStage({ ...over, subagents: [...over.subagents] }, 'planning')).toBe(expected)
    })

    it.each([[undefined], [null], ['']])('no stage (%s) is no mission: "▶ working"', (stage) => {
      expect(withStage({ state: 'working', subagents: [] }, stage)).toBe('working|▶ working|accent')
    })

    it('splits it into glyph and word as every other chip', () => {
      expect(sessionChip(makeLiveRun({ subagents: [] }), 'final gates')).toMatchObject({ glyph: '▶', word: 'commander · final gates' })
    })
  })
})

// ALY-264 AC-28, D-06, D-17: "<calls> crew calls · <actions> actions" from the merged entries.
describe('cardStats (ALY-264 AC-28)', () => {
  const trail = (count: number | null): LiveTrail => ({ items: [], verbs: [], count })
  const seg = (id: string, over: Partial<TimelineCrewEntry> = {}): TimelineEntry => ({
    kind: 'crew', id, at: '2026-10-20T12:00:00.000Z', startKnown: true, endedAt: null, active: true, role: 'pilot', roleLabel: 'Pilot',
    taskKey: null, start: null, progress: null, result: null, template: { start: 'Pilot started', result: null }, chips: [], next: null, ...over,
  })
  const task: TimelineEntry = { kind: 'task', id: 't', at: '2026-10-20T12:00:00.000Z', taskKey: 'ALY-2.1', from: 'todo', to: 'in_progress', text: 'x' }
  const state: TimelineEntry = { kind: 'state', id: 's', roleLabel: 'Commander', at: '2026-10-20T12:00:00.000Z', taskKey: null, text: 'state error', chip: null }

  it('counts crew step segments only (task and state rows are not calls) and sums the trail counts', () => {
    const entries = [seg('a#0', { trail: trail(3) }), task, seg('a#1', { segment: 1, trail: trail(4) }), state, seg('b#0', { trail: null })]
    expect(cardStats(entries)).toEqual({ calls: 3, actions: 7 })
  })

  it('counts a trail with an unknown count as 0 while another count is known', () => {
    expect(cardStats([seg('a#0', { trail: trail(null) }), seg('b#0', { trail: trail(2) })])).toEqual({ calls: 2, actions: 2 })
  })

  it('adds the run-level trail (main-session tools), as the boards do', () => {
    expect(cardStats([seg('a#0', { trail: trail(2) })], trail(5))).toEqual({ calls: 1, actions: 7 })
    expect(cardStats([], trail(4))).toEqual({ calls: 0, actions: 4 })
  })

  it('leaves actions unknown (null) when no count is known: without activity there is no count (D-17)', () => {
    expect(cardStats([])).toEqual({ calls: 0, actions: null })
    expect(cardStats([seg('a#0'), seg('b#0', { trail: null }), task], null)).toEqual({ calls: 2, actions: null })
    expect(cardStats([seg('a#0', { trail: trail(null) })], trail(null))).toEqual({ calls: 1, actions: null })
  })

  it('counts 0 actions when the known counts are 0', () => {
    expect(cardStats([seg('a#0', { trail: trail(0) })])).toEqual({ calls: 1, actions: 0 })
  })
})

// ALY-286 LV-157: the card's action count keeps its value when the session ends (the run-ended delta nulls `run.trail`).
describe('sessionCardStats (ALY-286 LV-157)', () => {
  const trail = (count: number | null): LiveTrail => ({ items: [], verbs: [], count })
  const crew = (id: string, count: number): TimelineEntry => ({
    kind: 'crew', id, at: '2026-10-20T12:00:00.000Z', startKnown: true, endedAt: null, active: true, role: 'pilot', roleLabel: 'Pilot',
    taskKey: null, start: null, progress: null, result: null, template: { start: 'Pilot started', result: null }, chips: [], next: null, trail: trail(count),
  })
  const page = (runTrail: LiveTrail | null): LiveEventsPage => ({ events: [], nextBefore: null, runTrail })
  const entries = [crew('a#0', 30), crew('b#0', 17)]

  it('keeps the Commander actions from the stored run trail after the end (134, not 47)', () => {
    const ended = run('r1', { state: 'ended', trail: null })
    expect(sessionCardStats(entries, [page(trail(87))], ended)).toEqual({ calls: 2, actions: 134 })
  })

  it('does not count the captain twice while the run lives (stored and pushed trails overlap)', () => {
    const live = run('r1', { trail: trail(87) })
    expect(sessionCardStats(entries, [page(trail(87))], live)).toEqual({ calls: 2, actions: 134 })
    expect(sessionCardStats(entries, [], live)).toEqual({ calls: 2, actions: 134 })
  })
})

// ALY-264 AC-28, D-11: "<n> idle/working flips hidden" only when stateFlips > 0.
describe('flipsHidden (ALY-264 AC-28, D-11)', () => {
  it.each([
    [undefined, null],
    [null, null],
    [0, null],
    [-2, null],
    [Number.NaN, null],
    [1, 1],
    [12, 12],
  ])('stateFlips %s -> %s', (stateFlips, expected) => {
    expect(flipsHidden(makeLiveRun({ stateFlips }))).toBe(expected)
  })
})
