import type { ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLiveRequests, type UseLiveRequestsResult } from '@/hooks/use-live-requests'
import { LIVE_COALESCE_WINDOW_MS } from '@/hooks/use-live-realtime'
import { queryKeys } from '@/lib/query-keys'
import api from '@/services/api'
import { Logger } from '@/services/logger.service'
import { createTestQueryClient } from '@/test/query-client'
import {
  LIVE_REQUEST_UUID,
  LIVE_REQUEST_UUID_2,
  LIVE_RUN_UUID,
  makeBashOptionsRequest,
  makeHighRiskRequest,
  makeLiveRequestChange,
  makeLiveRequestEvent,
  makeLiveRequestSecret,
  makePermissionRequest,
  makeQuestionRequest,
  makeWriteOptionsRequest,
} from '@/test/fixtures/live-requests'
import type { LiveRequest, LiveRequestWire } from '@/types/live.types'

const sse = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  connection: null as ((event: 'open' | 'error') => void) | null,
  connected: true,
}))

vi.mock('@/lib/sse-service', () => ({
  sseService: {
    on: (name: string, cb: (payload: unknown) => void) => sse.handlers.set(name, cb),
    off: (name: string) => sse.handlers.delete(name),
    isConnected: () => sse.connected,
    onConnectionChange: (cb: (event: 'open' | 'error') => void) => {
      sse.connection = cb
      return () => {
        sse.connection = null
      }
    },
  },
}))
vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

const { toast } = await import('sonner')
const get = vi.mocked(api.get)
const OTHER_RUN = '4a3d0b2f-6c8e-4d9f-a012-3b4c5d6e7f80'

const reply = (requests: unknown[]) => get.mockResolvedValueOnce({ data: { data: { requests } } } as never)
const fail = (status: number) => get.mockRejectedValueOnce({ response: { status } })
const emit = (payload: unknown) => sse.handlers.get('request')?.(payload)
// A setTimeout(0) set while a fake timer fires runs 1 ms later, and that is how react-query notifies: 5 ms covers it.
const settle = () => act(() => vi.advanceTimersByTimeAsync(5))
const flush = async () => {
  await act(() => vi.advanceTimersByTimeAsync(LIVE_COALESCE_WINDOW_MS))
  await settle()
}

function setup(runId: string | null = LIVE_RUN_UUID) {
  const queryClient = createTestQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  const set = vi.spyOn(queryClient, 'setQueryData')
  const hook = renderHook(({ id }: { id: string | null }) => useLiveRequests(id), { wrapper, initialProps: { id: runId } })
  const cached = () => queryClient.getQueryData<{ requests: LiveRequest[] }>(queryKeys.live.requests(LIVE_RUN_UUID))
  return { queryClient, hook, set, cached, result: (): UseLiveRequestsResult => hook.result.current }
}

async function ready(rows: LiveRequestWire[] = [makePermissionRequest()]) {
  reply(rows)
  const context = setup()
  await settle()
  return context
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  get.mockReset()
  sse.handlers.clear()
  sse.connection = null
  sse.connected = true
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useLiveRequests: the list', () => {
  it('reads the requests of the run, without nonce or hash, once', async () => {
    const { result } = await ready([makeQuestionRequest(), makePermissionRequest({ id: LIVE_REQUEST_UUID_2 }), makeHighRiskRequest({ id: OTHER_RUN })])
    expect(result().available).toBe(true)
    expect(result().requests.map((r) => r.kind)).toEqual(['question', 'permission', 'permission'])
    for (const row of result().requests) {
      expect(row).not.toHaveProperty('nonce')
      expect(row).not.toHaveProperty('hash')
    }
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith(`/api/live/runs/${LIVE_RUN_UUID}/requests`)
  })

  it('gives the secret of a pending request through secretOf only', async () => {
    const { result } = await ready()
    expect(result().secretOf(LIVE_REQUEST_UUID)).toEqual(makeLiveRequestSecret())
  })

  it('identifies a pending row without a secret: secretOf is undefined when the nonce or the hash is absent', async () => {
    const noNonce = makePermissionRequest({ nonce: undefined })
    const noHash = makePermissionRequest({ id: LIVE_REQUEST_UUID_2, hash: undefined })
    const { result } = await ready([noNonce, noHash])
    expect(result().requests).toHaveLength(2)
    expect(result().secretOf(noNonce.id)).toBeUndefined()
    expect(result().secretOf(noHash.id)).toBeUndefined()
  })

  it('fetches nothing and subscribes to nothing without a run', async () => {
    const { result } = setup(null)
    await settle()
    expect(get).not.toHaveBeenCalled()
    expect(sse.handlers.size).toBe(0)
    expect(result().available).toBe(false)
    expect(result().requests).toEqual([])
  })
})

