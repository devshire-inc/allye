import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock, setLiveServerOffset } from '@/hooks/use-live-clock'
import { ThemeProvider } from '@/hooks/use-theme'
import { makeLiveSnapshot } from '@/test/fixtures/live'
import { passTime, startRunningClock } from '@/test/running-clock'
import { createTestQueryClient } from '@/test/query-client'
import { renderWithProviders } from '@/test/render'
import type { LiveEventsPage, LiveRun, LiveSpec, LiveTrail } from '@/types/live.types'

import { HIGHLIGHT_MS } from '../hooks/use-follow'
import LiveScreen from '../LiveScreen'
import { clarityFrame, readClarityGolden } from '../model/__tests__/clarity-replay/driver'
import { fakeCanvas } from '../ship/__tests__/helpers/fake-canvas'
import { TEAM_MARKS_KEY } from '../ship/model/team-marks'

// ALY-284 AC-43, BR-07: the real screen over a mission session with captain lines, in the tree and the ship, with every sink that
// outlives a render recorded: local and session storage, IndexedDB, the Cache API, cookies, history state, `document.title`, the
// router's URLs and the query-cache keys. No captain phrase in any of them, and the only new stored value is the colour and letter of a session. The
// screen and the model are real; only the service answers are stubbed, plus what jsdom lacks of a canvas.

const h = vi.hoisted(() => ({ getSnapshot: vi.fn(), getRunEvents: vi.fn(), devices: vi.fn(), settings: vi.fn(), clarityRuns: vi.fn() }))

/** Counts the model's runs and changes nothing: NFR-01 is that the clock adds none. */
// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('../model/clarity', async (actual) => {
  const real = await actual<typeof import('../model/clarity')>()
  return {
    ...real,
    clarityOf: (...args: Parameters<typeof real.clarityOf>) => {
      h.clarityRuns()
      return real.clarityOf(...args)
    },
  }
})

vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: h.getSnapshot, getRunEvents: h.getRunEvents, getRunRequests: async () => [] } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: h.devices } }))
vi.mock('@/services/settings.service', () => ({ settingsService: { get: h.settings, update: vi.fn() } }))
vi.mock('@/hooks/use-live-realtime', () => ({ useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }) }))

/** At both ends and in the middle of every phrase of the fixture and in nothing else: a sink holding a phrase or a piece that reaches a mark, in any case, holds one. A fragment wholly between two marks carries none. */
const MARK = 'Zebraquartz'

function marked(text: string): string {
  const middle = Math.floor(text.length / 2)
  return `${MARK} ${text.slice(0, middle)} ${MARK} ${text.slice(middle)} ${MARK}`
}

const said = (trail: LiveTrail): LiveTrail => ({ ...trail, items: trail.items.map((item) => ({ ...item, text: marked(item.text) })) })

/** Past the longest timer of the screen that could carry a phrase (the 2 s of a highlight, the 600 ms of an armed button). */
const SETTLE_MS = HIGHLIGHT_MS + 200

interface Session {
  run: LiveRun
  page: LiveEventsPage
  specs: LiveSpec[]
}

/** The golden's script at frame `n`, every phrase marked: the crew's, the run's and the stored ones. */
function sessionAt(n: number): Session {
  const X = readClarityGolden().sessions[0]!
  const { run, page, specs } = clarityFrame(X, n)
  const steps = page.steps?.map((step) => ({ ...step, trail: step.trail == null ? step.trail : said(step.trail) }))
  return {
    run: { ...run, trail: run.trail == null ? run.trail : said(run.trail), subagents: run.subagents.map((sub) => ({ ...sub, trail: sub.trail == null ? sub.trail : said(sub.trail) })) },
    page: { ...page, steps, runTrail: page.runTrail == null ? page.runTrail : said(page.runTrail) },
    specs,
  }
}

interface Write {
  sink: string
  value: string
}

function recorder(client: QueryClient) {
  const writes: Write[] = []
  const note = (sink: string, ...values: unknown[]) => writes.push({ sink, value: values.map((v) => (typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v)))).join(' ') })

  const setItem = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function record(this: Storage, key: string, value: string) {
    note(this === window.sessionStorage ? 'sessionStorage' : 'localStorage', key, value)
    setItem.call(this, key, value)
  })
  const store = { put: (...args: unknown[]) => note('indexedDB', ...args), add: (...args: unknown[]) => note('indexedDB', ...args) }
  vi.stubGlobal('indexedDB', {
    open(name: string) {
      note('indexedDB', name)
      return { result: { transaction: () => ({ objectStore: () => store }), createObjectStore: () => store } }
    },
  })
  const cache = {
    put: async (...args: unknown[]) => note('caches', ...args),
    add: async (...args: unknown[]) => note('caches', ...args),
    addAll: async (...args: unknown[]) => note('caches', ...args),
  }
  vi.stubGlobal('caches', {
    open: async (name: string) => {
      note('caches', name)
      return cache
    },
  })
  Object.defineProperty(document, 'cookie', { configurable: true, get: () => '', set: (value: string) => note('cookie', value) })
  let title = document.title
  Object.defineProperty(document, 'title', {
    configurable: true,
    get: () => title,
    set: (value: string) => {
      title = value
      note('title', value)
    },
  })
  for (const method of ['pushState', 'replaceState'] as const) {
    vi.spyOn(History.prototype, method).mockImplementation((state: unknown, _unused: string, url?: string | URL | null) => note('history', state, String(url)))
  }
  const quiet = client.getQueryCache().subscribe((event) => note('queryKey', event.query.queryKey))
  return { writes, note, stop: quiet, in: (sink: string) => writes.filter((w) => w.sink === sink) }
}

