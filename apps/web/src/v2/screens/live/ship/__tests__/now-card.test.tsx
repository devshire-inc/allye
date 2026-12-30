
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock, setLiveServerOffset } from '@/hooks/use-live-clock'
import type { LiveTrailItem } from '@/types/live.types'

import { HOSTILE_CAP, HOSTILE_PHRASES, expectInert } from '../../__tests__/helpers/hostile-phrases'
import { clarityOf, type Clarity, type ClarityInput, type ClarityStep } from '../../model/clarity'
import { NowCard } from '../components/NowCard'
import type { NowCardState } from '../hooks/use-now-card'

// ALY-284 AC-35, AC-36, AC-42, AC-52, AC-54: the now card through the real clarity model. In the ship: ship-view.test.tsx.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const TASKS = [
  { key: 'ALY-9.1', title: 'First thing', status: 'done' },
  { key: 'ALY-9.2', title: 'Second thing', status: 'in_progress' },
  { key: 'ALY-9.3', title: 'Third thing', status: 'todo' },
] as const
const ALL_DONE = TASKS.map((t) => ({ ...t, status: 'done' as const }))

const item = (s: number, text: string, more: Partial<LiveTrailItem> = {}): LiveTrailItem => ({ at: at(s), text, ...more })
const crewStep = (roleLabel: string, line: string | null): ClarityStep => ({ taskKey: 'ALY-9.2', running: true, role: roleLabel.toLowerCase(), roleLabel, line })

function model(over: Partial<ClarityInput> = {}, clock?: number): Clarity {
  const items = [item(1, 'Read spec ALY-9'), item(4, 'Dispatch Pilot')]
  return clarityOf({ tasks: TASKS, steps: [], mode: 'mission', watcherPassed: false, reopenedAfterWatcher: false, pr: null, state: 'working', trail: { items, count: items.length }, texts: true, ...over }, clock)
}

const NO_TEXTS: Partial<ClarityInput> = { texts: false }

const TOGGLE = <span data-testid="toggle" />

function show(c: Clarity, over: { state?: NowCardState; atMs?: number; compact?: boolean } = {}) {
  return render(<NowCard runId="run-1" clarity={c} state="expanded" toggle={TOGGLE} {...over} />)
}

const card = () => screen.getByRole('region', { name: 'What the session is doing' })
const noCard = () => expect(screen.queryByRole('region', { name: 'What the session is doing' })).toBeNull()
const headline = () => card().querySelector('[data-captain-headline]')
const line = () => card().querySelector('[data-now-line]')?.textContent ?? null
const elapsed = () => card().querySelector('[data-captain-elapsed]')?.textContent ?? null
const crewLine = () => card().querySelector('[data-now-crew]')?.textContent ?? null
const pips = () => [...card().querySelectorAll('[data-pip]')]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0 + 10_000)
  resetLiveClock()
})

