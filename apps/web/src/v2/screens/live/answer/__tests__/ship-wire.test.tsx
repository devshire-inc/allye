import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock } from '@/hooks/use-live-clock'
import { LIVE_COALESCE_WINDOW_MS } from '@/hooks/use-live-realtime'
import type { UseLiveRunEventsResult } from '@/hooks/use-live-run-events'
import { queryKeys } from '@/lib/query-keys'
import api from '@/services/api'
import { makeLiveRun, makeLiveSnapshot, makeLiveStep } from '@/test/fixtures/live'
import { LIVE_REQUEST_UUID, LIVE_REQUEST_UUID_2, LIVE_RUN_UUID, makeDenyOnlyOptionsRequest, makeLiveRequestChange, makeLiveRequestEvent, makeQuestionRequest, makeWriteOptionsRequest } from '@/test/fixtures/live-requests'
import { createTestQueryClient } from '@/test/query-client'
import { renderWithProviders } from '@/test/render'
import { LIVE_SSE_EVENTS, type LiveEventsPage, type LiveRequestEvent, type LiveRequestWire, type LiveRun, type LiveStep } from '@/types/live.types'
import { SIZES, SPACING_SCALE } from '@v2/tokens/scales'

import LiveScreen from '../../LiveScreen'
import { REQUEST_FINAL_HOLD_MS } from '../../model/requests'
import { fakeCanvas } from '../../ship/__tests__/helpers/fake-canvas'
import { createShipStore } from '../../ship/model/ship-store'
import type { ShipStore } from '../../ship/model/ship-store'
import { ShipView } from '../../ship/ShipView'
import type { ShipViewProps } from '../../ship/ShipView'
import { AnswerProvider } from '../answer-context'
import { ARM_DELAY_MS } from '../use-arm-delay'

// The answer panel in the open card of the Ship view (ALY-270 AC-05, AC-09, AC-15, AC-16, AC-18, BR-04, D-08; ALY-325 AC-07). The real provider, slot, panels, hooks,
// service and ship store run here, faked only at the network, the stream, the events hook and the drawing, so what a test reads is
// what the screen gives the owner. Timers and the date are fake: nothing waits on a real clock.

const sse = vi.hoisted(() => ({ handlers: new Map<string, Set<(payload: unknown) => void>>() }))
const hooks = vi.hoisted(() => ({
  runEvents: vi.fn(),
  realtime: { connection: 'connected', lastFetchedAt: null as number | null },
}))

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
vi.mock('@/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('@/hooks/use-live-run-events', async (importActual) => ({
  ...(await importActual<typeof import('@/hooks/use-live-run-events')>()),
  useLiveRunEvents: hooks.runEvents,
}))
vi.mock('@/hooks/use-live-realtime', async (importActual) => ({
  ...(await importActual<typeof import('@/hooks/use-live-realtime')>()),
  useLiveRealtime: () => hooks.realtime,
}))
vi.mock('../../ship/model/ship-store', async (importActual) => {
  const actual = await importActual<typeof import('../../ship/model/ship-store')>()
  return { ...actual, createShipStore: vi.fn(actual.createShipStore) }
})
const get = vi.mocked(api.get)
const post = vi.mocked(api.post)

// The fixture opens at 12:00:00 and expires at 12:01:40: 90 s are left at this instant.
const NOW = Date.parse('2026-10-30T12:00:10.000Z')
const OTHER_RUN = '4a3d0b2f-6c8e-4d9f-a012-3b4c5d6e7f80'
const at = (s: number) => new Date(NOW + s * 1000).toISOString()

const STEP: LiveStep = makeLiveStep({ key: 's1', id: 's1', agentKey: 'a1', role: 'pilot', startedAt: at(-5), endedAt: null, state: 'running', outcome: null, outcomeCode: null, next: null, checks: null })
const PAGE: LiveEventsPage = { events: [], nextBefore: null, steps: [STEP] }
const EVENTS: UseLiveRunEventsResult = {
  pages: [PAGE],
  tail: [],
  status: 'success',
  error: null,
  hasOlder: false,
  isFetchingOlder: false,
  olderError: null,
  fetchOlder: vi.fn(),
  retry: vi.fn(),
  retryOlder: vi.fn(),
}

const RUN = makeLiveRun({ id: LIVE_RUN_UUID, shortId: 'a1b2', label: 'The ship', labelSource: 'explicit', binding: null, startedAt: at(-5), lastEventAt: at(-1) })
const ASKED: LiveRun = { ...RUN, state: 'waiting_input', attention: 'needs_you', noteCode: 'permission_prompt' }
const ENDED: LiveRun = { ...RUN, state: 'ended', endedAt: at(-1) }

