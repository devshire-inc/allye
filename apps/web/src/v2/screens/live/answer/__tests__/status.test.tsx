import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetLiveClock, setLiveServerOffset } from '@/hooks/use-live-clock'
import { LIVE_COALESCE_WINDOW_MS } from '@/hooks/use-live-realtime'
import api from '@/services/api'
import { Logger } from '@/services/logger.service'
import { makeLiveRun, makeLiveSnapshot } from '@/test/fixtures/live'
import {
  LIVE_REQUEST_UUID,
  LIVE_REQUEST_UUID_2,
  LIVE_RUN_UUID,
  makeLiveRequestChange,
  makeLiveRequestEvent,
  makeWriteOptionsRequest,
  makeQuestionRequest,
  WRITE_OPTIONS,
} from '@/test/fixtures/live-requests'
import { createTestQueryClient } from '@/test/query-client'
import { renderWithProviders } from '@/test/render'
import type { LiveRequestEvent, LiveRequestWire } from '@/types/live.types'

import { AttentionAnnouncer } from '../../components/AttentionAnnouncer'
import LiveScreen from '../../LiveScreen'
import { clockTime } from '../../model/format'
import { REQUEST_FINAL_HOLD_MS } from '../../model/requests'
import { AnswerProvider, useAnswer, useRequestAlert } from '../answer-context'
import { AnswerSlot } from '../AnswerSlot'
import { ARM_DELAY_MS } from '../use-arm-delay'

// AnswerSlot under the provider (ALY-270 AC-04, AC-05, AC-13, AC-15, BR-01, BR-05): the real hooks, the real service and
// the real model, faked only at the network and the stream. Timers and the date are fake: nothing waits on a real clock.

const sse = vi.hoisted(() => ({ handlers: new Map<string, Set<(payload: unknown) => void>>() }))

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
vi.mock('@/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

const get = vi.mocked(api.get)
const post = vi.mocked(api.post)

const OTHER_RUN = '4a3d0b2f-6c8e-4d9f-a012-3b4c5d6e7f80'
// The fixture opens at 12:00:00 and expires at 12:01:40: 90 s are left at this instant.
const NOW = Date.parse('2026-10-30T12:00:10.000Z')

const SENT = 'Sent, waiting for the session'
const EXPIRED = 'expired — answer in the terminal'
const NOT_DELIVERED = 'Not delivered: answer in the terminal'
const TERMINAL = 'answered in the terminal'
const CHANGED = 'An earlier answer was already accepted, so this change was not sent.'

let rows = new Map<string, LiveRequestWire[]>()

function serve(requests: LiveRequestWire[], runId = LIVE_RUN_UUID) {
  rows.set(runId, requests)
}

const emit = (payload: unknown) => sse.handlers.get('request')?.forEach((cb) => cb(payload))
// A setTimeout(0) set while a fake timer fires runs 1 ms later, and that is how react-query notifies: 5 ms covers it.
const settle = () => act(() => vi.advanceTimersByTimeAsync(5))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const arm = () => pass(ARM_DELAY_MS)
const button = (name: string) => screen.getByRole('button', { name })
const slot = () => screen.getByTestId('answer-slot')

/** A row moves on the server: the list says so and the stream tells this tab. */
async function moveTo(row: LiveRequestWire, event: LiveRequestEvent, runId = LIVE_RUN_UUID) {
  serve([row], runId)
  emit(event)
  await pass(LIVE_COALESCE_WINDOW_MS)
  await settle()
}

interface Options {
  runId?: string | null
  needsYou?: boolean
  serverOffsetMs?: number
  userOpened?: boolean
  /** False keeps the slot out, as a collapsed panel does: the provider still holds the data. */
  slot?: boolean
}

/** What a reader of the context sees of the secret: never the secret. */
function SecretProbe() {
  const { hasSecret } = useAnswer()
  return <output data-testid="has-secret">{String(hasSecret)}</output>
}

function tree(client: QueryClient, { runId = LIVE_RUN_UUID, needsYou = true, serverOffsetMs = 0, userOpened, slot: withSlot = true }: Options): ReactNode {
  return (
    <QueryClientProvider client={client}>
      <AnswerProvider runId={runId} needsYou={needsYou} serverOffsetMs={serverOffsetMs}>
        {withSlot ? <AnswerSlot userOpened={userOpened} /> : null}
      </AnswerProvider>
    </QueryClientProvider>
  )
}

async function mount(options: Options = {}) {
  const client = createTestQueryClient()
  const view = render(tree(client, options))
  await settle()
  return { ...view, update: (next: Options) => view.rerender(tree(client, next)), client }
}

function apiError(status: number, message: unknown): AxiosError {
  const config = { url: '/api/live/requests/x/decision', method: 'post', headers: new AxiosHeaders() } as InternalAxiosRequestConfig
  const response = { status, statusText: '', config, headers: new AxiosHeaders(), data: { requestId: 'req-1', error: { statusCode: status, message } } }
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, undefined, response)
}