afterEach(() => {
  cleanup()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

/** Moves the shared clock to `T0 + s` and ticks. */
const tickTo = (s: number) => act(() => setLiveServerOffset(T0 + s * 1000 - Date.now()))

describe('the card (AC-35, D-05)', () => {
  it('is a labelled region with the glyph, "Commander", the stage chip, the elapsed time and the control', () => {
    show(model())
    const region = card()
    expect(region.querySelector('svg')).not.toBeNull()
    expect(within(region).getByText('Commander')).toHaveClass('font-ay-hud', 'uppercase', 'text-ay-a')
    expect(within(region).getByText('between steps')).toHaveAttribute('data-chip')
    expect(elapsed()).toBe('6s')
    expect(within(region).getByTestId('toggle')).toBeInTheDocument()
  })

  it('reads "▸ <headline>"; the cursor of the shared leaf is off, still and hidden by the class, as the board draws none here', () => {
    show(model())
    expect(line()).toBe('▸ Dispatch Pilot▍')
    expect(headline()).toHaveClass('live-now-line')
    expect(headline()?.querySelector('.live-blink')).toBeNull()
  })

  it('shows the position, the pips, the count left and the task title', () => {
    show(model())
    const region = card()
    expect(within(region).getByText('ALY-9.2 · 2 of 3')).toHaveClass('font-mono', 'font-bold')
    expect(within(region).getByText('2 left')).toBeInTheDocument()
    expect(within(region).getByText('Second thing')).toBeInTheDocument()
    expect(pips().map((p) => p.getAttribute('data-pip'))).toEqual(['done', 'live', 'todo'])
  })

  it.each([
    ['works alone', [], 'accent'],
    ['has crew out', [crewStep('Pilot', 'Run the tests')], 'muted'],
  ])('lights the stage chip only when the captain alone works: %s', (_, steps, tone) => {
    show(model({ steps }))
    expect(card().querySelector('[data-chip]')).toHaveAttribute('data-tone', tone)
  })

  it('cuts the pips at 40 and keeps the count exact', () => {
    const tasks = Array.from({ length: 45 }, (_, i) => ({ key: `ALY-9.${i + 1}`, title: `Task ${i + 1}`, status: 'todo' as const }))
    show(model({ tasks }))
    expect(pips()).toHaveLength(40)
    expect(within(card()).getByText('45 left')).toBeInTheDocument()
  })

  it('puts the stage word on the line when there is no line, and no elapsed time', () => {
    show(model({ trail: null, texts: false }))
    expect(line()).toBe('▸ between steps')
    expect(headline()).toBeNull()
    expect(elapsed()).toBeNull()
  })

  it('shows the PR as a chip while tasks remain, and only then', () => {
    const { unmount } = show(model({ pr: 38 }))
    expect(within(card()).getByText('PR #38')).toHaveAttribute('data-tone', 'next')
    unmount()
    show(model({ pr: 38, tasks: ALL_DONE }))
    expect(within(card()).queryByText('PR #38')).toBeNull()
    expect(within(card()).getByText('PR #38 open · wrapping up')).toBeInTheDocument()
  })

  it('reads "none left" and "All tasks done" when finished', () => {
    show(model({ tasks: ALL_DONE }))
    expect(within(card()).getByText('none left')).toBeInTheDocument()
    expect(within(card()).getByText('All tasks done')).toBeInTheDocument()
    expect(within(card()).getByText('all 3 done')).toBeInTheDocument()
  })

  it('drops the position row when every task was cancelled, and keeps the card', () => {
    show(model({ tasks: TASKS.map((t) => ({ ...t, status: 'cancelled' as const })) }))
    expect(pips()).toHaveLength(0)
    expect(within(card()).queryByText(/left$/)).toBeNull()
    expect(line()).toContain('Dispatch Pilot')
  })
})

describe('the crew line (AC-35)', () => {
  it('has the fixed line with no step running', () => {
    show(model())
    expect(crewLine()).toBe('no crew out · the Commander is working')
  })

  it('reads "no crew out" alone once the session ended (ALY-284.20)', () => {
    show(model({ state: 'ended' }))
    expect(crewLine()).toBe('no crew out')
  })

  it('names the last two running steps, as "crew out N · Role: line"', () => {
    show(model({ steps: [crewStep('Recon', 'Read the map'), crewStep('Pilot', 'Run the tests'), crewStep('Shield', 'Review the diff')] }))
    expect(crewLine()).toBe('crew out 3 · Pilot: Run the tests   Shield: Review the diff')
  })

  it('reads "starting…" for a step with no action yet', () => {
    show(model({ steps: [crewStep('Pilot', null)] }))
    expect(crewLine()).toBe('crew out 1 · Pilot: starting…')
  })
})

describe('without trail items (AC-42)', () => {
  const SECRET = 'A phrase that must stay out'
  const CREW_SECRET = 'A crew phrase that must stay out'
  const HIDDEN: Partial<ClarityInput> = {
    ...NO_TEXTS,
    trail: { items: [item(4, SECRET)], count: 1 },
    steps: [crewStep('Pilot', CREW_SECRET)],
  }

  it('shows the structure and no phrase, even when the fixture carries items', () => {
    show(model(HIDDEN))
    const region = card()
    expect(region).not.toHaveTextContent(SECRET)
    expect(region).not.toHaveTextContent(CREW_SECRET)
    expect(line()).toBe('▸ building')
    expect(elapsed()).toBeNull()
    expect(crewLine()).toBe('crew out 1')
    expect(within(region).getByText('ALY-9.2 · 2 of 3')).toBeInTheDocument()
    expect(within(region).getByText('2 left')).toBeInTheDocument()
    expect(within(region).getByText('Second thing')).toBeInTheDocument()
    expect(pips()).toHaveLength(3)
  })

  it('keeps the fixed crew line, which holds no phrase', () => {
    show(model({ ...NO_TEXTS, steps: [] }))
    expect(crewLine()).toBe('no crew out · the Commander is working')
  })

  it('puts no phrase in any accessible name or tooltip', () => {
    show(model(HIDDEN))
    for (const el of [card(), ...card().querySelectorAll('[aria-label], [title]')]) {
      expect(`${el.getAttribute('aria-label')} ${el.getAttribute('title')}`).not.toContain('phrase')
    }
  })
})

describe('hostile text (AC-54)', () => {
  it.each(HOSTILE_PHRASES.map((h) => [h.name, h] as const))('renders %s inert, stripped and capped, on the line and the crew line', (_, { raw, clean }) => {
    show(model({ trail: { items: [item(4, raw)], count: 1 }, steps: [crewStep('Pilot', raw)] }))
    expectInert(card())
    expect(clean.length).toBeLessThanOrEqual(HOSTILE_CAP)
    expect(headline()?.querySelector('[data-agent-said]')?.textContent).toBe(clean)
    expect(card().querySelector('[data-now-crew] [data-agent-said]')?.textContent).toBe(clean)
  })

  it('renders a hostile task title as plain text', () => {
    const [{ raw }] = HOSTILE_PHRASES.filter((h) => h.name === 'html')
    show(model({ tasks: TASKS.map((t) => ({ ...t, title: raw })) }))
    expectInert(card())
  })
})

describe('a region, not a live region (AC-52)', () => {
  it.each(['expanded', 'collapsed'] as const)('announces nothing while %s', (state) => {
    const { container } = show(model(), { state })
    expect(card().tagName).toBe('DIV')
    expect(container.querySelectorAll('[aria-live], [role="status"], [role="alert"], [role="log"]')).toHaveLength(0)
  })
})

describe('the collapsed card (AC-36)', () => {
  it('is a slim pill with "Commander", the position and "R left" beside the control', () => {
    show(model(), { state: 'collapsed' })
    expect(within(card()).getByText('Commander')).toBeInTheDocument()
    expect(within(card()).getByText('ALY-9.2 · 2 of 3 · 2 left')).toHaveClass('font-mono', 'truncate')
    expect(within(card()).getByTestId('toggle')).toBeInTheDocument()
  })

  it('holds nothing else: no line, chip, pips, title, elapsed or crew line', () => {
    show(model({ steps: [crewStep('Pilot', 'Run the tests')] }), { state: 'collapsed' })
    expect(line()).toBeNull()
    expect(elapsed()).toBeNull()
    expect(crewLine()).toBeNull()
    expect(pips()).toHaveLength(0)
    expect(card().querySelector('[data-chip]')).toBeNull()
    expect(within(card()).queryByText('Second thing')).toBeNull()
  })

  it('has "Commander" alone with no position', () => {
    show(model({ tasks: [] }), { state: 'collapsed' })
    expect(card().textContent).toBe('Commander')
  })
})

describe('the time of the card', () => {
  it('ticks with the live clock in a leaf', () => {
    show(model())
    expect(elapsed()).toBe('6s')
    tickTo(25)
    expect(elapsed()).toBe('21s')
  })

  it('stands on the fixed time of a replay, whatever the clock does', () => {
    show(model(), { atMs: T0 + 7000 })
    expect(elapsed()).toBe('3s')
    tickTo(100)
    expect(elapsed()).toBe('3s')
  })

  it('takes the line that a hold released at that time, never the one the model stored', () => {
    const items = [item(1, 'Dispatch Pilot'), item(2, 'Run a command')]
    const c = model({ trail: { items, count: 2 } })
    const { unmount } = show(c, { atMs: T0 + 5000 })
    expect(headline()).toHaveTextContent('Dispatch Pilot')
    unmount()
    show(c, { atMs: T0 + 21_000 })
    expect(headline()).toHaveTextContent('Run a command')
  })
})

describe('a command of an ended run with no end reported (AC-05, BR-06)', () => {
  const COMMAND = { trail: { items: [item(4, 'Run the tests', { tu: 'tu-1' })], count: 1 } }

  it('shows no elapsed time, never 0s, and keeps the line', () => {
    show(model({ ...COMMAND, state: 'ended' }), { atMs: T0 + 9000 })
    expect(elapsed()).toBeNull()
    expect(line()).toContain('Run the tests')
  })

  it('shows the time of a reported end', () => {
    show(model({ trail: { items: [item(4, 'Run the tests', { tu: 'tu-1', end: at(7) })], count: 1 }, state: 'ended' }), { atMs: T0 + 9000 })
    expect(elapsed()).toBe('3s')
  })
})

describe('phone density (for ALY-284.13)', () => {
  it('drops the title, tightens the padding and uses the smaller headline and chip', () => {
    show(model(), { compact: true })
    expect(within(card()).queryByText('Second thing')).toBeNull()
    expect(card()).toHaveClass('px-ay-10', 'py-ay-8')
    expect(card()).not.toHaveClass('live-now-pad')
    expect(headline()).toHaveClass('text-ay-md')
    expect(card().querySelector('[data-chip]')).toHaveClass('h-ay-20')
  })

})
