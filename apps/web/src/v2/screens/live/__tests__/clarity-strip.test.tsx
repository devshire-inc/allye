import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock, setLiveServerOffset } from '@/hooks/use-live-clock'
import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import { renderWithProviders } from '@/test/render'
import { LIVE_RUN_UUID, makeLiveRun, makeLiveSnapshot, makeLiveSpec, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'
import type { LiveEventsPage, LiveRun, LiveSpec, LiveStep, LiveTaskStatus, LiveTrail } from '@/types/live.types'

const h = vi.hoisted(() => ({
  badges: [] as string[],
  adapter: vi.fn(),
  getSnapshot: vi.fn(),
  getRunEvents: vi.fn(),
  devices: vi.fn(),
  settings: vi.fn(),
}))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('../components/SessionStateBadge', async (actual) => {
  const real = await actual<typeof import('../components/SessionStateBadge')>()
  return {
    SessionStateBadge: (props: Parameters<typeof real.SessionStateBadge>[0]) => {
      h.badges.push(props.chip.kind)
      return real.SessionStateBadge(props)
    },
  }
})
vi.mock('../model/clarity-snapshot', async (actual) => {
  const real = await actual<typeof import('../model/clarity-snapshot')>()
  return {
    snapshotClarity: (input: Parameters<typeof real.snapshotClarity>[0]) => {
      h.adapter(input.run.id)
      return real.snapshotClarity(input)
    },
  }
})
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/services/settings.service', () => ({ settingsService: { get: h.settings, update: vi.fn() } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }) }))
vi.mock('@/hooks/use-live-requests', () => ({
  useLiveRequests: () => ({ available: false, requests: [], secretOf: () => undefined, dropSecret: () => undefined }),
}))

import LiveScreen from '../LiveScreen'
import { AnswerProvider } from '../answer/answer-context'
import { FleetStrip } from '../components/FleetStrip'
import { SessionCard } from '../components/SessionCard'
import { Timeline, type TimelineProps } from '../components/Timeline'
import { LiveClarityContext } from '../hooks/use-live-clarity'
import { snapshotClarity } from '../model/clarity-snapshot'
import { treeClarity } from '../model/clarity-tree'
import { cardStats } from '../model/derive'
import { mergeTimeline } from '../model/timeline'
import { HOSTILE_CAP, HOSTILE_PHRASES, expectInert } from './helpers/hostile-phrases'

// ALY-284 AC-19..AC-22, AC-42: the captain chip, the strip's now-line, the session card's "working on now" column and
// the jump to the captain, through the real components and the real adapters. The strings are the board's: frames
// `strip`, `card` and `jump` of tree-clarity-golden.json, session 5a9b, named where they are copied.

const T0 = Date.parse('2026-10-20T12:00:00.000Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()

const KEY = 'ALY-9'
const bound = { binding: { epic: null, spec: { key: KEY, title: 'Nine' }, taskKey: null, source: 'launch' } }

function specOf(statuses: readonly LiveTaskStatus[], over: Partial<LiveSpec> = {}): LiveSpec {
  const tasks = statuses.map((status, i) => ({ key: `${KEY}.${i + 1}`, title: `Task ${i + 1}`, status, blocked: false, position: i, dependsOn: [] }))
  return makeLiveSpec({ key: KEY, title: 'Nine', tasks, ...over })
}

const trailOf = (...lines: readonly (readonly [number, string])[]): LiveTrail => ({
  items: lines.map(([s, text]) => ({ at: at(s), text })),
  verbs: [],
  count: lines.length,
})

const missionRun = (over: Partial<LiveRun> = {}) =>
  makeLiveRun({ id: LIVE_RUN_UUID, shortId: 'a1b2', mode: 'mission', state: 'working', subagents: [], ...bound, trail: trailOf([1, 'Read spec ALY-9']), ...over })

const pilot = makeLiveSubagent({ id: 'p1', state: 'running', taskKey: `${KEY}.2` })
const TODO3 = specOf(['todo', 'todo', 'todo'])
const MID = specOf(['done', 'in_progress', 'todo'])
const BETWEEN_TASKS = specOf(['done', 'todo', 'todo'])
const ALL_DONE = specOf(['done', 'done', 'done'])

function strip(runs: readonly LiveRun[], specs: readonly LiveSpec[], detailed: boolean | null = true) {
  return (
    <LiveClarityContext.Provider value={detailed}>
      <FleetStrip runs={runs} specs={specs} focusedId={runs[0]?.id ?? null} onFocus={() => {}} />
    </LiveClarityContext.Provider>
  )
}

const nowLine = (root: ParentNode = document) => root.querySelector('[data-now]')
const stripState = () => screen.getAllByRole('button')[0].querySelector('[data-state]')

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
  h.badges = []
  h.adapter.mockClear()
})

