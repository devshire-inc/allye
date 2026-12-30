import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import { ThemeProvider } from '@/hooks/use-theme'
import { LIVE_HOSTILE_TEXTS, makeLiveEvent, makeLiveRun, makeLiveSpec, makeLiveStep } from '@/test/fixtures/live'
import type { LiveEvent, LiveRun, LiveSpec, LiveStep, LiveTrail } from '@/types/live.types'

import { LiveClarityContext } from '../../hooks/use-live-clarity'
import { cardStats } from '../../model/derive'
import { mergeTimeline, timelineView, type TimelineCrewEntry } from '../../model/timeline'
import { buildTree } from '../../model/tree'
import { LeaderDetails, MemberDetails, SessionStats } from '../components/ShipDetail'
import { eventsFrom } from '../model/ship-events'
import type { ShipInput } from '../model/ship-events'
import { buildShipModel } from '../model/ship-model'
import { createShipStore, type ShipStore } from '../model/ship-store'
import { shipTree, treeLinkOf } from '../model/tree-link'

// What a row of the open card opens to (ALY-267 AC-45, ALY-325 AC-08), and its way to the flight log (D-22). The store, the model, the
// merge and the tree are the real ones: what a test reads is what the host hands the row.

/** The Commander's row, or the session's. */
const LEADER = null

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const trailOf = (items: [number, string][], verbs: LiveTrail['verbs'] = [], count = items.length): LiveTrail => ({
  items: items.map(([s, text]) => ({ at: at(s), text })),
  verbs,
  count,
})