describe('useLiveRequests: an API without requests (AC-13)', () => {
  it('a 404 gives available false, with one call, no retry, no toast and no log', async () => {
    const warn = vi.spyOn(Logger, 'warn')
    const failed = vi.spyOn(Logger, 'error')
    fail(404)
    const { result } = setup()
    await settle()
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(result().available).toBe(false)
    expect(result().requests).toEqual([])
    expect(get).toHaveBeenCalledTimes(1)
    expect(toast).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(failed).not.toHaveBeenCalled()
  })

  it('a 404 after a success hides the rows and forgets the secrets', async () => {
    const { result } = await ready()
    fail(404)
    act(() => sse.handlers.get('live.resync')?.({}))
    await settle()
    expect(result().available).toBe(false)
    expect(result().requests).toEqual([])
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })
})

describe('useLiveRequests: any other list failure', () => {
  it.each([500, 403, 429])('a first %i stays unavailable, with no toast and one log that names no request data', async (status) => {
    const warn = vi.spyOn(Logger, 'warn')
    fail(status)
    const { result } = setup()
    await settle()
    expect(result().available).toBe(false)
    expect(get).toHaveBeenCalledTimes(1)
    expect(toast).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain(LIVE_RUN_UUID)
  })

  it('keeps the last data and the secrets', async () => {
    const { result } = await ready()
    const before = result().requests
    fail(500)
    act(() => sse.handlers.get('live.resync')?.({}))
    await settle()
    expect(result().available).toBe(true)
    expect(result().requests).toEqual(before)
    expect(result().secretOf(LIVE_REQUEST_UUID)).toEqual(makeLiveRequestSecret())
  })

  it('a 200 with no list stays unavailable and raises nothing', async () => {
    get.mockResolvedValueOnce({ data: '<html>' } as never)
    const { result } = setup()
    await settle()
    expect(result().available).toBe(false)
    expect(toast).not.toHaveBeenCalled()
  })
})

