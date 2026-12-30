import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import {
  LIVE_HOSTILE_TEXTS,
  LIVE_RUN_UUID,
  makeLiveEvent,
  makeLiveRun,
  makeLiveSpec,
  makeLiveStep,
  makeLiveSubagent,
} from '@/test/fixtures/live'
import type { LiveEvent, LiveRun, LiveStep, LiveTrail } from '@/types/live.types'
import { Timeline, type TimelineProps } from '../components/Timeline'
import { mergeTimeline } from '../model/timeline'

// ALY-264.7: the desktop flight-log tree (AC-07, AC-08, AC-12, AC-20, AC-26; D-09, D-10, D-16, D-21; LtTreeDesk
// v149). The Timeline renders `buildTree` of the merged entries: the session root, the node rows (disclosure
// buttons) and under an open node its call, parallel, round, task and state rows, as nested lists. Rendered
// directly with a fake events result. Kept from ALY-259.5: agent texts, states, the 404 notice, the older pages,
// the task filter and the accents.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()
const start = (id: string, s: number, over: Partial<LiveEvent> = {}) => makeLiveEvent({ id, at: at(s), createdAt: at(s), ...over })
const stop = (id: string, s: number, over: Partial<LiveEvent> = {}) =>
  makeLiveEvent({ id, at: at(s), createdAt: at(s), kind: 'sub_stop', desc: null, outcome: 'pass', outcomeCode: 'pass', ...over })
const taskMove = (id: string, s: number, over: Partial<LiveEvent> = {}): LiveEvent => ({
  id, at: at(s), createdAt: at(s), runId: LIVE_RUN_UUID, kind: 'task', taskKey: 'ALY-2.1', from: 'in_progress', to: 'in_review', ...over,
})

function fakeEvents(over: Partial<UseLiveRunEventsResult> = {}): UseLiveRunEventsResult {
  return {
    pages: [],
    tail: [],
    status: 'success',
    error: null,
    hasOlder: false,
    isFetchingOlder: false,
    olderError: null,
    fetchOlder: vi.fn(),
    retry: vi.fn(),
    retryOlder: vi.fn(),
    ...over,
  }
}

/** A trail of the given phrases, one per second from `from`; the count is the phrase count unless given. */
function trailOf(texts: readonly string[], from = 1, count: number | null = texts.length, verbs: LiveTrail['verbs'] = []): LiveTrail {
  return { items: texts.map((text, i) => ({ at: at(from + i), text })), verbs, count }
}

const specs = [makeLiveSpec({ tasks: [...makeLiveSpec().tasks, { key: 'ALY-2.2', title: 'Second', status: 'todo', blocked: false, position: 1, dependsOn: [] }] })]

/** A live run with one finished pilot step (with texts and chips), one running copilot step and one task move. */
function story(over: Partial<LiveRun> = {}) {
  const run = makeLiveRun({
    id: LIVE_RUN_UUID,
    subagents: [
      makeLiveSubagent({ id: 'sub-2', role: 'copilot', taskKey: 'ALY-2.1', startedAt: at(120), trail: trailOf(['Checking the parser'], 121), tool: 'Edit' }),
    ],
    ...over,
  })
  const events: LiveEvent[] = [
    start('e4', 120, { subId: 'sub-2', role: 'copilot', desc: 'Copilot: check the events page parser' }),
    taskMove('e3', 90),
    stop('e2', 60, {
      summary: 'Parser done, 12 tests green',
      next: 'reviewers',
      checks: { ok: 5, run: 5 },
    }),
    start('e1', 0, { desc: 'Pilot implement the events page parser' }),
  ]
  const pages = [{ events, nextBefore: null }]
  return { run, pages, entries: mergeTimeline({ pages, tail: [], run }) }
}

function renderTimeline(props: Partial<TimelineProps> = {}) {
  const s = story()
  const all: TimelineProps = {
    run: s.run,
    entries: s.entries,
    events: fakeEvents({ pages: s.pages }),
    specs,
    compact: false,
    reducedMotion: false,
    onOpenKey: vi.fn(),
    ...props,
  }
  const view = render(<Timeline {...all} />)
  return { ...view, props: all }
}

/** Renders a run whose story is the events page `steps[]` (ALY-262 AC-15): segments, rounds and parallel groups. */
function renderSteps(steps: LiveStep[], over: Partial<LiveRun> = {}, events: LiveEvent[] = [], props: Partial<TimelineProps> = {}) {
  const run = makeLiveRun({ id: LIVE_RUN_UUID, mode: 'launch', ...over })
  const pages = [{ events, nextBefore: null, steps }]
  return renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }), ...props })
}

const step = (key: string, over: Partial<LiveStep>) => makeLiveStep({ key, id: key, agentKey: `agent-${key}`, ...over })

/**
 * A slice with a correction round (AC-16, AC-17): Pilot [0-60], Copilot [70-100] ∥ Medic [75-110] (1 MEDIUM, asks a
 * correction), then the Pilot resumed as segment 1 [120-…] running.
 */
const ROUND_STEPS: LiveStep[] = [
  step('p', { agentKey: 'agent-p', role: 'pilot', checks: null, startedAt: at(0), endedAt: at(60), desc: 'Pilot slice ALY-2.1', summary: 'Slice built' }),
  step('c', { role: 'copilot', startedAt: at(70), endedAt: at(100), checks: { ok: 3, run: 3 }, desc: 'check slice 2.1', summary: 'Reruns green' }),
  step('m', {
    role: 'medic', startedAt: at(75), endedAt: at(110), checks: null, outcomeCode: 'blocked', outcome: 'blocked',
    findings: { critical: 0, high: 0, medium: 1, low: 0, info: 0 }, next: 'pilot_correction', desc: 'review slice 2.1', summary: 'Focus is lost',
  }),
  step('p1', { agentKey: 'agent-p', role: 'pilot', segment: 1, state: 'running', startedAt: at(120), endedAt: null, outcome: null, outcomeCode: null, checks: null, next: null, summary: null, desc: 'ALY-2.1 round 2: return focus' }),
]

const section = () => screen.getByRole('region', { name: 'Session timeline' })
const tree = () => within(section()).getByRole('list', { name: 'Flight log' })
/** The tree rows (an activity trail's phrases are list items of their own list, inside a call row). */
const items = () => [...tree().querySelectorAll<HTMLElement>('li[data-kind]')]
const callRow = (id: string) => tree().querySelector<HTMLElement>(`li[data-kind="call"][data-entry-id="${id}"]`)!
const node = (id: string) => tree().querySelector<HTMLElement>(`li[data-kind="node"][data-node-id="${id}"]`)!
const head = (id: string) => node(id).querySelector<HTMLElement>('[data-node-head]')!
const kinds = () => items().map((li) => li.getAttribute('data-kind'))

afterEach(cleanup)

describe('flight-log tree structure (AC-07, D-21; LtTreeDesk)', () => {
  it('marks the section desk density and nests node rows under the root and rows under their node', () => {
    renderTimeline()
    expect(section()).toHaveAttribute('data-density', 'desk')
    expect(tree().tagName).toBe('UL')
    for (const li of tree().querySelectorAll('li')) expect(li.hasAttribute('data-kind') || li.closest('[data-trail]') !== null).toBe(true)
    for (const li of items()) expect(li).toHaveAttribute('data-depth')
    // Root, Planning, 2.1 (open: running) with its pilot, task move and copilot rows, 2.2, Final gates.
    expect(kinds()).toEqual(['root', 'node', 'node', 'call', 'task', 'call', 'node', 'node'])
    expect(items().map((li) => li.getAttribute('data-depth'))).toEqual(['0', '1', '1', '2', '2', '2', '1', '1'])
    const root = items()[0]
    expect(node('task:ALY-2.1').parentElement?.closest('li')).toBe(root)
    expect(callRow('sub-1').parentElement?.closest('li')).toBe(node('task:ALY-2.1'))
  })

  it('never collapses earlier steps behind a button: nodes are not capped (D-16)', () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID })
    const events: LiveEvent[] = []
    for (let i = 0; i < 20; i += 1) events.push(stop(`stop-${i}`, i * 10 + 5, { subId: `s-${i}` }), start(`start-${i}`, i * 10, { subId: `s-${i}` }))
    const pages = [{ events: events.reverse(), nextBefore: null }]
    renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
    expect(within(section()).queryByRole('button', { name: /earlier/ })).toBeNull()
    // Every step is in the 2.1 node, which waits (nothing runs) and so is open by default.
    expect(tree().querySelectorAll('li[data-kind="call"]')).toHaveLength(20)
  })

  it('keeps the header: "flight log", the id and crew out, never the mock event counter or replay controls', () => {
    renderTimeline()
    const header = within(section()).getByTestId('timeline-header')
    expect(header).toHaveTextContent('flight log')
    expect(header).toHaveTextContent('· a1b2 · crew out 1')
    expect(section().textContent).not.toMatch(/event \d+ \/ \d+|replay|next event|mock/)
  })

  it('never puts a live region on the timeline: rows are not announced', () => {
    renderTimeline()
    expect(section().querySelector('[aria-live], [role="status"], [role="log"], [role="alert"]')).toBeNull()
  })
})

