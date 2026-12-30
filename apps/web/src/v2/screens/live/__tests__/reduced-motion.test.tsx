import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import { LIVE_RUN_UUID, makeLiveEvent, makeLiveEventsPage, makeLiveRun, makeLiveSnapshot, makeLiveSpec, makeLiveSubagent } from '@/test/fixtures/live'
import { renderWithProviders } from '@/test/render'
import type { LiveEvent } from '@/types/live.types'
import { Timeline } from '../components/Timeline'
import { mergeTimeline } from '../model/timeline'

// Reduced motion of the timeline accents (ALY-259 AC-07, BR-07, D-51; ALY-208 BR-07 precedent). The CSS side
// (one @media block per sheet switching every live- animation off) is pinned by motion-guard.test.ts; jsdom has
// no @media, so here the DOM side: under `prefers-reduced-motion: reduce` no accent class is applied, the static
// equivalent stays (the running call glyph's ring and glow, the "▍" cursor, every word) and a visible "motion
// reduced" marker says so. ALY-264.7: the rows are the flight-log tree (no flowing rail, no now marker).

const h = vi.hoisted(() => ({ getSnapshot: vi.fn(), getRunEvents: vi.fn(), devices: vi.fn() }))
// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }) }))

import LiveScreen from '../LiveScreen'

/** The flight-log tree catalogue (ALY-264 AC-29): every accent class the tree can apply, none under reduced motion. */
const ACCENTS = ['live-bob', 'live-rise', 'live-tick', 'live-blink']
const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

function events(over: Partial<UseLiveRunEventsResult> = {}): UseLiveRunEventsResult {
  return {
    pages: [], tail: [], status: 'success', error: null, hasOlder: false, isFetchingOlder: false, olderError: null,
    fetchOlder: vi.fn(), retry: vi.fn(), retryOlder: vi.fn(), ...over,
  }
}

/** A running call whose newest trail phrase (PROGRESS, ALY-264 D-12) is `phrase`. */
function active(phrase: string) {
  const trail = { items: [{ at: at(1), text: phrase }], verbs: [], count: 1 }
  const run = makeLiveRun({ id: LIVE_RUN_UUID, subagents: [makeLiveSubagent({ id: 'sub-1', startedAt: at(0), trail, tool: 'Bash' })] })
  const pages = [{ events: [makeLiveEvent({ id: 'e1', at: at(0), createdAt: at(0) })] as LiveEvent[], nextBefore: null }]
  return { run, pages, entries: mergeTimeline({ pages, tail: [], run }) }
}

const accentsIn = (root: Element) => ACCENTS.filter((c) => root.querySelector(`.${c}`) !== null)
const section = () => screen.getByRole('region', { name: 'Session timeline' })

afterEach(cleanup)

