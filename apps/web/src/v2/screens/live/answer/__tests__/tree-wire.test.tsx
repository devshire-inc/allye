import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock } from '@/hooks/use-live-clock'
import { LIVE_COALESCE_WINDOW_MS } from '@/hooks/use-live-realtime'
import { appendLiveRunEvent } from '@/hooks/use-live-run-events'
import { queryKeys } from '@/lib/query-keys'
import api from '@/services/api'
import { makeLiveRun, makeLiveSnapshot, makeLiveStep } from '@/test/fixtures/live'
import { LIVE_REQUEST_UUID, LIVE_REQUEST_UUID_2, LIVE_RUN_UUID, makeLiveRequestChange, makeLiveRequestEvent, makeWriteOptionsRequest, makeQuestionRequest } from '@/test/fixtures/live-requests'
import { createTestQueryClient } from '@/test/query-client'
import { renderWithProviders } from '@/test/render'
import type { LiveEvent, LiveRequestEvent, LiveRequestWire, LiveRun, LiveStep } from '@/types/live.types'

import LiveScreen from '../../LiveScreen'
import { ARM_DELAY_MS } from '../use-arm-delay'

// The tree's needs-you row with the answer slot (ALY-270 AC-10, AC-05, AC-13, AC-15, AC-16): the real screen, tree, hooks
// and model, faked only at the network and the stream. No IntersectionObserver in jsdom, so a panel arms on its timer.

const sse = vi.hoisted(() => ({ handlers: new Map<string, Set<(payload: unknown) => void>>() }))
const rowRenders = vi.hoisted(() => ({ count: 0 }))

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
// The provider reads the account for the re-authentication prompt; fake values, a password account.
vi.mock('@/contexts/auth.context', () => {
  const account = { hasPassword: true, authProviders: [], user: { email: 'owner@example.test' } }
  return { useAuth: () => account }
})
vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
vi.mock('@/services/hook-credentials.service', () => ({ hookCredentialsService: { list: async () => [{ id: 'd1' }] } }))
vi.mock('@/hooks/use-live-realtime', async (original) => ({
  ...(await original<typeof import('@/hooks/use-live-realtime')>()),
  useLiveRealtime: () => ({ connection: 'connected', lastFetchedAt: null }),
}))
// A pass-through that counts: the budget is counted, never timed (as tree-perf.test.tsx).
vi.mock('../../components/CallRow', async (original) => {
  const real = await original<typeof import('../../components/CallRow')>()
  const { createElement } = await import('react')
  return { CallRow: (props: Parameters<typeof real.CallRow>[0]) => (rowRenders.count++, createElement(real.CallRow, props)) }
})

const get = vi.mocked(api.get)
const post = vi.mocked(api.post)

const NOW = Date.parse('2026-10-30T12:00:10.000Z')
const SENT = 'Sent, waiting for the session'
const TODAY_SUB = 'session state · shown because it needs you'
const ANSWERED_SUB = 'answered · resumed'
const PLANNING = 'planning'
const TABLET_WIDTH = 800

const WAITING: Partial<LiveRun> = { state: 'waiting_input', attention: 'needs_you', noteCode: 'permission_prompt' }
const base = makeLiveRun({ id: LIVE_RUN_UUID, shortId: 'a1b2', role: 'bridge', mode: 'mission', specKeys: [], binding: null, ...WAITING })

const step = (key: string, role: string, over: Partial<LiveStep> = {}): LiveStep =>
  makeLiveStep({ key, id: key, subId: null, agentKey: null, role, taskKey: null, startedAt: '2026-10-30T11:59:00.000Z', endedAt: '2026-10-30T11:59:10.000Z', ...over })
const ask = (id: string, at: string): LiveEvent => ({ id, at, createdAt: at, runId: LIVE_RUN_UUID, kind: 'state', state: 'waiting_input' }) as LiveEvent
const ASK = ask('ask', '2026-10-30T11:59:30.000Z')
const NEWER_ASK = ask('newer', '2026-10-30T11:59:40.000Z')

