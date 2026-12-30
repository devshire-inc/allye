import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { QueryClient } from '@tanstack/react-query'
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { useLocation } from 'react-router-dom'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock } from '@/hooks/use-live-clock'
import { LIVE_COALESCE_WINDOW_MS } from '@/hooks/use-live-realtime'
import { queryKeys } from '@/lib/query-keys'
import api from '@/services/api'
import { makeLiveRun, makeLiveSnapshot, makeLiveStep } from '@/test/fixtures/live'
import { LIVE_REQUEST_UUID, LIVE_RUN_UUID, makeLiveRequestChange, makeLiveRequestEvent, makeLiveRequestSecret, makeOpenCodeOptionsRequest, makeWriteOptionsRequest, makeQuestionRequest } from '@/test/fixtures/live-requests'
import { createTestQueryClient } from '@/test/query-client'
import { renderWithProviders } from '@/test/render'
import type { LiveEvent, LiveRequestDecision, LiveRequestEvent, LiveRequestState, LiveRequestWire, LiveRun } from '@/types/live.types'
import { MATRIX_ROLES, roleAuth, type MatrixRole } from '@v2/access/testing'
import { notifyError, toast, Toaster } from '@v2/ui'

import LiveScreen from '../../LiveScreen'
import { fakeCanvas } from '../../ship/__tests__/helpers/fake-canvas'
import { ARM_DELAY_MS } from '../use-arm-delay'

// Who sees the answer panels (ALY-270 AC-12, AC-13, BR-04, D-02, D-03). The real LiveScreen, provider, hooks and `liveService`
// run here, faked only at the shared `api`, the stream and the drawing, and `api` answers with the documented bodies. A session's
// owner is decided by the list read and by nothing else: Live has no permission gate, so the matrix crosses every role with both
// answers of that read, and an admin who is not the owner gets exactly what a viewer who is not the owner gets.
//
// `runRoleMatrix` is not used: it needs a GateId and a synchronous probe, and Live has no gate (see ../../__tests__/role-matrix.test.ts,
// which walks MATRIX_ROLES and `roleAuth` the same way). The expected result of each cell is written by hand below.

const sse = vi.hoisted(() => ({ handlers: new Map<string, Set<(payload: unknown) => void>>() }))
const h = vi.hoisted(() => ({ auth: { current: {} as Record<string, unknown> } }))
const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }))

vi.mock('@/lib/sse-service', () => ({
  sseService: {
    on: (name: string, cb: (payload: unknown) => void) => {
      const set = sse.handlers.get(name) ?? new Set()
      sse.handlers.set(name, set.add(cb))
    },
    off: (name: string, cb: (payload: unknown) => void) => {
      sse.handlers.get(name)?.delete(cb)
    },
    isConnected: () => true,
    onConnectionChange: () => () => undefined,
  },
}))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => h.auth.current }))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: async () => [{ id: 'd1' }] } }))
vi.mock('@/services/logger.service', () => ({ Logger: logger }))
vi.mock('@/hooks/use-live-realtime', async (original) => ({
  ...(await original<typeof import('@/hooks/use-live-realtime')>()),
  useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }),
}))

const get = vi.mocked(api.get)
const post = vi.mocked(api.post)

type View = 'ship' | 'tree'
const VIEWS: readonly View[] = ['ship', 'tree']

const NOW = Date.parse('2026-10-30T12:00:10.000Z')
const LIST_URL = `/api/live/runs/${LIVE_RUN_UUID}/requests`
const DECISION_URL = `/api/live/requests/${LIVE_REQUEST_UUID}/decision`
const SENT = 'Sent, waiting for the session'
const DELIVERED = 'Delivered'
const HINT = 'answer in the terminal'
const TODAY_SUB = 'session state · shown because it needs you'
const TABLET_WIDTH = 800
/** Past the 10 s safety poll: long enough for any retry of the list to have shown up. */
const LATER_MS = 15_000
/** Every way into an answer, and into a retry of the read. */
const CONTROLS: readonly (string | RegExp)[] = ['Yes', 'No', 'Send', 'answer', 'Audit', /retry|try again/i]