function step(id: string, agent: string, start: number, end: number | null, over: Partial<LiveStep> = {}): LiveStep {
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

/** Two tasks: the last one is the docs node, which never opens a round. */
const SPEC = makeLiveSpec({ key: 'ALY-2', tasks: [...makeLiveSpec().tasks, { ...makeLiveSpec().tasks[0]!, key: 'ALY-2.2', position: 1 }] })
const RUN = makeLiveRun({ id: 'run-1', shortId: 'aaaa1111', startedAt: at(0), mode: 'mission', label: 'The ship', labelSource: 'explicit' })
const askRow = (id: string, s: number): LiveEvent =>
  makeLiveEvent({ id, runId: RUN.id, subId: null, role: null, taskKey: null, desc: null, kind: 'state', at: at(s), createdAt: at(s), state: 'waiting_input' })

function inputOf(run: LiveRun, steps: LiveStep[], events: LiveEvent[] = [], specs: LiveSpec[] = [SPEC]): ShipInput {
  return { run, entries: mergeTimeline({ pages: [{ events, nextBefore: null, steps }], tail: [], run }), specs }
}

interface DetailsProps {
  store: ShipStore
  input: ShipInput
  pick: string | null
  reducedMotion?: boolean
  onOpenInTree(nodeId: string | null): void
}

function Details({ store, input, pick, reducedMotion = false, onOpenInTree }: DetailsProps) {
  const { model, events } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  if (model === null) return null
  if (pick === LEADER)
    return (
      <>
        <SessionStats run={input.run} model={model} events={events} />
        <LeaderDetails model={model} />
      </>
    )
  const call = model.calls.get(pick)
  return call === undefined ? null : (
    <MemberDetails call={call} events={events} clock={model.clock} run={input.run} specs={input.specs} entries={input.entries} compact={false} motion={!reducedMotion} onOpenInTree={onOpenInTree} />
  )
}

function mount(input: ShipInput, pick: string | null, over: Partial<DetailsProps> = {}) {
  const store = createShipStore()
  store.setData(input)
  const props: DetailsProps = { store, input, pick, onOpenInTree: vi.fn(), ...over }
  return { ...render(<Details {...props} />), store, props }
}

const crew = (input: ShipInput, id: string) => input.entries.find((e): e is TimelineCrewEntry => e.kind === 'crew' && e.id === id)!

describe('tree link (D-22, contract 10)', () => {
  const steps = [
    step('recon', 'a1', 0, 10, { role: 'recon', taskKey: null }),
    step('pilot', 'a2', 10, 20, { taskKey: 'ALY-2.1' }),
    step('watcher', 'a3', 20, 30, { role: 'watcher', taskKey: null }),
    step('stray', 'a4', 30, 40, { role: null, type: 'mystery', taskKey: null }),
    step('elsewhere', 'a5', 30, 40, { taskKey: 'ALY-9.9' }),
  ]
  const input = inputOf(RUN, steps)

  it.each([
    ['recon', 'planning'],
    ['pilot', 'task:ALY-2.1'],
    ['watcher', 'gates'],
    ['stray', 'other'],
    ['elsewhere', 'other'],
  ])('sends the call %s to the node %s', (id, node) => {
    expect(treeLinkOf(shipTree(input), crew(input, id))?.nodeId).toBe(node)
  })

  it('finds every call in the very node the flight log builds', () => {
    const tree = buildTree({ run: RUN, entries: timelineView(input.entries).rows, specs: input.specs })
    expect(shipTree(input)).toEqual(tree)
    for (const node of tree.nodes) {
      for (const row of node.rows) if (row.kind === 'call') expect(treeLinkOf(tree, row.entry)?.nodeId).toBe(node.id)
    }
  })

  it('has no link for a call the tree does not hold', () => {
    expect(treeLinkOf(shipTree(inputOf(RUN, [])), crew(input, 'pilot'))).toBeNull()
  })

  it('reads the round of a segment from the tree, and only when a reviewer asked it', () => {
    const rounds = inputOf(RUN, [
      step('p0', 'a1', 0, 10),
      step('medic', 'a2', 10, 20, { role: 'medic', findings: { critical: 0, high: 0, medium: 1, low: 0, info: 0 }, next: 'pilot_correction' }),
      step('p1', 'a1', 30, 40, { segment: 1 }),
      step('p2', 'a1', 50, null, { segment: 2 }),
    ])
    const tree = shipTree(rounds)
    expect(treeLinkOf(tree, crew(rounds, 'p0'))?.round).toBeNull()
    expect(treeLinkOf(tree, crew(rounds, 'p1'))?.round).toBe('↻ round 2 · after Inspector 1 MEDIUM')
    expect(treeLinkOf(tree, crew(rounds, 'p2'))?.round).toBeNull()
  })
})

// Develop's LV-152: a `session` run with a crew step on a task key is a mission whose bind never arrived, and the tree groups it as
// a launch. The link reads the tree, so it moves with it.
describe('a session that turns into a launch (LV-152)', () => {
  const run = { ...RUN, role: 'session' as const, mode: null, binding: null, specKeys: ['ALY-2'] }
  const recon = step('recon', 'a1', 0, 10, { role: 'recon', taskKey: null })
  const watcher = step('watcher', 'a3', 30, 40, { role: 'watcher', taskKey: null })
  const pilot = step('pilot', 'a2', 10, 20, { taskKey: 'ALY-2.1' })

  it('holds its calls in Other before the first keyed step', () => {
    const input = inputOf(run, [recon, watcher])
    expect(shipTree(input).nodes.map((node) => node.id)).toEqual(['other'])
    expect(treeLinkOf(shipTree(input), crew(input, 'recon'))?.nodeId).toBe('other')
  })

  it('sends them to the launch nodes once a crew step has a task key', () => {
    const input = inputOf(run, [recon, pilot, watcher])
    const tree = shipTree(input)
    expect(treeLinkOf(tree, crew(input, 'recon'))?.nodeId).toBe('planning')
    expect(treeLinkOf(tree, crew(input, 'pilot'))?.nodeId).toBe('task:ALY-2.1')
    expect(treeLinkOf(tree, crew(input, 'watcher'))?.nodeId).toBe('gates')
  })

  it('moves the button of an open detail with the tree', () => {
    const before = inputOf(run, [recon])
    const after = inputOf(run, [recon, pilot])
    const { props, store, rerender } = mount(before, 'a1')
    const open = () => fireEvent.click(screen.getByRole('button', { name: /^Open in the tree/ }))
    open()
    expect(props.onOpenInTree).toHaveBeenLastCalledWith('other')
    act(() => store.setData(after))
    rerender(<Details {...props} input={after} />)
    open()
    expect(props.onOpenInTree).toHaveBeenLastCalledWith('planning')
  })

  it('gives the ship a crate for every task node of the tree, with the Mothership on its bridge', () => {
    const input = inputOf(run, [recon, pilot, watcher])
    const model = buildShipModel(input)
    expect([...model.tasks.keys()].map((key) => `task:${key}`)).toEqual(shipTree(input).nodes.filter((node) => node.taskKey !== null).map((node) => node.id))
    expect(model.bridgeRole).toBe('mothership')
    expect([...model.calls.values()].map((call) => call.role)).toEqual(['recon', 'pilot', 'watcher'])
  })
})

describe('crew detail (AC-45)', () => {
  it('shows a running call: role, key, START without its role word, the running time and PROGRESS on the trail', () => {
    const trail = trailOf([[1, 'one'], [2, 'two'], [3, 'three'], [4, 'four'], [5, 'five']])
    const input = inputOf(RUN, [step('s1', 'a1', 0, null, { desc: 'Pilot: build the parser', trail })])
    const { container } = mount(input, 'a1')
    expect(screen.getByText('ALY-2.1')).toBeInTheDocument()
    expect(screen.getByText('build the parser')).toHaveAttribute('data-agent-said')
    expect(container.textContent).toContain('running')
    expect(container.querySelector('[data-duration]')).not.toBeNull()
    expect(container.querySelector('[data-progress]')).toHaveTextContent('five')
    expect(container.querySelectorAll('[data-phrase]')).toHaveLength(4)
    expect(screen.getByText('+1 earlier')).toBeInTheDocument()
    expect(container.querySelector('[data-step-chips]')).toBeNull()
  })

  it('says it is starting before the first phrase', () => {
    mount(inputOf(RUN, [step('s1', 'a1', 0, null)]), 'a1')
    expect(screen.getByText('▸ starting…')).toBeInTheDocument()
  })

  it('shows an ended call: RESULT, the chips and "N actions · verbs"', () => {
    const trail = trailOf([[1, 'read a'], [2, 'read b'], [3, 'edit c']], [{ verb: 'Read', n: 2 }, { verb: 'Edit', n: 1 }])
    const input = inputOf(RUN, [step('s1', 'a1', 0, 60, { trail, summary: 'Parser done', checks: { ok: 5, run: 5 } })])
    const { container } = mount(input, 'a1')
    expect(screen.getByText('Parser done')).toHaveAttribute('data-agent-said')
    expect(within(screen.getByRole('group', { name: 'reported by the agent' })).getByText('✓ 5/5 checks')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /3 actions · Read ×2 · Edit/ })).toBeInTheDocument()
    expect(container.querySelector('[data-duration]')).toHaveTextContent('1m')
  })

  it('names a keyless call and points its link at the role', () => {
    const input = inputOf(RUN, [step('s1', 'a1', 0, 60, { role: 'recon', taskKey: null })])
    mount(input, 'a1')
    expect(screen.getByText('no task key')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Open in the tree · Scout/ })).toBeInTheDocument()
  })

  it('shows the segment and the round of a resumed call', () => {
    const input = inputOf(RUN, [
      step('p0', 'a1', 0, 10),
      step('medic', 'a2', 10, 20, { role: 'medic', findings: { critical: 0, high: 0, medium: 1, low: 0, info: 0 }, next: 'pilot_correction' }),
      step('p1', 'a1', 30, null, { segment: 1 }),
    ])
    mount(input, 'a1')
    expect(screen.getByText('↻ segment 2 (resumed)')).toBeInTheDocument()
    expect(screen.getByText('↻ round 2 · after Inspector 1 MEDIUM')).toBeInTheDocument()
  })

  it('shows no segment on a first call', () => {
    mount(inputOf(RUN, [step('s1', 'a1', 0, null)]), 'a1')
    expect(screen.queryByText(/segment/)).toBeNull()
  })

  it('keeps hostile server text as plain cleaned text (D-44)', () => {
    const input = inputOf(RUN, [step('s1', 'a1', 0, 60, { desc: LIVE_HOSTILE_TEXTS.markup, summary: LIVE_HOSTILE_TEXTS.bidi })])
    const { container } = mount(input, 'a1')
    expect(container.querySelector('img, script, a')).toBeNull()
    expect(container.textContent).toContain('<img src=x')
    expect(container.textContent).not.toMatch(/[\u{202A}-\u{202E}\u{2066}-\u{2069}]/u)
  })

  it('opens the node of the call in the tree (D-22)', () => {
    const input = inputOf(RUN, [step('s1', 'a1', 0, 60)])
    const { props } = mount(input, 'a1')
    fireEvent.click(screen.getByRole('button', { name: /^Open in the tree · 2\.1/ }))
    expect(props.onOpenInTree).toHaveBeenCalledExactlyOnceWith('task:ALY-2.1')
  })

  it('offers no link when the tree has no place for the call', () => {
    const input = inputOf(RUN, [step('s1', 'a1', 0, 60)])
    const store = createShipStore()
    store.setData(input)
    render(<Details store={store} input={{ ...input, entries: [] }} pick="a1" onOpenInTree={vi.fn()} />)
    expect(screen.queryByRole('button', { name: /Open in the tree/ })).toBeNull()
  })

  it('shows the call as it stood at the replay cursor, not the end of its step', () => {
    const trail = trailOf([[1, 'early'], [2, 'late']], [{ verb: 'Read', n: 2 }], 7)
    const input = inputOf({ ...RUN, state: 'ended', endedAt: at(70) }, [step('s1', 'a1', 0, 60, { trail, summary: 'The ending', checks: { ok: 5, run: 5 } })])
    const { container, store } = mount(input, 'a1')
    expect(screen.getByText('The ending')).toBeInTheDocument()
    const late = eventsFrom(input).findIndex((e) => e.kind === 'phrase' && e.text === 'late')
    act(() => store.setReplay({ upTo: late, now: T0 + 1000 }))
    expect(screen.queryByText('The ending')).toBeNull()
    expect(container.querySelector('[data-step-chips]')).toBeNull()
    expect(container.querySelector('[data-progress]')).toHaveTextContent('early')
    expect(screen.queryByText('late')).toBeNull()
    expect(screen.getByText('+5 earlier')).toBeInTheDocument()
  })
})

