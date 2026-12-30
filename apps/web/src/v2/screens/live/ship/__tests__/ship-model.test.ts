// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LIVE_SUBAGENT_ROLES, type LiveEvent, type LiveRun, type LiveSpec, type LiveStep, type LiveSubagent, type LiveTrail } from '@/types/live.types'
import { makeLiveEvent, makeLiveRun, makeLiveSpec, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import { mergeTimeline, type TimelineEntry } from '../../model/timeline'
import { eventsFrom, type ShipEvent, type ShipInput } from '../model/ship-events'
import { buildShipModel, sessionMs } from '../model/ship-model'
import { SHIP_ROLE_IDS, runShipGates, shipGateOf, shipRoleOf, stepGateOf } from '../model/ship-roles'
import { CONTRACT_ENDED_RUN, CONTRACT_LIVE_RUN, CONTRACT_PAGE, CONTRACT_PLAIN_RUN, CONTRACT_SPECS, fieldsBeyondContract } from './fixtures/aly-262-contract'

// ALY-267.15: the pure ship model (AC-54, AC-55, AC-70, BR-01, D-05, D-10, D-11, D-23).

const GOLDENS = join(import.meta.dirname, '../../model/__tests__/goldens')
const readGolden = <T,>(file: string) => JSON.parse(readFileSync(join(GOLDENS, file), 'utf8')) as T

describe('role table (D-23)', () => {
  it('knows every role id of the API, and the plain session', () => {
    expect([...SHIP_ROLE_IDS].sort()).toEqual([...LIVE_SUBAGENT_ROLES, 'session'].sort())
  })

  it.each([
    ['pilot', null, 'pilot'],
    ['Pilot', null, 'pilot'],
    ['SHIELD', 'recon', 'shield'],
    [null, 'Recon', 'recon'],
    ['not-a-role', 'medic', 'medic'],
    ['session', null, 'session'],
    ['mothership', null, 'mothership'],
  ])('reads role %s, type %s as %s', (role, type, want) => {
    expect(shipRoleOf(role, type)).toBe(want)
  })

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '', ' pilot', 'general-purpose'])(
    'reads as the plain session: %j',
    (value) => {
      expect(shipRoleOf(value, value)).toBe('session')
    },
  )

  it('reads as the plain session: values that are not strings', () => {
    expect(shipRoleOf(null, null)).toBe('session')
    expect(shipRoleOf(undefined, undefined)).toBe('session')
    expect(shipRoleOf(42, { role: 'pilot' })).toBe('session')
  })
})

describe('gates (D-23)', () => {
  it('matches only the exact tokens', () => {
    expect(shipGateOf('SHIELD_CLEAR')).toBe('shield')
    expect(shipGateOf('WATCHER_APPROVED')).toBe('watcher')
  })

  it.each(['shield_clear', 'Shield_Clear', 'SHIELD_CLEAR ', ' WATCHER_APPROVED', 'SHIELD', 'MISSION_COMPLETE', '__proto__', 'constructor', '', null, 1, {}])(
    'refuses %j',
    (token) => {
      expect(shipGateOf(token)).toBeNull()
    },
  )

  it('counts a step gate only for the role that may report it', () => {
    expect(stepGateOf('SHIELD_CLEAR', 'shield')).toBe('shield')
    expect(stepGateOf('WATCHER_APPROVED', 'watcher')).toBe('watcher')
    expect(stepGateOf('SHIELD_CLEAR', 'pilot')).toBeNull()
    expect(stepGateOf('WATCHER_APPROVED', 'shield')).toBeNull()
    expect(stepGateOf('SHIELD_CLEAR', 'session')).toBeNull()
  })

  it('reads run.gates by exact equality, as tokens or as named objects', () => {
    expect(runShipGates(['SHIELD_CLEAR'])).toEqual({ shield: true, watcher: false })
    expect(runShipGates([{ name: 'WATCHER_APPROVED' }, { gate: 'SHIELD_CLEAR' }])).toEqual({ shield: true, watcher: true })
    expect(runShipGates(['shield_clear', 'watcher_approved', { name: 'shield_clear' }, null, 7, []])).toEqual({ shield: false, watcher: false })
    expect(runShipGates('SHIELD_CLEAR')).toEqual({ shield: false, watcher: false })
    expect(runShipGates(undefined)).toEqual({ shield: false, watcher: false })
  })
})

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()
const tAt = (s: number) => T0 + s * 1000

const trailOf = (...items: [number, string][]): LiveTrail => ({
  items: items.map(([s, text]) => ({ at: at(s), text })),
  verbs: [],
  count: items.length,
})