async function answerWith(name: string) {
  await arm()
  fireEvent.click(button(name))
  await settle()
}

const accepted = (id = LIVE_REQUEST_UUID) => ({ data: { id, state: 'answered' } })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  resetLiveClock()
  rows = new Map()
  sse.handlers.clear()
  get.mockReset()
  post.mockReset()
  vi.mocked(Logger.warn).mockClear()
  get.mockImplementation(async (url: string) => {
    const runId = /runs\/([^/]+)\/requests/.exec(url)?.[1] ?? ''
    return { data: { data: { requests: rows.get(runId) ?? [] } } }
  })
})

afterEach(() => {
  cleanup()
  resetLiveClock()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('availability (AC-13)', () => {
  it('renders nothing and raises no error when the list answers 404', async () => {
    get.mockRejectedValue({ response: { status: 404 } })
    const { container } = await mount()
    expect(container).toBeEmptyDOMElement()
    expect(Logger.warn).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('renders nothing for a session with no request, and outside a provider', async () => {
    const { container } = await mount()
    expect(container).toBeEmptyDOMElement()
    cleanup()
    const bare = render(<AnswerSlot />)
    expect(bare.container).toBeEmptyDOMElement()
  })
})

describe('countdown (AC-04)', () => {
  it('counts down to expiresAt beside the panel', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    expect(slot()).toHaveTextContent('expires in 1m 30s')
    await pass(1000)
    expect(slot()).toHaveTextContent('expires in 1m 29s')
  })

  it('reads the server-adjusted clock, not the local one', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    act(() => setLiveServerOffset(30_000))
    expect(slot()).toHaveTextContent('expires in 1m 00s')
  })

  it('is right after a 61 s clock jump, which no tick count would see', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    vi.setSystemTime(NOW + 61_000)
    await pass(1000)
    expect(slot()).toHaveTextContent('expires in 29s')
  })

  it('is right when a hidden tab comes back, with no tick while it was hidden', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    await pass(40_000)
    expect(slot()).toHaveTextContent('expires in 1m 30s')
    hidden.mockReturnValue(false)
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    expect(slot()).toHaveTextContent('expires in 50s')
  })

  it('never sits in a live region', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    await arm()
    const text = screen.getByText(/^expires in/)
    expect(text.closest('[aria-live], [role="status"], [role="alert"], [role="log"], [role="timer"]')).toBeNull()
    expect(slot().querySelector('[aria-live], [role="status"], [role="alert"], [role="log"], [role="timer"]')).toBeNull()
  })

  it('disables the controls with the expired text at zero, and stops counting', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    await arm()
    expect(button('Yes')).toBeEnabled()
    await pass(90_000)
    expect(slot()).toHaveTextContent(EXPIRED)
    expect(button('Yes')).toBeDisabled()
    expect(button('No')).toBeDisabled()
    expect(screen.queryByText(/^expires in/)).toBeNull()
  })

  it('shows the expired state at once for a request that ran out before it was seen', async () => {
    vi.setSystemTime(Date.parse('2026-10-30T12:02:00.000Z'))
    resetLiveClock()
    serve([makeWriteOptionsRequest()])
    await mount()
    expect(slot()).toHaveTextContent(EXPIRED)
    await arm()
    expect(button('No')).toBeDisabled()
  })

  it('shows no countdown on a request that is not answerable (BR-01)', async () => {
    serve([makeWriteOptionsRequest({ answerable: false, phrase: null, nonce: undefined, hash: undefined })])
    await mount()
    expect(slot()).toHaveTextContent(/^answer in the terminal$/)
    expect(screen.queryByText(/^expires in/)).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('treats a pending answerable row with no hash or nonce as not answerable', async () => {
    serve([makeWriteOptionsRequest({ hash: undefined })])
    await mount()
    expect(slot()).toHaveTextContent(/^answer in the terminal$/)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('treats an offered question with no questions as not answerable, never an empty form', async () => {
    serve([makeQuestionRequest({ questions: null })])
    await mount()
    expect(slot()).toHaveTextContent(/^answer in the terminal$/)
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('delivery states (AC-05, BR-05)', () => {
  it('shows sent, then Delivered with the chosen label and the time, once the server says so', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    post.mockResolvedValue(accepted())
    await mount()
    await answerWith('Yes')
    expect(slot()).toHaveTextContent(SENT)
    expect(slot()).toHaveTextContent('the terminal can still answer first')
    expect(slot()).not.toHaveTextContent('Delivered')
    expect(screen.queryByRole('button')).toBeNull()

    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, decision: { summary: 'allow' } }, makeLiveRequestChange('delivered'))
    expect(slot()).toHaveTextContent('Delivered')
    expect(slot()).toHaveTextContent(`Yes · ${clockTime(NOW + ARM_DELAY_MS)}`)
    expect(slot()).not.toHaveTextContent('Allow once')
    expect(slot()).not.toHaveTextContent(SENT)
  })

  it('reads the chosen option label of the server after a reload, from decision.option', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, options: null, decision: { summary: 'allow', option: WRITE_OPTIONS[0] } }, makeLiveRequestChange('delivered'))
    expect(slot()).toHaveTextContent('Delivered')
    expect(slot()).toHaveTextContent('Yes')
    expect(slot()).not.toHaveTextContent('Delivered to the session')
  })

  it('reads a denial by the label of the deny option, never a word of the app', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    post.mockResolvedValue(accepted())
    await mount()
    await answerWith('No')
    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, decision: { summary: 'deny' } }, makeLiveRequestChange('delivered'))
    expect(slot()).toHaveTextContent(`No · ${clockTime(NOW + ARM_DELAY_MS)}`)
    expect(slot()).not.toHaveTextContent('Deny')
  })

  it('says "Delivered to the session, not confirmed as saved" for any scope but once', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    post.mockResolvedValue(accepted())
    await mount()
    await arm()
    fireEvent.click(screen.getByRole('button', { name: /^Yes, during this session/ }))
    await settle()
    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, decision: { summary: 'allow' } }, makeLiveRequestChange('delivered'))
    expect(screen.getByText('Delivered to the session, not confirmed as saved')).toBeInTheDocument()
    expect(slot()).toHaveTextContent('Yes, during this session')
  })

  it.each([
    ['session', 'Yes, during this session'],
    ['folder', 'Whole folder'],
    ['persistent', 'Always'],
    ['an-unknown-scope', 'Odd'],
  ])('says not confirmed as saved after a reload for scope %s', async (scope, label) => {
    const chosen = { id: 'x', label, scope }
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, options: null, decision: { summary: 'allow', option: chosen } }, makeLiveRequestChange('delivered'))
    expect(screen.getByText('Delivered to the session, not confirmed as saved')).toBeInTheDocument()
    expect(slot()).toHaveTextContent(label)
  })

  it('keeps plain Delivered for scope once', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, options: null, decision: { summary: 'allow', option: WRITE_OPTIONS[0] } }, makeLiveRequestChange('delivered'))
    expect(screen.getByText('Delivered')).toBeInTheDocument()
  })

  it('labels a question answer by the options picked, and never keeps what was typed in Other', async () => {
    const row = makeQuestionRequest()
    serve([row])
    post.mockResolvedValue(accepted())
    await mount()
    await arm()
    fireEvent.click(screen.getByRole('button', { name: /This slice/ }))
    fireEvent.click(within(screen.getByRole('group', { name: 'Which checks should run?' })).getByRole('checkbox', { name: 'Unit' }))
    fireEvent.change(within(screen.getByRole('group', { name: 'Which checks should run?' })).getByLabelText('Other'), { target: { value: 'typed secret' } })
    fireEvent.click(button('Send'))
    await settle()
    await moveTo({ ...row, state: 'delivered', answerable: false, questions: null, decision: { summary: 'answered 2 questions' } }, makeLiveRequestChange('delivered'))
    expect(slot()).toHaveTextContent('This slice, Unit, Other')
    expect(slot()).not.toHaveTextContent('typed secret')
    expect(slot()).not.toHaveTextContent('answered 2 questions')
  })

  it('shows Delivered with the summary only for a decision this tab did not make', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, decision: { summary: 'deny' } }, makeLiveRequestChange('delivered'))
    expect(slot()).toHaveTextContent('Delivered')
    expect(slot()).toHaveTextContent('deny')
    expect(slot()).not.toHaveTextContent(/\bNo\b/)
    expect(screen.queryByRole('button', { name: 'No' })).toBeNull()
  })

  it('keeps the labels across a session switch and drops them with the screen', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    serve([], OTHER_RUN)
    post.mockResolvedValue(accepted())
    const { update, unmount } = await mount()
    await answerWith('Yes')
    const delivered = { ...row, state: 'delivered' as const, answerable: false, phrase: null, decision: { summary: 'allow' } }

    update({ runId: OTHER_RUN })
    await settle()
    serve([delivered])
    update({ runId: LIVE_RUN_UUID })
    await settle()

    expect(slot()).toHaveTextContent('Yes')
    unmount()
    expect(screen.queryByTestId('answer-slot')).toBeNull()
    serve([row])
    await mount()
    await moveTo(delivered, makeLiveRequestChange('delivered'))
    expect(slot()).toHaveTextContent('Delivered')
    expect(slot()).toHaveTextContent('allow')
  })

  it('shows not delivered when the deadline passed with no acknowledgement', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    post.mockResolvedValue(accepted())
    await mount()
    await answerWith('No')
    await moveTo({ ...row, state: 'undelivered', answerable: false, phrase: null }, makeLiveRequestChange('undelivered'))
    expect(slot()).toHaveTextContent(NOT_DELIVERED)
  })

  it('shows the terminal won from the server state, whatever the panel held', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    await moveTo({ ...row, state: 'terminal', answerable: false, phrase: null }, makeLiveRequestChange('terminal'))
    expect(slot()).toHaveTextContent(TERMINAL)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows the terminal won on a 409, with no further submit reachable', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValue(apiError(409, { code: 'already_answered', by: 'terminal' }))
    await mount()
    await answerWith('Yes')
    expect(slot()).toHaveTextContent(TERMINAL)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('says answered from Allye on a 409 won by another client, with no labels and still only as sent', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValue(apiError(409, { code: 'already_answered', by: 'allye' }))
    await mount()
    await answerWith('Yes')
    expect(slot()).toHaveTextContent('answered from Allye')
    expect(slot()).toHaveTextContent('waiting for the session')
    expect(slot()).not.toHaveTextContent('Yes')
    expect(slot()).not.toHaveTextContent('Delivered')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('offers nothing after a 410', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValue(apiError(410, { code: 'expired' }))
    await mount()
    await answerWith('Yes')
    expect(slot()).toHaveTextContent(EXPIRED)
    expect(button('No')).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeDisabled()
  })

  it('wipes the secret after an accepted decision: nothing can be sent twice', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockResolvedValue(accepted())
    const client = createTestQueryClient()
    render(
      <QueryClientProvider client={client}>
        <AnswerProvider runId={LIVE_RUN_UUID} needsYou>
          <AnswerSlot />
          <SecretProbe />
        </AnswerProvider>
      </QueryClientProvider>,
    )
    await settle()
    expect(screen.getByTestId('has-secret')).toHaveTextContent('true')
    await answerWith('Yes')
    expect(screen.getByTestId('has-secret')).toHaveTextContent('false')
    await pass(1000)
    expect(post).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('errors (AC-07)', () => {
  it('shows the specific text in no live region, and keeps a safe retry', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK')).mockResolvedValueOnce(accepted())
    await mount()
    await answerWith('No')
    expect(slot()).toHaveTextContent('Could not reach Allye to confirm this answer.')
    expect(slot().querySelector('[aria-live], [role="status"], [role="alert"]')).toBeNull()
    fireEvent.click(button('No'))
    await settle()
    expect(post).toHaveBeenCalledTimes(2)
    expect(slot()).toHaveTextContent(SENT)
  })

  it('says how many seconds a rate limit lasts', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValue(apiError(429, { code: 'rate_limited', retryAfter: 7 }))
    await mount()
    await answerWith('Yes')
    expect(slot()).toHaveTextContent('Too many answers, try again in 7 s.')
  })

  it('offers no same-body retry after a nonce mismatch: the text says reload, and retries count toward the lock', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValue(apiError(403, { code: 'nonce_mismatch' }))
    await mount()
    await answerWith('Yes')
    expect(slot()).toHaveTextContent('This answer could not be verified. Reload and try again, or answer in the terminal.')
    expect(button('Yes')).toBeDisabled()
    expect(button('No')).toBeDisabled()
  })

  it('offers no retry once the request is locked', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockRejectedValue(apiError(423, { code: 'request_locked' }))
    await mount()
    await answerWith('Yes')
    expect(slot()).toHaveTextContent('locked after too many failed attempts')
    expect(button('No')).toBeDisabled()
  })

  it('keeps the refused change note beside the server state, with no refused label', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    post.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK')).mockRejectedValueOnce(apiError(409, { code: 'already_answered', by: 'allye' }))
    await mount()
    await answerWith('Yes')
    fireEvent.click(button('No'))
    await settle()
    expect(slot()).toHaveTextContent(CHANGED)
    expect(button('No')).toBeDisabled()

    await moveTo({ ...row, state: 'answered', answerable: false, phrase: null }, makeLiveRequestChange('answered'))
    expect(slot()).toHaveTextContent(SENT)
    expect(slot()).toHaveTextContent(CHANGED)
    await moveTo({ ...row, state: 'delivered', answerable: false, phrase: null, decision: { summary: 'allow' } }, makeLiveRequestChange('delivered'))
    expect(slot()).toHaveTextContent('Delivered')
    expect(slot()).toHaveTextContent(CHANGED)
    expect(slot()).not.toHaveTextContent(/\bNo\b/)
    expect(screen.queryByRole('button', { name: 'No' })).toBeNull()
  })
})