// ALY-264.8 (AC-09, AC-30 phone tree part, D-10; LtTreePhone v149): the phone uses the same renderer at the phone
// density. jsdom asserts the density through class names and data attributes (AC-31); the lengths behind the classes
// are pinned by motion-guard (live-static.css) and live-tokens (tokens/live.css).
describe('phone density (ALY-264.8: AC-09, AC-30; LtTreePhone)', () => {
  it('renders the same tree at the phone density: data-density phone, no time column, 24 call glyph', () => {
    renderTimeline({ compact: true })
    expect(section()).toHaveAttribute('data-density', 'phone')
    // Same renderer: the same rows, kinds and depths as on desktop.
    expect(kinds()).toEqual(['root', 'node', 'node', 'call', 'task', 'call', 'node', 'node'])
    expect(items().map((li) => li.getAttribute('data-depth'))).toEqual(['0', '1', '1', '2', '2', '2', '1', '1'])
    expect(section().querySelector('[data-time], .live-tree-time')).toBeNull()
    // LtTreePhone draws no dot layer on the section.
    expect(section().querySelector(':scope > [data-tone]')).toBeNull()
    const glyphs = [...tree().querySelectorAll('[data-call-glyph]')]
    expect(glyphs).toHaveLength(2)
    for (const glyph of glyphs) {
      expect(glyph).toHaveClass('size-ay-24')
      expect(glyph).not.toHaveClass('size-ay-28')
    }
    expect(callRow('sub-2').querySelector('[data-call-glyph]')).toHaveClass('ring-ay-a', 'shadow-ay-glow', 'live-bob')
    // The phone node button: the 44 px touch target by its own class (ALY-286.10), not the desktop `live-tree-node`.
    expect(head('task:ALY-2.1')).toHaveClass('live-tree-node-phone')
    expect(head('task:ALY-2.1')).not.toHaveClass('live-tree-node')
    // "N actions so far" is desktop only (AC-20).
    expect(callRow('sub-2')).not.toHaveTextContent('actions so far')
    // Chips at the phone density (board chipSt 20/6/9.5; ALY-264.9 carry-forward, LV-140).
    const chips = [...tree().querySelectorAll('[data-chip]')]
    expect(chips.length).toBeGreaterThan(0)
    for (const c of chips) {
      expect(c).toHaveClass('h-ay-20', 'px-ay-6', 'text-ay-2xs')
      expect(c).not.toHaveClass('h-ay-24')
    }
  })

  it('keeps the desktop density on desktop: the time column, the 28 glyph and the 44 node row', () => {
    renderTimeline()
    expect(section().querySelectorAll('.live-tree-time').length).toBeGreaterThan(0)
    expect(section().querySelectorAll(':scope > [data-tone]')).toHaveLength(2)
    expect(callRow('sub-2').querySelector('[data-call-glyph]')).toHaveClass('size-ay-28')
    expect(head('task:ALY-2.1')).toHaveClass('live-tree-node')
    expect(head('task:ALY-2.1')).not.toHaveClass('live-tree-node-phone')
    const chips = [...tree().querySelectorAll('[data-chip]')]
    expect(chips.length).toBeGreaterThan(0)
    for (const c of chips) expect(c).toHaveClass('h-ay-24', 'px-ay-8', 'text-ay-xs')
  })

  it('indents a deeper level 12 on the phone (22 on desktop) and starts each rail 8 after its border', () => {
    renderSteps(ROUND_STEPS, {}, [], { compact: true })
    expect(callRow('p1')).toHaveAttribute('data-depth', '3')
    const deep = callRow('p1').querySelector('[data-rail]')
    expect(deep).toHaveClass('live-tree-deep-phone', 'pl-ay-8')
    expect(deep).not.toHaveClass('live-tree-deep')
    const flat = callRow('p').querySelector('[data-rail]')
    expect(flat).toHaveClass('pl-ay-8')
    expect(flat).not.toHaveClass('live-tree-deep-phone')
    expect(tree().querySelector('li[data-kind="round"] [data-rail]')).not.toHaveClass('live-tree-deep-phone')
  })

  it('opens and folds a node with a tap anywhere on its row: one button, no control nested inside it', async () => {
    renderTimeline({ compact: true })
    const h = head('task:ALY-2.1')
    expect(h.tagName).toBe('BUTTON')
    expect(h).toHaveAttribute('aria-expanded', 'true')
    expect(h.querySelector('a, button, input, [role="button"], [role="link"], [tabindex]')).toBeNull()
    // Tap on the title folds it; the rows leave the DOM.
    await userEvent.click(within(h).getByText('First'))
    expect(h).toHaveAttribute('aria-expanded', 'false')
    expect(callRow('sub-1')).toBeNull()
    // Tap on the status chip opens it again.
    await userEvent.click(within(h).getByText('▶ running'))
    expect(h).toHaveAttribute('aria-expanded', 'true')
    expect(callRow('sub-1')).not.toBeNull()
    // Tap on the caret folds it again.
    await userEvent.click(within(h).getByText('▾'))
    expect(h).toHaveAttribute('aria-expanded', 'false')
    // The key links stay in the rows, outside the button.
    await userEvent.click(h)
    expect(within(callRow('sub-2')).getByRole('button', { name: /ALY-2\.1/ }).closest('[data-node-head]')).toBeNull()
  })

  it('has no order toggle and keeps the compact header: "log", without the id or the crew-out counter', () => {
    renderTimeline({ compact: true })
    expect(within(section()).queryByRole('group', { name: 'Order' })).toBeNull()
    expect(within(section()).queryByRole('button', { name: /newest first|story order|oldest first/ })).toBeNull()
    const header = within(section()).getByTestId('timeline-header')
    expect(within(header).getByText('log')).toHaveClass('font-ay-hud', 'text-ay-2xs')
    expect(header).not.toHaveTextContent('crew out')
    expect(header).not.toHaveTextContent('a1b2')
  })
})

describe('the root (AC-12, AC-27)', () => {
  it('shows the session label with the short id small beside it, the sub line and the session chip', () => {
    renderTimeline()
    const root = items()[0]
    expect(root).toHaveAttribute('data-kind', 'root')
    expect(within(root).getByText('ALY-2 · Spec')).toHaveAttribute('data-root-label')
    expect(within(root).getByText('a1b2')).toHaveClass('font-mono', 'text-ay-xs', 'text-ay-m')
    expect(within(root).getByText('claude-code · bridge · laptop')).toBeInTheDocument()
    expect(root.querySelector('[data-state="crew_out"]')).toHaveTextContent('▶ crew out 1')
  })

  it('updates the label when a better source appears', () => {
    const { rerender, props } = renderTimeline()
    rerender(<Timeline {...props} run={{ ...props.run, label: 'Live tree slice', labelSource: 'explicit' }} />)
    expect(within(items()[0]).getByText('Live tree slice')).toHaveAttribute('data-root-label')
  })

  it('reads "✓ ended" in an ended run, even with an orphan running step', () => {
    const s = story({ state: 'idle', endedAt: at(300), endReason: 'clear' })
    renderTimeline({ run: s.run, entries: s.entries })
    expect(items()[0].querySelector('[data-state="ended"]')).toHaveTextContent('✓ ended')
  })
})

describe('node rows (AC-08, AC-18, AC-26)', () => {
  it('draws the running node open and lit: ▾ caret, task glyph, short key, title, no status chip, ticking duration', () => {
    renderTimeline()
    const h = head('task:ALY-2.1')
    expect(h.tagName).toBe('BUTTON')
    expect(h).toHaveAttribute('aria-expanded', 'true')
    expect(within(h).getByText('▾')).toBeInTheDocument()
    expect(h.querySelector('[data-glyph="in_progress"]')).not.toBeNull()
    expect(within(h).getByText('2.1')).toHaveClass('font-mono', 'font-bold', 'text-ay-a')
    expect(within(h).getByText('First')).toBeInTheDocument()
    expect(h.querySelector('[data-chip]')).toBeNull()
    expect(h).toHaveClass('border-ay-a', 'bg-ay-as')
    expect(h.querySelector('[data-duration]')).not.toBeNull()
  })

  it('draws a queued node not clickable: · caret, dashed "queued" chip, its title, dimmed', () => {
    renderTimeline()
    const h = head('gates')
    expect(h.tagName).not.toBe('BUTTON')
    expect(h).not.toHaveAttribute('aria-expanded')
    expect(within(node('gates')).queryByRole('button')).toBeNull()
    expect(within(h).getByText('·')).toBeInTheDocument()
    expect(within(h).getByText('Final gates')).toBeInTheDocument()
    expect(within(h).getByText('Shield · Inspector')).toBeInTheDocument()
    const chip = within(h).getByText('queued')
    expect(chip).toHaveAttribute('data-dashed', 'true')
    expect(h).toHaveClass('opacity-60', 'border-dashed')
    // Final gates take the star, Planning the Pathfinder's glyph.
    expect(h.querySelector('[data-glyph="star"]')).not.toBeNull()
    expect(head('planning').querySelector('[data-role="architect"]')).not.toBeNull()
  })

  it('folds a node on click: ▸ caret, "<label> · <summary>" in mono, its status chip, and its rows leave the DOM', async () => {
    renderTimeline()
    const h = head('task:ALY-2.1')
    const controls = h.getAttribute('aria-controls')
    expect(controls).toBeTruthy()
    expect(document.getElementById(controls!)?.tagName).toBe('UL')
    await userEvent.click(h)
    expect(h).toHaveAttribute('aria-expanded', 'false')
    expect(within(h).getByText('▸')).toBeInTheDocument()
    expect(within(h).getByText('· Engineer ✓ 5/5 · Inspector …')).toHaveClass('font-mono')
    expect(within(h).getByText('▶ running')).toHaveAttribute('data-tone', 'accent')
    expect(callRow('sub-1')).toBeNull()
    expect(node('task:ALY-2.1').querySelector('ul')).toBeNull()
    await userEvent.click(h)
    expect(h).toHaveAttribute('aria-expanded', 'true')
    expect(callRow('sub-1')).not.toBeNull()
  })

  it('opens a folded node on click and shows "✓ done" with the final duration when its task is done', async () => {
    const doneSpecs = [makeLiveSpec({ tasks: [{ ...makeLiveSpec().tasks[0], status: 'done' }] })]
    const run = makeLiveRun({ id: LIVE_RUN_UUID })
    const pages = [{ events: [stop('e2', 60, { checks: { ok: 2, run: 2 } }), start('e1', 0)], nextBefore: null }]
    renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }), specs: doneSpecs })
    const h = head('task:ALY-2.1')
    expect(h).toHaveAttribute('aria-expanded', 'false')
    expect(within(h).getByText('✓ done')).toHaveAttribute('data-tone', 'ok')
    expect(within(h).getByText('1m 00s')).toBeInTheDocument()
    expect(h.querySelector('[data-glyph="done"]')).not.toBeNull()
    await userEvent.click(h)
    expect(callRow('sub-1')).not.toBeNull()
  })
})