describe('useLiveRequests: secrets', () => {
  it('wipes the secrets on a run change', async () => {
    const { hook, result } = await ready()
    const { secretOf } = result()
    reply([])
    hook.rerender({ id: OTHER_RUN })
    await settle()
    expect(secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })

  it('wipes the secrets on unmount', async () => {
    const { hook, result } = await ready()
    const { secretOf } = result()
    hook.unmount()
    expect(secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })

  it('keeps no secret from a response of the previous run that lands after the switch', async () => {
    let answer: (value: unknown) => void = () => undefined
    get.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never)
    const { hook, result } = setup()
    await settle()
    reply([])
    hook.rerender({ id: OTHER_RUN })
    await settle()
    answer({ data: { data: { requests: [makePermissionRequest()] } } })
    await settle()
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })

  it('drops a secret on request', async () => {
    const { result } = await ready()
    act(() => result().dropSecret(LIVE_REQUEST_UUID))
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })

  it('wipes a secret as soon as the event says the request left pending, before any write', async () => {
    const { result, set } = await ready()
    emit(makeLiveRequestChange('answered'))
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
    expect(set).not.toHaveBeenCalled()
  })

  it('wipes a secret when a list says the request left pending', async () => {
    const { result } = await ready()
    reply([makePermissionRequest({ state: 'terminal', phrase: null, nonce: undefined, hash: undefined })])
    act(() => sse.handlers.get('live.resync')?.({}))
    await settle()
    expect(result().requests[0].state).toBe('terminal')
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })

  it('never keeps a secret on a non-pending or a not-answerable row', async () => {
    const { result } = await ready([
      makePermissionRequest({ state: 'expired' }),
      makePermissionRequest({ id: LIVE_REQUEST_UUID_2, answerable: false }),
    ])
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
    expect(result().secretOf(LIVE_REQUEST_UUID_2)).toBeUndefined()
  })

  it('takes the secret from the event and re-renders with it even when the row did not change', async () => {
    const row = makePermissionRequest({ nonce: undefined, hash: undefined })
    const { result, cached } = await ready([row])
    const before = result().requests
    expect(result().secretOf(row.id)).toBeUndefined()
    emit(makeLiveRequestEvent())
    await flush()
    expect(result().secretOf(row.id)).toEqual(makeLiveRequestSecret())
    expect(result().requests).not.toBe(before)
    expect(JSON.stringify(cached())).not.toContain(makeLiveRequestSecret().nonce)
  })

  it('leaves no nonce or hash in the query data, from the list or from an event', async () => {
    const { cached } = await ready()
    emit(makeLiveRequestEvent())
    await flush()
    const data = JSON.stringify(cached())
    expect(data).not.toContain(makeLiveRequestSecret().nonce)
    expect(data).not.toContain(makeLiveRequestSecret().hash)
  })
})

describe('useLiveRequests: the request event', () => {
  it('patches the cache coalesced: one write per window, whatever the burst', async () => {
    const { result, set } = await ready([makePermissionRequest(), makeQuestionRequest({ id: LIVE_REQUEST_UUID_2 })])
    emit(makeLiveRequestChange('answered'))
    emit(makeLiveRequestChange('delivered'))
    emit(makeLiveRequestChange('expired', { id: LIVE_REQUEST_UUID_2 }))
    await act(() => vi.advanceTimersByTimeAsync(LIVE_COALESCE_WINDOW_MS - 1))
    expect(set).not.toHaveBeenCalled()
    await settle()
    expect(set).toHaveBeenCalledTimes(1)
    expect(result().requests.map((r) => r.state)).toEqual(['delivered', 'expired'])
    emit(makeLiveRequestChange('delivered'))
    await flush()
    expect(set).toHaveBeenCalledTimes(2)
  })

  it('clears the texts when a request leaves pending, as the API does', async () => {
    const { result } = await ready([makePermissionRequest(), makeQuestionRequest({ id: LIVE_REQUEST_UUID_2 })])
    emit(makeLiveRequestChange('terminal'))
    emit(makeLiveRequestChange('terminal', { id: LIVE_REQUEST_UUID_2 }))
    await flush()
    expect(result().requests[0].phrase).toBeNull()
    expect(result().requests[1].questions).toBeNull()
  })

  it('drops options and optionsPartial when a request leaves pending (ALY-291 AC-13)', async () => {
    const { result } = await ready([makeWriteOptionsRequest()])
    expect(result().requests[0].options).toHaveLength(3)
    emit(makeLiveRequestChange('answered'))
    await flush()
    expect(result().requests[0].options).toBeUndefined()
    expect(result().requests[0].optionsPartial).toBeUndefined()
  })

  it('keeps options in the cache without a nonce or hash while pending', async () => {
    const { result } = await ready([makeBashOptionsRequest()])
    expect(result().requests[0].options).toHaveLength(3)
    expect(JSON.stringify(result().requests)).not.toContain('ab'.repeat(16))
  })

  it('keeps `answerable` as listed when a later change forces it false on the wire', async () => {
    const { result } = await ready()
    emit(makeLiveRequestChange('answered'))
    await flush()
    expect(result().requests[0].answerable).toBe(true)
  })

  it('applies the fields of a pending event to a known row', async () => {
    const { result } = await ready()
    emit(makeLiveRequestEvent({ answerable: false, nonce: undefined, hash: undefined, expiresAt: '2026-10-30T12:05:00.000Z' }))
    await flush()
    expect(result().requests[0].answerable).toBe(false)
    expect(result().requests[0].expiresAt).toBe('2026-10-30T12:05:00.000Z')
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })

  it('never moves a request back to pending, nor brings its secret back', async () => {
    const { result } = await ready()
    emit(makeLiveRequestChange('answered'))
    await flush()
    emit(makeLiveRequestEvent())
    await flush()
    expect(result().requests[0].state).toBe('answered')
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })

  it('a slower list that still says pending does not move it back either', async () => {
    const { result } = await ready()
    let answer: (value: unknown) => void = () => undefined
    get.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)) as never)
    act(() => sse.handlers.get('live.resync')?.({}))
    await settle()
    emit(makeLiveRequestChange('delivered'))
    await flush()
    answer({ data: { data: { requests: [makePermissionRequest()] } } })
    await settle()
    expect(result().requests[0].state).toBe('delivered')
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })

  it('an unknown request refetches the list, coalesced, and its secret is held from the event', async () => {
    const { result } = await ready([])
    reply([makePermissionRequest()])
    emit(makeLiveRequestEvent())
    emit(makeLiveRequestEvent())
    expect(get).toHaveBeenCalledTimes(1)
    await flush()
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
    expect(result().requests).toHaveLength(1)
    expect(result().secretOf(LIVE_REQUEST_UUID)).toEqual(makeLiveRequestSecret())
  })

  it('an event with no list yet refetches it', async () => {
    fail(500)
    const { result } = setup()
    await settle()
    reply([makePermissionRequest()])
    emit(makeLiveRequestEvent())
    await flush()
    await settle()
    expect(result().available).toBe(true)
  })

  it('ignores an event of another run and a malformed event', async () => {
    const { result, set } = await ready()
    emit(makeLiveRequestChange('answered', { runId: OTHER_RUN }))
    emit(null)
    emit('x')
    emit({ id: 'x' })
    await flush()
    expect(set).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(1)
    expect(result().requests[0].state).toBe('pending')
    expect(result().secretOf(LIVE_REQUEST_UUID)).toEqual(makeLiveRequestSecret())
  })
})