describe('what shows and for how long', () => {
  it('holds a final state for 60 s after its change once needs-you cleared, then renders nothing, on one timeout', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    const { container, update } = await mount()
    const changedAt = new Date(NOW + 1000).toISOString()
    vi.setSystemTime(NOW + 1000)
    await moveTo(
      { ...row, state: 'terminal', answerable: false, phrase: null, audit: [{ event: 'terminal', at: changedAt, actor: 'plugin', device: null, latencyMs: null }] },
      makeLiveRequestChange('terminal'),
    )
    update({ needsYou: false })
    expect(slot()).toHaveTextContent(TERMINAL)
    expect(vi.getTimerCount()).toBe(1)
    await pass(REQUEST_FINAL_HOLD_MS - 2000)
    expect(slot()).toHaveTextContent(TERMINAL)
    await pass(2000)
    expect(container).toBeEmptyDOMElement()
  })

  it('counts the hold on the server clock', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    const { container, update } = await mount({ serverOffsetMs: 30_000 })
    await moveTo(
      { ...row, state: 'terminal', answerable: false, phrase: null, audit: [{ event: 'terminal', at: new Date(NOW + 30_000).toISOString(), actor: 'plugin', device: null, latencyMs: null }] },
      makeLiveRequestChange('terminal'),
    )
    update({ serverOffsetMs: 30_000, needsYou: false })
    await pass(REQUEST_FINAL_HOLD_MS - 500)
    expect(slot()).toHaveTextContent(TERMINAL)
    await pass(500)
    expect(container).toBeEmptyDOMElement()
  })

  it.each([
    ['expired', EXPIRED],
    ['undelivered', NOT_DELIVERED],
  ] as const)('keeps %s while needs-you holds, past the hold: its own words send the owner to the terminal', async (state, line) => {
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    await moveTo({ ...row, state, answerable: false, phrase: null }, makeLiveRequestChange(state))
    await pass(REQUEST_FINAL_HOLD_MS * 3)
    expect(slot()).toHaveTextContent(line)
  })

  it.each([
    ['delivered', 'Delivered'],
    ['terminal', TERMINAL],
  ] as const)('holds %s only for its hold while needs-you holds, or it would stand where the terminal hint goes', async (state, line) => {
    const row = makeWriteOptionsRequest()
    serve([row])
    const { container } = await mount()
    await moveTo({ ...row, state, answerable: false, phrase: null }, makeLiveRequestChange(state))
    expect(slot()).toHaveTextContent(line)
    await pass(REQUEST_FINAL_HOLD_MS * 3)
    expect(container).toBeEmptyDOMElement()
  })

  it.each(['delivered', 'terminal'] as const)('does not bring a %s row back when the session asks again after its hold, with no new request', async (state) => {
    const row = makeWriteOptionsRequest()
    serve([row])
    const { container, update } = await mount()
    await moveTo({ ...row, state, answerable: false, phrase: null }, makeLiveRequestChange(state))
    update({ needsYou: false })
    await pass(REQUEST_FINAL_HOLD_MS * 3)
    update({ needsYou: true })
    await settle()
    expect(container).toBeEmptyDOMElement()
  })

  it('keeps a request waiting for delivery past the hold, with needs-you clear', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    post.mockResolvedValue(accepted())
    const { update } = await mount()
    await answerWith('Yes')
    await moveTo({ ...row, state: 'answered', answerable: false, phrase: null }, makeLiveRequestChange('answered'))
    update({ needsYou: false })
    await pass(REQUEST_FINAL_HOLD_MS * 2)
    expect(slot()).toHaveTextContent(SENT)
  })

  it('never shows a request this tab did not see pending', async () => {
    serve([makeWriteOptionsRequest({ state: 'delivered', answerable: false, phrase: null, decision: { summary: 'allow' } })])
    const { container } = await mount()
    expect(container).toBeEmptyDOMElement()
  })

  it('shows a pending request with needs-you clear', async () => {
    serve([makeWriteOptionsRequest()])
    await mount({ needsYou: false })
    expect(button('No')).toBeInTheDocument()
  })

  it('moves to the oldest offered request, and starts it from an empty form', async () => {
    const first = makeWriteOptionsRequest({ createdAt: '2026-10-30T12:00:01.000Z' })
    const second = makeQuestionRequest({ id: LIVE_REQUEST_UUID_2, createdAt: '2026-10-30T12:00:02.000Z' })
    serve([second, first])
    await mount()
    await arm()
    fireEvent.change(screen.getByLabelText('Message (optional)'), { target: { value: 'not now' } })
    serve([second, { ...first, state: 'terminal', answerable: false, phrase: null }])
    emit(makeLiveRequestChange('terminal'))
    await pass(LIVE_COALESCE_WINDOW_MS)
    await settle()
    expect(screen.getByRole('group', { name: 'Question request' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Message (optional)')).toBeNull()
  })
})

describe('the decision survives a session switch (AC-18, AC-19)', () => {
  it('holds the lock across a switch: coming back while the call is out sends nothing new and shows it submitting', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    serve([], OTHER_RUN)
    let finish: (value: unknown) => void = () => undefined
    post.mockReturnValue(new Promise((resolve) => (finish = resolve)) as never)
    const { update } = await mount()
    await answerWith('Yes')

    update({ runId: OTHER_RUN })
    await settle()
    expect(screen.queryByTestId('answer-slot')).toBeNull()
    update({ runId: LIVE_RUN_UUID })
    await settle()
    expect(button('Yes')).toBeDisabled()
    expect(button('No')).toBeDisabled()
    await arm()
    expect(button('No')).toBeDisabled()
    expect(post).toHaveBeenCalledTimes(1)

    await act(async () => finish(accepted()))
    await settle()
    expect(slot()).toHaveTextContent(SENT)
  })

  it('clears the form on a switch', async () => {
    serve([makeWriteOptionsRequest()])
    serve([], OTHER_RUN)
    const { update } = await mount()
    await arm()
    fireEvent.change(screen.getByLabelText('Message (optional)'), { target: { value: 'typed' } })
    update({ runId: OTHER_RUN })
    await settle()
    update({ runId: LIVE_RUN_UUID })
    await settle()
    expect(screen.getByLabelText('Message (optional)')).toHaveValue('')
  })
})