// ALY-282 (AC-04, D-02): the honest chip of a task in progress with no call placed, through the real tree at both
// densities. The status chip shows only while folded, so ALY-2.1 runs: a waiting node opens by default only when
// nothing in the run runs.
describe('a waiting node with no call (ALY-282 AC-04; LtTreeDesk, LtTreePhone)', () => {
  const noStepSpecs = [
    makeLiveSpec({ tasks: [...makeLiveSpec().tasks, { key: 'ALY-2.2', title: 'Second', status: 'in_progress', blocked: false, position: 1, dependsOn: [] }] }),
  ]

  function renderNoStep(compact: boolean) {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, subagents: [makeLiveSubagent({ id: 'sub-2', role: 'copilot', taskKey: 'ALY-2.1', startedAt: at(120) })] })
    const events = [start('e2', 120, { subId: 'sub-2', role: 'copilot' }), taskMove('e1', 30, { taskKey: 'ALY-2.2', from: 'todo', to: 'in_progress' })]
    const pages = [{ events, nextBefore: null }]
    renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }), specs: noStepSpecs, compact })
  }

  it.each([
    { density: 'desk', compact: false, sizes: ['h-ay-24', 'px-ay-8', 'text-ay-xs'] },
    { density: 'phone', compact: true, sizes: ['h-ay-20', 'px-ay-6', 'text-ay-2xs'] },
  ])('reads "▶ starting" at the $density density: accent, solid, ay tokens only, never "back with the Commander"', async ({ density, compact, sizes }) => {
    renderNoStep(compact)
    expect(section()).toHaveAttribute('data-density', density)
    expect(node('task:ALY-2.1')).toHaveAttribute('data-status', 'running')
    expect(node('task:ALY-2.2')).toHaveAttribute('data-status', 'waiting')
    const h = head('task:ALY-2.2')
    expect(h).toHaveAttribute('aria-expanded', 'false')

    const chip = within(h).getByText('▶ starting')
    expect(chip).toHaveAttribute('data-chip')
    expect(chip).toHaveAttribute('data-tone', 'accent')
    expect(chip).toHaveAttribute('data-dashed', 'false')
    expect(chip).toHaveClass('border-ay-a', 'text-ay-a', 'border-solid', ...sizes)
    expect(chip).not.toHaveClass('border-ay-blue')
    expect([...h.querySelectorAll('[data-chip]')].map((c) => c.textContent)).toEqual(['▶ starting'])
    expect(h).not.toHaveTextContent('back with the Commander')

    // The node holds its task move and no call: the fixture is the case AC-04 names.
    await userEvent.click(h)
    expect(node('task:ALY-2.2').querySelectorAll('li[data-kind="task"]')).toHaveLength(1)
    expect(node('task:ALY-2.2').querySelector('li[data-kind="call"]')).toBeNull()
  })
})

describe('call rows (AC-20)', () => {
  it('a running call: lit 28 glyph with bob, Silkscreen role, START without the role word, "running" ticking, progress tag', () => {
    renderTimeline()
    const r = callRow('sub-2')
    expect(r).toHaveAttribute('data-depth', '2')
    const glyph = r.querySelector('[data-call-glyph]')!
    expect(glyph).toHaveClass('size-ay-28', 'ring-ay-a', 'shadow-ay-glow', 'live-bob')
    expect(within(r).getByText('Inspector')).toHaveClass('font-ay-hud', 'text-ay-a')
    expect(within(r).getByText('check the events page parser')).toHaveAttribute('data-agent-said')
    expect(r.querySelector('[data-call-meta]')).toHaveTextContent(/^running \d/)
    expect(r.querySelector('[data-call-meta] [data-duration]')).not.toBeNull()
    expect(within(r).getByText('progress')).toHaveClass('font-ay-hud')
    expect(r.querySelector('[data-progress]')).toHaveTextContent('Checking the parser')
    // The interim "tool X" PROGRESS line is gone (ALY-264.9): the trail's newest phrase is PROGRESS.
    expect(r).not.toHaveTextContent('tool Edit')
    expect(within(r).queryByRole('group', { name: 'reported by the agent' })).toBeNull()
    expect(r).not.toHaveTextContent('↳')
  })

  it('an ended call: "↳ <summary>", its chips, the duration, the start time and no bob', () => {
    renderTimeline()
    const r = callRow('sub-1')
    expect(within(r).getByText('implement the events page parser')).toHaveAttribute('data-agent-said')
    expect(r).toHaveTextContent('↳ Parser done, 12 tests green')
    const chips = within(r).getByRole('group', { name: 'reported by the agent' })
    expect(within(chips).getByText('✓ 5/5 checks')).toBeInTheDocument()
    expect(r.querySelector('[data-call-meta]')).toHaveTextContent('1m 00s')
    expect(within(r).getByText(/^\d\d:\d\d:\d\d$/)).toBeInTheDocument()
    expect(r.querySelector('[data-call-glyph]')).not.toHaveClass('live-bob')
    expect(r.querySelector('[data-call-glyph]')).toHaveClass('ring-ay-b2')
  })

  it('links only the step\'s own task key and opens the peek from it', async () => {
    const { props } = renderTimeline()
    await userEvent.click(within(callRow('sub-1')).getByRole('button', { name: 'ALY-2.1' }))
    expect(props.onOpenKey).toHaveBeenCalledWith({ kind: 'task', specKey: 'ALY-2', taskKey: 'ALY-2.1' }, expect.any(HTMLElement))
    expect(head('task:ALY-2.1')).toHaveAttribute('aria-expanded', 'true')
  })

  it('shows "▸ starting…" on a running call with no phrase yet', () => {
    const s = story({ subagents: [makeLiveSubagent({ id: 'sub-2', role: 'copilot', taskKey: 'ALY-2.1', startedAt: at(120) })] })
    renderTimeline({ run: s.run, entries: s.entries })
    expect(callRow('sub-2')).toHaveTextContent('▸ starting…')
    expect(within(callRow('sub-2')).queryByText('progress')).toBeNull()
  })

  it('counts "N actions so far" from the trail while running', () => {
    renderSteps([step('a', { role: 'pilot', state: 'running', endedAt: null, outcome: null, outcomeCode: null, checks: null, trail: { items: [{ at: at(1), text: 'Read the spec' }], verbs: [{ verb: 'Read', n: 3 }], count: 3 } })])
    const r = callRow('a')
    expect(within(r).getByText('progress')).toBeInTheDocument()
    expect(within(r).getByText('3 actions so far')).toBeInTheDocument()
  })

  it('a step known only by its stop shows the stop time marked as such and no duration (AC-02)', () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID })
    const pages = [{ events: [stop('e2', 60, { subId: 'lost' })], nextBefore: null }]
    renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
    const r = callRow('lost')
    expect(r.querySelector('[data-time="stop"]')).toHaveTextContent(/^\d\d:\d\d:\d\d$/)
    expect(r.querySelector('[data-call-meta]')).toHaveTextContent('start unknown')
    expect(r.querySelector('[data-duration]')).toBeNull()
  })

  it('falls back to the fixed templates without texts and shows no key link without a task key', async () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID })
    const pages = [{ events: [stop('e2', 60, { taskKey: null, summary: null }), start('e1', 0, { taskKey: null, desc: null })], nextBefore: null }]
    renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
    // An Engineer without a task key builds all tasks: it is in "Build".
    expect(head('build')).toHaveTextContent('Build')
    if (callRow('sub-1') === null) await userEvent.click(head('build'))
    const r = callRow('sub-1')
    expect(within(r).queryByRole('button')).toBeNull()
    expect(r).toHaveTextContent('launched')
    expect(r).toHaveTextContent('↳ Engineer returned · pass')
    expect(r.querySelector('[data-agent-said]')).toBeNull()
  })
})

describe('parallel groups, rounds and nested rows (AC-16, AC-17)', () => {
  it('draws "∥ 2 in parallel" with a dashed blue rail on the parallel calls and a solid rail on the others', () => {
    renderSteps(ROUND_STEPS)
    const par = tree().querySelector<HTMLElement>('li[data-kind="par"]')!
    expect(par).toHaveTextContent('∥ 2 in parallel')
    expect(par).toHaveAttribute('data-depth', '2')
    expect(par.querySelector('[data-rail]')).toHaveClass('border-dashed', 'border-ay-blue')
    for (const id of ['c', 'm']) expect(callRow(id).querySelector('[data-rail]')).toHaveClass('border-dashed', 'border-ay-blue')
    expect(callRow('p').querySelector('[data-rail]')).toHaveClass('border-ay-b2')
    expect(callRow('p').querySelector('[data-rail]')).not.toHaveClass('border-dashed')
  })

  it('opens a round one level deeper: "↻ round 2 · after Inspector 1 MEDIUM", later calls at depth 3 and indented', () => {
    renderSteps(ROUND_STEPS)
    const round = tree().querySelector<HTMLElement>('li[data-kind="round"]')!
    expect(round).toHaveTextContent('↻ round 2 · after Inspector 1 MEDIUM')
    expect(round.querySelector('.font-ay-hud')).toHaveClass('text-ay-blue')
    expect(callRow('p1')).toHaveAttribute('data-depth', '3')
    expect(callRow('p1').querySelector('[data-rail]')).toHaveClass('live-tree-deep')
    expect(callRow('p').querySelector('[data-rail]')).not.toHaveClass('live-tree-deep')
    // The resumed Pilot: START without its role word, the medic's blocking chip and correction chip.
    expect(within(callRow('p')).getByText('slice ALY-2.1')).toBeInTheDocument()
    const chips = within(callRow('m')).getByRole('group', { name: 'reported by the agent' })
    expect(within(chips).getByText('! 1 MEDIUM')).toBeInTheDocument()
    expect(within(chips).getByText('→ correction round')).toBeInTheDocument()
  })

  it('opens the peek from a nested row of a round without folding the node', async () => {
    const { props } = renderSteps(ROUND_STEPS)
    await userEvent.click(within(callRow('p1')).getByRole('button', { name: 'ALY-2.1' }))
    expect(props.onOpenKey).toHaveBeenCalledWith({ kind: 'task', specKey: 'ALY-2', taskKey: 'ALY-2.1' }, expect.any(HTMLElement))
    expect(head('task:ALY-2.1')).toHaveAttribute('aria-expanded', 'true')
  })

  it('opens the peek from a row of a node the user folded and opened again', async () => {
    const { props } = renderSteps(ROUND_STEPS)
    await userEvent.click(head('task:ALY-2.1'))
    expect(head('task:ALY-2.1')).toHaveTextContent('· Engineer ✓ · Inspector ✓ 3/3 ∥ Inspector 1 MEDIUM → round 2 …')
    await userEvent.click(head('task:ALY-2.1'))
    await userEvent.click(within(callRow('m')).getByRole('button', { name: 'ALY-2.1' }))
    expect(props.onOpenKey).toHaveBeenCalledTimes(1)
  })
})