describe('useLiveRequests: a state change refreshes the row (AC-05, AC-06)', () => {
  const answered = (over: Partial<LiveRequestWire> = {}) =>
    makePermissionRequest({
      state: 'answered',
      phrase: null,
      nonce: undefined,
      hash: undefined,
      decision: { summary: 'allow' },
      audit: [
        { event: 'opened', at: '2026-10-30T12:00:00.000Z', actor: 'plugin', device: null, latencyMs: null },
        { event: 'answered', at: '2026-10-30T12:00:20.000Z', actor: 'user', device: 'studio-laptop', latencyMs: 20_000 },
      ],
      ...over,
    })

  it('refetches once after a patch that changes the state, and takes the served audit and decision', async () => {
    const { result } = await ready()
    reply([answered()])
    emit(makeLiveRequestChange('answered'))
    await flush()
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
    expect(result().requests[0].audit.at(-1)?.actor).toBe('user')
    expect(result().requests[0].decision.summary).toBe('allow')
  })

  it('refetches once for a window, whatever the burst and however many rows moved', async () => {
    await ready([makePermissionRequest(), makeQuestionRequest({ id: LIVE_REQUEST_UUID_2 })])
    reply([answered()])
    emit(makeLiveRequestChange('answered'))
    emit(makeLiveRequestChange('delivered'))
    emit(makeLiveRequestChange('expired', { id: LIVE_REQUEST_UUID_2 }))
    await flush()
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('refetches once when one window holds a state change and an unknown request', async () => {
    await ready()
    reply([answered()])
    emit(makeLiveRequestChange('answered'))
    emit(makeLiveRequestEvent({ id: LIVE_REQUEST_UUID_2 }))
    await flush()
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('does not refetch for a patch that leaves the state as it was', async () => {
    await ready([answered()])
    emit(makeLiveRequestChange('answered'))
    await flush()
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('does not refetch for a pending event on a pending row', async () => {
    await ready()
    emit(makeLiveRequestEvent({ expiresAt: '2026-10-30T12:05:00.000Z' }))
    await flush()
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('does not refetch for an event behind the held state', async () => {
    await ready([answered({ state: 'delivered' })])
    emit(makeLiveRequestChange('answered'))
    await flush()
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('a refetch that still serves the request as pending brings neither the state nor the secret back', async () => {
    const { result, cached } = await ready()
    reply([makePermissionRequest()])
    emit(makeLiveRequestChange('answered'))
    await flush()
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
    expect(result().requests[0].state).toBe('answered')
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
    expect(JSON.stringify(cached())).not.toContain(makeLiveRequestSecret().nonce)
  })

  it('a refetch keeps no secret of a row it serves out of pending', async () => {
    const { result } = await ready()
    reply([answered({ ...makeLiveRequestSecret() })])
    emit(makeLiveRequestChange('answered'))
    await flush()
    await settle()
    expect(result().secretOf(LIVE_REQUEST_UUID)).toBeUndefined()
  })
})

describe('useLiveRequests: resync and stream reopen', () => {
  it('refetches on live.resync', async () => {
    await ready()
    reply([])
    act(() => sse.handlers.get('live.resync')?.({}))
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('refetches when the stream reopens after a drop, not on a first open', async () => {
    await ready()
    act(() => sse.connection?.('open'))
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
    reply([])
    act(() => sse.connection?.('error'))
    await settle()
    expect(get).toHaveBeenCalledTimes(1)
    act(() => sse.connection?.('open'))
    await settle()
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('stops listening on unmount and writes nothing afterwards', async () => {
    const { hook, set } = await ready()
    emit(makeLiveRequestChange('answered'))
    hook.unmount()
    await flush()
    expect(sse.handlers.size).toBe(0)
    expect(sse.connection).toBeNull()
    expect(set).not.toHaveBeenCalled()
  })
})