describe('focus and keyboard (AC-15)', () => {
  it('takes no focus when a request arrives on its own', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    await arm()
    expect(document.body).toHaveFocus()
  })

  it('moves focus to the panel when the owner expands it onto a request already showing', async () => {
    serve([makeWriteOptionsRequest()])
    const { update } = await mount({ slot: false })
    update({ userOpened: true })
    expect(slot()).toHaveFocus()
  })

  it('moves focus when the open flips on over a mounted slot, and again on the next open', async () => {
    serve([makeWriteOptionsRequest()])
    const { update } = await mount({ userOpened: false })
    update({ userOpened: true })
    expect(slot()).toHaveFocus()
    slot().blur()
    update({ userOpened: false })
    expect(document.body).toHaveFocus()
    update({ userOpened: true })
    expect(slot()).toHaveFocus()
  })

  it('leaves the focus on the page when the server closes a panel nobody opened or touched', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    expect(document.body).toHaveFocus()
    await moveTo({ ...row, state: 'terminal', answerable: false, phrase: null }, makeLiveRequestChange('terminal'))
    expect(slot()).toHaveTextContent(TERMINAL)
    expect(document.body).toHaveFocus()
  })

  it('leaves the focus on the page when the owner left the slot before the server closed the panel', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    await arm()
    button('No').focus()
    button('No').blur()
    await moveTo({ ...row, state: 'terminal', answerable: false, phrase: null }, makeLiveRequestChange('terminal'))
    expect(document.body).toHaveFocus()
  })

  it('takes no focus when a request arrives under a panel already open', async () => {
    await mount({ userOpened: true })
    const outside = document.body.appendChild(document.createElement('input'))
    outside.focus()
    await moveTo(makeWriteOptionsRequest(), makeLiveRequestEvent())
    expect(slot()).toBeInTheDocument()
    expect(outside).toHaveFocus()
    outside.remove()
  })

  it('takes no focus when the shown request is replaced under a slot that loaded with the panel open', async () => {
    const first = makeWriteOptionsRequest({ createdAt: '2026-10-30T12:00:01.000Z' })
    const second = makeWriteOptionsRequest({ id: LIVE_REQUEST_UUID_2, createdAt: '2026-10-30T12:00:02.000Z' })
    serve([second, first])
    await mount({ userOpened: true })
    const outside = document.body.appendChild(document.createElement('input'))
    outside.focus()
    serve([second, { ...first, state: 'terminal', answerable: false, phrase: null }])
    emit(makeLiveRequestChange('terminal'))
    await pass(LIVE_COALESCE_WINDOW_MS)
    await settle()
    expect(outside).toHaveFocus()
    outside.remove()
  })

  it('takes no focus when the next request replaces the shown one under an open panel', async () => {
    const first = makeWriteOptionsRequest({ createdAt: '2026-10-30T12:00:01.000Z' })
    const second = makeWriteOptionsRequest({ id: LIVE_REQUEST_UUID_2, createdAt: '2026-10-30T12:00:02.000Z' })
    serve([second, first])
    const { update } = await mount({ userOpened: false })
    update({ userOpened: true })
    expect(slot()).toHaveFocus()
    const outside = document.body.appendChild(document.createElement('input'))
    outside.focus()
    serve([second, { ...first, state: 'terminal', answerable: false, phrase: null }])
    emit(makeLiveRequestChange('terminal'))
    await pass(LIVE_COALESCE_WINDOW_MS)
    await settle()
    expect(button('No')).toBeInTheDocument()
    expect(outside).toHaveFocus()
    outside.remove()
  })

  it('reaches every control by keyboard, in order', async () => {
    serve([makeWriteOptionsRequest()])
    await mount()
    await arm()
    const controls = within(slot()).getAllByRole('button')
    expect(controls.map((control) => control.textContent)).toEqual(['No', 'Yes', 'Yes, during this sessionthis session'])
    for (const control of controls) expect(control).not.toHaveAttribute('tabindex', '-1')
  })

  it('does not drop the keyboard user on the page body when the answer closes the panel', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockResolvedValue(accepted())
    await mount()
    await arm()
    button('Yes').focus()
    fireEvent.click(button('Yes'))
    await settle()
    expect(slot()).toHaveFocus()
  })

  it('refocuses without scrolling the page', async () => {
    serve([makeWriteOptionsRequest()])
    post.mockResolvedValue(accepted())
    await mount()
    await arm()
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    button('Yes').focus()
    focus.mockClear()
    fireEvent.click(button('Yes'))
    await settle()
    expect(focus).toHaveBeenCalledTimes(1)
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('still counts the keyboard as inside when disabling the pressed control blurs it', async () => {
    serve([makeWriteOptionsRequest()])
    let finish: (value: unknown) => void = () => undefined
    post.mockReturnValue(new Promise((resolve) => (finish = resolve)) as never)
    await mount()
    await arm()
    button('Yes').focus()
    fireEvent.click(button('Yes'))
    await settle()
    expect(button('Yes')).toBeDisabled()
    fireEvent.blur(button('Yes'))
    await act(async () => finish(accepted()))
    await settle()
    expect(slot()).toHaveFocus()
  })

  it('does not take focus from elsewhere when the state moves', async () => {
    const row = makeWriteOptionsRequest()
    serve([row])
    await mount()
    const outside = document.body.appendChild(document.createElement('input'))
    outside.focus()
    await moveTo({ ...row, state: 'terminal', answerable: false, phrase: null }, makeLiveRequestChange('terminal'))
    expect(outside).toHaveFocus()
    outside.remove()
  })
})

