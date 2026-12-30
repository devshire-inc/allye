import { act, cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/lib/query-keys'
import { renderWithProviders } from '@/test/render'
import { LIVE_RUN_UUID, makeLiveEventsPage, makeLiveRun, makeLiveSnapshot, makeLiveSubagent } from '@/test/fixtures/live'

const h = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  getRunEvents: vi.fn(),
  devices: vi.fn(),
  realtime: { connection: 'connected' as string, lastFetchedAt: null as number | null },
  pollGates: [] as (boolean | undefined)[],
}))

// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => h.realtime }))
// Records the safety-net gate the screen passes (ALY-215 AC-14); the timer itself is covered in use-live.test.
vi.mock('@/hooks/use-live', async (orig) => {
  const mod = await orig<typeof import('@/hooks/use-live')>()
  return {
    ...mod,
    useLive: (opts?: { pollWhileVisible?: boolean }) => {
      h.pollGates.push(opts?.pollWhileVisible)
      return mod.useLive(opts)
    },
  }
})

import LiveScreen from '../LiveScreen'

const originalMatchMedia = window.matchMedia

const render = () => renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: ['/live'] } })

// Every test starts with an empty first events page (ALY-259.5: the timeline fetches the selected run's story).
beforeEach(() => {
  h.getRunEvents.mockReset()
  h.getRunEvents.mockResolvedValue({ events: [], nextBefore: null })
})

describe('LiveScreen shell states', () => {
  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    h.realtime = { connection: 'connected', lastFetchedAt: null }
  })
  afterEach(cleanup)

  it('shows skeletons while loading (AC-10)', () => {
    h.getSnapshot.mockReturnValue(new Promise(() => {}))
    render()
    expect(screen.getByRole('status', { name: /loading live/i })).toBeInTheDocument()
  })

  it('shows an ErrorState with Retry on failure, and retry refetches (AC-10)', async () => {
    h.getSnapshot.mockRejectedValueOnce(new Error('boom'))
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [] }))
    render()
    const retry = await screen.findByRole('button', { name: /retry/i })
    await userEvent.click(retry)
    expect(await screen.findByText(/no agent sessions right now/i)).toBeInTheDocument()
    expect(h.getSnapshot).toHaveBeenCalledTimes(2)
  })

  it('shows an EmptyState when there are no runs (AC-10)', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [] }))
    render()
    expect(await screen.findByText(/no agent sessions right now/i)).toBeInTheDocument()
  })

  it('keeps the strip and exposes the connection state with data', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun(), makeLiveRun({ id: 'run-2', shortId: 'c3d4' })] }))
    h.realtime = { connection: 'reconnecting', lastFetchedAt: Date.now() }
    render()
    const strip = await screen.findByRole('navigation', { name: 'Sessions' })
    expect(strip.querySelectorAll('li').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByTestId('live-screen')).toHaveAttribute('data-connection', 'reconnecting')
  })
})