describe('task and state rows (AC-07, AC-15)', () => {
  it('shows a task move inside its node: status glyph, key link and fixed words', () => {
    renderTimeline()
    const move = tree().querySelector<HTMLElement>('li[data-kind="task"]')!
    expect(move).toHaveAttribute('data-entry-id', 'e3')
    expect(move.querySelector('[data-glyph="in_review"]')).not.toBeNull()
    expect(within(move).getByRole('button', { name: 'ALY-2.1' })).toBeInTheDocument()
    expect(move).toHaveTextContent('in progress → in review')
  })

  it('puts a live needs-you row in the node of the latest started call, and the ended row at the root', () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, state: 'waiting_input', noteCode: null })
    const pages = [{
      events: [{ id: 'ask', at: at(30), createdAt: at(30), runId: LIVE_RUN_UUID, kind: 'state', state: 'waiting_input' } as LiveEvent, stop('e2', 20), start('e1', 0)],
      nextBefore: null,
    }]
    renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
    const ask = node('task:ALY-2.1').querySelector<HTMLElement>('li[data-kind="state"]')!
    expect(ask).toHaveAttribute('data-depth', '2')
    expect(within(ask).getByText('? needs you')).toHaveAttribute('data-dashed', 'false')
    expect(ask).toHaveTextContent('session state · shown because it needs you')
    cleanup()

    const ended = makeLiveRun({ id: LIVE_RUN_UUID, state: 'ended', endedAt: at(40), pr: 42 })
    renderTimeline({ run: ended, entries: mergeTimeline({ pages, tail: [], run: ended }), events: fakeEvents({ pages }) })
    const rootRows = [...items()[0].querySelectorAll<HTMLElement>(':scope > ul > li[data-kind="state"]')]
    expect(rootRows.map((r) => r.getAttribute('data-depth'))).toEqual(['1'])
    expect(within(rootRows[0]).getByText('✓ ended · PR #42 opened')).toHaveAttribute('data-dashed', 'true')
  })
})

describe('agent texts (AC-11, D-44)', () => {
  function hostile(desc: string, summary: string) {
    const run = makeLiveRun({ id: LIVE_RUN_UUID })
    const pages = [{ events: [stop('e2', 60, { summary }), start('e1', 0, { desc })], nextBefore: null }]
    return renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
  }

  it('renders markup as inert text and never links a key inside the text', () => {
    hostile(LIVE_HOSTILE_TEXTS.markup, LIVE_HOSTILE_TEXTS.markup)
    const r = callRow('sub-1')
    expect(section().querySelector('img, script, a, iframe')).toBeNull()
    expect(r.textContent).toContain('<img src=x onerror="alert(1)">')
    // Only the step's own task key is a link; the "ALY-1.1" inside the text stays text.
    expect(within(r).getAllByRole('button').map((b) => b.textContent)).toEqual(['ALY-2.1'])
  })

  it('strips bidi and control characters and keeps one line', () => {
    hostile(LIVE_HOSTILE_TEXTS.bidi, LIVE_HOSTILE_TEXTS.control)
    for (const el of callRow('sub-1').querySelectorAll('[data-agent-said]')) {
      const text = el.textContent ?? ''
      expect([...text].some((ch) => { const cp = ch.codePointAt(0) ?? 0; return cp < 0x20 || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x2028 })).toBe(false)
    }
  })

  it('styles agent text distinctly, wraps 140 unbroken characters anywhere, and puts no text in title', () => {
    hostile(LIVE_HOSTILE_TEXTS.unbroken, LIVE_HOSTILE_TEXTS.astral)
    const said = [...callRow('sub-1').querySelectorAll<HTMLElement>('[data-agent-said]')]
    expect(said).toHaveLength(2)
    for (const el of said) expect(el).toHaveClass('live-said', 'min-w-ay-0', 'italic')
    expect(said[0].textContent).toBe(LIVE_HOSTILE_TEXTS.unbroken)
    for (const el of section().querySelectorAll('[title]')) expect((el.getAttribute('title') ?? '').length).toBeLessThanOrEqual(32)
  })

  it('renders a hostile session label at the root as text', () => {
    const s = story({ label: LIVE_HOSTILE_TEXTS.markup, labelSource: 'explicit' })
    renderTimeline({ run: s.run, entries: s.entries })
    expect(section().querySelector('img, script, a')).toBeNull()
    expect(items()[0].querySelector('[data-root-label]')?.textContent).toContain('<img src=x')
  })
})

describe('older pages (D-50, D-47)', () => {
  it('offers "load earlier steps" above the tree when the server has more, and fetches it', async () => {
    const s = story()
    const events = fakeEvents({ pages: s.pages, hasOlder: true })
    renderTimeline({ events })
    await userEvent.click(within(section()).getByRole('button', { name: 'load earlier steps' }))
    expect(events.fetchOlder).toHaveBeenCalledTimes(1)
  })

  it('turns a failed older page into an inline retry row and keeps the loaded rows', async () => {
    const s = story()
    const events = fakeEvents({ pages: s.pages, hasOlder: true, olderError: new Error('down') })
    renderTimeline({ events })
    const retryRow = within(section()).getByTestId('timeline-older-error')
    await userEvent.click(within(retryRow).getByRole('button', { name: /retry/i }))
    expect(events.retryOlder).toHaveBeenCalledTimes(1)
    expect(callRow('sub-1')).not.toBeNull()
  })
})

// ALY-264.3 medic finding: a newest page of flips alone (no row since AC-03) must still reach the older pages (D-50).
describe('a newest page of state flips only (ALY-264 AC-03, ALY-259 D-50)', () => {
  function flipsOnly(over: Partial<UseLiveRunEventsResult>) {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, role: 'session', subagents: [] })
    const states = ['working', 'idle', 'started'] as const
    const flips: LiveEvent[] = Array.from({ length: 50 }, (_, i) => ({
      id: `f${i}`, at: at(100 - i), createdAt: at(100 - i), runId: LIVE_RUN_UUID, kind: 'state', state: states[i % 3],
    }))
    const pages = [{ events: flips, nextBefore: 'cursor' }]
    const entries = mergeTimeline({ pages, tail: [], run })
    const events = fakeEvents({ pages, hasOlder: true, ...over })
    renderTimeline({ run, entries, events })
    return { entries, events }
  }

  it('shows the empty state with "load earlier steps", which fetches the older page', async () => {
    const { entries, events } = flipsOnly({})
    expect(entries).toEqual([])
    expect(within(section()).getByText(/waiting for the first step/)).toBeInTheDocument()
    await userEvent.click(within(section()).getByRole('button', { name: 'load earlier steps' }))
    expect(events.fetchOlder).toHaveBeenCalledTimes(1)
  })

  it('shows the inline retry when the older page failed', async () => {
    const { events } = flipsOnly({ olderError: new Error('down') })
    const retryRow = within(section()).getByTestId('timeline-older-error')
    await userEvent.click(within(retryRow).getByRole('button', { name: /retry/i }))
    expect(events.retryOlder).toHaveBeenCalledTimes(1)
  })
})