/** One stored step segment: row id `id`, agent `agent`, ended at `end` unless `end` is null. */
function step(id: string, agent: string | null, start: number, end: number | null, over: Partial<LiveStep> = {}): LiveStep {
  return makeLiveStep({
    key: id,
    id,
    agentKey: agent,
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

const event = (over: Partial<LiveEvent>): LiveEvent => makeLiveEvent({ runId: 'run-1', subId: null, role: null, taskKey: null, desc: null, ...over })
const askRow = (id: string, s: number) => event({ id, kind: 'state', at: at(s), createdAt: at(s), state: 'waiting_input' })
const moveRow = (id: string, s: number, taskKey: string, from: LiveEvent['from'], to: LiveEvent['to']) =>
  event({ id, kind: 'task', at: at(s), createdAt: at(s), taskKey, from, to })

interface ScriptOver {
  run?: Partial<LiveRun>
  steps?: LiveStep[] | null
  events?: LiveEvent[]
  tail?: LiveEvent[]
  specs?: LiveSpec[]
  subagents?: LiveSubagent[]
}

/** The real merge builds the entries, as the host does. `steps: null` is an API without `steps[]`. */
function script({ run: runOver = {}, steps = [], events = [], tail = [], specs = [], subagents = [] }: ScriptOver = {}): ShipInput {
  const run = makeLiveRun({ startedAt: at(0), subagents, ...runOver })
  const page = { events, nextBefore: null, ...(steps === null ? {} : { steps }) }
  return { run, entries: mergeTimeline({ pages: [page], tail, run }), specs }
}

const brief = (events: readonly ShipEvent[]) => events.map((e) => `${e.kind}@${(e.t - T0) / 1000}`)

describe('eventsFrom', () => {
  it('turns a step into its start, phrases and stop', () => {
    const events = eventsFrom(script({ steps: [step('s1', 'a1', 0, 30, { trail: trailOf([10, 'Read a file'], [20, 'Run the tests']) })] }))
    expect(brief(events)).toEqual(['start@0', 'phrase@10', 'phrase@20', 'stop@30'])
    expect(events[0]).toMatchObject({ kind: 'start', agent: 'a1', stepKey: 's1', role: 'pilot', taskKey: 'ALY-2.1', segment: 0, i: 0 })
    expect(events[1]).toMatchObject({ kind: 'phrase', agent: 'a1', stepKey: 's1', text: 'Read a file' })
    expect(events[3]).toMatchObject({ kind: 'stop', agent: 'a1', stepKey: 's1', gate: null, next: null, short: '✓' })
  })

  it('leaves a running step open', () => {
    expect(brief(eventsFrom(script({ steps: [step('s1', 'a1', 0, null)] })))).toEqual(['start@0'])
  })

  it('reports the gate, next and short of a stop', () => {
    const steps = [step('s1', 'a1', 0, 30, { role: 'shield', gate: 'SHIELD_CLEAR', next: 'mothership' })]
    expect(eventsFrom(script({ steps }))[1]).toMatchObject({ kind: 'stop', gate: 'shield', next: 'mothership', short: '✓ CLEAR' })
  })

  it('ignores a gate reported by the wrong role or on a running step', () => {
    const wrong = [step('s1', 'a1', 0, 30, { role: 'pilot', gate: 'SHIELD_CLEAR' })]
    expect(eventsFrom(script({ steps: wrong }))[1]).toMatchObject({ kind: 'stop', gate: null })
    const running = [step('s1', 'a1', 0, null, { role: 'shield', gate: 'SHIELD_CLEAR' })]
    expect(eventsFrom(script({ steps: running })).map((e) => e.kind)).toEqual(['start'])
  })

  it('counts phrases the API no longer serves on the start', () => {
    const trail: LiveTrail = { items: [{ at: at(10), text: 'Read a file' }], verbs: [{ verb: 'Read', n: 9 }], count: 9 }
    expect(eventsFrom(script({ steps: [step('s1', 'a1', 0, 30, { trail })] }))[0]).toMatchObject({ kind: 'start', hiddenActions: 8 })
  })

  it('cleans phrases again and drops the empty ones', () => {
    const trail = trailOf([10, 'Read\u{202E}file'], [20, '\u{200B}'])
    const input = script({ steps: [step('s1', 'a1', 0, 30)] })
    const entries = input.entries.map((e) => (e.kind === 'crew' ? { ...e, trail } : e))
    const phrases = eventsFrom({ ...input, entries }).filter((e) => e.kind === 'phrase')
    expect(phrases.map((e) => e.text)).toEqual(['Read file'])
  })

  it('keeps a phrase the agent really repeated, with distinct ids', () => {
    const trail = trailOf([10, 'Run the tests'], [10, 'Run the tests'])
    const events = eventsFrom(script({ steps: [step('s1', 'a1', 0, 30, { trail })] }))
    expect(brief(events)).toEqual(['start@0', 'phrase@10', 'phrase@10', 'stop@30'])
    expect(new Set(events.map((e) => e.id)).size).toBe(4)
  })

  it('maps task rows, asks, the PR and the end, in that order at the tail', () => {
    const run = { state: 'ended', endedAt: at(100), pr: 42 }
    const events = eventsFrom(
      script({
        run,
        steps: [step('s1', 'a1', 0, 30)],
        events: [moveRow('m1', 40, 'ALY-2.1', 'in_progress', 'done'), askRow('q1', 50)],
      }),
    )
    expect(brief(events)).toEqual(['start@0', 'stop@30', 'task@40', 'ask@50', 'pr@50', 'end@100'])
    expect(events[2]).toMatchObject({ kind: 'task', taskKey: 'ALY-2.1', from: 'in_progress', to: 'done' })
    expect(events[4]).toMatchObject({ kind: 'pr', pr: 42 })
  })

  it('has no pr event for an invalid number and no end for a live run', () => {
    for (const pr of [0, -1, 1.5, 10000000, null, undefined]) {
      expect(eventsFrom(script({ run: { pr }, steps: [step('s1', 'a1', 0, 30)] })).map((e) => e.kind)).toEqual(['start', 'stop'])
    }
  })

  it('takes the end from the ended row when the run has no end time, after every other event', () => {
    const ended = event({ id: 'e1', kind: 'state', at: at(60), createdAt: at(60), state: 'ended' })
    const events = eventsFrom(script({ run: { state: 'ended' }, steps: [step('s1', 'a1', 0, 30)], events: [ended] }))
    expect(brief(events)).toEqual(['start@0', 'stop@30', 'end@60'])
    const late = eventsFrom(script({ run: { endedAt: at(35) }, steps: [step('s1', 'a1', 0, 30)], events: [moveRow('m1', 40, 'ALY-2.1', 'todo', 'done')] }))
    expect(brief(late)).toEqual(['start@0', 'stop@30', 'task@40', 'end@40'])
  })

  it('emits the session phrases with no agent', () => {
    const events = eventsFrom(script({ run: { role: 'session', trail: trailOf([5, 'Edit a file']) } }))
    expect(brief(events)).toEqual(['phrase@5'])
    expect(events[0]).toMatchObject({ kind: 'phrase', agent: null, text: 'Edit a file' })
  })

  it('numbers the starts in order, whatever the segment', () => {
    const steps = [step('b', 'a2', 10, 20), step('a', 'a1', 0, 5), step('c', 'a1', 30, 40, { segment: 1 })]
    expect(eventsFrom(script({ steps })).flatMap((e) => (e.kind === 'start' ? [[e.stepKey, e.i]] : []))).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ])
  })

  describe('order and idempotency', () => {
    const busy = () =>
      script({
        run: { state: 'ended', endedAt: at(30), pr: 7, trail: trailOf([10, 'Run the checks']) },
        steps: [
          step('a', 'a1', 10, 10, { trail: trailOf([10, 'Read a file'], [10, 'Edit a file'], [10, 'Run the tests']) }),
          step('b', 'a2', 10, 10),
          step('c', 'a3', 10, 20),
          step('d', 'a1', 10, 20, { segment: 1 }),
        ],
        events: [askRow('q1', 10), moveRow('m1', 10, 'ALY-2.1', 'todo', 'in_progress'), moveRow('m2', 10, 'ALY-2.1', 'in_progress', 'done')],
      })

    const orders = (entries: readonly TimelineEntry[]) => [
      [...entries].reverse(),
      [...entries.slice(3), ...entries.slice(0, 3)],
      [...entries.slice(1), entries[0]],
      entries.flatMap((e, i) => (i % 2 ? [e] : [])).concat(entries.flatMap((e, i) => (i % 2 ? [] : [e]))),
    ]

    it('is the same list for any entry order', () => {
      const input = busy()
      const want = eventsFrom(input)
      for (const entries of orders(input.entries)) expect(eventsFrom({ ...input, entries })).toEqual(want)
    })

    it('keeps a stable key with equal times: kind, then step, then trail order', () => {
      const phrases = eventsFrom(busy()).flatMap((e) => (e.kind === 'phrase' && e.agent === 'a1' ? [e.text] : []))
      expect(phrases).toEqual(['Read a file', 'Edit a file', 'Run the tests'])
    })

    it('never moves the order for a duplicate entry', () => {
      const input = busy()
      expect(eventsFrom({ ...input, entries: [...input.entries, ...input.entries] })).toEqual(eventsFrom(input))
    })

    it('is idempotent per event id through the merge', () => {
      const once = script({ steps: [step('s1', 'a1', 0, null)], events: [askRow('q1', 5)] })
      const twice = script({ steps: [step('s1', 'a1', 0, null)], events: [askRow('q1', 5)], tail: [askRow('q1', 5), askRow('q1', 5)] })
      expect(eventsFrom(twice)).toEqual(eventsFrom(once))
    })

    it('gives every event a distinct id', () => {
      const events = eventsFrom(busy())
      expect(new Set(events.map((e) => e.id)).size).toBe(events.length)
    })

    it('keeps the ids of the older events when more arrive', () => {
      const before = eventsFrom(script({ steps: [step('s1', 'a1', 0, null, { trail: trailOf([5, 'Read a file']) })] }))
      const after = eventsFrom(script({ steps: [step('s1', 'a1', 0, 30, { trail: trailOf([5, 'Read a file'], [6, 'Edit a file']) })] }))
      expect(after.map((e) => e.id)).toEqual(expect.arrayContaining(before.map((e) => e.id)))
    })
  })

  describe('bad times', () => {
    const times = (events: readonly ShipEvent[]) => events.map((e) => e.t)
    const sorted = (ts: readonly number[]) => ts.every((t, i) => Number.isFinite(t) && (i === 0 || ts[i - 1] <= t))

    it('clamps a backwards phrase or stop to the step', () => {
      const trail = trailOf([20, 'Read a file'], [5, 'Edit a file'])
      const events = eventsFrom(script({ steps: [step('s1', 'a1', 10, 3, { trail })] }))
      expect(brief(events)).toEqual(['start@10', 'phrase@20', 'phrase@20', 'stop@20'])
    })

    it('starts a resumed segment after the one before it', () => {
      const steps = [step('s1', 'a1', 10, 30), step('s2', 'a1', 20, 40, { segment: 1 })]
      expect(brief(eventsFrom(script({ steps })))).toEqual(['start@10', 'stop@30', 'start@30', 'stop@40'])
    })

    it('holds NaN times on the time before them', () => {
      const trail: LiveTrail = {
        items: [
          { at: at(5), text: 'Read a file' },
          { at: 'not a time', text: 'Edit a file' },
        ],
        verbs: [],
        count: 2,
      }
      const steps = [step('s1', 'a1', 0, 30, { trail, endedAt: 'not a time' })]
      expect(brief(eventsFrom(script({ steps })))).toEqual(['start@0', 'phrase@5', 'phrase@5', 'stop@5'])
    })

    it('falls back to the run start, then to the earliest time, then to 0', () => {
      const input = script({ run: { startedAt: at(3) }, steps: [step('s1', 'a1', 0, 30)] })
      const entries = input.entries.map((e) => ({ ...e, at: 'nope' }))
      expect(eventsFrom({ ...input, entries })[0].t).toBe(tAt(3))
      const noRunStart = { ...input, entries, run: { ...input.run, startedAt: 'nope' } }
      expect(eventsFrom(noRunStart)[0].t).toBe(tAt(30))
      const noTimeAtAll = { ...noRunStart, entries: entries.map((e) => ({ ...e, endedAt: null })) }
      expect(eventsFrom(noTimeAtAll).map((e) => e.t)).toEqual([0, 0])
    })

    it('gives a stop with no end time the run end, else the step time', () => {
      const lost = [step('s1', 'a1', 0, null, { state: 'lost', trail: trailOf([8, 'Read a file']) })]
      expect(brief(eventsFrom(script({ steps: lost })))).toEqual(['start@0', 'phrase@8', 'stop@8'])
      expect(brief(eventsFrom(script({ steps: lost, run: { endedAt: at(50), state: 'ended' } })))).toEqual(['start@0', 'phrase@8', 'stop@50', 'end@50'])
    })

    it('is finite, sorted and repeatable on a bad script', () => {
      const trail: LiveTrail = {
        items: [
          { at: 'nope', text: 'Read a file' },
          { at: at(-5), text: 'Edit a file' },
        ],
        verbs: [],
        count: 2,
      }
      const input = script({
        run: { pr: 9, state: 'ended', endedAt: 'nope' },
        steps: [step('s1', 'a1', 40, 10, { trail }), step('s2', 'a1', 5, 7, { segment: 1 }), step('s3', 'a2', 0, 0, { startedAt: 'nope' })],
        events: [moveRow('m1', 2, 'ALY-2.1', 'todo', 'done'), event({ id: 'q2', kind: 'state', at: 'nope', state: 'waiting_input' })],
      })
      const a = eventsFrom(input)
      expect(sorted(times(a))).toBe(true)
      expect(eventsFrom(input)).toEqual(a)
    })
  })
})

describe('buildShipModel', () => {
  describe('crew (D-11)', () => {
    it('keeps one call per agent id, reused by a later segment', () => {
      const steps = [step('s1', 'a1', 0, 10), step('s2', 'a2', 12, null, { role: 'shield' }), step('s3', 'a1', 20, null, { segment: 1 })]
      const model = buildShipModel(script({ steps }))
      expect([...model.calls.keys()]).toEqual(['a1', 'a2'])
      expect(model.calls.get('a1')).toMatchObject({ agent: 'a1', role: 'pilot', segment: 1, i: 2, running: true, startedAt: tAt(20), endedAt: null })
      expect(model.running).toEqual(['a2', 'a1'])
      expect(model.ended).toEqual([])
    })

    it('moves an agent to ended only when no segment is open', () => {
      const steps = [step('s1', 'a1', 0, 10), step('s2', 'a2', 12, 30, { role: 'shield' }), step('s3', 'a1', 20, 40, { segment: 1 })]
      expect(buildShipModel(script({ steps }), 3)).toMatchObject({ running: ['a2'], ended: ['a1'] })
      expect(buildShipModel(script({ steps }), 4)).toMatchObject({ running: ['a2', 'a1'], ended: [] })
      expect(buildShipModel(script({ steps }))).toMatchObject({ running: [], ended: ['a1', 'a2'] })
    })

    it('holds a start and stop that arrive in one batch', () => {
      const model = buildShipModel(script({ steps: [step('s1', 'a1', 5, 5)] }))
      expect(model).toMatchObject({ running: [], ended: ['a1'] })
    })

    it('holds 30 parallel crew', () => {
      const steps = Array.from({ length: 30 }, (_, n) => step(`s${n}`, `a${n}`, 1, null))
      expect(buildShipModel(script({ steps })).running).toHaveLength(30)
    })

    it('keys hostile agent ids as plain Map keys', () => {
      const steps = [step('s1', '__proto__', 0, null), step('s2', 'constructor', 1, null)]
      const model = buildShipModel(script({ steps }))
      expect(model.running).toEqual(['__proto__', 'constructor'])
      expect(model.calls.get('__proto__')).toMatchObject({ agent: '__proto__' })
      expect(({} as Record<string, unknown>).agent).toBeUndefined()
    })

    it('falls back to the step when the agent id is unknown', () => {
      expect([...buildShipModel(script({ steps: [step('s1', null, 0, null)] })).calls.keys()]).toEqual(['s1'])
    })

    it('reads the raw role of a subagent the merge could not name', () => {
      const subagents = [makeLiveSubagent({ id: 's1', role: 'Medic', type: null, agentKey: 'a1' })]
      expect(buildShipModel(script({ steps: null, subagents })).calls.get('a1')?.role).toBe('medic')
    })

    it('draws an unknown role as the plain session', () => {
      const steps = [step('s1', 'a1', 0, null, { role: 'not-a-role', type: 'general-purpose' })]
      expect(buildShipModel(script({ steps })).calls.get('a1')?.role).toBe('session')
    })

    it('keeps the newest phrase, reset by a new segment', () => {
      const steps = [
        step('s1', 'a1', 0, 10, { trail: trailOf([2, 'Read a file'], [4, 'Run the tests']) }),
        step('s2', 'a1', 20, null, { segment: 1 }),
      ]
      expect(buildShipModel(script({ steps }), 4).calls.get('a1')).toMatchObject({ phrase: 'Run the tests' })
      expect(buildShipModel(script({ steps })).calls.get('a1')).toMatchObject({ phrase: null })
    })

    it('is empty before anything happened', () => {
      expect(buildShipModel(script())).toMatchObject({
        running: [],
        ended: [],
        gates: { shield: false, watcher: false },
        pr: null,
        sessionEnded: false,
        needsYou: false,
        clock: 0,
      })
    })
  })

  describe('gates (D-23)', () => {
    const shield = step('s1', 'a1', 0, 10, { role: 'shield', gate: 'SHIELD_CLEAR' })
    const watcher = step('s2', 'a2', 12, 20, { role: 'watcher', gate: 'WATCHER_APPROVED' })

    it('takes them from a stopped step', () => {
      expect(buildShipModel(script({ steps: [shield, watcher] })).gates).toEqual({ shield: true, watcher: true })
      expect(buildShipModel(script({ steps: [shield, watcher] }), 1).gates).toEqual({ shield: false, watcher: false })
      expect(buildShipModel(script({ steps: [shield, watcher] }), 2).gates).toEqual({ shield: true, watcher: false })
    })

    it('takes them from run.gates by exact equality, at the head only', () => {
      const input = script({ run: { gates: ['SHIELD_CLEAR', 'watcher_approved'] }, steps: [step('s1', 'a1', 0, 10)] })
      expect(buildShipModel(input).gates).toEqual({ shield: true, watcher: false })
      expect(buildShipModel(input, 1).gates).toEqual({ shield: false, watcher: false })
    })

    it('keeps a gate through a later segment of the agent', () => {
      const steps = [shield, step('s3', 'a1', 30, null, { role: 'shield', segment: 1 })]
      expect(buildShipModel(script({ steps })).gates.shield).toBe(true)
    })
  })

  describe('replay cursor', () => {
    const input = () => script({ steps: [step('s1', 'a1', 0, 10, { trail: trailOf([2, 'Read a file']) })] })

    it('applies only the leading events and moves the clock to the last one', () => {
      expect(buildShipModel(input(), 0)).toMatchObject({ running: [], clock: tAt(0) })
      expect(buildShipModel(input(), 2)).toMatchObject({ running: ['a1'], clock: tAt(2) })
      expect(buildShipModel(input(), 2).calls.get('a1')).toMatchObject({ phrase: 'Read a file' })
    })

    it('clamps the cursor', () => {
      const head = buildShipModel(input())
      expect(buildShipModel(input(), 99)).toEqual(head)
      expect(buildShipModel(input(), Infinity)).toEqual(head)
      expect(buildShipModel(input(), 2.9)).toEqual(buildShipModel(input(), 2))
      expect(buildShipModel(input(), -3)).toEqual(buildShipModel(input(), 0))
      expect(buildShipModel(input(), NaN)).toEqual(buildShipModel(input(), 0))
    })
  })

  describe('tasks', () => {
    const spec = makeLiveSpec({
      key: 'ALY-2',
      tasks: [
        { key: 'ALY-2.1', title: 'One', status: 'done', blocked: false, position: 0, dependsOn: [] },
        { key: 'ALY-2.2', title: 'Two', status: 'in_progress', blocked: false, position: 1, dependsOn: [] },
        { key: 'ALY-2.3', title: 'Three', status: 'cancelled', blocked: false, position: 2, dependsOn: [] },
      ],
    })
    const moves = [moveRow('m1', 5, 'ALY-2.1', 'todo', 'in_progress'), moveRow('m2', 9, 'ALY-2.1', 'in_progress', 'done')]

    it('lists the tasks of the spec the session works on, by position, with the spec status at the head', () => {
      const model = buildShipModel(script({ specs: [spec], events: moves }))
      expect([...model.tasks]).toEqual([
        ['ALY-2.1', 'done'],
        ['ALY-2.2', 'in_progress'],
      ])
    })

    it('replays the moves from the first known status', () => {
      const input = script({ specs: [spec], events: moves })
      expect(buildShipModel(input, 0).tasks.get('ALY-2.1')).toBe('todo')
      expect(buildShipModel(input, 1).tasks.get('ALY-2.1')).toBe('in_progress')
      expect(buildShipModel(input, 1).tasks.get('ALY-2.2')).toBe('in_progress')
    })

    it('ignores a move of a task outside the listed specs', () => {
      const input = script({ specs: [spec], events: [moveRow('m3', 5, 'ALY-9.1', 'todo', 'done')] })
      expect([...buildShipModel(input).tasks.keys()]).toEqual(['ALY-2.1', 'ALY-2.2'])
    })

    it('adds another spec of the run only when the session touched it, as the tree', () => {
      const other = makeLiveSpec({ key: 'ALY-3', tasks: [{ key: 'ALY-3.1', title: 'Other', status: 'todo', blocked: false, position: 0, dependsOn: [] }] })
      const run = { specKeys: ['ALY-2', 'ALY-3'] }
      expect([...buildShipModel(script({ run, specs: [spec, other] })).tasks.keys()]).not.toContain('ALY-3.1')
      const touched = script({ run, specs: [spec, other], steps: [step('s1', 'a1', 0, null, { taskKey: 'ALY-3.1' })] })
      expect([...buildShipModel(touched).tasks.keys()]).toContain('ALY-3.1')
    })

    it('skips a task key of the wrong shape', () => {
      const bad = makeLiveSpec({ key: 'ALY-2', tasks: [{ key: '__proto__', title: 'Bad', status: 'todo', blocked: false, position: 0, dependsOn: [] }] })
      expect(buildShipModel(script({ specs: [bad] })).tasks.size).toBe(0)
    })
  })

  describe('session state', () => {
    it('reads needs-you from the server attention, never from the rows, at the head (D-05)', () => {
      expect(buildShipModel(script({ run: { attention: 'needs_you', noteCode: 'permission_prompt' } }))).toMatchObject({ needsYou: true, noteCode: 'permission_prompt' })
      expect(buildShipModel(script({ events: [askRow('q1', 5)] })).needsYou).toBe(false)
      expect(buildShipModel(script({ run: { attention: 'error' } })).needsYou).toBe(false)
    })

    it('replays needs-you from the ask rows until the session moves on', () => {
      const input = script({ steps: [step('s1', 'a1', 0, 20)], events: [askRow('q1', 5)] })
      expect(buildShipModel(input, 1).needsYou).toBe(false)
      expect(buildShipModel(input, 2).needsYou).toBe(true)
      expect(buildShipModel(input, 2).noteCode).toBeNull()
      expect(buildShipModel(input).needsYou).toBe(false)
    })

    it('ends every open call with the run and never needs you after', () => {
      const input = script({ run: { state: 'ended', endedAt: at(40), attention: 'needs_you' }, steps: [step('s1', 'a1', 0, null)] })
      expect(buildShipModel(input)).toMatchObject({ sessionEnded: true, needsYou: false, running: [], ended: ['a1'], clock: tAt(40) })
      expect(buildShipModel(input).calls.get('a1')).toMatchObject({ running: false, endedAt: tAt(40) })
      const entries = input.entries.map((e) => (e.kind === 'crew' ? { ...e, active: true, endedAt: null } : e))
      expect(buildShipModel({ ...input, entries })).toMatchObject({ running: [], ended: ['a1'], sessionEnded: true })
    })

    it('says who the Mothership is', () => {
      expect(buildShipModel(script()).bridgeRole).toBe('mothership')
      expect(buildShipModel(script({ run: { role: 'session' } })).bridgeRole).toBe('session')
    })

    describe('a session run with crew work (LV-152)', () => {
      const session = { role: 'session' as const, mode: null, binding: null }
      const onTask = { role: 'pilot', taskKey: 'ALY-2.1' }
      const keyless = { role: 'recon', taskKey: null }
      const bridge = (steps: LiveStep[]) => buildShipModel(script({ run: session, steps })).bridgeRole

      it('puts the Mothership on the bridge once a crew step is on a task, by the rule of the tree', () => {
        expect(bridge([step('s1', 'a1', 0, 5, onTask)])).toBe('mothership')
      })

      it('needs a crew step on a task, as the tree does: a keyless one stays with the session', () => {
        expect(bridge([step('s1', 'a1', 0, 5, keyless)])).toBe('session')
        expect(bridge([step('s1', 'a1', 0, 5, { role: null, type: 'mystery', taskKey: 'ALY-2.1' })])).toBe('session')
      })

      it('keeps a plain session as its one pilot (AC-54)', () => {
        expect(bridge([])).toBe('session')
      })

      it('turns over when the first keyed step arrives', () => {
        const first = step('s1', 'a1', 0, 5, keyless)
        expect(bridge([first])).toBe('session')
        expect(bridge([first, step('s2', 'a2', 5, null, onTask)])).toBe('mothership')
      })

      it('holds one captain through a replay: the crew of the run, not of the cursor', () => {
        const input = script({ run: session, steps: [step('s1', 'a1', 0, 5, keyless), step('s2', 'a2', 5, 9, onTask)] })
        expect(buildShipModel(input, 1).bridgeRole).toBe('mothership')
      })
    })

    it('reports the PR number', () => {
      expect(buildShipModel(script({ run: { pr: 42 } })).pr).toBe(42)
      expect(buildShipModel(script({ run: { pr: 42 }, steps: [step('s1', 'a1', 0, 5)] }), 2).pr).toBeNull()
    })

  })

  describe('time (D-10)', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('reads no clock', () => {
      const input = script({ steps: [step('s1', 'a1', 0, null, { trail: trailOf([2, 'Run the tests']) })] })
      vi.useFakeTimers({ now: 1 })
      const a = buildShipModel(input)
      vi.setSystemTime(tAt(10000))
      expect(buildShipModel(input)).toEqual(a)
    })

  })

  describe('degradation (AC-54)', () => {
    it('runs on sub events alone, without steps[]', () => {
      const events = [
        event({ id: 'e2', kind: 'sub_stop', subId: 'x1', role: 'recon', at: at(9), createdAt: at(9), outcome: 'pass' }),
        event({ id: 'e1', kind: 'sub_start', subId: 'x1', role: 'recon', at: at(1), createdAt: at(1) }),
      ]
      const model = buildShipModel(script({ steps: null, events }))
      expect(model).toMatchObject({ running: [], ended: ['x1'] })
      expect(model.calls.get('x1')).toMatchObject({ role: 'recon', phrase: null })
    })

    it("runs on the snapshot's steps alone", () => {
      const subagents = [makeLiveSubagent({ id: 'x1', role: 'pilot', agentKey: 'a1', startedAt: at(1) })]
      const model = buildShipModel(script({ steps: null, subagents }))
      expect(model.running).toEqual(['a1'])
      expect(model.calls.get('a1')).toMatchObject({ role: 'pilot', startedAt: tAt(1) })
    })

    it('has no bubble text without phrases or with Detailed Live off', () => {
      const off = script({ steps: [step('s1', 'a1', 0, null, { trail: null, desc: null })], run: { label: null, trail: null, stateFlips: null } })
      const model = buildShipModel(off)
      expect(model.calls.get('a1')).toMatchObject({ phrase: null })
    })

    it('has no crates without a spec or a readable spec', () => {
      expect(buildShipModel(script({ run: { binding: null, specKeys: [] } })).tasks.size).toBe(0)
      expect(buildShipModel(script({ specs: [] })).tasks.size).toBe(0)
      expect(buildShipModel(script({ run: { binding: { hidden: true } }, specs: [makeLiveSpec()] })).tasks.size).toBe(0)
    })

    it('has no shuttle launch without a pr', () => {
      expect(buildShipModel(script({ run: { pr: undefined } })).pr).toBeNull()
      expect(eventsFrom(script({ run: { pr: null } }))).toEqual([])
    })

    it('shows a plain session as the one pilot on the bridge', () => {
      const model = buildShipModel(script({ run: { role: 'session', binding: null, specKeys: [], trail: trailOf([3, 'Edit a file']) } }))
      expect(model).toMatchObject({ bridgeRole: 'session', running: [], ended: [] })
      expect(model.calls.size).toBe(0)
    })

    it('survives gates that are not a list', () => {
      const run = { gates: undefined as unknown as unknown[] }
      expect(buildShipModel(script({ run })).gates).toEqual({ shield: false, watcher: false })
    })
  })
})