describe('the strip now-line (AC-20)', () => {
  it('reads "▸ <position> · <headline>" while no step runs, in a mono accent line', () => {
    render(strip([missionRun()], [TODO3]))
    // Frame 1: "▸ next ALY-279.1 · 1 of 3 · Read spec ALY-279".
    expect(nowLine()).toHaveTextContent(/^▸ next ALY-9\.1 · 1 of 3 · Read spec ALY-9$/)
    expect(nowLine()).toHaveClass('truncate', 'font-mono', 'text-ay-xs', 'text-ay-a')
  })

  it('drops the headline while a step runs', () => {
    render(strip([missionRun({ subagents: [pilot] })], [MID]))
    // Frame 35: "▸ ALY-279.1 · 1 of 3".
    expect(nowLine()).toHaveTextContent(/^▸ ALY-9\.2 · 2 of 3$/)
    expect(nowLine()?.querySelector('[data-agent-said]')).toBeNull()
  })

  it('is the last row of the card, under the level row', () => {
    render(strip([missionRun()], [TODO3]))
    expect(screen.getAllByRole('button')[0].lastElementChild).toBe(nowLine())
  })

  it('keeps the headline on an ended session, where no step runs (frame 176)', () => {
    render(strip([missionRun({ state: 'ended', endedAt: at(9), trail: trailOf([1, 'Send a message']) })], [ALL_DONE]))
    expect(nowLine()).toHaveTextContent(/^▸ all 3 done · Send a message$/)
  })

  it('an ended run whose trail the run-ended delta dropped shows the position alone', () => {
    render(strip([missionRun({ state: 'ended', endedAt: at(9), trail: null })], [ALL_DONE]))
    expect(nowLine()).toHaveTextContent(/^▸ all 3 done$/)
    expect(nowLine()?.querySelector('[data-agent-said]')).toBeNull()
  })

  it('an ended run with an orphan running step counts no step', () => {
    render(strip([missionRun({ state: 'ended', endedAt: at(9), subagents: [pilot] })], [ALL_DONE]))
    expect(nowLine()).toHaveTextContent(/^▸ all 3 done · Read spec ALY-9$/)
  })

  it('shows no line for a session that is no mission, nor with the layer off', () => {
    const { unmount } = render(strip([missionRun({ binding: null, specKeys: [] })], []))
    expect(nowLine()).toBeNull()
    unmount()
    render(strip([missionRun()], [TODO3], null))
    expect(nowLine()).toBeNull()
  })

  it('shows no line for a mission whose tasks are all cancelled: it has no position', () => {
    render(strip([missionRun()], [specOf(['cancelled', 'cancelled'])]))
    expect(nowLine()).toBeNull()
  })

  it('takes the position alone with no captain line yet', () => {
    render(strip([missionRun({ trail: null })], [TODO3]))
    expect(nowLine()).toHaveTextContent(/^▸ next ALY-9\.1 · 1 of 3$/)
  })
})