// ALY-264.16 (AC-22, D-21): follow mode. Following by default ("● following live", the AC-26 defaults, the active node
// kept in view while the list scrolls); a manual open or fold pauses it, keeps the manual states and shows the jump
// pill "↓ jump to active · N new"; the pill follows again, clears the manual opens and folds the expanded trails;
// expanding a trail never pauses. scrollIntoView is a no-op stub in jsdom: the tests spy on it.
describe('follow mode (AC-22, D-21)', () => {
  const pill = () => within(section()).queryByRole('button', { name: /jump to active/ })
  const header = () => within(section()).getByTestId('timeline-header')
  /** The story plus a task move at 200 s (one visible change). */
  const grown = (s: ReturnType<typeof story>) => {
    const pages = [{ events: [taskMove('e9', 200, { from: 'in_review', to: 'in_progress' }), ...s.pages[0].events], nextBefore: null }]
    return mergeTimeline({ pages, tail: [], run: s.run })
  }
  /** The list overflows its box (jsdom lays nothing out) and sits in the viewport unless `top` says otherwise. */
  const overflow = (top = 100) => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 800, 600))
  }
  afterEach(() => vi.restoreAllMocks())

  it('follows by default: "● following live" in the header, the defaults open, no pill', () => {
    renderTimeline()
    expect(within(header()).getByText('● following live')).toHaveClass('font-mono', 'text-ay-a')
    expect(head('task:ALY-2.1')).toHaveAttribute('aria-expanded', 'true')
    expect(head('planning')).not.toHaveAttribute('aria-expanded', 'true')
    expect(pill()).toBeNull()
    cleanup()
    renderTimeline({ compact: true })
    expect(within(header()).getByText('● following live')).toHaveClass('text-ay-2xs')
  })

  it('a manual fold stops following, keeps the manual state through updates and shows the pill with "N new"', async () => {
    const s = story()
    const { rerender, props } = renderTimeline()
    await userEvent.click(head('task:ALY-2.1'))
    expect(head('task:ALY-2.1')).toHaveAttribute('aria-expanded', 'false')
    expect(header()).not.toHaveTextContent('following live')
    // A button, never a live region (AttentionAnnouncer stays the only one).
    expect(pill()).toHaveTextContent(/^↓ jump to active$/)
    expect(pill()!.closest('[aria-live]')).toBeNull()
    expect(section().querySelector('[aria-live], [role="status"], [role="log"], [role="alert"]')).toBeNull()
    rerender(<Timeline {...props} entries={grown(s)} />)
    expect(head('task:ALY-2.1')).toHaveAttribute('aria-expanded', 'false')
    expect(pill()).toHaveTextContent(/^↓ jump to active · 1 new$/)
  })

  it('the pill follows again: clears the manual opens and the count, folds the expanded trails, scrolls to the active node', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const steps = [
      step('r', { role: 'recon', taskKey: null, startedAt: at(0), endedAt: at(5) }),
      step('a', { role: 'pilot', taskKey: 'ALY-2.1', startedAt: at(10), endedAt: at(60), trail: trailOf(['Read tree.ts', 'Edit tree.ts'], 11, 2) }),
      step('b', { role: 'copilot', taskKey: 'ALY-2.1', state: 'running', startedAt: at(70), endedAt: null, outcome: null, outcomeCode: null, checks: null, summary: null }),
    ]
    renderSteps(steps)
    const fold = () => within(callRow('a')).getByRole('button', { name: /2 actions/ })
    // Expanding a trail never stops following.
    await userEvent.click(fold())
    expect(fold()).toHaveAttribute('aria-expanded', 'true')
    expect(header()).toHaveTextContent('● following live')
    expect(pill()).toBeNull()
    // Opening Planning by hand pauses; the trail stays expanded.
    expect(head('planning')).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(head('planning'))
    expect(head('planning')).toHaveAttribute('aria-expanded', 'true')
    expect(fold()).toHaveAttribute('aria-expanded', 'true')
    scroll.mockClear()
    await userEvent.click(pill()!)
    expect(header()).toHaveTextContent('● following live')
    expect(pill()).toBeNull()
    expect(head('planning')).toHaveAttribute('aria-expanded', 'false')
    expect(fold()).toHaveAttribute('aria-expanded', 'false')
    expect(scroll).toHaveBeenCalledWith({ block: 'start' })
    expect(scroll.mock.contexts.at(-1)).toBe(node('task:ALY-2.1'))
    // The focus lands on the active node, not on the body.
    expect(document.activeElement).toBe(head('task:ALY-2.1'))
  })

  it('keeps the active node in view by moving the list alone while following and the list scrolls, never once paused', async () => {
    overflow()
    const page = vi.spyOn(Element.prototype, 'scrollIntoView')
    const moved = vi.spyOn(Element.prototype, 'scrollTop', 'set')
    // The list is 620 high at the top; a node sits 100 below its bottom edge.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const inList = this.classList.contains('live-tl-list')
      return (inList ? { top: 0, bottom: 620, height: 620, left: 0, right: 400 } : { top: 700, bottom: 720, height: 20, left: 0, right: 400 }) as DOMRect
    })
    const s = story()
    const { rerender, props } = renderTimeline()
    expect(moved).toHaveBeenCalledWith(100)
    moved.mockClear()
    rerender(<Timeline {...props} entries={grown(s)} />)
    expect(moved).toHaveBeenCalledTimes(1)
    moved.mockClear()
    await userEvent.click(head('task:ALY-2.1'))
    const more = mergeTimeline({ pages: [{ events: [taskMove('e10', 210), ...s.pages[0].events], nextBefore: null }], tail: [], run: s.run })
    rerender(<Timeline {...props} entries={more} />)
    expect(moved).not.toHaveBeenCalled()
    // The page around the list never moves.
    expect(page).not.toHaveBeenCalled()
  })

  it('never drags the page back while the list is out of the viewport (the user scrolled up to the strip)', () => {
    overflow(-900)
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    const s = story()
    const { rerender, props } = renderTimeline()
    rerender(<Timeline {...props} entries={grown(s)} />)
    expect(scroll).not.toHaveBeenCalled()
    cleanup()
    overflow(window.innerHeight + 10)
    renderTimeline()
    expect(scroll).not.toHaveBeenCalled()
  })

  it('never scrolls while the list fits its box', () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    renderTimeline()
    expect(scroll).not.toHaveBeenCalled()
  })

  // ALY-267 D-22, contract 10: "Open in the tree" lands on a freshly mounted tree.
  describe('node reveal (ALY-267 D-22)', () => {
    const steps = [
      step('r', { role: 'recon', taskKey: null, startedAt: at(0), endedAt: at(5) }),
      step('a', { role: 'pilot', taskKey: 'ALY-2.1', startedAt: at(10), endedAt: at(60) }),
      step('w', { role: 'watcher', taskKey: null, startedAt: at(70), endedAt: at(80) }),
      step('s', { role: null, type: 'mystery', taskKey: null, startedAt: at(90), endedAt: at(95) }),
      step('b', { role: 'copilot', taskKey: 'ALY-2.2', state: 'running', startedAt: at(100), endedAt: null, outcome: null, outcomeCode: null, checks: null, summary: null }),
    ]

    it.each(['planning', 'gates', 'other', 'task:ALY-2.1'])('opens %s, scrolls to it, highlights it and pauses on mount', (id) => {
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
      renderSteps(steps, {}, [], { revealNode: { nodeId: id, seq: 1 } })
      expect(head(id)).toHaveAttribute('aria-expanded', 'true')
      expect(node(id)).toHaveAttribute('data-highlight', 'true')
      expect(scroll.mock.contexts.at(-1)).toBe(node(id))
      expect(scroll).toHaveBeenCalledWith({ block: 'start' })
      expect(header()).not.toHaveTextContent('following live')
      expect(pill()).toHaveTextContent(/^↓ jump to active$/)
    })

    it('waits for the loaded story: the list is not there before', () => {
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
      const run = makeLiveRun({ id: LIVE_RUN_UUID, mode: 'launch' })
      const pages = [{ events: [], nextBefore: null, steps }]
      const entries = mergeTimeline({ pages, tail: [], run })
      const { rerender, props } = renderTimeline({ run, entries, events: fakeEvents({ status: 'pending' }), revealNode: { nodeId: 'planning', seq: 1 } })
      expect(header()).toHaveTextContent('● following live')
      expect(scroll).not.toHaveBeenCalled()
      rerender(<Timeline {...props} events={fakeEvents({ pages })} />)
      expect(node('planning')).toHaveAttribute('data-highlight', 'true')
      expect(scroll.mock.contexts.at(-1)).toBe(node('planning'))
    })

    it('leaves a tree without a reveal following', () => {
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
      renderSteps(steps, {}, [], { revealNode: null })
      expect(header()).toHaveTextContent('● following live')
      expect(section().querySelector('[data-highlight]')).toBeNull()
      expect(scroll).not.toHaveBeenCalled()
    })
  })
})

// ALY-264.16 (AC-32; ALY-259 AC-06, D-47): the task filter never hides a node or a row: picking a task scrolls its
// node into view, opens it and highlights it with the accent outline for 2 s (fake timers), and stops following.
describe('task filter touch targets (ALY-286.10)', () => {
  const twoTabs = () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID })
    const pages = [{ events: [stop('e4', 70, { subId: 'b', taskKey: 'ALY-2.2' }), start('e3', 40, { subId: 'b', taskKey: 'ALY-2.2' }), start('e1', 0)], nextBefore: null }]
    return { run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) }
  }
  const tabEls = () => within(within(section()).getByRole('tablist', { name: 'Filter by task' })).getAllByRole('tab')

  it('gives every filter tab the 44 px touch class on the phone, and none on desktop', () => {
    renderTimeline({ ...twoTabs(), compact: true })
    expect(tabEls().length).toBe(3)
    for (const tab of tabEls()) expect(tab).toHaveClass('live-touch')
    cleanup()
    renderTimeline(twoTabs())
    for (const tab of tabEls()) {
      expect(tab).not.toHaveClass('live-touch')
      expect(tab).toHaveClass('h-ay-32', 'px-ay-14')
    }
  })
})