describe('a running call at the replay cursor (AC-45)', () => {
  it('is starting again before its first phrase, whatever PROGRESS the end of the step holds', () => {
    const input = inputOf(RUN, [step('s1', 'a1', 0, null, { trail: trailOf([[1, 'later on']]) })])
    expect(crew(input, 's1').progress?.text).toBe('later on')
    const { container, store } = mount(input, 'a1')
    expect(screen.queryByText('▸ starting…')).toBeNull()
    act(() => store.setReplay({ upTo: 1, now: T0 }))
    expect(screen.getByText('▸ starting…')).toBeInTheDocument()
    expect(container).not.toHaveTextContent('later on')
  })
})

describe('the clock of a running call at the replay cursor (D-10)', () => {
  it('reads event time, and holds still however long ago the session ran', () => {
    const run = { ...RUN, state: 'ended' as const, endedAt: at(70) }
    const input = inputOf(run, [step('s1', 'a1', 10, 60, { trail: trailOf([[20, 'early'], [40, 'late']]) })])
    const { container, store } = mount(input, 'a1')
    const late = eventsFrom(input).findIndex((e) => e.kind === 'phrase' && e.text === 'late')
    act(() => store.setReplay({ upTo: late, now: T0 + 20_000 }))
    expect(container).toHaveTextContent('running 10s')
    expect(container.querySelector('time')).toBeNull()
  })
})