const SENT = 'Sent, waiting for the session'
const TERMINAL = 'answered in the terminal'
const HINT = 'answer in the terminal'

const SERVED_LIST = 'requests'
let list: LiveRequestWire[] | 404 = []

/** The API's copy of the row once it reached a final state, at that server time. */
const finalAt = (state: 'delivered' | 'terminal' | 'expired', s: number): LiveRequestWire => {
  const row = makeWriteOptionsRequest()
  return { ...row, state, answerable: false, phrase: null, nonce: undefined, hash: undefined, audit: [...row.audit, { event: state, at: at(s), actor: 'system', device: null, latencyMs: null }] }
}
const terminalAt = (s: number) => finalAt('terminal', s)

const emit = (payload: unknown) => sse.handlers.get('request')?.forEach((cb) => cb(payload))
// A setTimeout(0) set while a fake timer fires runs 1 ms later, and that is how react-query notifies: 5 ms covers it.
const settle = () => act(() => vi.advanceTimersByTimeAsync(5))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

async function moveTo(row: LiveRequestWire, event: LiveRequestEvent) {
  list = [row]
  emit(event)
  await pass(LIVE_COALESCE_WINDOW_MS)
  await settle()
}

function viewProps(run: LiveRun, over: Partial<ShipViewProps>): ShipViewProps {
  return {
    runs: [run],
    specs: [],
    focused: run,
    onSelect: vi.fn(),
    compact: false,
    mobile: false,
    reducedMotion: false,
    connection: 'connected',
    sectionRef: null,
    onOpenInTree: vi.fn(),
    onUnavailable: vi.fn(),
    ...over,
  }
}

function tree(client: QueryClient, run: LiveRun, over: Partial<ShipViewProps>): ReactNode {
  return (
    <QueryClientProvider client={client}>
      <AnswerProvider runId={run.id} needsYou={run.state !== 'ended' && run.attention === 'needs_you'}>
        <ShipView {...viewProps(run, over)} />
      </AnswerProvider>
    </QueryClientProvider>
  )
}

async function mount(run: LiveRun, over: Partial<ShipViewProps> = {}) {
  const client = createTestQueryClient()
  const view = render(tree(client, run, over))
  await settle()
  await settle()
  return { ...view, update: (next: LiveRun) => view.rerender(tree(client, next, over)) }
}

const phone = (run: LiveRun) => mount(run, { mobile: true, compact: true })

const storeOf = () => vi.mocked(createShipStore).mock.results.at(-1)!.value as ShipStore
const button = (name: string | RegExp) => screen.getByRole('button', { name })
/** The open card: the selected session's. */
const card = () => screen.getByRole('region', { name: 'The ship' })
const header = () => within(card()).getByRole('button', { name: 'The ship' })
const slot = () => screen.queryByTestId('answer-slot')
const needsYouGroup = () => screen.queryByRole('group', { name: 'Needs you' })

async function allow() {
  await pass(ARM_DELAY_MS)
  fireEvent.click(button('Yes'))
  await settle()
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
  sse.handlers.clear()
  list = []
  hooks.realtime = { connection: 'connected', lastFetchedAt: null }
  hooks.runEvents.mockReset()
  hooks.runEvents.mockImplementation((runId: string | null) => (runId === null ? undefined : EVENTS))
  vi.mocked(createShipStore).mockClear()
  get.mockReset()
  post.mockReset()
  get.mockImplementation(async (url: string) => {
    if (!url.endsWith(SERVED_LIST)) throw new Error(`unexpected ${url}`)
    if (list === 404) throw Object.assign(new Error('nope'), { response: { status: 404 } })
    return { data: { data: { requests: list } } }
  })
  post.mockResolvedValue({ data: { id: LIVE_REQUEST_UUID, state: 'answered' } })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, x: 0, y: 0, width: 1200, height: 800, toJSON: () => null })
  fakeCanvas()
})