/** The Planning node stands open by default: its call returned and the Strategist has not. */
const OPEN_STEPS = [step('dsp', 'dispatcher')]
/** The Strategist returned, so Planning is done and folded by default, with the needs-you row inside it. */
const FOLDED_STEPS = [step('stg', 'strategist')]

let requests: LiveRequestWire[] | 'gone' = []
let run = base
let steps: LiveStep[] = OPEN_STEPS
let events: LiveEvent[] = [ASK]

const emit = (payload: unknown) => sse.handlers.get('request')?.forEach((cb) => cb(payload))
const settle = () => act(() => vi.advanceTimersByTimeAsync(5))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const arm = () => pass(ARM_DELAY_MS)
const button = (name: string) => screen.getByRole('button', { name })

const stateRow = () => document.querySelector<HTMLElement>('li[data-kind="state"][data-state="waiting_input"]')
const needsRow = () => {
  const row = stateRow()
  if (row === null) throw new Error('no needs-you row')
  return row
}
const nodeHead = (id: string) => {
  const head = [...document.querySelectorAll<HTMLElement>('li[data-node-id]')].find((li) => li.dataset.nodeId === id)?.querySelector<HTMLElement>('button[data-node-head]')
  if (head == null) throw new Error(`no node ${id}`)
  return head
}

async function mount(view = '') {
  const client = createTestQueryClient()
  renderWithProviders(<LiveScreen />, { queryClient: client, routerProps: { initialEntries: [`/live?session=a1b2${view}`] } })
  for (let i = 0; i < 8; i += 1) await settle()
  return client
}

/** The server moves on: the list and the stream for the request, the snapshot for the run. */
async function moveRequest(row: LiveRequestWire, event: LiveRequestEvent) {
  requests = [row]
  emit(event)
  await pass(LIVE_COALESCE_WINDOW_MS)
  await settle()
}

/** A newer needs-you mark reaches the run's tail, as `live.event` does. */
async function landMark(client: QueryClient, mark: LiveEvent) {
  act(() => appendLiveRunEvent(client, mark))
  await settle()
}

const slotRows = () => [...document.querySelectorAll<HTMLElement>('li[data-kind="state"][data-state="waiting_input"]')].map((row) => within(row).queryByTestId('answer-slot') !== null)
const DRAFT = 'my long answer'
const typeOther = (scope: HTMLElement) => {
  const [field] = within(scope).getAllByRole<HTMLInputElement>('textbox', { name: /Other/ })
  field.focus()
  fireEvent.change(field, { target: { value: DRAFT } })
  return field
}

async function moveRun(client: QueryClient, over: Partial<LiveRun>) {
  run = { ...run, ...over }
  act(() => client.setQueryData(queryKeys.live.snapshot(), makeLiveSnapshot({ runs: [run], specs: [] })))
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  resetLiveClock()
  sse.handlers.clear()
  rowRenders.count = 0
  requests = [makeWriteOptionsRequest()]
  run = base
  steps = OPEN_STEPS
  events = [ASK]
  post.mockReset()
  get.mockReset()
  get.mockImplementation(async (url: string) => {
    if (url === '/api/live') return { data: { data: makeLiveSnapshot({ runs: [run], specs: [] }) } }
    if (url.endsWith('/requests')) {
      if (requests === 'gone') throw Object.assign(new Error('not found'), { response: { status: 404 } })
      return { data: { data: { requests } } }
    }
    return { data: { data: { events, nextBefore: null, steps } } }
  })
})