describe('LiveScreen composition (ALY-205.7)', () => {
  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    h.realtime = { connection: 'connected', lastFetchedAt: null }
  })
  afterEach(() => {
    cleanup()
    if (originalMatchMedia) window.matchMedia = originalMatchMedia
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it('never shows a device count in the header (ALY-215 AC-09)', async () => {
    h.getSnapshot.mockResolvedValue(
      makeLiveSnapshot({
        runs: [makeLiveRun({ id: 'r1', shortId: 'a1b2', deviceName: 'Laptop' }), makeLiveRun({ id: 'r2', shortId: 'c3d4', deviceName: ' laptop ' })],
      }),
    )
    render()
    const pill = await screen.findByTestId('live-count-pill')
    expect(pill).not.toHaveAttribute('title')
    expect(pill.closest('header')?.textContent).not.toMatch(/device/)
  })

  it('applies a delta to row, counts and pills without a reload (AC-11)', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun()] }))
    const { queryClient } = render()
    await screen.findByTestId('live-count-pill')
    expect(screen.queryByTestId('live-waiting-pill')).toBeNull()
    act(() => {
      queryClient.setQueryData(
        queryKeys.live.snapshot(),
        makeLiveSnapshot({ runs: [makeLiveRun({ state: 'waiting_input', attention: 'needs_you' })] }),
      )
    })
    expect(await screen.findByTestId('live-waiting-pill')).toHaveTextContent('1 session waits for you')
    expect(screen.getByTestId('live-count-pill')).toHaveTextContent('sessions 1 · crew out 0')
    expect(h.getSnapshot).toHaveBeenCalledTimes(1)
  })

  it('shows singular and plural waiting pills and the counts from data', async () => {
    h.getSnapshot.mockResolvedValue(
      makeLiveSnapshot({
        runs: [
          makeLiveRun({ id: 'a', shortId: 'aaaa', state: 'waiting_input', attention: 'needs_you', deviceName: 'laptop' }),
          makeLiveRun({ id: 'b', shortId: 'bbbb', state: 'working', deviceName: 'desk' }),
        ],
      }),
    )
    render()
    expect(await screen.findByTestId('live-waiting-pill')).toHaveTextContent('1 session waits for you')
    expect(screen.getByTestId('live-count-pill')).toHaveTextContent('sessions 2 · crew out 0')
    expect(screen.getByTestId('live-count-pill')).toHaveAccessibleName('sessions 2 · crew out 0')
  })

  it('shows "as of HH:MM" with the offline pill and keeps the strip (AC-05)', async () => {
    const at = new Date(2026, 0, 5, 14, 32, 10).getTime()
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun()] }))
    h.realtime = { connection: 'offline', lastFetchedAt: at }
    render()
    expect(await screen.findByTestId('live-connection-pill')).toHaveTextContent('offline · as of 14:32')
    expect(screen.getByRole('navigation', { name: 'Sessions' }).querySelectorAll('li').length).toBeGreaterThanOrEqual(1)
  })

  it('announces a waiting session in the live region (AC-02)', async () => {
    h.getSnapshot.mockResolvedValue(
      makeLiveSnapshot({ runs: [makeLiveRun({ state: 'waiting_input', attention: 'needs_you' })] }),
    )
    render()
    await screen.findByTestId('live-waiting-pill')
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Session a1b2 needs you')
  })

  it('shows the plural waiting pill from data', async () => {
    h.getSnapshot.mockResolvedValue(
      makeLiveSnapshot({
        runs: [
          makeLiveRun({ id: 'a', shortId: 'aaaa', state: 'waiting_input', attention: 'needs_you' }),
          makeLiveRun({ id: 'b', shortId: 'bbbb', state: 'waiting_input', attention: 'needs_you' }),
        ],
      }),
    )
    render()
    expect(await screen.findByTestId('live-waiting-pill')).toHaveTextContent('2 sessions wait for you')
  })

  it('counts waiting_input with null attention in the pill but neither announces nor badges it', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun({ state: 'waiting_input', attention: null })] }))
    render()
    expect(await screen.findByTestId('live-waiting-pill')).toHaveTextContent('1 session waits for you')
    expect(screen.getByTestId('live-announcer')).toBeEmptyDOMElement()
    expect(screen.queryByText(/needs you/i, { selector: '[data-attention], [data-attention] *' })).toBeNull()
  })
})