describe('task filter (ALY-259 AC-06, D-47; scroll-to in ALY-264.16)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  /** 2.1 runs (its call has no stop), 2.2 ended. */
  const twoTasks = () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID })
    const pages = [{ events: [stop('e4', 70, { subId: 'b', taskKey: 'ALY-2.2' }), start('e3', 40, { subId: 'b', taskKey: 'ALY-2.2' }), start('e1', 0)], nextBefore: null }]
    return { run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) }
  }
  const tabs = () => within(section()).getByRole('tablist', { name: 'Filter by task' })

  it('offers "all" plus one tab per task; a pick scrolls to its node, opens and highlights it 2 s, stops following and hides nothing', () => {
    // Fake timers for the 2 s; Radix Tabs picks on mouse down (userEvent waits on real timers).
    vi.useFakeTimers()
    const pickTab = (name: string) => fireEvent.mouseDown(within(tabs()).getByRole('tab', { name }))
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView')
    renderTimeline(twoTasks())
    expect(within(tabs()).getAllByRole('tab').map((t) => t.textContent)).toEqual(['all', 'ALY-2.1', 'ALY-2.2'])
    expect(head('task:ALY-2.2')).toHaveAttribute('aria-expanded', 'false')
    pickTab('ALY-2.2')
    expect(head('task:ALY-2.2')).toHaveAttribute('aria-expanded', 'true')
    expect(callRow('b')).not.toBeNull()
    expect(node('task:ALY-2.2')).toHaveAttribute('data-highlight', 'true')
    expect(head('task:ALY-2.2')).toHaveClass('outline', 'outline-2', 'outline-ay-a')
    expect(scroll).toHaveBeenCalledWith({ block: 'start' })
    expect(scroll.mock.contexts.at(-1)).toBe(node('task:ALY-2.2'))
    // A manual open: following stops and the pill shows.
    expect(within(section()).getByTestId('timeline-header')).not.toHaveTextContent('following live')
    expect(within(section()).getByRole('button', { name: /jump to active/ })).toBeInTheDocument()
    // The filter never hides: the other task's node keeps its status and its rows.
    expect(node('task:ALY-2.1')).toHaveAttribute('data-status', 'running')
    expect(callRow('sub-1')).not.toBeNull()
    expect(node('planning')).not.toBeNull()
    act(() => void vi.advanceTimersByTime(1999))
    expect(node('task:ALY-2.2')).toHaveAttribute('data-highlight', 'true')
    act(() => void vi.advanceTimersByTime(1))
    expect(node('task:ALY-2.2')).not.toHaveAttribute('data-highlight')
    expect(head('task:ALY-2.2')).not.toHaveClass('outline-ay-a')
    expect(head('task:ALY-2.2')).toHaveAttribute('aria-expanded', 'true')
    // "all" hides nothing either.
    pickTab('all')
    expect(callRow('sub-1')).not.toBeNull()
    expect(callRow('b')).not.toBeNull()
  })

  it('moves between tabs with the arrow keys without picking (manual activation); Enter picks', async () => {
    renderTimeline()
    within(tabs()).getByRole('tab', { name: 'all' }).focus()
    await userEvent.keyboard('{ArrowRight}')
    const first = within(tabs()).getByRole('tab', { name: 'ALY-2.1' })
    expect(document.activeElement).toBe(first)
    expect(first).toHaveAttribute('aria-selected', 'false')
    expect(within(section()).getByTestId('timeline-header')).toHaveTextContent('● following live')
    await userEvent.keyboard('{Enter}')
    expect(first).toHaveAttribute('aria-selected', 'true')
    expect(node('task:ALY-2.1')).toHaveAttribute('data-highlight', 'true')
  })

  it('highlights the queued node of a task with no call yet', async () => {
    renderTimeline()
    expect(within(tabs()).getAllByRole('tab').map((t) => t.textContent)).toEqual(['all', 'ALY-2.1', 'ALY-2.2'])
    await userEvent.click(within(tabs()).getByRole('tab', { name: 'ALY-2.2' }))
    expect(node('task:ALY-2.2')).toHaveAttribute('data-status', 'queued')
    expect(node('task:ALY-2.2')).toHaveAttribute('data-highlight', 'true')
    expect(head('task:ALY-2.2')).toHaveClass('outline-ay-a')
    expect(node('task:ALY-2.1')).toHaveAttribute('data-status', 'running')
  })

  it('offers no tab for a malformed task key of a snapshot spec', () => {
    const t = (key: string, position: number) => ({ key, title: key, status: 'todo' as const, blocked: false, position, dependsOn: [] })
    const hostile = [makeLiveSpec({ tasks: [...makeLiveSpec().tasks, t('ALY-2.\u202E9', 1), t('<b>x</b>', 2), t('__proto__', 3)] })]
    renderTimeline({ specs: hostile })
    expect(within(tabs()).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['all', 'ALY-2.1'])
    expect(tree().querySelector('[data-node-id="task:<b>x</b>"], [data-node-id="task:__proto__"]')).toBeNull()
  })

  it('is not shown without task keys or task nodes', () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, binding: null })
    const pages = [{ events: [start('e1', 0, { taskKey: null })], nextBefore: null }]
    renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run: { ...run, subagents: [] } }), events: fakeEvents({ pages }) })
    expect(within(section()).queryByRole('tablist')).toBeNull()
  })
})

describe('timeline states (AC-14, D-47)', () => {
  it('shows skeleton rows while the first page loads', () => {
    renderTimeline({ entries: [], events: fakeEvents({ status: 'pending' }) })
    expect(within(section()).getByTestId('timeline-loading')).toHaveAttribute('aria-busy', 'true')
    expect(within(section()).queryByRole('list', { name: 'Flight log' })).toBeNull()
  })

  it('shows "waiting for the first step" when the session has no step yet', () => {
    renderTimeline({ entries: [], events: fakeEvents() })
    expect(within(section()).getByText('waiting for the first step')).toBeInTheDocument()
  })

  it('shows an ErrorState with Retry on a failed first page', async () => {
    const events = fakeEvents({ status: 'error', error: new Error('boom') })
    renderTimeline({ entries: [], events })
    const alert = within(section()).getByRole('alert')
    await userEvent.click(within(alert).getByRole('button', { name: /retry/i }))
    expect(events.retry).toHaveBeenCalledTimes(1)
  })

  describe('404 (ALY-260 AC-05, AC-06, D-06)', () => {
    const gone = Object.assign(new Error('not found'), { status: 404 })
    const goneEvents = () => fakeEvents({ status: 'error', error: gone })

    it('shows the ended-session copy with one "Back to sessions" action, without Retry', async () => {
      const onBackToSessions = vi.fn()
      renderTimeline({ entries: [], events: goneEvents(), onBackToSessions })
      const notice = within(section()).getByTestId('timeline-gone')
      expect(within(notice).getByText('This session has ended or was removed')).toBeInTheDocument()
      expect(
        within(notice).getByText('Sessions are kept for 30 days. Pick another session in the strip or start a new run.'),
      ).toBeInTheDocument()
      expect(notice.textContent).not.toMatch(/RUN_NOT_FOUND|404/)
      expect(within(section()).queryByRole('button', { name: /retry/i })).toBeNull()
      const buttons = within(notice).getAllByRole('button')
      expect(buttons).toHaveLength(1)
      expect(buttons[0]).toHaveAccessibleName('Back to sessions')
      await userEvent.click(buttons[0])
      expect(onBackToSessions).toHaveBeenCalledTimes(1)
    })

    it('shows no button when no callback is passed', () => {
      renderTimeline({ entries: [], events: goneEvents() })
      expect(within(within(section()).getByTestId('timeline-gone')).queryByRole('button')).toBeNull()
    })
  })
})

describe('accent motion (ALY-259 D-51; the AC-29 catalogue, ALY-264.17)', () => {
  it('bobs only the running call glyph', () => {
    renderTimeline()
    expect(callRow('sub-2').querySelector('[data-call-glyph]')).toHaveClass('live-bob')
    expect(callRow('sub-1').querySelector('[data-call-glyph]')).not.toHaveClass('live-bob')
    expect(section().textContent).not.toContain('motion reduced')
  })

  // ALY-264 AC-29 (LtTreeDesk `cls: 'rise'` on the last started call): a task move or a state row never rises.
  it('rises only a call row started after mount, never a task move', () => {
    const s = story()
    const { rerender, props } = renderTimeline()
    expect(tree().querySelector('.live-rise')).toBeNull()
    const moved = [taskMove('e9', 200, { from: 'in_review', to: 'in_progress' }), ...s.pages[0].events]
    let pages = [{ events: moved, nextBefore: null }]
    rerender(<Timeline {...props} entries={mergeTimeline({ pages, tail: [], run: s.run })} />)
    expect(tree().querySelector('[data-entry-id="e9"]')).not.toBeNull()
    expect(tree().querySelector('.live-rise')).toBeNull()
    const sub3 = makeLiveSubagent({ id: 'sub-3', role: 'medic', taskKey: 'ALY-2.1', startedAt: at(210), trail: null, tool: null })
    const run = { ...s.run, subagents: [...s.run.subagents, sub3] }
    pages = [{ events: [start('e10', 210, { subId: 'sub-3', role: 'medic', desc: 'Medic: review the parser tests' }), ...moved], nextBefore: null }]
    rerender(<Timeline {...props} run={run} entries={mergeTimeline({ pages, tail: [], run })} />)
    const risen = tree().querySelectorAll('.live-rise')
    expect(risen).toHaveLength(1)
    expect(risen[0].closest('li')).toHaveAttribute('data-kind', 'call')
    expect(risen[0].closest('li')).toHaveAttribute('data-entry-id', 'sub-3')
  })

  // ALY-264.18 (LtTreeDesk `run && a <= 1 && M.lastStart === i`): the rise belongs to
  // the call's first action only, so a later remount of its row (a fold and reopen, or a move out of "Other") never
  // replays it.
  it('stops the rise once the new call has more than one action', () => {
    const s = story()
    const { rerender, props } = renderTimeline()
    const pages = [{ events: [start('e10', 210, { subId: 'sub-3', role: 'medic', desc: 'Medic: review the parser tests' }), ...s.pages[0].events], nextBefore: null }]
    const withSub3 = (trail: LiveTrail | null) => {
      const sub3 = makeLiveSubagent({ id: 'sub-3', role: 'medic', taskKey: 'ALY-2.1', startedAt: at(210), trail, tool: null })
      const run = { ...s.run, subagents: [...s.run.subagents, sub3] }
      rerender(<Timeline {...props} run={run} entries={mergeTimeline({ pages, tail: [], run })} />)
    }
    withSub3(trailOf(['Reading the tests'], 211))
    expect(callRow('sub-3').querySelector('.live-rise')).not.toBeNull()
    withSub3(trailOf(['Reading the tests', 'Running the suite'], 211))
    expect(callRow('sub-3')).toHaveTextContent('Running the suite')
    expect(tree().querySelector('.live-rise')).toBeNull()
  })

  it('ticks the newest phrase when a new one arrives, keyed by the phrase', () => {
    const s = story()
    const { rerender, props } = renderTimeline()
    const before = callRow('sub-2').querySelector('[data-progress]')
    expect(before).not.toHaveClass('live-tick')
    const run = { ...s.run, subagents: [{ ...s.run.subagents[0], trail: trailOf(['Checking the parser', 'Running the suite'], 121) }] }
    rerender(<Timeline {...props} run={run} entries={mergeTimeline({ pages: s.pages, tail: [], run })} />)
    const after = callRow('sub-2').querySelector('[data-progress]')
    expect(after).not.toBe(before)
    expect(after).toHaveClass('live-tick')
    expect(after).toHaveTextContent('Running the suite')
  })

  it('leaves the trail without tick or blink under reduced motion', () => {
    renderTimeline({ reducedMotion: true })
    const r = callRow('sub-2')
    expect(r.querySelector('.live-tick, .live-blink')).toBeNull()
    expect(r.querySelector('[data-progress]')).toHaveTextContent('Checking the parser')
  })
})