function UrlProbe({ note }: { note(sink: string, ...values: unknown[]): void }) {
  const location = useLocation()
  useEffect(() => {
    note('url', location.pathname, location.search, location.hash, location.state)
  }, [location, note])
  return null
}

function mount({ run, page, specs }: Session, entry: string) {
  h.getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [run], specs }))
  h.getRunEvents.mockResolvedValue(page)
  const queryClient = createTestQueryClient()
  const rec = recorder(queryClient)
  renderWithProviders(
    <ThemeProvider>
      <UrlProbe note={rec.note} />
      <LiveScreen />
    </ThemeProvider>,
    { queryClient, routerProps: { initialEntries: [entry] } },
  )
  return rec
}

const SINKS = ['localStorage', 'sessionStorage', 'indexedDB', 'caches', 'cookie', 'history', 'title', 'url', 'queryKey']

const withPhrase = (writes: readonly Write[]) => writes.filter(({ value }) => value.toLowerCase().includes(MARK.toLowerCase()))

/** Every key the screen writes, none new but the colours and letters of the ship's teams. */
const STORED = new Set(['allye_v2_live_view', TEAM_MARKS_KEY])

const storedKeys = (writes: readonly Write[]) => [...new Set(writes.filter((w) => w.sink.endsWith('Storage')).map((w) => w.value.split(' ')[0]!))]

/** What the storages hold now. Both stubs share one store, so one walk reads them. */
function storedNow(): Write[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).map((key) => ({ sink: 'stored', value: `${key} ${localStorage.getItem(key)}` }))
}

/** The clock of the test runs by itself (`waitFor` works) and jumps here, so the timers run out without a real wait. */
const settle = () => passTime(SETTLE_MS)

/**
 * Lets the timers run out on the mounted screen, or an unmount would cancel a debounced write; leaves it; lets what the unmount armed
 * run out; then reads the whole record: a late write or a cut phrase is still a write. A write delayed past `SETTLE_MS` would escape.
 */
async function finish(rec: ReturnType<typeof recorder>) {
  await settle()
  cleanup()
  await settle()
  expect(withPhrase([...rec.writes, ...storedNow()])).toEqual([])
  expect(storedKeys(rec.writes).filter((key) => !STORED.has(key))).toEqual([])
  rec.stop()
}

beforeEach(() => {
  startRunningClock()
  h.getSnapshot.mockReset()
  h.getRunEvents.mockReset()
  h.devices.mockReset()
  h.settings.mockReset()
  h.clarityRuns.mockReset()
  h.devices.mockResolvedValue([{ id: 'd1' }])
  h.settings.mockResolvedValue({ detailedLive: true })
  fakeCanvas()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, x: 0, y: 0, width: 1200, height: 800, toJSON: () => null })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'cookie')
  Reflect.deleteProperty(document, 'title')
  resetLiveClock()
  localStorage.clear()
  sessionStorage.clear()
})

describe('the recorder sees every sink (AC-43: no mock control)', () => {
  it('catches a phrase written to each of them', async () => {
    const client = createTestQueryClient()
    const rec = recorder(client)
    const phrase = `${MARK} a line`
    localStorage.setItem('a', phrase)
    sessionStorage.setItem('a', phrase)
    indexedDB.open('live').result.transaction('lines').objectStore('lines').put(phrase)
    await (await caches.open('live')).put(phrase, new Response(''))
    document.cookie = phrase
    document.title = phrase
    history.pushState({ phrase }, '', '/x')
    rec.note('url', phrase)
    client.getQueryCache().build(client, { queryKey: ['live', phrase] })
    expect(new Set(withPhrase(rec.writes).map((w) => w.sink))).toEqual(new Set(SINKS))
    rec.stop()
  })

  it('catches a phrase cut at either end or both, in another case, late, or left in storage', async () => {
    const rec = recorder(createTestQueryClient())
    const value = said({ items: [{ at: '', text: 'A line' }], verbs: [], count: 1 }).items[0]!.text
    for (const piece of [value.slice(12), value.slice(0, 12), value.slice(12, -12), value.toLowerCase()]) expect(withPhrase([{ sink: 'x', value: piece }])).toHaveLength(1)
    expect(withPhrase([{ sink: 'x', value: 'A line' }])).toEqual([])
    setTimeout(() => sessionStorage.setItem('late', value), SETTLE_MS / 2)
    await expect(finish(rec)).rejects.toThrow()
    expect(withPhrase(rec.writes).map((w) => w.sink)).toEqual(['sessionStorage'])
  })
})