describe('useRequestAlert (AC-15)', () => {
  function Region({ runs }: { runs: Parameters<typeof AttentionAnnouncer>[0]['runs'] }) {
    const { alert, isRequestPending } = useRequestAlert()
    return <AttentionAnnouncer runs={runs} requestAlert={alert} isRequestPending={isRequestPending} />
  }
  const region = () => screen.getByRole('status')
  const other = makeLiveRun({ id: OTHER_RUN, shortId: 'c3d4' })

  it('announces a new answerable request of any run, once, from the stream, reading no text', () => {
    render(<Region runs={[other]} />)
    act(() => emit(makeLiveRequestEvent({ runId: OTHER_RUN })))
    expect(region()).toHaveTextContent('Session c3d4 has a request: answer here or in the terminal')
    expect(region()).not.toHaveTextContent('Edit src/app.ts')
    const spoken = region().firstChild
    act(() => emit(makeLiveRequestEvent({ runId: OTHER_RUN })))
    expect(region().firstChild).toBe(spoken)
  })

  it('stays silent for a request that is not answerable, and for a malformed event', () => {
    render(<Region runs={[other]} />)
    act(() => {
      emit(makeLiveRequestEvent({ runId: OTHER_RUN, answerable: false }))
      emit(makeLiveRequestChange('terminal', { runId: OTHER_RUN }))
      emit({ id: 'not a uuid', runId: OTHER_RUN, state: 'pending', answerable: true })
      emit(null)
    })
    expect(region()).toBeEmptyDOMElement()
  })

  it('drops a queued alert whose request left pending', async () => {
    const run = makeLiveRun({ id: LIVE_RUN_UUID, shortId: 'a1b2' })
    render(<Region runs={[other, run]} />)
    act(() => {
      emit(makeLiveRequestEvent({ runId: OTHER_RUN }))
      emit(makeLiveRequestEvent({ id: LIVE_REQUEST_UUID_2, runId: LIVE_RUN_UUID }))
    })
    expect(region()).toHaveTextContent('Session c3d4 has a request')
    act(() => emit(makeLiveRequestChange('terminal', { id: LIVE_REQUEST_UUID_2, runId: LIVE_RUN_UUID })))
    await pass(10_000)
    expect(region()).toHaveTextContent('Session c3d4 has a request')
  })
})