describe('LiveScreen sticky focus (ALY-215 AC-20, BR-12)', () => {
  const rA = makeLiveRun({ id: 'r-a', shortId: 'a1b2', role: 'bridge' })
  const rB = makeLiveRun({ id: 'r-b', shortId: 'c3d4', role: 'session' })
  const rX = makeLiveRun({ id: 'r-x', shortId: null, role: 'session' })
  function Where() {
    return <output data-testid="where">{useLocation().search}</output>
  }
  const mount = () =>
    renderWithProviders(
      <>
        <LiveScreen />
        <Where />
      </>,
      { routerProps: { initialEntries: ['/live'] } },
    )
  const mission = () => screen.getByRole('region', { name: 'Selected session' })

  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    h.realtime = { connection: 'connected', lastFetchedAt: null }
    window.localStorage.clear()
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
    })
  })
  afterEach(() => {
    cleanup()
    if (originalMatchMedia) window.matchMedia = originalMatchMedia
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it('keeps the focus when a snapshot reorders the runs or adds a needs-you run', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [rA, rB] }))
    const { queryClient } = mount()
    await screen.findByRole('navigation', { name: 'Sessions' })
    expect(mission()).toHaveTextContent('a1b2')
    const needsYou = makeLiveRun({ id: 'r-n', shortId: 'e5f6', role: 'bridge', attention: 'needs_you', state: 'waiting_input' })
    act(() => {
      queryClient.setQueryData(queryKeys.live.snapshot(), makeLiveSnapshot({ runs: [{ ...rB, role: 'bridge' }, { ...rA, role: 'session' }] }))
    })
    act(() => {
      queryClient.setQueryData(queryKeys.live.snapshot(), makeLiveSnapshot({ runs: [needsYou, rB, rA] }))
    })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /e5f6/ }).length).toBeGreaterThan(0))
    expect(mission()).toHaveTextContent('a1b2')
    expect(screen.getByTestId('where')).toHaveTextContent('')
  })

  it('moves the focus once when the focused run leaves, then keeps it', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [rA, rB] }))
    const { queryClient } = mount()
    await screen.findByRole('navigation', { name: 'Sessions' })
    expect(mission()).toHaveTextContent('a1b2')
    act(() => {
      queryClient.setQueryData(queryKeys.live.snapshot(), makeLiveSnapshot({ runs: [rB] }))
    })
    await waitFor(() => expect(mission()).toHaveTextContent('c3d4'))
    act(() => {
      queryClient.setQueryData(queryKeys.live.snapshot(), makeLiveSnapshot({ runs: [makeLiveRun({ id: 'r-c', shortId: 'abcd', role: 'bridge' }), rB] }))
    })
    await waitFor(() => expect(screen.getAllByRole('button', { name: /abcd/ }).length).toBeGreaterThan(0))
    expect(mission()).toHaveTextContent('c3d4')
  })

  it('a strip card of a run without a short id focuses it and writes no URL', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [rA, rX] }))
    mount()
    const strip = await screen.findByRole('navigation', { name: 'Sessions' })
    await userEvent.click(strip.querySelector<HTMLElement>('[data-run-id="r-x"] button')!)
    expect(strip.querySelector('[data-run-id="r-x"] button')).toHaveAttribute('aria-current', 'true')
    expect(screen.getByTestId('where')).toBeEmptyDOMElement()
    expect(mission()).not.toHaveTextContent('a1b2')
  })

  it('a strip card with a short id writes ?session= and focuses it', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [rA, rB] }))
    mount()
    const strip = await screen.findByRole('navigation', { name: 'Sessions' })
    await userEvent.click(strip.querySelector<HTMLElement>('[data-run-id="r-b"] button')!)
    expect(screen.getByTestId('where')).toHaveTextContent('?session=c3d4')
    expect(mission()).toHaveTextContent('c3d4')
  })
})

const desktopMedia = (compact: boolean) =>
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({ matches: compact, media: query, addEventListener() {}, removeEventListener() {} }),
  })

describe('LiveScreen safety-net gate (ALY-215 AC-14, BR-08; ALY-259 plan decision c)', () => {
  const observers: { cb: IntersectionObserverCallback; el: Element }[] = []
  const lastGate = () => h.pollGates[h.pollGates.length - 1]
  const report = (isIntersecting: boolean) => {
    const body = screen.getByRole('region', { name: 'Session timeline' })
    const mine = observers.filter((o) => o.el === body)
    act(() => mine.forEach((o) => o.cb([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver)))
  }

  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    h.realtime = { connection: 'connected', lastFetchedAt: null }
    h.pollGates = []
    observers.length = 0
    window.localStorage.clear()
    desktopMedia(false)
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private cb: IntersectionObserverCallback) {}
        observe(el: Element) {
          observers.push({ cb: this.cb, el })
        }
        disconnect() {}
        unobserve() {}
        takeRecords() {
          return []
        }
      },
    )
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun()] }))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    if (originalMatchMedia) window.matchMedia = originalMatchMedia
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it('is on while the timeline section is on screen, off offscreen and back on', async () => {
    render()
    await screen.findByRole('region', { name: 'Session timeline' })
    await waitFor(() => expect(lastGate()).toBe(true))
    report(false)
    expect(lastGate()).toBe(false)
    report(true)
    expect(lastGate()).toBe(true)
  })

  it('applies the same gate on compact widths (one structure at every width)', async () => {
    desktopMedia(true)
    render()
    await screen.findByRole('region', { name: 'Session timeline' })
    await waitFor(() => expect(lastGate()).toBe(true))
    report(false)
    expect(lastGate()).toBe(false)
  })

  it('is off while there is no session area (no runs)', async () => {
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [] }))
    render()
    await screen.findByText(/no agent sessions right now/i)
    expect(h.pollGates.length).toBeGreaterThan(0)
    expect(h.pollGates.every((g) => g === false)).toBe(true)
  })
})