describe('the headline moves with the clock, not the card (AC-04, NFR-01)', () => {
  const held = () => trailOf([8, 'Fetch from git'], [9, 'Run a command'])

  it('"Run a command" takes over at the release and only the leaf renders', () => {
    render(strip([missionRun({ trail: held() })], [TODO3]))
    expect(nowLine()).toHaveTextContent(/ · Fetch from git$/)
    const badges = h.badges.length
    act(() => setLiveServerOffset(T0 + 29_000 - Date.now()))
    expect(nowLine()).toHaveTextContent(/ · Run a command$/)
    expect(h.badges).toHaveLength(badges)
  })
})

describe('memoised per run (the strip renders per snapshot)', () => {
  const A = missionRun({ id: 'run-a', shortId: 'aaaa' })
  const B = missionRun({ id: 'run-b', shortId: 'bbbb' })
  const specs = [TODO3]

  it('a snapshot that changes one run rebuilds that run alone and leaves the other card alone', () => {
    const { rerender } = render(strip([A, B], specs))
    expect(h.adapter.mock.calls.flat().sort()).toEqual(['run-a', 'run-b'])
    h.adapter.mockClear()
    h.badges = []
    rerender(strip([A, { ...B, lastEventAt: at(5) }], specs))
    expect(h.adapter.mock.calls.flat()).toEqual(['run-b'])
    expect(h.badges).toHaveLength(1)
  })

  it('new specs rebuild, the same specs do not', () => {
    const { rerender } = render(strip([A], specs))
    h.adapter.mockClear()
    rerender(strip([A], specs))
    expect(h.adapter).not.toHaveBeenCalled()
    rerender(strip([A], [MID]))
    expect(h.adapter).toHaveBeenCalledTimes(1)
    expect(nowLine()).toHaveTextContent(/^▸ ALY-9\.2 · 2 of 3 · Read spec ALY-9$/)
  })

  it('switching Detailed Live off drops the headline in the same render', () => {
    const { rerender } = render(strip([A], specs, true))
    expect(nowLine()).toHaveTextContent(/Read spec/)
    rerender(strip([A], specs, false))
    expect(nowLine()).toHaveTextContent(/^▸ next ALY-9\.1 · 1 of 3$/)
  })
})

describe('structure only (AC-42)', () => {
  it('Detailed Live off: the position stays, the chip stays, no phrase in the strip', () => {
    render(strip([missionRun()], [TODO3], false))
    const card = screen.getAllByRole('button')[0]
    expect(nowLine()).toHaveTextContent(/^▸ next ALY-9\.1 · 1 of 3$/)
    expect(card.textContent).not.toContain('Read spec')
    expect(card.getAttribute('aria-label')).toBeNull()
    expect(stripState()).toHaveTextContent('▶ commander · planning')
  })

  it('a stale trail that lost its items shows the position alone, whatever the count', () => {
    render(strip([missionRun({ trail: { items: [], verbs: [], count: 7 } })], [TODO3]))
    expect(nowLine()).toHaveTextContent(/^▸ next ALY-9\.1 · 1 of 3$/)
  })

  it('the session card shows the structure and no phrase', () => {
    const run = missionRun()
    const c = snapshotClarity({ run, specs: [MID], detailedLive: false })
    render(
      <AnswerProvider runId={null} needsYou={false} serverOffsetMs={0}>
        <SessionCard run={run} specs={[MID]} stats={cardStats([])} compact={false} onOpenKey={() => {}} clarity={c} />
      </AnswerProvider>,
    )
    const region = screen.getByRole('region', { name: 'Selected session' })
    expect(within(region).getByText('working on now')).toBeInTheDocument()
    expect(region.textContent).not.toContain('Read spec')
  })
})