describe('a running call the API only counts (D-12)', () => {
  it('shows typing dots and its count, in its own detail', () => {
    const run = { ...RUN, state: 'ended' as const, endedAt: at(70) }
    const input = inputOf(run, [step('s1', 'a1', 10, 60, { trail: trailOf([], [], 6) })])
    const { store } = mount(input, 'a1')
    act(() => store.setReplay({ upTo: 1, now: T0 + 10_000 }))
    expect(screen.getByTestId('ship-member-count')).toHaveTextContent('··· 6 actions')
  })

  it('has no such line for a call with phrases', () => {
    const input = inputOf(RUN, [step('s1', 'a1', 10, null, { trail: trailOf([[20, 'early']], [], 3) })])
    mount(input, 'a1')
    expect(screen.queryByTestId('ship-member-count')).toBeNull()
  })
})

describe('Mothership or session detail (AC-45)', () => {
  describe('the actions the API only counts for the session itself', () => {
    const ended = { ...RUN, state: 'ended' as const, endedAt: at(70) }
    const stats = () => screen.getByTestId('ship-leader-stats')

    it('waits for the first session phrase, the newest ones being the ones it keeps', () => {
      const run = { ...ended, trail: trailOf([[20, 'mine']], [], 5) }
      const input = inputOf(run, [step('s1', 's1', 10, 60)])
      const { store } = mount(input, LEADER)
      expect(stats()).toHaveTextContent('1 crew calls · 5 actions')
      act(() => store.setReplay({ upTo: 0, now: T0 }))
      expect(stats()).toHaveTextContent(/^0 crew calls · /)
      expect(stats()).not.toHaveTextContent('actions')
      const phrase = eventsFrom(input).findIndex((e) => e.kind === 'phrase' && e.agent === null)
      act(() => store.setReplay({ upTo: phrase + 1, now: T0 + 20_000 }))
      expect(stats()).toHaveTextContent('5 actions')
    })

    it('holds a count with no phrase at all until the end of the session', () => {
      const run = { ...ended, trail: trailOf([], [], 4) }
      const input = inputOf(run, [step('s1', 's1', 10, 60)])
      const { store } = mount(input, LEADER)
      act(() => store.setReplay({ upTo: 1, now: T0 }))
      expect(stats()).not.toHaveTextContent('actions')
      act(() => store.setReplay({ upTo: eventsFrom(input).length, now: T0 }))
      expect(stats()).toHaveTextContent('4 actions')
    })

    it('counts them all the time on a live session', () => {
      mount(inputOf({ ...RUN, trail: trailOf([], [], 4) }, [step('s1', 's1', 10, null)]), LEADER)
      expect(stats()).toHaveTextContent('4 actions')
    })
  })

  const ended = (start: number, end: number, over: Partial<LiveStep> = {}) => step(`s${start}`, `a${start}`, start, end, over)
  const clear = { gates: ['SHIELD_CLEAR'] }

  it('counts the same actions as the card on a plain session with hidden phrases', () => {
    const run = { ...RUN, role: 'session' as const, mode: null, binding: null, trail: trailOf([[1, 'one']], [], 9) }
    const input = inputOf(run, [])
    mount(input, LEADER)
    expect(screen.getByTestId('ship-leader-stats')).toHaveTextContent(/^0 crew calls · 9 actions · /)
    expect(cardStats(input.entries, run.trail)).toEqual({ calls: 0, actions: 9 })
  })

  it('leaves the actions out with none known, as the card does', () => {
    mount(inputOf(RUN, [ended(0, 10)]), LEADER)
    expect(screen.getByTestId('ship-leader-stats')).toHaveTextContent(/^1 crew calls · /)
    expect(screen.getByTestId('ship-leader-stats')).not.toHaveTextContent('actions')
  })

  it('counts only the past of a replay, and stops its clock at the cursor', () => {
    const trail = trailOf([[1, 'one'], [2, 'two']], [], 5)
    const run = { ...RUN, state: 'ended' as const, endedAt: at(600), gates: ['SHIELD_CLEAR'] }
    const input = inputOf(run, [ended(0, 10, { trail }), ended(20, 60, { role: 'shield', taskKey: null, gate: 'SHIELD_CLEAR' })])
    const { store } = mount(input, LEADER)
    expect(screen.getByTestId('ship-leader-stats')).toHaveTextContent(/^2 crew calls · 5 actions · 10m/)
    const secondStart = eventsFrom(input).findIndex((e) => e.kind === 'start' && e.agent === 'a20')
    act(() => store.setReplay({ upTo: secondStart, now: T0 + 15_000 }))
    expect(screen.getByTestId('ship-leader-stats')).toHaveTextContent(/^1 crew calls · 5 actions · 10s/)
  })
})