// ALY-264.9 (AC-10, AC-23, D-02, D-12, D-16, D-17; LtTreeDesk/LtTreePhone v149 `pushCall`): the activity trail of a
// call and, for a session without crew calls, of the run under the root.
describe('activity trail (AC-10, AC-23; D-12, D-16, D-17)', () => {
  const running = (over: Partial<LiveStep> = {}) =>
    step('a', { role: 'pilot', taskKey: 'ALY-2.1', state: 'running', endedAt: null, outcome: null, outcomeCode: null, checks: null, summary: null, ...over })
  const ended = (over: Partial<LiveStep> = {}) => step('a', { role: 'pilot', taskKey: 'ALY-2.1', startedAt: at(0), endedAt: at(60), ...over })
  const SIX = ['Load the pilot skill', 'Read tree.ts', 'Edit tree.ts', 'Run vitest', 'Edit CallRow.tsx', 'Run vitest related']
  const trailEl = (id: string) => callRow(id).querySelector<HTMLElement>('[data-trail]')
  const phrases = (id: string) => [...callRow(id).querySelectorAll<HTMLElement>('[data-trail] li[data-phrase]')]
  const phraseTexts = (id: string) => phrases(id).map((li) => li.querySelector('[data-agent-said]')?.textContent)

  it('while running shows the last 4 phrases, oldest at the top, the newest as PROGRESS with the cursor, and "+k earlier"', () => {
    renderSteps([running({ trail: trailOf(SIX) })])
    expect(phraseTexts('a')).toEqual(SIX.slice(2))
    const list = phrases('a')
    expect(list[3]).toHaveAttribute('data-progress')
    expect(list[3]).toHaveClass('text-ay-a', 'font-semibold')
    expect(list[3]).toHaveTextContent('▸')
    expect(list[3]).toHaveTextContent('▍')
    expect(list[3].querySelector('.live-blink')).not.toBeNull()
    for (const li of list.slice(0, 3)) {
      expect(li).not.toHaveAttribute('data-progress')
      expect(li).toHaveClass('text-ay-m')
      expect(li).toHaveTextContent('·')
      expect(li).not.toHaveTextContent('▍')
    }
    // Older lines rise from .45 to 1 (board .45 + .55 (j + 1) / n on the opacity scale).
    expect(list.slice(0, 3).map((li) => [...li.classList].find((c) => c.startsWith('opacity-')))).toEqual(['opacity-60', 'opacity-75', 'opacity-85'])
    expect(within(trailEl('a')!).getByText('+2 earlier')).toBeInTheDocument()
    expect(callRow('a')).toHaveTextContent('6 actions so far')
    // Each phrase carries its mm:ss time.
    expect(list[0]).toHaveTextContent(/\d\d:\d\d/)
  })

  it('counts "+k earlier" from the exact count, beyond the 50 stored phrases (no "50+")', () => {
    renderSteps([running({ trail: trailOf(SIX, 1, 75) })])
    expect(within(trailEl('a')!).getByText('+71 earlier')).toBeInTheDocument()
    expect(callRow('a')).toHaveTextContent('75 actions so far')
    expect(callRow('a')).not.toHaveTextContent('50+')
  })

  it('shows no "+k earlier" when every phrase is shown', () => {
    renderSteps([running({ trail: trailOf(SIX.slice(0, 2)) })])
    expect(phraseTexts('a')).toEqual(SIX.slice(0, 2))
    expect(trailEl('a')).not.toHaveTextContent('earlier')
    expect(phrases('a').map((li) => [...li.classList].find((c) => c.startsWith('opacity-')))).toEqual(['opacity-75', undefined])
  })

  it('shows 3 lines on the phone, "+k earlier", and no "N actions so far"', () => {
    renderSteps([running({ trail: trailOf(SIX) })], {}, [], { compact: true })
    expect(phraseTexts('a')).toEqual(SIX.slice(3))
    expect(phrases('a').slice(0, 2).map((li) => [...li.classList].find((c) => c.startsWith('opacity-')))).toEqual(['opacity-65', 'opacity-80'])
    expect(within(trailEl('a')!).getByText('+3 earlier')).toBeInTheDocument()
    expect(callRow('a')).not.toHaveTextContent('actions so far')
  })

  it('draws the stored phrases plus the pushed ones (the snapshot row of the same id), newest last', () => {
    const stored = trailOf(SIX.slice(0, 3), 1, 3)
    const pushed = { items: [stored.items[2], { at: at(9), text: 'Write the failing test' }], verbs: [], count: 4 }
    renderSteps([running({ trail: stored })], { subagents: [makeLiveSubagent({ id: 'a', role: 'pilot', taskKey: 'ALY-2.1', trail: pushed })] })
    expect(phraseTexts('a')).toEqual([...SIX.slice(0, 3), 'Write the failing test'])
    expect(phrases('a')[3]).toHaveAttribute('data-progress')
    expect(callRow('a')).toHaveTextContent('4 actions so far')
  })

  // ALY-264.15 (AC-21): a push of several phrases is revealed one by one, 250 ms apart, the tick on each newest;
  // "N actions so far" follows the received count at once. Fake timers only.
  it('reveals a pushed batch one phrase every 250 ms, ticking the newest, while "N actions so far" follows the received count', () => {
    vi.useFakeTimers()
    try {
      const { rerender, props } = renderSteps([running({ trail: trailOf(SIX.slice(0, 2)) })])
      expect(phraseTexts('a')).toEqual(SIX.slice(0, 2))
      const pushed = { items: trailOf(SIX.slice(0, 5)).items, verbs: [], count: 5 }
      const run = { ...props.run, subagents: [makeLiveSubagent({ id: 'a', role: 'pilot', taskKey: 'ALY-2.1', trail: pushed })] }
      const pages = props.events.pages
      rerender(<Timeline {...props} run={run} entries={mergeTimeline({ pages, tail: [], run })} />)
      expect(phraseTexts('a')).toEqual(SIX.slice(0, 3))
      expect(callRow('a')).toHaveTextContent('5 actions so far')
      // The queued phrases are later, not earlier.
      expect(trailEl('a')).not.toHaveTextContent('earlier')
      expect(phrases('a')[2]).toHaveAttribute('data-progress')
      expect(phrases('a')[2]).toHaveClass('live-tick')
      act(() => void vi.advanceTimersByTime(250))
      expect(phraseTexts('a')).toEqual(SIX.slice(0, 4))
      expect(phrases('a')[3]).toHaveAttribute('data-progress')
      expect(phrases('a')[3]).toHaveClass('live-tick')
      expect(phrases('a')[2]).not.toHaveClass('live-tick')
      act(() => void vi.advanceTimersByTime(250))
      expect(phraseTexts('a')).toEqual(SIX.slice(1, 5))
      expect(within(trailEl('a')!).getByText('+1 earlier')).toBeInTheDocument()
      expect(callRow('a')).toHaveTextContent('5 actions so far')
      cleanup()
    } finally {
      vi.useRealTimers()
    }
  })

  it('applies a pushed batch of more than 4 phrases at once', () => {
    const { rerender, props } = renderSteps([running({ trail: trailOf(SIX.slice(0, 1)) })])
    const run = { ...props.run, subagents: [makeLiveSubagent({ id: 'a', role: 'pilot', taskKey: 'ALY-2.1', trail: trailOf(SIX) })] }
    rerender(<Timeline {...props} run={run} entries={mergeTimeline({ pages: props.events.pages, tail: [], run })} />)
    expect(phraseTexts('a')).toEqual(SIX.slice(2))
    expect(phrases('a')[3]).toHaveClass('live-tick')
    expect(within(trailEl('a')!).getByText('+2 earlier')).toBeInTheDocument()
  })

  it('folds an ended trail to a dashed button "▸ N actions · <verbs>" that expands to "▾ N actions" and the stored list', async () => {
    const verbs: LiveTrail['verbs'] = [{ verb: 'Read', n: 3 }, { verb: 'Edit', n: 3 }, { verb: 'Run', n: 1 }]
    renderSteps([ended({ trail: trailOf(SIX, 1, 7, verbs) })])
    const r = callRow('a')
    expect(phrases('a')).toHaveLength(0)
    // The caret is decoration (aria-hidden): the state is aria-expanded.
    const fold = within(r).getByRole('button', { name: '7 actions · Read ×3 · Edit ×3 · Run' })
    expect(fold).toHaveTextContent(/^▸ 7 actions · Read ×3 · Edit ×3 · Run$/)
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(fold).toHaveClass('border-dashed')
    expect(r).not.toHaveTextContent('earlier')
    expect(r).not.toHaveTextContent('progress')
    await userEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    expect(fold).toHaveTextContent(/^▾ 7 actions$/)
    expect(phraseTexts('a')).toEqual(SIX)
    for (const li of phrases('a')) {
      expect(li).not.toHaveAttribute('data-progress')
      expect([...li.classList].some((c) => c.startsWith('opacity-'))).toBe(false)
      expect(li).not.toHaveTextContent('▍')
    }
    expect(document.getElementById(fold.getAttribute('aria-controls') ?? '')).toBe(trailEl('a'))
    // Board order: the stored list, then "↳ <summary>" and the chips, then the fold button.
    const text = r.textContent ?? ''
    expect(text.indexOf(SIX[5])).toBeLessThan(text.indexOf('↳'))
    expect(text.indexOf('↳')).toBeLessThan(text.indexOf('▾ 7 actions'))
    await userEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(phrases('a')).toHaveLength(0)
  })

  it('writes ×n only when n > 1 and keeps the exact count of an ended segment without its list (not a button)', () => {
    renderSteps([ended({ trail: { items: [], verbs: [{ verb: 'Read', n: 12 }, { verb: 'Run', n: 1 }], count: 13 } })])
    const r = callRow('a')
    expect(within(r).queryByRole('button', { name: /actions/ })).toBeNull()
    expect(r.querySelector('[data-trail-fold]')).toHaveTextContent('▸ 13 actions · Read ×12 · Run')
  })

  it.each([
    ['no trail (Detailed Live off: null)', null],
    ['an empty trail with no count', { items: [], verbs: [], count: null }],
    ['a purged trail (count 0)', { items: [], verbs: [], count: 0 }],
  ])('shows no trail and no count with %s', (_name, trail) => {
    renderSteps([running({ trail })])
    expect(trailEl('a')).toBeNull()
    expect(callRow('a')).not.toHaveTextContent('actions')
    expect(callRow('a')).toHaveTextContent('▸ starting…')
    cleanup()
    renderSteps([ended({ trail })])
    expect(callRow('a').querySelector('[data-trail], [data-trail-fold]')).toBeNull()
    expect(callRow('a')).not.toHaveTextContent('actions')
  })

  it('shows no old session ticker (D-12)', () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, role: 'session', binding: null, state: 'working', tool: 'Edit' })
    renderTimeline({ run, entries: mergeTimeline({ pages: [{ events: [taskMove('t1', 5)], nextBefore: null }], tail: [], run }) })
    expect(within(section()).queryByTestId('timeline-session-tick')).toBeNull()
    expect(section().querySelector('.live-activity')).toBeNull()
  })

  describe('the run-level trail at the root (AC-23)', () => {
    const plain = (over: Partial<LiveRun> = {}) => makeLiveRun({ id: LIVE_RUN_UUID, role: 'session', mode: null, binding: null, specKeys: [], ...over })
    const sessionRow = () => tree().querySelector<HTMLElement>('li[data-kind="call"][data-entry-id="session"]')

    it('shows it under the root of a run without crew calls, with the same trail rules', () => {
      const run = plain()
      const pages = [{ events: [], nextBefore: null, runTrail: trailOf(SIX) }]
      renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
      const r = sessionRow()!
      expect(r).toHaveAttribute('data-depth', '1')
      expect(r.parentElement?.closest('li')).toBe(items()[0])
      expect(within(r).getByText('Session')).toHaveClass('font-ay-hud')
      expect(r).toHaveTextContent('Main session · no crew')
      expect(phraseTexts('session')).toEqual(SIX.slice(2))
      expect(phrases('session')[3]).toHaveAttribute('data-progress')
      expect(within(trailEl('session')!).getByText('+2 earlier')).toBeInTheDocument()
    })

    it('joins the snapshot run trail (the run-level pushes) to the page one, and folds it once the run ended', async () => {
      const pushed = { items: [{ at: at(30), text: 'Commit the fix' }], verbs: [], count: 1 }
      const run = plain({ trail: pushed })
      const pages = [{ events: [], nextBefore: null, runTrail: trailOf(SIX.slice(0, 2)) }]
      renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
      expect(phraseTexts('session')).toEqual([...SIX.slice(0, 2), 'Commit the fix'])
      cleanup()
      const endedRun = plain({ endedAt: at(40), endReason: 'clear', state: 'ended' })
      const endedPages = [{ events: [], nextBefore: null, runTrail: trailOf(SIX, 1, 6, [{ verb: 'Read', n: 2 }, { verb: 'Run', n: 4 }]) }]
      renderTimeline({ run: endedRun, entries: mergeTimeline({ pages: endedPages, tail: [], run: endedRun }), events: fakeEvents({ pages: endedPages }) })
      const fold = within(sessionRow()!).getByRole('button', { name: '6 actions · Read ×2 · Run ×4' })
      expect(fold).toHaveTextContent(/^▸ 6 actions · Read ×2 · Run ×4$/)
      expect(sessionRow()).not.toHaveTextContent('↳')
      await userEvent.click(fold)
      expect(phraseTexts('session')).toEqual(SIX)
    })

    it('shows none at the root of a run with crew calls', () => {
      const run = plain({ trail: trailOf(SIX), subagents: [makeLiveSubagent({ id: 'sub-9', role: 'recon', taskKey: null })] })
      const pages = [{ events: [], nextBefore: null, runTrail: trailOf(SIX) }]
      renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
      expect(sessionRow()).toBeNull()
    })

    it('shows none without a run trail (Detailed Live off)', () => {
      const run = plain({ trail: null })
      const pages = [{ events: [taskMove('t1', 5)], nextBefore: null, runTrail: null }]
      renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
      expect(sessionRow()).toBeNull()
    })
  })
})