describe('timeline accents under reduced motion (AC-07)', () => {
  it('applies the accents only with motion allowed', () => {
    const s = active('Running the suite')
    render(<Timeline run={s.run} entries={s.entries} events={events({ pages: s.pages })} specs={[makeLiveSpec()]} compact={false} reducedMotion={false} onOpenKey={vi.fn()} />)
    expect(accentsIn(section())).toEqual(expect.arrayContaining(['live-bob', 'live-blink']))
    expect(section()).toHaveAttribute('data-motion', 'full')
    expect(within(section()).queryByTestId('timeline-motion-reduced')).toBeNull()
  })

  // ALY-264 AC-29: with motion allowed, a new phrase ticks and a newly started call rises, besides the bob and blink.
  it('plays the whole catalogue with motion allowed: bob, blink, the new phrase tick and the new call rise', () => {
    const s = active('Running the suite')
    const { rerender } = render(
      <Timeline run={s.run} entries={s.entries} events={events({ pages: s.pages })} specs={[makeLiveSpec()]} compact={false} reducedMotion={false} onOpenKey={vi.fn()} />,
    )
    const next = active('Reading the report')
    const sub2 = makeLiveSubagent({ id: 'sub-2', startedAt: at(5), trail: null, tool: null })
    const run = { ...next.run, subagents: [...next.run.subagents, sub2] }
    const pages = [{ events: [makeLiveEvent({ id: 'e2', at: at(5), createdAt: at(5), subId: 'sub-2' }), ...next.pages[0].events], nextBefore: null }]
    rerender(
      <Timeline run={run} entries={mergeTimeline({ pages, tail: [], run })} events={events({ pages })} specs={[makeLiveSpec()]} compact={false} reducedMotion={false} onOpenKey={vi.fn()} />,
    )
    expect(accentsIn(section()).sort()).toEqual([...ACCENTS].sort())
    expect(section().querySelector('li[data-entry-id="sub-2"] .live-rise')).not.toBeNull()
    expect(section().querySelector('li[data-entry-id="sub-1"] [data-progress]')).toHaveClass('live-tick')
  })

  it('shows "motion reduced" and a static equivalent with no accent class, on desktop and phone', () => {
    for (const compact of [false, true]) {
      const s = active('Running the suite')
      const { rerender, unmount } = render(
        <Timeline run={s.run} entries={s.entries} events={events({ pages: s.pages })} specs={[makeLiveSpec()]} compact={compact} reducedMotion onOpenKey={vi.fn()} />,
      )
      expect(within(section()).getByTestId('timeline-motion-reduced')).toHaveTextContent('motion reduced')
      expect(section()).toHaveAttribute('data-motion', 'reduced')
      const row = section().querySelector<HTMLElement>('li[data-kind="call"][data-entry-id="sub-1"]')!
      expect(row.querySelector('[data-call-glyph]')).toHaveClass('ring-ay-a', 'shadow-ay-glow')
      expect(row).toHaveTextContent('▍')
      expect(row).toHaveTextContent('▸ Running the suite')
      expect(row).toHaveTextContent('progress')
      // A new phrase, a newly started call and a new newest row change the text, never add an accent (the rise
      // path included: ALY-264.18).
      const next = active('Reading the report')
      const sub2 = makeLiveSubagent({ id: 'sub-2', startedAt: at(5), trail: null, tool: null })
      const run = { ...next.run, subagents: [...next.run.subagents, sub2] }
      // The new newest row is a task move (ALY-264 AC-03: a working flip is no longer a row).
      const move: LiveEvent = { id: 'e9', at: at(9), createdAt: at(9), runId: LIVE_RUN_UUID, kind: 'task', taskKey: 'ALY-2.1', from: 'in_progress', to: 'in_review' }
      const started = makeLiveEvent({ id: 'e2', at: at(5), createdAt: at(5), subId: 'sub-2' })
      const pages = [{ events: [move, started, ...next.pages[0].events], nextBefore: null }]
      rerender(
        <Timeline run={run} entries={mergeTimeline({ pages, tail: [], run })} events={events({ pages })} specs={[makeLiveSpec()]} compact={compact} reducedMotion onOpenKey={vi.fn()} />,
      )
      expect(section()).toHaveTextContent('▸ Reading the report')
      expect(section().querySelector('[data-entry-id="e9"]')).not.toBeNull()
      expect(section().querySelector('li[data-kind="call"][data-entry-id="sub-2"]')).not.toBeNull()
      expect(accentsIn(section())).toEqual([])
      unmount()
    }
  })
})

describe('phrase reveal under reduced motion (ALY-264.15, AC-21)', () => {
  it('shows a pushed batch of phrases at once, with no tick', () => {
    const s = active('Running the suite')
    const { rerender } = render(
      <Timeline run={s.run} entries={s.entries} events={events({ pages: s.pages })} specs={[makeLiveSpec()]} compact={false} reducedMotion onOpenKey={vi.fn()} />,
    )
    const trail = { items: ['Running the suite', 'Reading the report', 'Editing the parser', 'Running vitest'].map((text, i) => ({ at: at(1 + i), text })), verbs: [], count: 4 }
    const run = { ...s.run, subagents: [{ ...s.run.subagents[0], trail }] }
    rerender(
      <Timeline run={run} entries={mergeTimeline({ pages: s.pages, tail: [], run })} events={events({ pages: s.pages })} specs={[makeLiveSpec()]} compact={false} reducedMotion onOpenKey={vi.fn()} />,
    )
    const row = section().querySelector<HTMLElement>('li[data-kind="call"][data-entry-id="sub-1"]')!
    expect([...row.querySelectorAll('[data-trail] li[data-phrase]')].map((li) => li.querySelector('[data-agent-said]')?.textContent)).toEqual([
      'Running the suite', 'Reading the report', 'Editing the parser', 'Running vitest',
    ])
    expect(row.querySelector('[data-progress]')).toHaveTextContent('Running vitest')
    expect(row).toHaveTextContent('4 actions so far')
    expect(accentsIn(section())).toEqual([])
  })
})

describe('LiveScreen reads prefers-reduced-motion (AC-07)', () => {
  const original = window.matchMedia
  beforeEach(() => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun({ id: LIVE_RUN_UUID })] }))
    h.getRunEvents.mockResolvedValue(makeLiveEventsPage({ nextBefore: null }))
    h.devices.mockResolvedValue([{ id: 'd1' }])
    window.matchMedia = ((query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia
  })
  afterEach(() => {
    if (original) window.matchMedia = original
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it('passes the media query to the timeline: the marker shows and no accent class is applied', async () => {
    renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: ['/live'] } })
    const timeline = await screen.findByRole('region', { name: 'Session timeline' })
    expect(await within(timeline).findByText('motion reduced')).toBeInTheDocument()
    await within(timeline).findByText('Parser done, 12 tests green')
    expect(accentsIn(timeline)).toEqual([])
  })
})