describe('hostile phrases (AC-54)', () => {
  it.each(HOSTILE_PHRASES.map((p) => [p.name, p] as const))('%s stays inert on the strip', (_name, { raw, clean }) => {
    render(strip([missionRun({ trail: trailOf([1, raw]) })], [TODO3]))
    const said = nowLine()?.querySelector('[data-agent-said]')
    expect(said?.textContent).toBe(clean)
    expect(said?.textContent ? [...said.textContent].length : 0).toBeLessThanOrEqual(HOSTILE_CAP)
    expectInert(screen.getByRole('navigation', { name: 'Sessions' }))
  })
})

describe('the captain chip (AC-19)', () => {
  it('shows on the strip as the bordered mono chip of the root and the card, its word in sight, beside the mono line (LcTreeDesk `s.chipSt`)', () => {
    render(strip([missionRun()], [TODO3]))
    const state = stripState()
    expect(state).toHaveTextContent('▶ commander · planning')
    expect(state).toHaveAttribute('data-state', 'captain')
    expect(state).toHaveClass('live-strip-chip', 'h-ay-24', 'rounded-ay-8', 'border', 'border-current', 'bg-ay-bg', 'px-ay-8', 'font-mono', 'font-bold', 'text-ay-a')
    expect(state?.querySelector('.sr-only')).toBeNull()
    expect(state?.parentElement?.querySelector('[data-line]')).not.toBeNull()
    expect(screen.getAllByRole('button')[0].querySelectorAll('[data-state]')).toHaveLength(1)
  })

  it('keeps the compact glyph in the head for every other chip', () => {
    render(strip([missionRun({ subagents: [pilot] })], [MID]))
    expect(stripState()).toHaveTextContent('▶ crew out 1')
    expect(stripState()?.closest('[data-head]')).not.toBeNull()
    expect(stripState()?.querySelector('.sr-only')).not.toBeNull()
  })

  it.each([
    ['between tasks', BETWEEN_TASKS, {}, '▶ commander · between tasks'],
    ['between steps', MID, {}, '▶ commander · between steps'],
    ['final gates', ALL_DONE, {}, '▶ commander · final gates'],
    ['the word before the dot of a PR (frame 170)', ALL_DONE, { pr: 38 }, '▶ commander · PR #38 open'],
    ['needs you wins', MID, { state: 'waiting_input' as const }, '? needs you'],
    ['error wins', MID, { state: 'error' as const }, '✕ error'],
    ['ended wins', ALL_DONE, { state: 'ended' as const, endedAt: at(9) }, '✓ ended'],
  ])('%s on the strip', (_name, spec, over, label) => {
    render(strip([missionRun(over)], [spec]))
    expect(stripState()).toHaveTextContent(label)
  })

  it('a session that is no mission keeps "▶ working" with the layer on', () => {
    render(strip([missionRun({ binding: null, specKeys: [] })], []))
    expect(stripState()).toHaveTextContent('▶ working')
  })
})