describe('the ALY-262 contract fixture (AC-55)', () => {
  const input = (): ShipInput => ({
    run: CONTRACT_ENDED_RUN,
    entries: mergeTimeline({ pages: [CONTRACT_PAGE], tail: [], run: CONTRACT_ENDED_RUN }),
    specs: CONTRACT_SPECS,
  })
  const indexOf = (kind: ShipEvent['kind'], id?: string) => eventsFrom(input()).findIndex((e) => e.kind === kind && (id === undefined || e.id === id))

  it('carries no field beyond the contract', () => {
    expect(fieldsBeyondContract({ runs: [CONTRACT_ENDED_RUN, CONTRACT_LIVE_RUN, CONTRACT_PLAIN_RUN], page: CONTRACT_PAGE, specs: CONTRACT_SPECS })).toEqual([])
  })

  it('gives one call per agent, in start order, with the resumed ones reused', () => {
    const { calls } = buildShipModel(input())
    expect([...calls.keys()]).toEqual(['agent-recon', 'agent-pilot', 'agent-shield', 'agent-watcher', 'agent-navigator'])
    expect(calls.get('agent-pilot')).toMatchObject({ role: 'pilot', segment: 1, i: 3, phrase: 'Run the tests', taskKey: 'SAMPLE-7.1' })
    expect(calls.get('agent-navigator')).toMatchObject({ role: 'navigator', phrase: null })
  })

  it('finishes with both gates, the PR, the tasks and the end', () => {
    const model = buildShipModel(input())
    expect(model).toMatchObject({ gates: { shield: true, watcher: true }, pr: 512, sessionEnded: true, needsYou: false, noteCode: 'turn_ended', running: [] })
    expect([...model.tasks]).toEqual([
      ['SAMPLE-7.1', 'done'],
      ['SAMPLE-7.2', 'todo'],
    ])
  })

  it('replays every moment from the events alone', () => {
    expect(buildShipModel(input(), indexOf('task')).tasks.get('SAMPLE-7.1')).toBe('todo')
    expect(buildShipModel(input(), indexOf('ask') + 1).needsYou).toBe(true)
    // Shield starts at the second the Pilot stops: at one time a start sorts before a stop.
    expect(buildShipModel(input(), indexOf('stop', 'stop:row-pilot-0')).running).toEqual(['agent-pilot', 'agent-shield'])
    expect(buildShipModel(input(), indexOf('stop', 'stop:row-pilot-0') + 1).running).toEqual(['agent-shield'])
    const correction = buildShipModel(input(), indexOf('stop', 'stop:row-shield-0') + 1).calls.get('agent-shield')
    expect(correction).toMatchObject({ running: false })
    expect(buildShipModel(input(), indexOf('stop', 'stop:row-shield-1') + 1).gates).toEqual({ shield: true, watcher: false })
    expect(buildShipModel(input(), indexOf('stop', 'stop:row-watcher') + 1).gates).toEqual({ shield: true, watcher: true })
    expect(buildShipModel(input(), indexOf('pr')).pr).toBeNull()
    expect(buildShipModel(input(), indexOf('pr') + 1).pr).toBe(512)
    expect(buildShipModel(input(), indexOf('end')).sessionEnded).toBe(false)
  })

  it('needs its owner on a live session with only the snapshot', () => {
    const run = CONTRACT_LIVE_RUN
    const model = buildShipModel({ run, entries: mergeTimeline({ pages: [], tail: [], run }), specs: CONTRACT_SPECS })
    expect(model).toMatchObject({ needsYou: true, noteCode: 'permission_prompt', running: ['agent-live-pilot'], sessionEnded: false, pr: null })
    expect(model.calls.get('agent-live-pilot')).toMatchObject({ phrase: 'Run the build', taskKey: 'SAMPLE-7.2' })
  })

  it('shows the plain session on the bridge', () => {
    const run = CONTRACT_PLAIN_RUN
    const model = buildShipModel({ run, entries: mergeTimeline({ pages: [], tail: [], run }), specs: CONTRACT_SPECS })
    expect(model).toMatchObject({ bridgeRole: 'session', pr: null })
    expect(model.calls.size).toBe(0)
    expect(model.tasks.size).toBe(0)
  })
})