afterEach(() => {
  cleanup()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('the open card (AC-09, AC-16, D-08)', () => {
  it('holds the form, with no dialog over the page', async () => {
    list = [makeWriteOptionsRequest()]
    await mount(ASKED)
    expect(card()).toContainElement(slot())
    expect(within(card()).getByRole('group', { name: 'Permission request' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the note, and the picture still says who needs you', async () => {
    list = [makeWriteOptionsRequest()]
    await mount(ASKED)
    const ask = within(needsYouGroup()!)
    expect(ask.getByText('needs you · the Commander asks')).toBeInTheDocument()
    expect(ask.getByText('permission prompt')).toBeInTheDocument()
    expect(ask.getByTestId('answer-slot')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: /Needs you: The ship\./ })).toBeInTheDocument()
  })

  it('renders a question request the same way', async () => {
    list = [makeQuestionRequest()]
    await mount({ ...ASKED, noteCode: 'asked_question' })
    expect(within(card()).getByRole('group', { name: 'Question request' })).toBeInTheDocument()
    expect(within(needsYouGroup()!).getByText('asked a question')).toBeInTheDocument()
  })

  it('offers only the terminal for a request the server does not offer', async () => {
    list = [makeWriteOptionsRequest({ answerable: false, nonce: undefined, hash: undefined })]
    await mount(ASKED)
    const ask = within(needsYouGroup()!)
    expect(ask.getByText(HINT)).toBeInTheDocument()
    expect(ask.getByText('permission prompt')).toBeInTheDocument()
    expect(ask.queryByRole('button', { name: 'Yes' })).toBeNull()
    expect(ask.queryByRole('button', { name: 'No' })).toBeNull()
  })

  it('says the terminal once on a high-risk request, with Deny alone', async () => {
    list = [makeDenyOnlyOptionsRequest()]
    await mount(ASKED)
    expect(within(card()).getAllByText(HINT)).toHaveLength(1)
    expect(button('No')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull()
  })

  it('says the note and the terminal with no request', async () => {
    await mount(ASKED)
    expect(slot()).toBeNull()
    expect(within(needsYouGroup()!).getByText(HINT)).toBeInTheDocument()
    expect(within(needsYouGroup()!).getByText('permission prompt')).toBeInTheDocument()
  })

  it('is the only card with an answer: another session that needs you says so and offers nothing (ALY-325 AC-07)', async () => {
    list = [makeWriteOptionsRequest()]
    const other = { ...ASKED, id: OTHER_RUN, shortId: 'c3d4', label: 'Another one' }
    await mount(ASKED, { runs: [ASKED, other] })
    const closed = screen.getByRole('region', { name: 'Another one' })
    expect(closed).toHaveTextContent('needs you')
    expect(within(closed).getAllByRole('button')).toHaveLength(1)
    expect(screen.getAllByTestId('answer-slot')).toHaveLength(1)
    expect(card()).toContainElement(slot())
  })
})

describe('someone who is not the owner (BR-04)', () => {
  it('sees the run-level state only when the list answers 404', async () => {
    list = 404
    await mount(ASKED)
    expect(within(needsYouGroup()!).getByText(HINT)).toBeInTheDocument()
    expect(slot()).toBeNull()
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Audit' })).toBeNull()
  })
})

describe('the keyboard goes only where the owner sends it (AC-15, AC-18)', () => {
  it('stays where it is when a question arrives in the open card', async () => {
    list = [makeWriteOptionsRequest()]
    const { update } = await mount(RUN)
    update(ASKED)
    await settle()
    expect(slot()).not.toBeNull()
    expect(document.body).toHaveFocus()
  })

  it('lands on the panel, never on a decision, when the owner presses the card', async () => {
    list = [makeWriteOptionsRequest()]
    await mount(ASKED)
    expect(document.body).toHaveFocus()
    fireEvent.click(header())
    await settle()
    expect(slot()).toHaveFocus()
    expect(button('Yes')).toBeDisabled()
    await pass(ARM_DELAY_MS)
    expect(button('Yes')).toBeEnabled()
    expect(slot()).toHaveFocus()
  })

  it('spends a press with nothing showing: a list that comes after it takes no focus, however late', async () => {
    await mount(ASKED)
    header().focus()
    fireEvent.click(header())
    await settle()
    await pass(60_000)
    await moveTo(makeWriteOptionsRequest({ expiresAt: at(3600) }), makeLiveRequestEvent({ expiresAt: at(3600) }))
    expect(slot()).not.toBeNull()
    expect(header()).toHaveFocus()
  })

  it('does not carry a press across a session switch', async () => {
    const { update } = await mount(ASKED)
    header().focus()
    fireEvent.click(header())
    await settle()
    list = [makeWriteOptionsRequest()]
    update({ ...ASKED, id: OTHER_RUN, shortId: 'c3d4' })
    await settle()
    await settle()
    expect(slot()).not.toBeNull()
    expect(slot()).not.toHaveFocus()
  })

  it('takes no focus for the next request once the first took its press', async () => {
    list = [makeWriteOptionsRequest()]
    await mount(ASKED)
    fireEvent.click(header())
    await settle()
    slot()?.blur()
    await moveTo(makeWriteOptionsRequest({ id: LIVE_REQUEST_UUID_2 }), makeLiveRequestEvent({ id: LIVE_REQUEST_UUID_2 }))
    expect(document.body).toHaveFocus()
  })

  it('spends a press once: a slot that comes back under the same question takes no focus', async () => {
    list = [makeWriteOptionsRequest()]
    await mount(ASKED)
    fireEvent.click(header())
    await settle()
    expect(slot()).toHaveFocus()
    header().focus()

    const resync = async () => {
      sse.handlers.get(LIVE_SSE_EVENTS.resync)?.forEach((cb) => cb(null))
      await settle()
    }
    const held = list
    list = 404
    await resync()
    expect(slot()).toBeNull()
    list = held
    await resync()
    expect(slot()).not.toBeNull()
    expect(header()).toHaveFocus()
  })
})

describe('a hidden panel (ALY-325 AC-05)', () => {
  it('mounts no form, says who needs you, and never opens from a request', async () => {
    await mount(ASKED)
    fireEvent.click(button('Hide the sessions'))
    await settle()
    expect(needsYouGroup()).toBeNull()
    await moveTo(makeWriteOptionsRequest(), makeLiveRequestEvent())
    expect(slot()).toBeNull()

    fireEvent.click(button('sessions 1 1 needs you'))
    await settle()
    expect(card()).toContainElement(slot())
  })
})

describe('after the answer (AC-05)', () => {
  it('keeps the panel through "sent" and through needs-you clearing, with no needs-you row left', async () => {
    list = [makeWriteOptionsRequest()]
    const { update } = await mount(ASKED)
    await allow()
    expect(within(card()).getByText(SENT)).toBeInTheDocument()

    update(RUN)
    await settle()
    expect(within(card()).getByText(SENT)).toBeInTheDocument()
    expect(needsYouGroup()).toBeNull()
    expect(screen.queryByText(/needs you ·/)).toBeNull()
  })

  it('keeps the same slot when needs-you clears, so the keyboard inside it stays', async () => {
    list = [makeWriteOptionsRequest()]
    const { update } = await mount(ASKED)
    const held = slot()!
    held.focus()
    update(RUN)
    await settle()
    expect(slot()).toBe(held)
    expect(held).toHaveFocus()
  })

  it('leaves with the final hold, and the card goes back to what it was', async () => {
    list = [makeWriteOptionsRequest()]
    const { update } = await mount(ASKED)
    await moveTo(terminalAt(0), makeLiveRequestChange('terminal'))
    update(RUN)
    await settle()
    expect(within(card()).getByText(TERMINAL)).toBeInTheDocument()
    await pass(REQUEST_FINAL_HOLD_MS + 1000)
    expect(slot()).toBeNull()
    expect(screen.queryByRole('group', { name: 'Your answer' })).toBeNull()
  })

  it.each([
    ['delivered', 'Delivered'],
    ['terminal', TERMINAL],
  ] as const)('gives the terminal hint back when the session asks again after a %s row, with no new request (AC-09, BR-01)', async (state, line) => {
    list = [makeWriteOptionsRequest()]
    const { update } = await mount(ASKED)
    await moveTo(finalAt(state, 0), makeLiveRequestChange(state))
    update(RUN)
    await settle()
    await pass(REQUEST_FINAL_HOLD_MS + 1000)
    update(ASKED)
    await settle()
    const ask = within(needsYouGroup()!)
    expect(ask.getByText(HINT)).toBeInTheDocument()
    expect(ask.getByText('permission prompt')).toBeInTheDocument()
    expect(ask.queryByText(line)).toBeNull()
    expect(slot()).toBeNull()
  })
})

describe('a replay (AC-09, ALY-267: no future)', () => {
  it('shows the held state and the audit at the head, and neither under the cursor', async () => {
    list = [makeWriteOptionsRequest()]
    const { update } = await mount(ASKED)
    await moveTo(terminalAt(0), makeLiveRequestChange('terminal'))
    update(ENDED)
    await settle()
    expect(within(card()).getByText(TERMINAL)).toBeInTheDocument()
    expect(within(card()).getByRole('button', { name: 'Audit' })).toBeInTheDocument()
    act(() => storeOf().setReplay({ upTo: 0, now: NOW }))
    await settle()
    expect(slot()).toBeNull()
    expect(within(card()).queryByRole('button', { name: 'Audit' })).toBeNull()
  })
})

describe('the audit (AC-06, BR-04)', () => {
  it('opens from the card, on the requests of the context', async () => {
    list = [makeWriteOptionsRequest()]
    await mount(RUN)
    fireEvent.click(within(card()).getByRole('button', { name: 'Audit' }))
    await settle()
    expect(within(screen.getByRole('dialog', { name: 'Request audit' })).getByText(/Edit/)).toBeInTheDocument()
  })
})

describe('on the phone (AC-16, ALY-325 AC-10)', () => {
  it('has the same card under the picture, with every control of the answer at 44 px or more', async () => {
    list = [makeQuestionRequest()]
    await phone({ ...ASKED, noteCode: 'asked_question' })
    expect(card()).toContainElement(slot())
    expect(screen.queryByRole('button', { name: 'Hide the sessions' })).toBeNull()
    expect(SIZES['tree-row-touch']).toBeGreaterThanOrEqual(44)
    expect(SPACING_SCALE).toContain(52)
    const controls = within(slot()!).getAllByRole('button')
    expect(controls.length).toBeGreaterThan(2)
    for (const control of controls) expect(control.className).toMatch(/coarse:(min-)?h-ay-(52|tree-row-touch)/)
    for (const field of within(slot()!).getAllByRole('textbox', { name: /Other/ })) expect(field.parentElement?.className).toContain('coarse:h-ay-52')
  })
})

describe('through the real LiveScreen', () => {
  const SERVER_AHEAD_MS = 30_000
  const OTHER_LIST = `/api/live/runs/${LIVE_RUN_UUID}/requests`
  let served: LiveRun[] = []

  async function mountScreen() {
    hooks.realtime = { connection: 'connected', lastFetchedAt: NOW }
    get.mockImplementation(async (url: string) => {
      if (url === '/api/live') return { data: { data: makeLiveSnapshot({ runs: served, specs: [], serverTime: new Date(NOW + SERVER_AHEAD_MS).toISOString() }) } }
      if (url === OTHER_LIST) return { data: { data: { requests: list } } }
      return { data: { data: { events: [], nextBefore: null } } }
    })
    const client = createTestQueryClient()
    renderWithProviders(<LiveScreen />, { queryClient: client, routerProps: { initialEntries: [`/live?view=ship&session=${RUN.shortId}`] } })
    for (let k = 0; k < 6; k += 1) await settle()
    return (runs: LiveRun[]) => {
      served = runs
      act(() => client.setQueryData(queryKeys.live.snapshot(), (old: ReturnType<typeof makeLiveSnapshot>) => ({ ...old, runs })))
    }
  }

  it('mounts the slot in the ship from the screen\'s own provider', async () => {
    served = [ASKED]
    list = [makeWriteOptionsRequest()]
    await mountScreen()
    expect(card()).toContainElement(slot())
  })

  it('reads needs-you from the snapshot: an expired request outlives the hold while the session waits, and leaves with it', async () => {
    served = [ASKED]
    list = [makeWriteOptionsRequest()]
    const write = await mountScreen()
    await moveTo(finalAt('expired', 30), makeLiveRequestChange('expired'))
    await pass(REQUEST_FINAL_HOLD_MS + 30_000)
    expect(within(card()).getByText('expired — answer in the terminal')).toBeInTheDocument()

    write([RUN])
    await settle()
    expect(slot()).toBeNull()
  })

  it('reads the hold on the server clock: 60 s of server time, not the 90 the local clock would need', async () => {
    served = [ASKED]
    list = [makeWriteOptionsRequest()]
    const write = await mountScreen()
    await moveTo(terminalAt(SERVER_AHEAD_MS / 1000), makeLiveRequestChange('terminal'))
    write([RUN])
    await settle()
    await pass(REQUEST_FINAL_HOLD_MS - 2000)
    expect(within(card()).getByText(TERMINAL)).toBeInTheDocument()
    await pass(3000)
    expect(slot()).toBeNull()
  })

  it('does not render the view per event: a burst of request events is one write', async () => {
    served = [ASKED]
    list = [makeWriteOptionsRequest()]
    await mountScreen()
    emit(makeLiveRequestEvent())
    await pass(LIVE_COALESCE_WINDOW_MS)
    await settle()
    const before = hooks.runEvents.mock.calls.length
    for (let k = 0; k < 10; k += 1) {
      emit(makeLiveRequestEvent())
      await pass(20)
    }
    await pass(LIVE_COALESCE_WINDOW_MS)
    await settle()
    expect(hooks.runEvents.mock.calls.length - before).toBeLessThanOrEqual(1)
  })
})