describe('the "working on now" column (AC-21)', () => {
  function card(run: LiveRun, specs: readonly LiveSpec[], compact = false, on = true) {
    const clarity = on ? snapshotClarity({ run, specs, detailedLive: true }) : undefined
    render(
      <AnswerProvider runId={null} needsYou={false} serverOffsetMs={0}>
        <SessionCard run={run} specs={specs} stats={cardStats([])} compact={compact} onOpenKey={() => {}} clarity={clarity} />
      </AnswerProvider>,
    )
    return screen.getByRole('region', { name: 'Selected session' })
  }
  const column = (region: HTMLElement) => region.querySelector<HTMLElement>('[data-working-now]')

  it('shows the position in bold, "· R left" and the current task title', () => {
    const region = card(missionRun({ subagents: [pilot] }), [MID])
    const now = column(region)!
    expect(within(now).getByText('working on now')).toHaveClass('font-ay-hud', 'text-ay-xs', 'text-ay-a')
    const position = now.querySelector('[data-working-now-position]')
    // Frame 35: card.now "ALY-279.1 · 1 of 3", card.left "3 left", card.title "Task ALY-279.1".
    expect(position).toHaveTextContent(/^ALY-9\.2 · 2 of 3 · 2 left$/)
    expect(position).toHaveClass('font-mono', 'text-ay-md', 'font-bold')
    expect(within(now).getByText('· 2 left')).toHaveClass('font-normal', 'text-ay-m')
    expect(within(now).getByText('Task 2')).toHaveClass('truncate', 'text-ay-sm', 'text-ay-t2')
  })

  it('reads "Next: <title>" when no task is live (frame 68)', () => {
    const now = column(card(missionRun(), [BETWEEN_TASKS]))!
    expect(now.querySelector('[data-working-now-position]')).toHaveTextContent(/^next ALY-9\.2 · 2 of 3 · 2 left$/)
    expect(within(now).getByText('Next: Task 2')).toBeInTheDocument()
  })

  it('reads "· none left" and "All tasks done" when finished (frame 139)', () => {
    const now = column(card(missionRun(), [ALL_DONE]))!
    expect(now.querySelector('[data-working-now-position]')).toHaveTextContent(/^all 3 done · none left$/)
    expect(within(now).getByText('All tasks done')).toBeInTheDocument()
  })

  it('replaces the spec column of the desktop card, as the board does, in the same three columns', () => {
    const region = card(missionRun(), [MID])
    expect(within(region).queryByText('working on')).toBeNull()
    expect(region.querySelector('[data-working-on]')).toBeNull()
    expect(column(region)).toHaveClass('live-card-working', 'flex-1')
  })

  it('keeps the spec key a link in the sub line, so the peek still opens from the card (ALY-259 AC-12)', async () => {
    const onOpenKey = vi.fn()
    const run = missionRun()
    render(
      <AnswerProvider runId={null} needsYou={false} serverOffsetMs={0}>
        <SessionCard run={run} specs={[MID]} stats={cardStats([])} compact={false} onOpenKey={onOpenKey} clarity={snapshotClarity({ run, specs: [MID], detailedLive: true })} />
      </AnswerProvider>,
    )
    const region = screen.getByRole('region', { name: 'Selected session' })
    expect(region.querySelector('[data-sub]')).toHaveTextContent('claude-code · bridge mission · laptop · ALY-9 · label from spec')
    vi.useRealTimers()
    await userEvent.click(within(region).getByRole('button', { name: KEY }))
    expect(onOpenKey).toHaveBeenCalledTimes(1)
  })

  it('shows on the phone block too', () => {
    const region = card(missionRun(), [MID], true)
    expect(region).toHaveAttribute('data-density', 'phone')
    expect(column(region)).toHaveTextContent('working on now')
    expect(within(region).queryByText('working on')).toBeNull()
  })

  it('leaves the card as it was without a mission or with the layer off', () => {
    const plain = card(missionRun({ binding: null, specKeys: [], role: 'session' }), [])
    expect(column(plain)).toBeNull()
    expect(within(plain).getByText('working on')).toBeInTheDocument()
    cleanup()
    const off = card(missionRun(), [MID], false, false)
    expect(column(off)).toBeNull()
    expect(off.querySelector('[data-working-on]')).not.toBeNull()
    expect(off.querySelector('[data-state]')).toHaveTextContent('▶ working')
  })

  it('a mission with no position keeps the spec column', () => {
    const region = card(missionRun(), [specOf(['cancelled'])])
    expect(column(region)).toBeNull()
    expect(region.querySelector('[data-working-on]')).not.toBeNull()
  })

  it('shows the captain chip on the card (AC-19)', () => {
    const region = card(missionRun(), [BETWEEN_TASKS])
    expect(region.querySelector('[data-state]')).toHaveTextContent('▶ commander · between tasks')
  })

  it('shows crew out while a step runs, with the column kept', () => {
    const region = card(missionRun({ subagents: [pilot] }), [MID])
    expect(region.querySelector('[data-state]')).toHaveTextContent('▶ crew out 1')
    expect(column(region)).not.toBeNull()
  })
})