// ALY-284 AC-09, AC-10, AC-11: with the clarity layer on, the call detail follows the tree's row. Everything above runs with it off.
describe('the call detail follows the row (ALY-284 AC-09, AC-10, AC-11)', () => {
  const task = makeLiveSpec().tasks[0]!
  const titled = makeLiveSpec({ key: 'ALY-2', tasks: [{ ...task, key: 'ALY-2.1', title: 'Parse the events page' }, { ...task, key: 'ALY-2.2', title: '' }, { ...task, key: 'ALY-2.3', title: 'Write the docs' }] })
  const DESC = 'Implement the events page parser'
  const RUN_ON = { ...RUN, specKeys: ['ALY-2'] }

  function show(steps: LiveStep[], pick: string, layer: boolean | null = true, spec = titled) {
    const input = inputOf(RUN_ON, steps, [], [spec])
    const store = createShipStore()
    store.setData(input)
    const view = render(
      <LiveClarityContext.Provider value={layer}>
        <Details store={store} input={input} pick={pick} reducedMotion onOpenInTree={vi.fn()} />
      </LiveClarityContext.Provider>,
    )
    return { ...view, store, input }
  }

  const roleRow = () => document.querySelector<HTMLElement>('[data-part="step-task"]')!
  const phrases = () => [...document.querySelectorAll('[data-trail] [data-phrase]')].map((li) => li.querySelector('[data-agent-said]')?.textContent)

  describe('the task title (AC-09)', () => {
    it('stands beside the role, in place of the dispatch description', () => {
      show([step('s1', 'a1', 0, null, { taskKey: 'ALY-2.1', desc: DESC })], 'a1')
      expect(roleRow()).toHaveTextContent('2.1 · Parse the events page')
      expect(screen.queryByText(DESC)).toBeNull()
      expect(screen.queryByText('ALY-2.1')).toBeNull()
    })

    it('stays on an ended call', () => {
      show([step('s1', 'a1', 0, 5, { taskKey: 'ALY-2.1', desc: DESC })], 'a1')
      expect(roleRow()).toHaveTextContent('2.1 · Parse the events page')
      expect(screen.queryByText(DESC)).toBeNull()
    })

    it.each([
      ['has no title', 'ALY-2.2'],
      ['is of no node of the tree', 'ALY-9.9'],
    ])('falls back to the dispatch description when the task %s', (_, taskKey) => {
      show([step('s1', 'a1', 0, null, { taskKey, desc: DESC })], 'a1')
      expect(within(roleRow()).getByText(taskKey)).toBeInTheDocument()
      expect(screen.getByText(DESC)).toBeInTheDocument()
    })

    it('leaves a step without a key unchanged', () => {
      show([step('s1', 'a1', 0, null, { taskKey: null, desc: DESC })], 'a1')
      expect(within(roleRow()).getByText('no task key')).toBeInTheDocument()
      expect(screen.getByText(DESC)).toBeInTheDocument()
    })

    it('renders a hostile title as plain text', () => {
      const hostile = makeLiveSpec({ key: 'ALY-2', tasks: [{ ...task, key: 'ALY-2.1', title: LIVE_HOSTILE_TEXTS.markup }, { ...task, key: 'ALY-2.2', title: 'Docs' }] })
      const { container } = show([step('s1', 'a1', 0, null, { taskKey: 'ALY-2.1' })], 'a1', true, hostile)
      expect(roleRow()).toHaveTextContent('<img src=x')
      expect(container.querySelector('img, script, a')).toBeNull()
    })

    it('is off with the layer off', () => {
      show([step('s1', 'a1', 0, null, { taskKey: 'ALY-2.1', desc: DESC })], 'a1', null)
      expect(within(roleRow()).getByText('ALY-2.1')).toBeInTheDocument()
      expect(roleRow()).not.toHaveTextContent('Parse the events page')
      expect(screen.getByText(DESC)).toBeInTheDocument()
    })
  })

  describe('before the first visible phrase (AC-10)', () => {
    const quiet = (trail: LiveTrail | null) => step('s1', 'a1', 0, null, { taskKey: 'ALY-2.1', trail })

    it('says starting with no action', () => {
      show([quiet(null)], 'a1')
      expect(screen.getByText('▸ starting…')).toBeInTheDocument()
      expect(screen.queryByText('▸ reading the brief…')).toBeNull()
    })

    it('says reading the brief while every action is housekeeping', () => {
      show([quiet(trailOf([[1, 'Load the pilot skill'], [2, 'Read plan.md']]))], 'a1')
      expect(screen.getByText('▸ reading the brief…')).toBeInTheDocument()
      expect(screen.queryByText('▸ starting…')).toBeNull()
      expect(phrases()).toEqual([])
    })

    it('says neither once a phrase is visible', () => {
      show([quiet(trailOf([[1, 'Load the pilot skill'], [2, 'Edit parser.ts']]))], 'a1')
      expect(screen.queryByText('▸ reading the brief…')).toBeNull()
      expect(screen.queryByText('▸ starting…')).toBeNull()
    })

    it('claims nothing of a trail of counts, and keeps its count', () => {
      show([quiet(trailOf([], [], 3))], 'a1')
      expect(screen.queryByText('▸ reading the brief…')).toBeNull()
      expect(screen.getByTestId('ship-member-count')).toHaveTextContent('3 actions')
    })

    it('says nothing on an ended call', () => {
      show([step('s1', 'a1', 0, 5, { taskKey: 'ALY-2.1', trail: trailOf([[1, 'Load the pilot skill']]) })], 'a1')
      expect(screen.queryByText('▸ reading the brief…')).toBeNull()
    })

    it('judges a replay by the phrases of its past', () => {
      const trail = trailOf([[1, 'Load the pilot skill'], [5, 'Edit parser.ts']])
      const { store, input } = show([step('s1', 'a1', 0, 10, { taskKey: 'ALY-2.1', trail })], 'a1')
      const first = eventsFrom(input).findIndex((e) => e.kind === 'phrase')
      act(() => store.setReplay({ upTo: first + 1, now: T0 + 1000 }))
      expect(screen.getByText('▸ reading the brief…')).toBeInTheDocument()
      act(() => store.setReplay({ upTo: first + 2, now: T0 + 5000 }))
      expect(screen.queryByText('▸ reading the brief…')).toBeNull()
      expect(phrases()).toEqual(['Edit parser.ts'])
    })

    it('never reads the brief with the layer off', () => {
      show([quiet(trailOf([[1, 'Load the pilot skill']]))], 'a1', null)
      expect(screen.queryByText('▸ reading the brief…')).toBeNull()
      expect(phrases()).toEqual(['Load the pilot skill'])
    })
  })

  describe('housekeeping (AC-11)', () => {
    const mixed = trailOf([[1, 'Edit parser.ts'], [2, 'Update task ALY-2.1'], [3, 'Run the tests'], [4, 'Load the pilot skill']], [{ verb: 'Edit', n: 2 }, { verb: 'Run', n: 2 }])

    it('leaves the live trail and the PROGRESS line', () => {
      show([step('s1', 'a1', 0, null, { taskKey: 'ALY-2.1', trail: mixed })], 'a1')
      expect(phrases()).toEqual(['Edit parser.ts', 'Run the tests'])
      expect(document.querySelector('[data-progress]')).toHaveTextContent('Run the tests')
    })

    it('leaves it on a call with no key too, as the row does', () => {
      show([step('s1', 'a1', 0, null, { taskKey: null, trail: mixed })], 'a1')
      expect(phrases()).toEqual(['Edit parser.ts', 'Run the tests'])
    })

    it('stays in "N actions" and in the stored list', () => {
      show([step('s1', 'a1', 0, 5, { taskKey: 'ALY-2.1', trail: mixed })], 'a1')
      const fold = screen.getByRole('button', { name: /4 actions/ })
      fireEvent.click(fold)
      expect(phrases()).toEqual(['Edit parser.ts', 'Update task ALY-2.1', 'Run the tests', 'Load the pilot skill'])
    })

    it('stays in the live trail with the layer off', () => {
      show([step('s1', 'a1', 0, null, { taskKey: 'ALY-2.1', trail: mixed })], 'a1', null)
      expect(phrases()).toEqual(['Edit parser.ts', 'Update task ALY-2.1', 'Run the tests', 'Load the pilot skill'])
    })
  })
})