const RUN: LiveRun = makeLiveRun({ id: LIVE_RUN_UUID, shortId: 'a1b2', role: 'bridge', mode: 'mission', specKeys: [], binding: null, state: 'waiting_input', attention: 'needs_you', noteCode: 'permission_prompt' })
const STEPS = [makeLiveStep({ key: 'dsp', id: 'dsp', subId: null, agentKey: null, role: 'dispatcher', taskKey: null, startedAt: '2026-10-30T11:59:00.000Z', endedAt: '2026-10-30T11:59:10.000Z' })]
const ASK = { id: 'ask', at: '2026-10-30T11:59:30.000Z', createdAt: '2026-10-30T11:59:30.000Z', runId: LIVE_RUN_UUID, kind: 'state', state: 'waiting_input' } as LiveEvent

/** A JSON body as the wire has it: a key set to undefined is a key that was not served. */
const onTheWire = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** The list read as a 200, under the `data` envelope of the API. */
const served = (rows: LiveRequestWire[]) => () => ({ data: { data: onTheWire({ requests: rows }) } })

/** A rejection as axios gives it, with `body` as the response. */
function rejection(status: number, body: unknown): AxiosError {
  const config = { url: LIST_URL, method: 'get', headers: new AxiosHeaders() } as InternalAxiosRequestConfig
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, undefined, { status, statusText: '', config, headers: new AxiosHeaders(), data: body })
}

/** The body the API answers for an unknown, foreign or other-tenant run: identical for all three (docs, "Live request errors"). */
const NOT_THE_OWNER = {
  timestamp: '2026-10-30T12:00:10.000Z',
  requestId: 'req-1',
  correlationId: 'corr-1',
  path: LIST_URL,
  error: { statusCode: 404, message: { code: 'not_found', message: 'Not found.' } },
}
const refused =
  (status: number, body: unknown) =>
  (): never => {
    throw rejection(status, body)
  }

let answerList: () => unknown = served([])
let servedRun = RUN
let routed = ''

function RouteProbe() {
  const { pathname, search, hash } = useLocation()
  routed = `${pathname}${search}${hash}`
  return null
}

const emit = (payload: unknown) => act(() => sse.handlers.get('request')?.forEach((cb) => cb(payload)))
const settle = () => act(() => vi.advanceTimersByTimeAsync(5))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const arm = () => pass(ARM_DELAY_MS)

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const slot = () => screen.queryByTestId('answer-slot')
const held = () => {
  const found = slot()
  if (found === null) throw new Error('no answer slot')
  return found
}
/** The open card of the ship: the selected session's. */
const card = () => document.querySelector<HTMLElement>('section[data-run-id][data-open]')
const needsYouGroup = () => screen.getByRole('group', { name: 'Needs you' })
const needsRow = () => {
  const row = document.querySelector<HTMLElement>('li[data-kind="state"][data-state="waiting_input"]')
  if (row === null) throw new Error('no needs-you row')
  return row
}
/** Where the view keeps its panel: the open card of the ship, the needs-you row of the tree. */
const home = (view: View) => (view === 'ship' ? card() : needsRow())
const listCalls = () => get.mock.calls.filter(([url]) => url === LIST_URL).length

async function mount(view: View, role: MatrixRole = 'member') {
  h.auth.current = { user: { id: 'u1' }, ...roleAuth(role) }
  const client = createTestQueryClient()
  renderWithProviders(
    <>
      <LiveScreen />
      <Toaster />
      <RouteProbe />
    </>,
    { queryClient: client, routerProps: { initialEntries: [`/live?session=a1b2&view=${view}`] } },
  )
  for (let i = 0; i < 8; i += 1) await settle()
  return client
}

function expectNoToast() {
  for (const kind of ['error', 'warning', 'info', 'success', 'message'] as const) expect(toast[kind]).not.toHaveBeenCalled()
  expect(document.querySelector('[data-sonner-toast]')).toBeNull()
}