describe('LiveScreen page layout (ALY-215 AC-09; Live.dc.html 123-170, 1087)', () => {
  const setCompact = (on: boolean) =>
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: (query: string) => ({ matches: on, media: query, addEventListener() {}, removeEventListener() {} }),
    })
  const dots = () => screen.getByTestId('live-screen').querySelector<HTMLElement>(':scope > [data-tone]')

  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun({ id: 'r-a', shortId: 'a1b2' })] }))
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    h.realtime = { connection: 'connected', lastFetchedAt: null }
    window.localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    if (originalMatchMedia) window.matchMedia = originalMatchMedia
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it('draws the page DotGrid (22, tone b) behind the screen on desktop', async () => {
    setCompact(false)
    render()
    await screen.findByRole('navigation', { name: 'Sessions' })
    expect(screen.getByTestId('live-screen')).toHaveClass('relative', 'isolate')
    const grid = dots()
    expect(grid).toHaveAttribute('data-tone', 'b')
    expect(grid).toHaveAttribute('aria-hidden')
    expect(grid).toHaveClass('-z-10')
    expect(grid?.style.backgroundSize).toBe('22px 22px')
  })

  it('has no page DotGrid on compact widths', async () => {
    setCompact(true)
    render()
    await screen.findByTestId('live-count-pill')
    expect(dots()).toBeNull()
  })

  it.each([
    ['desktop', false],
    ['compact', true],
  ])('renders header, strip and the session card in that order on %s (ALY-259 AC-02, BR-02, D-40)', async (_label, compact) => {
    setCompact(compact)
    render()
    const strip = await screen.findByRole('navigation', { name: 'Sessions' })
    const header = screen.getByTestId('live-header-row')
    expect(header.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const body = screen.getByTestId('live-session-body')
    expect(strip.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const card = screen.getByRole('region', { name: 'Selected session' })
    expect(body.firstElementChild).toBe(card)
    expect(card).toHaveTextContent('a1b2')
  })

  // ALY-264 AC-30 (LtTreeDesk and LtTreePhone v149): the board densities, exposed as data attributes.
  it.each([
    ['desk', false],
    ['phone', true],
  ])('exposes the %s density on the screen, the session card and the flight log', async (density, compact) => {
    setCompact(compact)
    render()
    const card = await screen.findByRole('region', { name: 'Selected session' })
    expect(screen.getByTestId('live-screen')).toHaveAttribute('data-density', density)
    expect(card).toHaveAttribute('data-density', density)
    expect(await screen.findByRole('region', { name: 'Session timeline' })).toHaveAttribute('data-density', density)
  })

  it('puts the session tasks column right of the flight log on desktop, top aligned with a 16 gap (AC-30)', async () => {
    setCompact(false)
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun({ id: 'r-a', shortId: 'a1b2', specKeys: ['ALY-2'] })] }))
    render()
    const tasks = await screen.findByRole('region', { name: 'Session tasks' })
    const timeline = screen.getByRole('region', { name: 'Session timeline' })
    const columns = screen.getByTestId('live-session-columns')
    expect(columns).toHaveClass('flex', 'items-start', 'gap-ay-16')
    expect(tasks.parentElement).toBe(columns)
    expect(columns.lastElementChild).toBe(tasks)
    expect(columns.firstElementChild).toContainElement(timeline)
    expect(columns.firstElementChild).toHaveClass('flex-1', 'min-w-ay-0')
    expect(tasks).toHaveClass('live-tasks-col')
  })

  it('hides the column without a spec on desktop, and the phone has no session tasks and no sheet (AC-30, Q-02)', async () => {
    setCompact(false)
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun({ id: 'r-a', shortId: 'a1b2', role: 'session', specKeys: [], binding: null })] }))
    const first = render()
    await screen.findByRole('region', { name: 'Session timeline' })
    expect(screen.queryByRole('region', { name: 'Session tasks' })).toBeNull()
    first.unmount()
    setCompact(true)
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun({ id: 'r-a', shortId: 'a1b2', specKeys: ['ALY-2'] })] }))
    render()
    await screen.findByRole('region', { name: 'Session timeline' })
    expect(screen.queryByRole('region', { name: 'Session tasks' })).toBeNull()
    expect(screen.queryByRole('button', { name: /session tasks/ })).toBeNull()
    expect(screen.getByTestId('live-screen').textContent).not.toMatch(/session tasks/)
  })

  it('counts the strip sessions and the crew out over every session in the header pill (AC-30)', async () => {
    setCompact(false)
    const sub = (id: string, state: 'running' | 'ended') => makeLiveSubagent({ id, state })
    h.getSnapshot.mockResolvedValue(
      makeLiveSnapshot({
        runs: [
          makeLiveRun({ id: 'r-a', shortId: 'a1b2', subagents: [sub('s1', 'running'), sub('s2', 'running')] }),
          makeLiveRun({ id: 'r-b', shortId: 'c3d4', subagents: [sub('s3', 'running'), sub('s4', 'ended')] }),
          // An ended run has no crew out, whatever its steps say (ALY-264 AC-27).
          makeLiveRun({ id: 'r-c', shortId: 'e5f6', state: 'ended', endedAt: '2026-10-20T12:00:00.000Z', subagents: [sub('s5', 'running')] }),
        ],
      }),
    )
    render()
    const pill = await screen.findByTestId('live-count-pill')
    expect(pill).toHaveTextContent('sessions 3 · crew out 3')
    expect(pill).toHaveAccessibleName('sessions 3 · crew out 3')
  })

  it('remounts the session area per run: the card of a newly picked session never keeps the old one (D-52, plan h)', async () => {
    setCompact(false)
    h.getSnapshot.mockResolvedValue(
      makeLiveSnapshot({ runs: [makeLiveRun({ id: 'r-a', shortId: 'a1b2' }), makeLiveRun({ id: 'r-b', shortId: 'c3d4', role: 'session' })] }),
    )
    render()
    const strip = await screen.findByRole('navigation', { name: 'Sessions' })
    const before = screen.getByRole('region', { name: 'Selected session' })
    await userEvent.click(strip.querySelector<HTMLElement>('[data-run-id="r-b"] button')!)
    const after = screen.getByRole('region', { name: 'Selected session' })
    expect(after).not.toBe(before)
    expect(after).toHaveTextContent('c3d4')
    expect(after).not.toHaveTextContent('a1b2')
  })
})