describe('LiveScreen wiring (AC-15)', () => {
  const focused = makeLiveRun({ id: LIVE_RUN_UUID, shortId: 'a1b2' })
  const other = makeLiveRun({ id: OTHER_RUN, shortId: 'c3d4' })

  beforeEach(() => {
    vi.useRealTimers()
    get.mockImplementation(async (url: string) => {
      if (url === '/api/live') return { data: { data: makeLiveSnapshot({ runs: [focused, other], specs: [] }) } }
      if (url.endsWith('/requests')) return { data: { data: { requests: [] } } }
      return { data: { data: { events: [], nextBefore: null } } }
    })
  })

  const requestLists = () => get.mock.calls.map(([url]) => url).filter((url) => url.endsWith('/requests'))

  it('announces a request on a session out of focus, and lists the requests of the focused one only', async () => {
    renderWithProviders(<LiveScreen />, { routerProps: { initialEntries: [`/live?session=${focused.shortId}`] } })
    await screen.findByRole('navigation', { name: 'Sessions' })
    await waitFor(() => expect(requestLists()).toEqual([`/api/live/runs/${focused.id}/requests`]))
    act(() => emit(makeLiveRequestEvent({ runId: OTHER_RUN })))
    expect(screen.getByTestId('live-announcer')).toHaveTextContent('Session c3d4 has a request: answer here or in the terminal')
    expect(screen.getByTestId('live-announcer')).not.toHaveTextContent('Edit src/app.ts')
    expect(requestLists()).toHaveLength(1)
  })
})