describe('the root chip and the jump pill (AC-19, AC-22)', () => {
  const stepOf = (key: string, taskKey: string, end: number | null): LiveStep =>
    makeLiveStep({ key, id: key, subId: null, agentKey: null, role: 'pilot', taskKey, segment: 0, attempt: null, state: end === null ? 'running' : 'ended', outcome: 'pass', outcomeCode: 'pass', startedAt: at(0), endedAt: end === null ? null : at(end), desc: 'Pilot: Dispatch', summary: null, next: null, checks: null, findings: null })

  const pageOf = (steps: LiveStep[]): LiveEventsPage => ({ events: [], nextBefore: null, steps, runTrail: null })

  function propsOf(run: LiveRun, spec: LiveSpec | null, page: LiveEventsPage, clarityOn = true): TimelineProps {
    const specs = spec === null ? [] : [spec]
    const entries = mergeTimeline({ pages: [page], tail: [], run })
    const events: UseLiveRunEventsResult = { pages: [page], tail: [], status: 'success', error: null, hasOlder: false, isFetchingOlder: false, olderError: null, fetchOlder: vi.fn(), retry: vi.fn(), retryOlder: vi.fn() }
    return { run, entries, events, specs, compact: false, reducedMotion: false, onOpenKey: vi.fn(), ...(clarityOn ? { clarity: treeClarity({ run, entries, specs, pages: [page], detailedLive: true }) } : {}) }
  }

  const section = () => screen.getByRole('region', { name: 'Session timeline' })
  const pill = () => section().querySelector('[data-jump-pill]')
  const captain = () => screen.getByRole('region', { name: 'Commander' })
  const rootChip = () => document.querySelector('li[data-kind="root"] [data-state]')
  /** A wheel over the list stops following; the pill shows. */
  async function pause() {
    const list = document.querySelector<HTMLElement>('.live-tl-list')!
    act(() => {
      list.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }))
    })
    await waitFor(() => expect(pill()).not.toBeNull())
  }

  it('the root shows the captain chip of the selected session', () => {
    render(<Timeline {...propsOf(missionRun(), BETWEEN_TASKS, pageOf([stepOf('a', `${KEY}.1`, 5)]))} />)
    expect(rootChip()).toHaveTextContent('▶ commander · between tasks')
  })

  it('the root keeps crew out while a step runs, and "▶ working" without the layer', () => {
    const run = missionRun({ subagents: [pilot] })
    const { unmount } = render(<Timeline {...propsOf(run, MID, pageOf([stepOf('a', `${KEY}.2`, null)]))} />)
    expect(rootChip()).toHaveTextContent('▶ crew out 1')
    unmount()
    render(<Timeline {...propsOf(missionRun(), MID, pageOf([]), false)} />)
    expect(rootChip()).toHaveTextContent('▶ working')
  })

  it('reads "↑ jump to Commander" while only the captain works', async () => {
    render(<Timeline {...propsOf(missionRun(), MID, pageOf([stepOf('a', `${KEY}.2`, 5)]))} />)
    await pause()
    expect(pill()).toHaveTextContent(/^↑ jump to Commander$/)
  })

  it('keeps the count of what changed, as the board appends it', async () => {
    const page = pageOf([stepOf('a', `${KEY}.2`, 5)])
    const props = propsOf(missionRun(), MID, page)
    const { rerender } = render(<Timeline {...props} />)
    await pause()
    const grown = pageOf([stepOf('a', `${KEY}.2`, 5), stepOf('b', `${KEY}.2`, 6)])
    rerender(<Timeline {...propsOf(props.run, MID, grown)} />)
    expect(pill()).toHaveTextContent(/^↑ jump to Commander · 2 new$/)
  })

  it('activated, it scrolls to the card, moves the focus there without a second scroll, and follows again', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    render(<Timeline {...propsOf(missionRun(), MID, pageOf([stepOf('a', `${KEY}.2`, 5)]))} />)
    await pause()
    scroll.mockClear()
    vi.useRealTimers()
    await userEvent.click(pill()!)
    expect(scroll.mock.contexts).toContain(captain())
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    expect(document.activeElement).toBe(captain())
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
    expect(pill()).toBeNull()
    expect(within(section()).getByText('● following live')).toBeInTheDocument()
  })

  it('the card takes no scroll margin of its own height: only what it covers does', async () => {
    const css = readFileSync(join(__dirname, '../live-static.css'), 'utf8')
    expect(css).toMatch(/\.live-tl-list \[role="region"\]\[tabindex\] \{\s*scroll-margin-top: 0;/)
    render(<Timeline {...propsOf(missionRun(), MID, pageOf([]))} />)
    expect(captain().matches('[role="region"][tabindex]')).toBe(true)
  })

  it('while a step runs the pill stays "↓ jump to active" and lands on the active node', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    render(<Timeline {...propsOf(missionRun({ subagents: [pilot] }), MID, pageOf([stepOf('a', `${KEY}.2`, null)]))} />)
    await pause()
    expect(pill()).toHaveTextContent(/^↓ jump to active$/)
    scroll.mockClear()
    vi.useRealTimers()
    await userEvent.click(pill()!)
    expect(scroll.mock.contexts).not.toContain(captain())
    // A tall node lands on its head, below the card (F-4): `li` carries the scroll margin.
    expect(scroll).toHaveBeenLastCalledWith({ block: 'start' })
    expect(document.activeElement?.hasAttribute('data-node-head')).toBe(true)
  })

  it('an ended mission keeps "↓ jump to active"', async () => {
    const run = missionRun({ state: 'ended', endedAt: at(9) })
    render(<Timeline {...propsOf(run, ALL_DONE, pageOf([stepOf('a', `${KEY}.3`, 5)]))} />)
    await pause()
    expect(pill()).toHaveTextContent(/^↓ jump to active$/)
  })

  it('a session that is no mission keeps "↓ jump to active"', async () => {
    const run = missionRun({ binding: null, specKeys: [] })
    render(<Timeline {...propsOf(run, null, pageOf([stepOf('a', `${KEY}.2`, 5)]))} />)
    await pause()
    expect(pill()).toHaveTextContent(/^↓ jump to active$/)
  })
})