describe('LiveScreen: the strip is the only selector (ALY-259 AC-01, BR-01, D-40)', () => {
  const rA = makeLiveRun({ id: 'r-a', shortId: 'a1b2', role: 'bridge' })
  const rB = makeLiveRun({ id: 'r-b', shortId: 'c3d4', role: 'session' })
  const mountAt = (entry: string) => renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: [entry] } })
  const expectNoRemovedView = () => {
    expect(screen.queryByTestId('deck-view')).toBeNull()
    expect(screen.queryByTestId('deck-stage')).toBeNull()
    expect(screen.queryByTestId('fleet-unavailable')).toBeNull()
    expect(screen.queryByTestId('deck-unavailable')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Fleet' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Flight deck' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Sessions radar' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Event log section' })).toBeNull()
    expect(screen.queryByRole('log')).toBeNull()
    expect(screen.queryByRole('group', { name: 'View' })).toBeNull()
    for (const name of ['Deck', 'Fleet', 'List']) expect(screen.queryByRole('button', { name })).toBeNull()
    expect(document.querySelector('[data-group="unbound"]')).toBeNull()
    expect(document.querySelector('.live-stage, .live-mini-stage, .live-log-row')).toBeNull()
  }

  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [rA, rB] }))
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    h.realtime = { connection: 'connected', lastFetchedAt: null }
    window.localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    window.localStorage.clear()
    if (originalMatchMedia) window.matchMedia = originalMatchMedia
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it.each([
    ['desktop', false],
    ['compact', true],
  ])('renders header, strip and the session area only on %s', async (_label, compact) => {
    desktopMedia(compact)
    mountAt('/live')
    expect(await screen.findByRole('navigation', { name: 'Sessions' })).toBeInTheDocument()
    expect(screen.getByTestId('live-count-pill')).toBeInTheDocument()
    expect(screen.getByTestId('live-session-body')).toBeInTheDocument()
    expectNoRemovedView()
  })

  it.each(['deck', 'fleet', 'list', 'garbage'])('ignores a stored allye:live:view value %j and never reads the key', async (stored) => {
    desktopMedia(false)
    window.localStorage.setItem('allye:live:view', stored)
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    mountAt('/live')
    expect(await screen.findByRole('navigation', { name: 'Sessions' })).toBeInTheDocument()
    expect(screen.getByTestId('live-session-body')).toBeInTheDocument()
    expectNoRemovedView()
    expect(getItem.mock.calls.filter(([key]) => key === 'allye:live:view')).toEqual([])
  })

  it('selects the session of ?session= in the strip and the session area', async () => {
    desktopMedia(false)
    mountAt('/live?session=c3d4')
    const strip = await screen.findByRole('navigation', { name: 'Sessions' })
    await waitFor(() => expect(strip.querySelector('[data-run-id="r-b"] button')).toHaveAttribute('aria-current', 'true'))
    expect(screen.getByRole('region', { name: 'Selected session' })).toHaveTextContent('c3d4')
    expectNoRemovedView()
  })
})