/** What the read model already serves about the run, in that view, and nothing that came from the request list. */
function expectRunLevelOnly(view: View) {
  expect(slot()).toBeNull()
  expect(screen.queryByRole('group', { name: 'Permission request' })).toBeNull()
  expect(screen.queryByRole('group', { name: 'Question request' })).toBeNull()
  for (const name of CONTROLS) expect(screen.queryByRole('button', { name })).toBeNull()
  expect(screen.queryAllByRole('alert')).toEqual([])
  expect(document.body).not.toHaveTextContent('answer here')
  expectNoToast()

  if (view === 'ship') {
    const ask = within(needsYouGroup())
    expect(ask.getByText('needs you · the Commander asks')).toBeInTheDocument()
    expect(ask.getByText('permission prompt')).toBeInTheDocument()
    expect(ask.getByText(HINT)).toBeInTheDocument()
  } else {
    expect(screen.getByRole('region', { name: 'Selected session' }).querySelector('[data-state="needs_you"]')).toHaveTextContent('? needs you')
    expect(within(needsRow()).getByText(TODAY_SUB)).toBeInTheDocument()
    expect(within(needsRow()).queryByRole('button')).toBeNull()
  }
}

beforeAll(async () => {
  // The screen's lazy chunk: loaded here, so under fake timers its import is only a resolved promise.
  await import('../../ship/ShipView')
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  resetLiveClock()
  localStorage.clear()
  sessionStorage.clear()
  sse.handlers.clear()
  routed = ''
  answerList = served([])
  servedRun = RUN
  for (const fn of Object.values(logger)) fn.mockReset()
  fakeCanvas()
  for (const kind of ['error', 'warning', 'info', 'success', 'message'] as const) vi.spyOn(toast, kind)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, x: 0, y: 0, width: 1200, height: 800, toJSON: () => null })
  // jsdom has none, and a real browser reports on observe: a panel on screen arms only through this report.
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private live = true
      constructor(private report: IntersectionObserverCallback) {}
      observe(target: Element) {
        setTimeout(() => {
          if (this.live) this.report([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
        }, 0)
      }
      unobserve() {}
      disconnect() {
        this.live = false
      }
      takeRecords() {
        return []
      }
    },
  )
  post.mockReset()
  get.mockReset()
  get.mockImplementation(async (url: string) => {
    if (url === '/api/live') return { data: { data: makeLiveSnapshot({ runs: [servedRun], specs: [] }) } }
    if (url === LIST_URL) return answerList() as never
    return { data: { data: { events: [ASK], nextBefore: null, steps: STEPS } } }
  })
})

afterEach(() => {
  cleanup()
  toast.dismiss()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  sessionStorage.clear()
})

describe('the toast check can fail', () => {
  it('sees a real error toast through the screen\'s Toaster', async () => {
    await mount('tree')
    act(() => void notifyError(new Error('boom')))
    await settle()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-sonner-toast]')).not.toBeNull()
  })
})

describe.each(VIEWS)('the %s, for every role (AC-12, BR-04)', (view) => {
  it.each(MATRIX_ROLES)('role %s, not the owner: the run-level needs-you state alone, with one read of the list', async (role) => {
    answerList = refused(404, NOT_THE_OWNER)
    const client = await mount(view, role)
    expectRunLevelOnly(view)

    await pass(LATER_MS)
    expectRunLevelOnly(view)
    expect(listCalls()).toBe(1)
    expect(post).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
    expect(client.getQueryData(queryKeys.live.requests(LIVE_RUN_UUID))).toStrictEqual({ available: false, requests: [] })
  })

  it.each(MATRIX_ROLES)('role %s, the owner: the panel, its controls and the audit', async (role) => {
    answerList = served([makeWriteOptionsRequest()])
    await mount(view, role)
    expect(home(view)).toContainElement(slot())
    expect(within(held()).getByRole('group', { name: 'Permission request' })).toBeInTheDocument()
    expect(within(held()).getByRole('button', { name: 'Yes' })).toBeInTheDocument()
    expect(within(held()).getByRole('button', { name: 'No' })).toBeInTheDocument()
    expectNoToast()

    expect(button('Audit')).toBeInTheDocument()
    expect(listCalls()).toBe(1)
  })
})