afterEach(() => {
  cleanup()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('desktop: the panel sits inline in the needs-you row (AC-10)', () => {
  it('shows the slot in the row of its node, with no modal and no focus taken', async () => {
    await mount()
    const row = needsRow()
    expect(row.closest('li[data-node-id]')).toHaveAttribute('data-node-id', PLANNING)
    expect(within(row).getByTestId('answer-slot')).toHaveAttribute('data-view', 'answerable')
    expect(within(row).getByRole('button', { name: 'Yes' })).toBeInTheDocument()
    expect(within(row).getByText(TODAY_SUB)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it('puts the slot on the newest needs-you row only', async () => {
    events = [ask('old', '2026-10-30T11:59:20.000Z'), ASK]
    await mount()
    const rows = [...document.querySelectorAll<HTMLElement>('li[data-kind="state"][data-state="waiting_input"]')]
    expect(rows.map((row) => within(row).queryByTestId('answer-slot') !== null)).toEqual([false, true])
  })

  it('takes the decision and walks the row through the same states after it (AC-05)', async () => {
    post.mockResolvedValue({ data: { id: LIVE_REQUEST_UUID, state: 'answered' } })
    const client = await mount()
    await arm()
    fireEvent.click(within(needsRow()).getByRole('button', { name: 'Yes' }))
    await settle()
    expect(post).toHaveBeenCalledTimes(1)
    expect(needsRow()).toHaveTextContent(SENT)

    await moveRequest(makeWriteOptionsRequest({ state: 'answered', answerable: false, nonce: undefined, hash: undefined }), makeLiveRequestChange('answered'))
    await moveRun(client, { state: 'working', attention: null, noteCode: null })
    expect(within(needsRow()).getByText(ANSWERED_SUB)).toBeInTheDocument()
    expect(needsRow()).toHaveTextContent(SENT)

    const audit = [{ event: 'delivered', at: '2026-10-30T12:00:12.000Z', actor: 'plugin', device: null, latencyMs: null }] as LiveRequestWire['audit']
    await moveRequest(makeWriteOptionsRequest({ state: 'delivered', answerable: false, nonce: undefined, hash: undefined, audit }), makeLiveRequestChange('delivered'))
    expect(within(needsRow()).getByTestId('answer-slot')).toHaveAttribute('data-view', 'delivered')
    expect(needsRow()).toHaveTextContent('Delivered')
    expect(needsRow()).toHaveTextContent('Yes ·')
    expect(needsRow()).not.toHaveTextContent('Allow once')
  })

  it('shows "answered in the terminal" when the terminal won (AC-05)', async () => {
    await mount()
    await moveRequest(makeWriteOptionsRequest({ state: 'terminal', answerable: false, nonce: undefined, hash: undefined }), makeLiveRequestChange('terminal'))
    expect(needsRow()).toHaveTextContent('answered in the terminal')
    expect(within(needsRow()).queryByRole('button', { name: 'Yes' })).toBeNull()
  })

  it('offers no control on a request that is not answerable, and points to the terminal (BR-01)', async () => {
    requests = [makeWriteOptionsRequest({ answerable: false, phrase: null, nonce: undefined, hash: undefined })]
    await mount()
    expect(needsRow()).toHaveTextContent('answer in the terminal')
    expect(within(needsRow()).queryByRole('button')).toBeNull()
  })
})

describe('a slot in a folded node', () => {
  it('opens the node that holds it, keeps following and takes no focus', async () => {
    steps = FOLDED_STEPS
    await mount()
    expect(nodeHead(PLANNING)).toHaveAttribute('aria-expanded', 'true')
    expect(within(needsRow()).getByTestId('answer-slot')).toBeInTheDocument()
    expect(screen.getByText('● following live')).toBeInTheDocument()
    expect(document.activeElement).toBe(document.body)
  })

  it('leaves the node folded when no request shows', async () => {
    steps = FOLDED_STEPS
    requests = []
    await mount()
    expect(nodeHead(PLANNING)).toHaveAttribute('aria-expanded', 'false')
  })

  it('folds on the first click: a manual fold wins, and stays through a change of the request', async () => {
    steps = FOLDED_STEPS
    await mount()
    fireEvent.click(nodeHead(PLANNING))
    await settle()
    expect(nodeHead(PLANNING)).toHaveAttribute('aria-expanded', 'false')
    expect(stateRow()).toBeNull()
    expect(screen.queryByText('● following live')).toBeNull()

    await moveRequest(makeWriteOptionsRequest({ answerable: false, nonce: undefined, hash: undefined }), makeLiveRequestEvent({ answerable: false }))
    expect(nodeHead(PLANNING)).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(nodeHead(PLANNING))
    await settle()
    expect(nodeHead(PLANNING)).toHaveAttribute('aria-expanded', 'true')
  })

  it('stays folded for a request arriving after a manual fold, keeping the card and the announcement', async () => {
    requests = []
    await mount()
    fireEvent.click(nodeHead(PLANNING))
    await settle()
    expect(nodeHead(PLANNING)).toHaveAttribute('aria-expanded', 'false')

    await moveRequest(makeWriteOptionsRequest(), makeLiveRequestEvent())
    expect(nodeHead(PLANNING)).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByTestId('answer-slot')).toBeNull()
    expect(screen.getByRole('region', { name: 'Selected session' }).querySelector('[data-state="needs_you"]')).toHaveTextContent('? needs you')
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Session a1b2 needs you')
  })
})

describe('the slot is pinned to its row for one request (AC-19)', () => {
  it('keeps the row and the draft when a newer mark lands with the same request', async () => {
    requests = [makeQuestionRequest()]
    const client = await mount()
    const field = typeOther(needsRow())
    await landMark(client, NEWER_ASK)
    expect(slotRows()).toEqual([true, false])
    expect(field).toBeInTheDocument()
    expect(field).toHaveValue(DRAFT)
    expect(document.activeElement).toBe(field)
  })

  it('moves to the newest row with a new request id', async () => {
    requests = [makeQuestionRequest()]
    const client = await mount()
    await landMark(client, NEWER_ASK)
    expect(slotRows()).toEqual([true, false])
    requests = [makeWriteOptionsRequest({ state: 'terminal', answerable: false, nonce: undefined, hash: undefined }), makeWriteOptionsRequest({ id: LIVE_REQUEST_UUID_2, createdAt: '2026-10-30T12:00:05.000Z' })]
    emit(makeLiveRequestChange('terminal'))
    emit(makeLiveRequestEvent({ id: LIVE_REQUEST_UUID_2 }))
    await pass(LIVE_COALESCE_WINDOW_MS)
    await settle()
    expect(slotRows()).toEqual([false, true])
  })
})

describe('without requests the row is today\'s (AC-13)', () => {
  it('on a 404, with no slot, no audit and no button in the row', async () => {
    requests = 'gone'
    await mount()
    expect(screen.queryByTestId('answer-slot')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Audit' })).toBeNull()
    expect(within(needsRow()).getByText(TODAY_SUB)).toBeInTheDocument()
    expect(within(needsRow()).queryByRole('button')).toBeNull()
    expect(needsRow().querySelectorAll('[data-rail]')).toHaveLength(1)
  })

  it('on an empty list, with the same row', async () => {
    requests = []
    await mount()
    expect(screen.queryByTestId('answer-slot')).toBeNull()
    expect(needsRow().querySelectorAll('[data-rail]')).toHaveLength(1)
  })
})

describe('render budget (counts, never time)', () => {
  it('renders no tree row for the countdown or for a change of the request', async () => {
    await mount()
    expect(rowRenders.count).toBeGreaterThan(0)
    rowRenders.count = 0
    await pass(5000)
    expect(rowRenders.count).toBe(0)
    await moveRequest(makeWriteOptionsRequest({ state: 'answered', answerable: false, nonce: undefined, hash: undefined }), makeLiveRequestChange('answered'))
    expect(needsRow()).toHaveTextContent(SENT)
    expect(rowRenders.count).toBe(0)
  })
})

describe('below 1024 the panel opens in the sheet, on a user action (AC-10, AC-16)', () => {
  const WIDTH = window.innerWidth
  const resize = (width: number) => {
    window.innerWidth = width
    window.dispatchEvent(new Event('resize'))
  }

  beforeEach(() => resize(TABLET_WIDTH))
  afterEach(() => resize(WIDTH))

  const mountTree = () => mount('&view=tree')
  const openSheet = async () => {
    fireEvent.click(within(needsRow()).getByRole('button', { name: 'answer' }))
    await settle()
    return screen.getByRole('dialog')
  }

  it('shows the answer button and mounts no panel until the owner opens it', async () => {
    await mountTree()
    const answer = within(needsRow()).getByRole('button', { name: 'answer' })
    expect(answer.className).toContain('coarse:h-ay-52')
    expect(screen.queryByTestId('answer-slot')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it('opens the sheet on the panel, with the focus on the slot and never on a decision button', async () => {
    await mountTree()
    const sheet = await openSheet()
    const slot = within(sheet).getByTestId('answer-slot')
    expect(document.activeElement).toBe(slot)
    await arm()
    expect(within(sheet).getByRole('button', { name: 'Yes' })).toBeEnabled()
    expect(document.activeElement).toBe(slot)
    expect(sheet.className).not.toMatch(/\bbg-ay-r\b/)
    expect(within(needsRow()).queryByTestId('answer-slot')).toBeNull()
  })

  it('gives every button of the sheet a touch target of at least 44 px on a coarse pointer', async () => {
    requests = [makeQuestionRequest()]
    await mountTree()
    const controls = within(await openSheet()).getAllByRole('button')
    expect(controls.length).toBeGreaterThan(3)
    for (const control of controls) expect(control.className).toMatch(/coarse:(min-)?h-ay-(52|tree-row-touch)/)
  })

  /** vaul's exit waits for `animationend`, which jsdom never fires. The panel must be gone before it. */
  const closeSheet = async (sheet: HTMLElement) => {
    fireEvent.click(within(sheet).getByRole('button', { name: 'Close answer' }))
    await settle()
    expect(within(sheet).queryByTestId('answer-slot')).toBeNull()
    const ended = Object.assign(new Event('animationend'), { animationName: getComputedStyle(sheet).animationName })
    act(() => void sheet.dispatchEvent(ended))
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
  }

  it('unmounts the panel as the sheet closes and gives the focus back to the button', async () => {
    await mountTree()
    await closeSheet(await openSheet())
    expect(screen.queryByTestId('answer-slot')).toBeNull()
    expect(document.activeElement).toBe(within(needsRow()).getByRole('button', { name: 'answer' }))
  })

  it('keeps the state in the row after the answer, once the sheet closes, with the focus still in the row', async () => {
    post.mockResolvedValue({ data: { id: LIVE_REQUEST_UUID, state: 'answered' } })
    await mountTree()
    const sheet = await openSheet()
    await arm()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Yes' }))
    await settle()
    expect(sheet).toHaveTextContent(SENT)
    await moveRequest(makeWriteOptionsRequest({ state: 'answered', answerable: false, nonce: undefined, hash: undefined }), makeLiveRequestChange('answered'))
    await closeSheet(sheet)
    expect(needsRow()).toHaveTextContent(SENT)
    expect(within(needsRow()).queryByRole('button', { name: 'answer' })).toBeNull()
    expect(needsRow()).toContainElement(document.activeElement as HTMLElement)
  })

  it('keeps the sheet open, the draft and the focus when a newer mark lands with the same request (AC-19)', async () => {
    requests = [makeQuestionRequest()]
    const client = await mountTree()
    const sheet = await openSheet()
    const field = typeOther(sheet)
    await landMark(client, NEWER_ASK)
    expect(screen.getByRole('dialog')).toBe(sheet)
    expect(field).toHaveValue(DRAFT)
    expect(document.activeElement).toBe(field)
  })

  it('shows "answer in the terminal" in the row, with no button, when the request is not answerable', async () => {
    requests = [makeWriteOptionsRequest({ answerable: false, phrase: null, nonce: undefined, hash: undefined })]
    await mountTree()
    expect(needsRow()).toHaveTextContent('answer in the terminal')
    expect(within(needsRow()).queryByRole('button')).toBeNull()
  })
})