describe('LiveScreen timeline (ALY-259.5: AC-04, AC-16, AC-25, D-55)', () => {
  beforeEach(() => {
    h.getSnapshot.mockReset()
    h.devices.mockReset()
    h.devices.mockResolvedValue([{ id: 'd1' }])
    h.realtime = { connection: 'connected', lastFetchedAt: null }
    window.localStorage.clear()
  })
  afterEach(() => {
    cleanup()
    if (originalMatchMedia) window.matchMedia = originalMatchMedia
    else Reflect.deleteProperty(window, 'matchMedia')
  })

  it('renders the selected run\'s timeline below the session card from its events page', async () => {
    desktopMedia(false)
    const run = makeLiveRun({ id: LIVE_RUN_UUID, shortId: 'a1b2' })
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [run] }))
    h.getRunEvents.mockResolvedValue(makeLiveEventsPage({ nextBefore: null }))
    render()
    const timeline = await screen.findByRole('region', { name: 'Session timeline' })
    const card = screen.getByRole('region', { name: 'Selected session' })
    expect(card.compareDocumentPosition(timeline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(await within(timeline).findByText('Parser done, 12 tests green')).toBeInTheDocument()
    expect(h.getRunEvents).toHaveBeenCalledWith(LIVE_RUN_UUID, expect.objectContaining({ before: null }))
  })

  it('"Back to sessions" on a 404 clears the selection: strip stays, no notice, no ?session= (ALY-260 AC-06)', async () => {
    desktopMedia(false)
    const run = makeLiveRun({ id: LIVE_RUN_UUID, shortId: 'a1b2' })
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [run] }))
    h.getRunEvents.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }))
    const Search = () => <span data-testid="loc-search">{useLocation().search}</span>
    renderWithProviders(
      <>
        <LiveScreen />
        <Search />
      </>,
      { routerProps: { initialEntries: ['/live?session=a1b2'] } },
    )
    const gone = await screen.findByTestId('timeline-gone')
    expect(screen.getByTestId('loc-search').textContent).toBe('?session=a1b2')
    await userEvent.click(within(gone).getByRole('button', { name: 'Back to sessions' }))
    await waitFor(() => expect(screen.queryByTestId('timeline-gone')).toBeNull())
    expect(screen.queryByRole('region', { name: 'Session timeline' })).toBeNull()
    expect(screen.getByTestId('loc-search').textContent).toBe('')
    expect(screen.getByTestId('live-session-body')).toBeEmptyDOMElement()
    expect(screen.getByRole('navigation', { name: 'Sessions' })).toBeInTheDocument()
  })

  it('keeps the announcer the only polite live region: timeline rows are never announced (AC-16)', async () => {
    desktopMedia(false)
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun({ id: LIVE_RUN_UUID })] }))
    h.getRunEvents.mockResolvedValue(makeLiveEventsPage({ nextBefore: null }))
    render()
    const timeline = await screen.findByRole('region', { name: 'Session timeline' })
    await within(timeline).findByText('Parser done, 12 tests green')
    const regions = [...document.querySelectorAll('[aria-live], [role="status"], [role="log"]')]
    expect(regions).toEqual([screen.getByTestId('live-announcer')])
    expect(screen.getByTestId('live-announcer').textContent).toBe('')
  })

  it('turns format-detection off while mounted and removes its meta tag on unmount (AC-25, D-55)', async () => {
    desktopMedia(false)
    h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [] }))
    const metas = () => [...document.head.querySelectorAll<HTMLMetaElement>('meta[name="format-detection"]')]
    const { unmount } = render()
    expect(metas().map((m) => m.content)).toEqual(['telephone=no,email=no,address=no'])
    unmount()
    expect(metas()).toEqual([])
  })
})