// AC-11, BR-03: every agent-authored text — stored and pushed phrases, the run trail, labels, START and
// summaries — is a plain text node: no element from markup, no link built from the text (a key inside it included),
// bidi, zero-width and control characters stripped, the length re-capped on the client, and no `title`.
describe('hostile agent texts everywhere (AC-11, BR-03)', () => {
  const IMG = '<img src=x onerror="alert(1)"> Read ALY-2.1'
  const JS = '<a href="javascript:alert(3)">Edit ALY-2.2</a>'
  const RLO = 'Run \u202Etset.exe\u202C \u200B\u200F\u2066now\u2069'
  const LONG = 'x'.repeat(300)
  const HOSTILE = [IMG, JS, RLO, LONG]
  const isHidden = (cp: number) => cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff

  function assertInert(root: HTMLElement) {
    expect(root.querySelector('img, script, iframe, a, [href], [onerror], [src]')).toBeNull()
    for (const el of root.querySelectorAll<HTMLElement>('[data-agent-said]')) {
      const text = el.textContent ?? ''
      expect([...text].some((ch) => isHidden(ch.codePointAt(0) ?? 0)), text).toBe(false)
      expect([...text].length).toBeLessThanOrEqual(140)
      expect(el.children).toHaveLength(0)
    }
    for (const el of root.querySelectorAll('[title]')) expect((el.getAttribute('title') ?? '').length).toBeLessThanOrEqual(32)
  }

  it('renders stored phrases, pushed phrases, START and the summary as inert text; only the own key is a link', async () => {
    const stored = trailOf(HOSTILE.slice(0, 2), 1)
    const pushed = { items: [stored.items[1], { at: at(5), text: RLO }, { at: at(6), text: LONG }], verbs: [], count: 4 }
    const steps = [
      step('a', { role: 'pilot', taskKey: 'ALY-2.1', state: 'running', endedAt: null, outcome: null, outcomeCode: null, checks: null, summary: null, desc: IMG, trail: stored }),
      step('b', { role: 'copilot', taskKey: 'ALY-2.1', startedAt: at(0), endedAt: at(60), desc: JS, summary: IMG, trail: trailOf(HOSTILE, 1) }),
    ]
    renderSteps(steps, { subagents: [makeLiveSubagent({ id: 'a', role: 'pilot', taskKey: 'ALY-2.1', trail: pushed })] })
    await userEvent.click(within(callRow('b')).getByRole('button', { name: /actions/ }))
    assertInert(section())
    expect(section().textContent).toContain('<img src=x onerror="alert(1)">')
    expect(section().textContent).toContain('<a href="javascript:alert(3)">')
    // The running call: stored + pushed, newest last, the long one cut at 140 code points.
    const said = [...callRow('a').querySelectorAll<HTMLElement>('[data-trail] [data-agent-said]')].map((el) => el.textContent ?? '')
    expect(said).toHaveLength(4)
    expect(said[2]).toBe('Run tset.exe now')
    expect(said[3]).toBe('x'.repeat(140))
    // Keys inside agent text are never links: each call links only its own task key.
    for (const id of ['a', 'b']) expect(within(callRow(id)).getAllByRole('button', { name: /ALY-/ }).map((b) => b.textContent)).toEqual(['ALY-2.1'])
    expect(callRow('b')).toHaveTextContent('↳ <img src=x onerror="alert(1)"> Read ALY-2.1')
  })

  it('renders the run trail and a hostile session label as inert text', () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, role: 'session', mode: null, binding: null, specKeys: [], label: JS, labelSource: 'explicit', trail: { items: [{ at: at(9), text: LONG }], verbs: [], count: 1 } })
    const pages = [{ events: [], nextBefore: null, runTrail: trailOf([IMG, JS, RLO], 1) }]
    renderTimeline({ run, entries: mergeTimeline({ pages, tail: [], run }), events: fakeEvents({ pages }) })
    assertInert(section())
    const said = [...section().querySelectorAll<HTMLElement>('[data-trail] [data-agent-said]')].map((el) => el.textContent ?? '')
    expect(said).toEqual([IMG, JS, 'Run tset.exe now', 'x'.repeat(140)])
    expect(items()[0].querySelector('[data-root-label]')?.textContent).toContain('<a href="javascript:alert(3)">')
    expect(within(section()).queryAllByRole('button', { name: /ALY-/ })).toHaveLength(0)
  })
})