describe.each(VIEWS)('the OpenCode words, in the %s (ALY-358 AC-01, AC-02)', (view) => {
  const ALWAYS = /^In OpenCode, “always” is saved for this project/
  const NO = /^In OpenCode, “No” also refuses the requests/

  it('stand under the phrase, before the message field and every button of an opencode run', async () => {
    servedRun = { ...RUN, agentKind: 'opencode' }
    answerList = served([makeOpenCodeOptionsRequest()])
    await mount(view)
    expect(home(view)).toContainElement(slot())
    const panel = within(within(held()).getByRole('group', { name: 'Permission request' }))
    const order = [panel.getByText('Edit src/app.ts'), panel.getByText(ALWAYS), panel.getByText(NO), panel.getByRole('textbox'), ...panel.getAllByRole('button')]
    expect(order).toHaveLength(7)
    order.slice(1).forEach((node, i) => expect(order[i].compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy())
  })

  it('are absent for a claude-code run with the same options', async () => {
    answerList = served([makeOpenCodeOptionsRequest()])
    await mount(view)
    expect(within(held()).getByRole('button', { name: /^Yes, always allow/ })).toBeInTheDocument()
    expect(held()).not.toHaveTextContent('In OpenCode')
  })
})

describe('below 1024, the tree row (AC-12, BR-04)', () => {
  const WIDTH = window.innerWidth
  const resize = (width: number) => {
    window.innerWidth = width
    act(() => void window.dispatchEvent(new Event('resize')))
  }

  beforeEach(() => resize(TABLET_WIDTH))
  afterEach(() => resize(WIDTH))

  it('gives someone who is not the owner no answer button on the tree row', async () => {
    answerList = refused(404, NOT_THE_OWNER)
    await mount('tree')
    expect(within(needsRow()).getByText(TODAY_SUB)).toBeInTheDocument()
    expect(within(needsRow()).queryByRole('button')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expectNoToast()
  })

  it('gives the owner the answer button on the same row', async () => {
    answerList = served([makeWriteOptionsRequest()])
    await mount('tree')
    expect(within(needsRow()).getByRole('button', { name: 'answer' })).toBeInTheDocument()
  })

})

describe.each(VIEWS)('an older API, in the %s (AC-13): today\'s behaviour, and no error', (view) => {
  it.each([
    ['a framework 404', { statusCode: 404, message: `Cannot GET ${LIST_URL}`, error: 'Not Found' }],
    ['a proxy page', '<html><body>404</body></html>'],
    ['no body', undefined],
  ])('reads %s as no requests', async (_name, body) => {
    answerList = refused(404, body)
    await mount(view)
    expectRunLevelOnly(view)
    expect(listCalls()).toBe(1)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it.each([
    ['another shape', { data: { items: [] } }],
    ['a page of text', 'ok'],
  ])('reads a 200 with %s as no requests, logged by status only', async (_name, body) => {
    answerList = () => ({ data: body })
    await mount(view)
    expectRunLevelOnly(view)
    expect(listCalls()).toBe(1)
    expect(logger.warn.mock.calls).toEqual([['Live requests list failed', { status: undefined }]])
  })

  it('drops rows it cannot read, with no panel and no toast', async () => {
    answerList = () => ({ data: { data: { requests: [{ id: 'not-a-uuid', state: 'somewhere' }] } } })
    await mount(view)
    expect(slot()).toBeNull()
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull()
    expectNoToast()
  })
})

// The round trip, from the served fields through the panel and `useDecide` to the POST body (D-02, D-03).
//
// Its limit: `hash` on a list item and on the `request` event has the shape of the API source (develop b162a0ee, ALY-268.14), but this
// suite still mocks the network. It proves the app against that shape, and it is not proof against the running API.
const SECRET = makeLiveRequestSecret({ nonce: 'e1'.repeat(16), hash: '7f'.repeat(32) })
const NO_SECRET = { nonce: undefined, hash: undefined }
const OTHER_TEXT = 'also the types'

interface Answering {
  name: string
  row: (over?: Partial<LiveRequestWire>) => LiveRequestWire
  event: Partial<LiveRequestEvent>
  decide: () => void
  decision: LiveRequestDecision
  summary: string
  chosen: string
}

const answerPermission = () => fireEvent.click(within(held()).getByRole('button', { name: 'Yes' }))

function answerQuestion() {
  const panel = within(held())
  fireEvent.click(panel.getByRole('button', { name: /The whole spec/ }))
  const [unit, lint] = panel.getAllByRole('checkbox')
  fireEvent.click(lint)
  fireEvent.click(unit)
  fireEvent.change(panel.getAllByRole('textbox', { name: /Other/ })[1], { target: { value: OTHER_TEXT } })
  fireEvent.click(panel.getByRole('button', { name: 'Send' }))
}

const ANSWERS: readonly Answering[] = [
  {
    name: 'a normal permission, allowed',
    row: makeWriteOptionsRequest,
    event: {},
    decide: answerPermission,
    decision: { option: 'allow_once' },
    summary: 'allow',
    chosen: 'Yes',
  },
  {
    name: 'a question, by index',
    row: makeQuestionRequest,
    event: { kind: 'question', tool: 'AskUserQuestion', phrase: undefined, questions: makeQuestionRequest().questions ?? undefined },
    decide: answerQuestion,
    decision: {
      answers: [
        { q: 0, picks: [1] },
        { q: 1, picks: [0, 1], other: OTHER_TEXT },
      ],
    },
    summary: 'answered 2 questions',
    chosen: 'The whole spec, Unit, Lint, Other',
  },
]

interface Arrival {
  name: string
  /** Serves the request and returns once the panel can show it. */
  arrive: (view: View, answering: Answering) => Promise<QueryClient>
}

const announce = async (answering: Answering, next: LiveRequestWire[]) => {
  answerList = served(next)
  emit(onTheWire(makeLiveRequestEvent({ ...answering.event, ...SECRET })))
  await pass(LIVE_COALESCE_WINDOW_MS)
  await settle()
}

const ARRIVALS: readonly Arrival[] = [
  {
    name: 'read from the list',
    arrive: async (view, answering) => {
      answerList = served([answering.row(SECRET)])
      return mount(view)
    },
  },
  {
    name: 'announced on the stream, then read from the list',
    arrive: async (view, answering) => {
      const client = await mount(view)
      await announce(answering, [answering.row(SECRET)])
      return client
    },
  },
  {
    name: 'carried by the stream alone',
    arrive: async (view, answering) => {
      answerList = served([answering.row(NO_SECRET)])
      const client = await mount(view)
      expect(held()).toHaveAttribute('data-view', 'not_answerable')
      await announce(answering, [answering.row(NO_SECRET)])
      return client
    },
  },
]

/** Everything a value could leak into but the POST body. The request id must be found, so a scan of nothing cannot pass. */
function expectNowhereButTheBody(client: QueryClient) {
  const cache = JSON.stringify(client.getQueryCache().getAll().map(({ queryKey, meta, state }) => ({ queryKey, meta, data: state.data, error: String(state.error) })))
  expect(cache).toContain(LIVE_REQUEST_UUID)
  const stored = (storage: Storage) => Array.from({ length: storage.length }, (_, i) => storage.key(i)).map((key) => `${key}=${key === null ? '' : storage.getItem(key)}`)
  const surfaces = {
    cache,
    mutations: JSON.stringify(client.getMutationCache().getAll().map(({ state }) => state)),
    route: routed,
    href: window.location.href,
    gets: JSON.stringify(get.mock.calls),
    postUrls: JSON.stringify(post.mock.calls.map(([url]) => url)),
    storage: JSON.stringify([...stored(localStorage), ...stored(sessionStorage)]),
    logs: JSON.stringify(Object.values(logger).flatMap((fn) => fn.mock.calls)),
    page: document.documentElement.outerHTML,
  }
  for (const [surface, text] of Object.entries(surfaces)) {
    expect({ surface, nonce: text.includes(SECRET.nonce), hash: text.includes(SECRET.hash) }).toEqual({ surface, nonce: false, hash: false })
  }
}

/** The row as the API serves it once it left pending: no texts, no secrets, an audit and a summary. */
function leftPending(answering: Answering, state: LiveRequestState): LiveRequestWire {
  const row = answering.row(NO_SECRET)
  return { ...row, state, answerable: false, phrase: null, questions: null, decision: { summary: answering.summary }, audit: [...row.audit, { event: state === 'answered' ? 'answered' : 'delivered', at: '2026-10-30T12:00:12.000Z', actor: state === 'answered' ? 'user' : 'plugin', device: null, latencyMs: 12 }] }
}

async function moveTo(answering: Answering, state: LiveRequestState) {
  answerList = served([leftPending(answering, state)])
  emit(onTheWire(makeLiveRequestChange(state)))
  await pass(LIVE_COALESCE_WINDOW_MS)
  await settle()
}

describe.each(VIEWS)('a decision round trip in the %s (D-02, D-03)', (view) => {
  describe.each(ANSWERS)('$name', (answering) => {
    it.each(ARRIVALS)('sends exactly the served values when they were $name', async ({ arrive }) => {
      post.mockResolvedValue({ data: { data: { id: LIVE_REQUEST_UUID, state: 'answered' } } })
      const client = await arrive(view, answering)
      expect(home(view)).toContainElement(slot())
      expect(held()).toHaveAttribute('data-view', 'answerable')
      expectNowhereButTheBody(client)

      await arm()
      answering.decide()
      await settle()

      expect(post).toHaveBeenCalledTimes(1)
      const [url, body] = post.mock.calls[0]
      expect(url).toBe(DECISION_URL)
      expect(body).toStrictEqual({ hash: SECRET.hash, nonce: SECRET.nonce, decision: answering.decision })
      expect(held()).toHaveTextContent(SENT)
      expectNowhereButTheBody(client)

      await moveTo(answering, 'answered')
      expect(held()).toHaveTextContent(SENT)
      expect(held()).not.toHaveTextContent(DELIVERED)

      await moveTo(answering, 'delivered')
      expect(held()).toHaveAttribute('data-view', 'delivered')
      expect(held()).toHaveTextContent(DELIVERED)
      expect(held()).toHaveTextContent(answering.chosen)
      expect(held()).not.toHaveTextContent(SENT)
      expectNowhereButTheBody(client)
      expect(post).toHaveBeenCalledTimes(1)
      expectNoToast()
    })
  })

  it('keeps the decisions off until the panel has stood for the arm delay', async () => {
    answerList = served([makeWriteOptionsRequest(SECRET)])
    await mount(view)
    expect(within(held()).getByRole('button', { name: 'Yes' })).toBeDisabled()
    await arm()
    expect(within(held()).getByRole('button', { name: 'Yes' })).toBeEnabled()
  })
})

describe.each(VIEWS)('a served request missing a value, in the %s (D-02)', (view) => {
  const MISSING = [
    { name: 'a nonce and no hash', secret: { nonce: SECRET.nonce, hash: undefined } },
    { name: 'a hash and no nonce', secret: { nonce: undefined, hash: SECRET.hash } },
    { name: 'neither', secret: NO_SECRET },
  ]

  const expectTerminalOnly = async () => {
    await arm()
    expect(held()).toHaveAttribute('data-view', 'not_answerable')
    expect(within(held()).getByText(HINT)).toBeInTheDocument()
    expect(within(held()).queryAllByRole('button')).toEqual([])
    expect(within(held()).queryAllByRole('checkbox')).toEqual([])
    expect(within(held()).queryAllByRole('textbox')).toEqual([])
    expect(post).not.toHaveBeenCalled()
  }

  describe.each(MISSING)('$name', ({ secret }) => {
    it.each(ANSWERS)('on the list, $name renders the terminal and sends nothing', async ({ row }) => {
      answerList = served([row(secret)])
      await mount(view)
      await expectTerminalOnly()
    })

    it('on the stream, renders the terminal and sends nothing', async () => {
      await mount(view)
      answerList = served([makeWriteOptionsRequest(secret)])
      emit(onTheWire(makeLiveRequestEvent(secret)))
      await pass(LIVE_COALESCE_WINDOW_MS)
      await settle()
      await expectTerminalOnly()
    })
  })
})
