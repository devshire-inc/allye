import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock } from '@/hooks/use-live-clock'
import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import { LIVE_RUN_UUID, makeLiveRun, makeLiveStep } from '@/test/fixtures/live'
import type { LiveRun, LiveTrail, LiveTrailItem } from '@/types/live.types'
import { CallMeta } from '../components/CallParts'
import { Timeline } from '../components/Timeline'
import { COMMAND_CAP_MS } from '../model/command-state'
import { mergeTimeline } from '../model/timeline'

// ALY-270 AC-08, D-11: the exact command state, through the real path of the tree: the events page, the merge, the
// Timeline and the call row on the shared clock. Without `tu` it stays on what it showed before.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (ms: number) => new Date(T0 + ms).toISOString()
const trail = (...items: LiveTrailItem[]): LiveTrail => ({ items, verbs: [], count: items.length })
const phrase = (ms: number, over: Partial<LiveTrailItem> = {}): LiveTrailItem => ({ at: at(ms), text: 'Run the tests', ...over })

const pagesOf = (item: LiveTrail, over = {}) => [
  {
    events: [],
    nextBefore: null,
    steps: [
      makeLiveStep({ key: 'row-1', id: 'row-1', agentKey: 'agent-1', role: 'pilot', state: 'running', startedAt: at(0), endedAt: null, outcome: null, outcomeCode: null, summary: null, checks: null, next: null, trail: item, ...over }),
    ],
  },
]

const liveRun = (over: Partial<LiveRun> = {}) => makeLiveRun({ id: LIVE_RUN_UUID, mode: 'launch', startedAt: at(0), ...over })

const fakeEvents = (pages: UseLiveRunEventsResult['pages']): UseLiveRunEventsResult => ({
  pages,
  tail: [],
  status: 'success',
  error: null,
  hasOlder: false,
  isFetchingOlder: false,
  olderError: null,
  fetchOlder: vi.fn(),
  retry: vi.fn(),
  retryOlder: vi.fn(),
})

function callRow(item: LiveTrail, stepOver = {}, run = liveRun()) {
  const pages = pagesOf(item, stepOver)
  const view = render(<Timeline run={run} entries={mergeTimeline({ pages, tail: [], run })} events={fakeEvents(pages)} specs={[]} compact={false} reducedMotion={false} onOpenKey={vi.fn()} />)
  return view.container.querySelector<HTMLElement>('li[data-kind="call"][data-entry-id="row-1"]')!
}

/** An ended call sits under a folded node: its meta, the same `CallMeta` as the open row's, is rendered from the real entry. */
function endedMeta(item: LiveTrail, stepOver = {}, run = liveRun()) {
  const pages = pagesOf(item, stepOver)
  const entry = mergeTimeline({ pages, tail: [], run }).find((e) => e.kind === 'crew')
  if (entry?.kind !== 'crew') throw new Error('no crew entry')
  return render(<CallMeta entry={entry} />).container
}

const tick = (ms = 1000) => act(() => vi.advanceTimersByTime(ms))

describe('the tree call row (AC-08)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0 + 12_000)
  })

  afterEach(() => {
    cleanup()
    resetLiveClock()
    vi.useRealTimers()
  })

  const command = (row: HTMLElement) => row.querySelector<HTMLElement>('[data-command]')

  it('shows an hourglass and the elapsed time of a running command, ticking each second', () => {
    const row = callRow(trail(phrase(2_000, { tu: 'toolu_1' })))
    expect(command(row)).toHaveAttribute('data-command', 'running')
    expect(command(row)?.querySelector('[data-glyph="hourglass"]')).not.toBeNull()
    expect(command(row)).toHaveTextContent('10s')
    tick()
    expect(command(row)).toHaveTextContent('11s')
    tick()
    expect(command(row)).toHaveTextContent('12s')
  })

  it('keeps counting seconds past a minute and past an hour', () => {
    const row = callRow(trail(phrase(2_000, { tu: 'toolu_1' })))
    tick(62_000)
    expect(command(row)).toHaveTextContent('1m 12s')
    tick(3_600_000)
    expect(command(row)).toHaveTextContent('1h 01m 12s')
  })

  it('is never in a live region', () => {
    const row = callRow(trail(phrase(2_000, { tu: 'toolu_1' })))
    expect(command(row)?.closest('[aria-live], [role="status"], [role="alert"], [role="log"]')).toBeNull()
  })

  it('caps at 24 h with "no end reported", and stops counting', () => {
    const row = callRow(trail(phrase(2_000, { tu: 'toolu_1' })))
    tick(COMMAND_CAP_MS - 10_000 - 1_000)
    expect(command(row)).toHaveTextContent('23h 59m 59s')
    tick()
    expect(command(row)).toHaveTextContent('no end reported')
    tick(5_000)
    expect(command(row)).toHaveTextContent('no end reported')
    expect(command(row)).not.toHaveTextContent('24h')
  })

  it('shows the final elapsed time once `end` arrives, with no hourglass and no ticking', () => {
    const row = callRow(trail(phrase(2_000, { tu: 'toolu_1', end: at(9_000), ok: true })))
    expect(command(row)).toHaveAttribute('data-command', 'ended')
    expect(command(row)?.querySelector('[data-glyph="hourglass"]')).toBeNull()
    expect(command(row)).toHaveTextContent('done 7s')
    tick(5_000)
    expect(command(row)).toHaveTextContent('done 7s')
  })

  it('shows "no end reported" when the agent stopped with the command open', () => {
    const row = endedMeta(trail(phrase(2_000, { tu: 'toolu_1' })), { state: 'ended', endedAt: at(8_000), outcome: 'pass', outcomeCode: 'pass' })
    expect(command(row)).toHaveAttribute('data-command', 'no-end')
    expect(command(row)).toHaveTextContent('no end reported')
    expect(command(row)?.querySelector('[data-glyph="hourglass"]')).toBeNull()
  })

  it('shows "no end reported" when the run ended with the command open', () => {
    const over = liveRun({ state: 'ended', endedAt: at(8_000), endReason: 'clear' })
    expect(command(endedMeta(trail(phrase(2_000, { tu: 'toolu_1' })), {}, over))).toHaveTextContent('no end reported')
  })

  it('changes nothing without `tu`', () => {
    const row = callRow(trail(phrase(2_000)))
    expect(command(row)).toBeNull()
    expect(row.querySelector('[data-glyph="hourglass"]')).toBeNull()
    expect(row.querySelector('[data-call-meta]')).toHaveTextContent(/^running 12s$/)
  })
})