/** Every file under `dir`, recursively. */
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]))

const SHIP_DIR = join(import.meta.dirname, '..')

describe('sessionMs (D-10)', () => {
  const run = { startedAt: '2026-10-20T12:00:00.000Z' }
  const start = Date.parse(run.startedAt)

  it('counts from the start of the session to the clock', () => {
    expect(sessionMs(run, start + 90_000)).toBe(90_000)
  })

  it.each([
    ['a clock before the start', run, start - 1],
    ['an unreadable start', { startedAt: 'soon' }, start],
    ['a NaN clock', run, Number.NaN],
  ])('is 0 for %s', (_case, input, clock) => {
    expect(sessionMs(input, clock)).toBe(0)
  })
})

describe('ship sources (AC-70)', () => {
  const CLOCK = /\bDate\s*\.\s*now\s*\(|\bnew\s+Date\b/
  const sources = () => walk(SHIP_DIR).filter((file) => !relative(SHIP_DIR, file).split('/').includes('__tests__') && /\.tsx?$/.test(file))

  it.each(['Date.now()', 'Date . now ()', 'new Date()', 'new  Date(0)'])('the scan sees %s', (sample) => {
    expect(CLOCK.test(sample)).toBe(true)
  })

  it.each(['Date.parse(x)', 'renew Dates', 'update.now()'])('the scan leaves %s', (sample) => {
    expect(CLOCK.test(sample)).toBe(false)
  })
})

describe('ship test fixtures (AC-71)', () => {
  const FIXTURES = join(SHIP_DIR, '__tests__/fixtures')
  /** What a fixture never holds. */
  const PII_RULES: Readonly<Record<string, RegExp>> = {
    home: /\/(?:home|Users|root)\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\/,
    email: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/,
    token:
      /\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9_-]{16,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\b[Bb]earer\s+[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY/,
    agentId: /\b[0-9a-f]{17}\b/,
    sessionId: /\bsession [0-9a-f]{8}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  }
  const hits = (text: string) => Object.entries(PII_RULES).filter(([, rule]) => rule.test(text)).map(([name]) => name)

  it('hold no home path, email, token or real id', () => {
    const files = walk(FIXTURES)
    expect(files.length).toBeGreaterThan(0)
    expect(files.flatMap((file) => hits(readFileSync(file, 'utf8')).map((rule) => `${relative(FIXTURES, file)}: ${rule}`))).toEqual([])
  })

  it.each([
    ['home', ['', 'home', 'someone', 'x.ts'].join('/')],
    ['email', ['someone', 'mail.test'].join('@')],
    ['token', ['ghp', 'a'.repeat(30)].join('_')],
    ['token', ['sk', 'a'.repeat(30)].join('-')],
  ])('the scan sees a %s', (rule, sample) => {
    expect(hits(sample)).toContain(rule)
  })
})