describe('through the real screen (C-03)', () => {
  const originalMatchMedia = window.matchMedia

  beforeEach(() => {
    vi.useRealTimers()
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
    })
    h.devices.mockResolvedValue([])
    h.getRunEvents.mockResolvedValue(pageWithNothing)
  })

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', { writable: true, configurable: true, value: originalMatchMedia })
  })

  const pageWithNothing: LiveEventsPage = { events: [], nextBefore: null, steps: [], runTrail: null }

  it('the strip, the card and the root read the same session, with Detailed Live on', async () => {
    h.settings.mockResolvedValue({ detailedLive: true })
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [missionRun()], specs: [BETWEEN_TASKS] }))
    renderWithProviders(<LiveScreen />)
    const region = await screen.findByRole('region', { name: 'Selected session' })
    await waitFor(() => expect(region.querySelector('[data-state]')).toHaveTextContent('▶ commander · between tasks'))
    expect(region.querySelector('[data-working-now]')).toHaveTextContent('Next: Task 2')
    expect(nowLine(screen.getByRole('navigation', { name: 'Sessions' }))).toHaveTextContent(/^▸ next ALY-9\.2 · 2 of 3/)
    await waitFor(() => expect(document.querySelector('li[data-kind="root"] [data-state]')).toHaveTextContent('▶ commander · between tasks'))
  })
})