describe('a mission session with captain lines, Detailed Live on (AC-43, BR-07)', () => {
  it('in the tree: the phrases are on screen, and in no sink', async () => {
    const rec = mount(sessionAt(61), '/live')
    const card = await screen.findByRole('region', { name: 'Commander' })
    await waitFor(() => expect(card).toHaveTextContent(MARK))
    expect(screen.getByRole('list', { name: 'Flight log' })).toHaveTextContent(MARK)
    expect(rec.in('queryKey').length).toBeGreaterThan(0)
    expect(rec.in('url').length).toBeGreaterThan(0)
    await finish(rec)
  })

  it('in the tree: the Finish list and the strip headline stay out of them too', async () => {
    const rec = mount(sessionAt(165), '/live')
    await waitFor(() => expect(screen.getByRole('region', { name: 'Commander' })).toHaveTextContent(MARK))
    expect(await screen.findByRole('list', { name: 'Commander lines' })).toHaveTextContent(MARK)
    const strip = screen.getByRole('navigation', { name: 'Sessions' })
    await waitFor(() => expect(strip).toHaveTextContent(MARK))
    await finish(rec)
  })

  it('with the ended card open: the whole list is on screen, and in no sink', async () => {
    const rec = mount(sessionAt(176), '/live')
    const card = await screen.findByRole('region', { name: 'Commander' })
    fireEvent.click(await within(card).findByRole('button', { name: /Commander actions$/ }))
    await waitFor(() => expect(card).toHaveTextContent(MARK))
    await finish(rec)
  })

  it('in the ship: the open card and the Commander\'s row hold them, and no sink does', async () => {
    const rec = mount(sessionAt(61), '/live?view=ship')
    const crew = await screen.findByRole('list', { name: /^Crew of / })
    await waitFor(() => expect(crew).toHaveTextContent(MARK))
    fireEvent.click(within(crew).getByRole('button', { name: /^Commander/ }))
    expect(await within(crew).findByRole('list', { name: 'what the Commander did' })).toHaveTextContent(MARK)
    await finish(rec)
  })

  it('stores the colour and the letter of a session, and nothing else new', async () => {
    const session = sessionAt(61)
    const rec = mount(session, '/live?view=ship')
    await screen.findByRole('list', { name: /^Crew of / })
    expect(JSON.parse(localStorage.getItem(TEAM_MARKS_KEY)!)).toEqual({ [session.run.id]: { colour: 0, letter: 'A' } })
    await finish(rec)
  })

  it('moving between the views writes the view word, and no phrase', async () => {
    const rec = mount(sessionAt(61), '/live')
    await waitFor(() => expect(screen.getByRole('region', { name: 'Commander' })).toHaveTextContent(MARK))
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'ship' }), { button: 0 })
    await screen.findByRole('list', { name: /^Crew of / })
    expect(rec.in('localStorage').some((w) => w.value === 'allye_v2_live_view ship') || rec.in('url').some((w) => w.value.includes('view=ship'))).toBe(true)
    await finish(rec)
  })
})

describe('Detailed Live off (BR-07)', () => {
  it('shows the structure and no phrase on the Captain card, and leaves none in any sink', async () => {
    h.settings.mockResolvedValue({ detailedLive: false })
    const rec = mount(sessionAt(61), '/live')
    const card = await screen.findByRole('region', { name: 'Commander' })
    await waitFor(() => expect(card).toHaveTextContent('DEM-129.1 · 1 of 3'))
    await waitFor(() => expect(card).not.toHaveTextContent(MARK))
    await finish(rec)
  })
})

describe('the clock adds no run of the model (NFR-01)', () => {
  it.each([
    ['the tree', '/live', 'region', 'Commander'],
    ['the ship', '/live?view=ship', 'list', /^Crew of /],
  ])('in %s: 30 ticks of the shared clock leave the count of `clarityOf` where it was', async (_, entry, role, name) => {
    const rec = mount(sessionAt(61), entry)
    const card = await screen.findByRole(role, { name })
    await waitFor(() => expect(card).toHaveTextContent(MARK))
    await settle()
    const runs = h.clarityRuns.mock.calls.length
    expect(runs).toBeGreaterThan(0)
    for (let tick = 1; tick <= 30; tick += 1) act(() => setLiveServerOffset(tick * 1000))
    expect(h.clarityRuns.mock.calls.length).toBe(runs)
    rec.stop()
  })
})
