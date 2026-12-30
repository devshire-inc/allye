import { act, cleanup, renderHook } from '@testing-library/react'
import { AxiosError, AxiosHeaders, CanceledError, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RefreshTimeoutError } from '@/lib/token-refresh'
import api from '@/services/api'
import { LIVE_REQUEST_UUID, LIVE_REQUEST_UUID_2, makeLiveRequestSecret, makePermissionRequest } from '@/test/fixtures/live-requests'
import type { LiveRequest, LiveRequestDecision, LiveRequestSecret } from '@/types/live.types'

import { useDecide } from '../use-decide'

// AC-07, AC-19: one decision per submit under a synchronous lock, and a specific result for every expected failure.
// Rendered with no QueryClientProvider on purpose: the hook holds nothing in a mutation cache.

const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }))

vi.mock('@/services/api', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
vi.mock('@/services/logger.service', () => ({ Logger: logger }))

const post = vi.mocked(api.post)
const SECRET = makeLiveRequestSecret()
const ALLOW: LiveRequestDecision = { behavior: 'allow' }
const pendingRow = (over: Partial<LiveRequest> = {}) => makePermissionRequest({ id: LIVE_REQUEST_UUID, state: 'pending', answerable: true, ...over })
const accepted = (id = LIVE_REQUEST_UUID) => ({ data: { id, state: 'answered' } })

beforeEach(() => {
  post.mockReset()
  logger.error.mockReset()
  logger.warn.mockReset()
})
afterEach(cleanup)

describe('useDecide: the in-flight lock (AC-19)', () => {
  it('sends one request for two submits in the same tick and reports it sent', async () => {
    post.mockResolvedValue(accepted())
    const { result } = renderHook(() => useDecide(pendingRow(), () => SECRET))

    await act(async () => {
      void result.current.submit(ALLOW)
      await result.current.submit(ALLOW)
    })

    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith(`/api/live/requests/${LIVE_REQUEST_UUID}/decision`, { hash: SECRET.hash, nonce: SECRET.nonce, decision: ALLOW }, { headers: { 'x-device-name': 'web' } })
    expect(result.current.outcome).toEqual({ kind: 'sent' })
    expect(result.current.submitting).toBe(false)
  })

  it('keeps the request single while it is in flight, reports submitting and releases the lock when it settles', async () => {
    let settle: (value: unknown) => void = () => undefined
    post.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)))
    const { result } = renderHook(() => useDecide(pendingRow(), () => SECRET))

    let first: Promise<void> = Promise.resolve()
    act(() => {
      first = result.current.submit(ALLOW)
    })
    expect(result.current.submitting).toBe(true)
    expect(result.current.outcome).toBeNull()

    await act(() => result.current.submit({ behavior: 'deny' }))
    expect(post).toHaveBeenCalledTimes(1)

    await act(async () => {
      settle(accepted())
      await first
    })
    expect(result.current.submitting).toBe(false)
    expect(result.current.outcome).toEqual({ kind: 'sent' })

    post.mockResolvedValueOnce(accepted())
    await act(() => result.current.submit(ALLOW))
    expect(post).toHaveBeenCalledTimes(2)
  })
})

const decisionConfig = () => ({ url: `/api/live/requests/${LIVE_REQUEST_UUID}/decision`, method: 'post', headers: new AxiosHeaders() }) as InternalAxiosRequestConfig

/** A rejection as axios gives it: `message` is the `error.message` of the global error body. */
function apiError(status: number, message: unknown, headers: Record<string, string> = {}): AxiosError {
  const config = decisionConfig()
  const response = { status, statusText: '', config, headers: new AxiosHeaders(headers), data: { requestId: 'req-1', error: { statusCode: status, message } } }
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, undefined, response)
}

const coded = (code: string, extra: Record<string, unknown> = {}) => ({ code, message: `server text for ${code}`, ...extra })

async function submitAgainst(rejection: unknown) {
  post.mockRejectedValueOnce(rejection)
  const { result } = renderHook(() => useDecide(pendingRow(), () => SECRET))
  await act(() => result.current.submit(ALLOW))
  return result.current.outcome
}

describe('useDecide: expected API errors (AC-07)', () => {
  it.each([
    ['interactive_session_required', 403, 'This session cannot answer requests. Sign in to Allye on the web, desktop or mobile app, or answer in the terminal.'],
    ['hash_mismatch', 409, 'This request changed after it was shown. Answer in the terminal.'],
    ['nonce_mismatch', 403, 'This answer could not be verified. Reload and try again, or answer in the terminal.'],
    ['request_locked', 423, 'This request is locked after too many failed attempts. Answer in the terminal.'],
    ['invalid_answer', 400, 'This answer does not fit the question. Check your choices and try again.'],
    ['invalid_request', 400, 'This answer could not be read. Check it and try again.'],
    ['option_not_offered', 409, 'This option is no longer offered. Answer in the terminal.'],
    ['REAUTH_REQUIRED', 403, 'Confirm your password or MFA code again to continue.'],
    ['not_answerable', 409, 'This request can no longer be answered here. Answer in the terminal.'],
    ['not_found', 404, 'This request is no longer available. Answer in the terminal.'],
  ])('%s shows its own message, never the server text, and logs nothing', async (code, status, title) => {
    const outcome = await submitAgainst(apiError(status, coded(code)))

    expect(outcome).toEqual({ kind: 'error', error: { title, code, status, isUnexpected: false } })
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('no longer has copy for the retired high-risk code: it is an unexpected failure', async () => {
    const outcome = await submitAgainst(apiError(403, coded('risk_high_deny_only')))
    expect(outcome.kind === 'error' && outcome.error.title).not.toMatch(/high-risk/)
  })

  it.each(['terminal', 'allye'] as const)('409 already_answered by %s is a state, not an error', async (by) => {
    expect(await submitAgainst(apiError(409, coded('already_answered', { by })))).toEqual({ kind: 'lost', by })
    expect(logger.error).not.toHaveBeenCalled()
  })

  it.each([[{}], [{ by: 'someone' }], [{ by: 1 }]])('409 already_answered without a valid `by` never guesses who won: %j', async (extra) => {
    expect(await submitAgainst(apiError(409, coded('already_answered', extra)))).toEqual({
      kind: 'error',
      error: { title: 'This request was already answered', code: 'already_answered', status: 409, isUnexpected: false },
    })
  })

  it('410 expired is the expired outcome', async () => {
    expect(await submitAgainst(apiError(410, coded('expired')))).toEqual({ kind: 'expired' })
    expect(logger.error).not.toHaveBeenCalled()
  })
})

describe('useDecide: rate limits (AC-07)', () => {
  const limited = (seconds: number) => ({
    kind: 'error',
    retryAfter: seconds,
    error: { title: `Too many answers, try again in ${seconds} s.`, code: 'rate_limited', status: 429, isUnexpected: false },
  })

  it('reads the wait from the coded body first', async () => {
    expect(await submitAgainst(apiError(429, coded('rate_limited', { retryAfter: 12 }), { 'Retry-After': '40' }))).toEqual(limited(12))
  })

  it('falls back to the Retry-After header', async () => {
    expect(await submitAgainst(apiError(429, coded('rate_limited'), { 'Retry-After': '40' }))).toEqual(limited(40))
  })

  it('treats a 429 of the global throttle, which has no code, as the same limit', async () => {
    expect(await submitAgainst(apiError(429, 'ThrottlerException: Too Many Requests', { 'Retry-After': '7' }))).toEqual(limited(7))
    expect(logger.error).not.toHaveBeenCalled()
  })

  it.each([
    ['no wait at all', coded('rate_limited'), {}],
    ['a date header', coded('rate_limited'), { 'Retry-After': 'Fri, 30 Oct 2026 12:00:00 GMT' }],
    ['a zero wait', coded('rate_limited', { retryAfter: 0 }), {}],
    ['a text wait', coded('rate_limited', { retryAfter: 'soon' }), {}],
  ])('has no number to show with %s', async (_name, body, headers) => {
    expect(await submitAgainst(apiError(429, body, headers))).toEqual({
      kind: 'error',
      error: { title: 'Too many answers, try again in a moment.', code: 'rate_limited', status: 429, isUnexpected: false },
    })
  })
})

describe('useDecide: state keyed by request id (AC-19)', () => {
  const OTHER = pendingRow({ id: LIVE_REQUEST_UUID_2 })
  const render = () => renderHook(({ request }) => useDecide(request, () => SECRET), { initialProps: { request: pendingRow() } })

  it('discards the outcome when the request changes, and it stays gone on the way back', async () => {
    post.mockRejectedValueOnce(apiError(423, coded('request_locked')))
    const { result, rerender } = render()
    await act(() => result.current.submit(ALLOW))
    expect(result.current.outcome).toMatchObject({ kind: 'error' })

    rerender({ request: OTHER })
    expect(result.current.outcome).toBeNull()

    rerender({ request: pendingRow() })
    expect(result.current.outcome).toBeNull()
  })

  it('a response that arrives after the request changed writes nothing into the new request', async () => {
    let settleOld: (value: unknown) => void = () => undefined
    post.mockReturnValueOnce(new Promise((resolve) => (settleOld = resolve)))
    const { result, rerender } = render()
    let old: Promise<void> = Promise.resolve()
    act(() => {
      old = result.current.submit(ALLOW)
    })

    rerender({ request: OTHER })
    expect(result.current.submitting).toBe(false)

    await act(async () => {
      settleOld(accepted())
      await old
    })
    expect(result.current.outcome).toBeNull()
  })

  it("an old response leaves the new request's own state alone, and the old request's lock does not hold the new one", async () => {
    let rejectOld: (reason: unknown) => void = () => undefined
    post.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectOld = reject)))
    const { result, rerender } = render()
    let old: Promise<void> = Promise.resolve()
    act(() => {
      old = result.current.submit(ALLOW)
    })

    rerender({ request: OTHER })
    post.mockResolvedValueOnce(accepted(LIVE_REQUEST_UUID_2))
    await act(() => result.current.submit({ behavior: 'deny' }))
    expect(post).toHaveBeenCalledTimes(2)
    expect(result.current.outcome).toEqual({ kind: 'sent' })

    await act(async () => {
      rejectOld(apiError(409, coded('already_answered', { by: 'terminal' })))
      await old
    })
    expect(result.current.outcome).toEqual({ kind: 'sent' })
  })

  describe('coming back to a request still in flight', () => {
    async function awayAndBack() {
      let resolveCall: (value: unknown) => void = () => undefined
      let rejectCall: (reason: unknown) => void = () => undefined
      post.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          resolveCall = resolve
          rejectCall = reject
        }),
      )
      const view = render()
      let call: Promise<void> = Promise.resolve()
      act(() => {
        call = view.result.current.submit(ALLOW)
      })
      view.rerender({ request: OTHER })
      expect(view.result.current.submitting).toBe(false)
      view.rerender({ request: pendingRow() })
      return { ...view, call: () => call, resolveCall, rejectCall }
    }

    it('reads as submitting again, and a click sends nothing', async () => {
      const { result, resolveCall, call } = await awayAndBack()

      expect(result.current.submitting).toBe(true)
      expect(result.current.outcome).toBeNull()
      await act(() => result.current.submit(ALLOW))
      expect(post).toHaveBeenCalledTimes(1)

      await act(async () => {
        resolveCall(accepted())
        await call()
      })
    })

    it('a 200 shows sent', async () => {
      const { result, resolveCall, call } = await awayAndBack()

      await act(async () => {
        resolveCall(accepted())
        await call()
      })

      expect(result.current.outcome).toEqual({ kind: 'sent' })
      expect(result.current.submitting).toBe(false)
    })

    it('a rejection shows the error', async () => {
      const { result, rejectCall, call } = await awayAndBack()

      await act(async () => {
        rejectCall(apiError(423, coded('request_locked')))
        await call()
      })

      expect(result.current.outcome).toMatchObject({ kind: 'error', error: { code: 'request_locked' } })
      expect(result.current.submitting).toBe(false)
    })
  })
})

describe('useDecide: a changed answer after an unknown result (BR-05)', () => {
  const CHANGED = 'An earlier answer was already accepted, so this change was not sent.'
  const lostToAllye = () => apiError(409, coded('already_answered', { by: 'allye' }))
  const deny: LiveRequestDecision = { behavior: 'deny' }
  const hook = () => renderHook(() => useDecide(pendingRow(), () => SECRET))

  it.each([
    ['a network failure', () => post.mockRejectedValueOnce(new AxiosError('Network Error', AxiosError.ERR_NETWORK))],
    ['a 5xx', () => post.mockRejectedValueOnce(apiError(503, coded('boom')))],
    ['a 200 that does not parse', () => post.mockResolvedValueOnce({ data: { nonsense: true } })],
    ['a cancelled call', () => post.mockRejectedValueOnce(new CanceledError('canceled'))],
    ['a timeout', () => post.mockRejectedValueOnce(new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED', decisionConfig()))],
    ['a refresh timeout', () => post.mockRejectedValueOnce(new RefreshTimeoutError('refresh timed out'))],
    ['a session outage', () => post.mockRejectedValueOnce(apiError(503, coded('MFA_CHECK_UNAVAILABLE')))],
  ])('after %s, a 409 by allye says the change was not sent, never sent', async (_name, firstAttempt) => {
    firstAttempt()
    post.mockRejectedValueOnce(lostToAllye())
    const { result } = hook()

    await act(() => result.current.submit(ALLOW))
    await act(() => result.current.submit(deny))

    expect(result.current.outcome).toEqual({ kind: 'error', error: { title: CHANGED, code: 'already_answered', status: 409, isUnexpected: false } })
  })

  it('stays marked through a known failure in between: the earlier result is still unknown', async () => {
    post.mockRejectedValueOnce(new AxiosError('Network Error', AxiosError.ERR_NETWORK))
    post.mockRejectedValueOnce(apiError(429, coded('rate_limited')))
    post.mockRejectedValueOnce(lostToAllye())
    const { result } = hook()

    await act(() => result.current.submit(ALLOW))
    await act(() => result.current.submit(deny))
    await act(() => result.current.submit(deny))

    expect(result.current.outcome).toMatchObject({ kind: 'error', error: { title: CHANGED } })
  })

  it('a known failure leaves nothing unknown, so a 409 by allye stays the plain lost state', async () => {
    post.mockRejectedValueOnce(apiError(400, coded('invalid_answer')))
    post.mockRejectedValueOnce(lostToAllye())
    const { result } = hook()

    await act(() => result.current.submit(ALLOW))
    await act(() => result.current.submit(deny))

    expect(result.current.outcome).toEqual({ kind: 'lost', by: 'allye' })
  })

  it('a replay that confirms the first attempt ends the unknown', async () => {
    post.mockRejectedValueOnce(new AxiosError('Network Error', AxiosError.ERR_NETWORK))
    post.mockResolvedValueOnce(accepted())
    post.mockRejectedValueOnce(lostToAllye())
    const { result } = hook()

    await act(() => result.current.submit(ALLOW))
    await act(() => result.current.submit(ALLOW))
    await act(() => result.current.submit(deny))

    expect(result.current.outcome).toEqual({ kind: 'lost', by: 'allye' })
  })

  it('a terminal win after an unknown result is still the terminal', async () => {
    post.mockRejectedValueOnce(new AxiosError('Network Error', AxiosError.ERR_NETWORK))
    post.mockRejectedValueOnce(apiError(409, coded('already_answered', { by: 'terminal' })))
    const { result } = hook()

    await act(() => result.current.submit(ALLOW))
    await act(() => result.current.submit(deny))

    expect(result.current.outcome).toEqual({ kind: 'lost', by: 'terminal' })
  })

  it('the mark belongs to its request: another request keeps the plain lost state', async () => {
    post.mockRejectedValueOnce(new AxiosError('Network Error', AxiosError.ERR_NETWORK))
    post.mockRejectedValueOnce(lostToAllye())
    const { result, rerender } = renderHook(({ request }) => useDecide(request, () => SECRET), { initialProps: { request: pendingRow() } })

    await act(() => result.current.submit(ALLOW))
    rerender({ request: pendingRow({ id: LIVE_REQUEST_UUID_2 }) })
    await act(() => result.current.submit(deny))

    expect(result.current.outcome).toEqual({ kind: 'lost', by: 'allye' })
  })
})

describe('useDecide: retry of the same decision (AC-19)', () => {
  const QUESTION: LiveRequestDecision = { answers: [{ q: 0, picks: [1], other: 'throwaway text' }] }
  const bodies = () => post.mock.calls.map(([, body]) => JSON.stringify(body))

  it('sends a byte-identical body after a lost response and treats the replay as the original result', async () => {
    post.mockRejectedValueOnce(new AxiosError('Network Error', AxiosError.ERR_NETWORK))
    post.mockResolvedValueOnce(accepted())
    const { result } = renderHook(() => useDecide(pendingRow(), () => SECRET))

    await act(() => result.current.submit(QUESTION))
    expect(result.current.outcome).toMatchObject({ kind: 'error' })
    await act(() => result.current.submit(QUESTION))

    expect(bodies()).toHaveLength(2)
    expect(bodies()[1]).toBe(bodies()[0])
    expect(result.current.outcome).toEqual({ kind: 'sent' })
  })

  it('clears the failure while the retry is in flight, so no old error shows beside it', async () => {
    let settle: (value: unknown) => void = () => undefined
    post.mockRejectedValueOnce(apiError(500, coded('boom')))
    post.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)))
    const { result } = renderHook(() => useDecide(pendingRow(), () => SECRET))
    await act(() => result.current.submit(ALLOW))

    let retry: Promise<void> = Promise.resolve()
    act(() => {
      retry = result.current.submit(ALLOW)
    })
    expect(result.current.submitting).toBe(true)
    expect(result.current.outcome).toBeNull()

    await act(async () => {
      settle(accepted())
      await retry
    })
    expect(result.current.outcome).toEqual({ kind: 'sent' })
  })

  it.each([
    ['the secret is gone', pendingRow(), () => undefined],
    ['the request left pending', pendingRow({ state: 'answered' }), () => SECRET],
    ['the request is not answerable', pendingRow({ answerable: false }), () => SECRET],
  ])('sends nothing when %s, also on a retry, and says it cannot be answered', async (_name, later, laterSecret) => {
    post.mockRejectedValueOnce(new AxiosError('Network Error', AxiosError.ERR_NETWORK))
    const { result, rerender } = renderHook(({ request, secretOf }) => useDecide(request, secretOf), {
      initialProps: { request: pendingRow(), secretOf: (() => SECRET) as (id: string) => LiveRequestSecret | undefined },
    })
    await act(() => result.current.submit(ALLOW))
    expect(post).toHaveBeenCalledTimes(1)

    rerender({ request: later, secretOf: laterSecret })
    await act(() => result.current.submit(ALLOW))

    expect(post).toHaveBeenCalledTimes(1)
    expect(result.current.outcome).toEqual({
      kind: 'error',
      error: { title: 'This request can no longer be answered here. Answer in the terminal.', code: 'not_answerable', isUnexpected: false },
    })
  })
})

describe('useDecide: secrets stay out of what it returns and logs', () => {
  const FREE_TEXT = 'throwaway free text'
  /** The axios error of a real call: its config still holds the body until `decide()` scrubs it. */
  const withBody = <T extends AxiosError>(error: T) => {
    if (error.config) error.config.data = JSON.stringify({ hash: SECRET.hash, nonce: SECRET.nonce, decision: { behavior: 'deny', message: FREE_TEXT } })
    return error
  }

  it.each([
    ['a 500', 'error', () => apiError(500, coded('boom'))],
    ['an unknown code', 'error', () => apiError(400, coded('brand_new_code'))],
    ['a network failure', 'warn', () => new AxiosError('Network Error', AxiosError.ERR_NETWORK, decisionConfig())],
    ['a timeout', 'warn', () => new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED', decisionConfig())],
    ['a session outage', 'warn', () => apiError(503, coded('AUTH_REFRESH_UNAVAILABLE'))],
  ] as const)('%s logs one %s with no hash, nonce or free text, and none in the outcome', async (_name, level, rejection) => {
    post.mockRejectedValueOnce(withBody(rejection()))
    const { result } = renderHook(() => useDecide(pendingRow(), () => SECRET))
    await act(() => result.current.submit({ behavior: 'deny', message: FREE_TEXT }))

    expect(logger[level]).toHaveBeenCalledTimes(1)
    expect(logger[level === 'warn' ? 'error' : 'warn']).not.toHaveBeenCalled()
    // An Error's message is not enumerable, so it is spelled out to be scanned too.
    const readable = (_key: string, value: unknown) => (value instanceof Error ? { name: value.name, message: value.message } : value)
    const seen = JSON.stringify([result.current, logger.error.mock.calls, logger.warn.mock.calls], readable)
    for (const secret of [SECRET.hash, SECRET.nonce, FREE_TEXT]) expect(seen).not.toContain(secret)
  })
})

describe('useDecide: failures that are nobody\'s bug (AC-07, ALY-280)', () => {
  it.each([
    ['a network failure', () => new AxiosError('Network Error', AxiosError.ERR_NETWORK, decisionConfig())],
    ['a timeout', () => new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED', decisionConfig())],
    ['a browser abort', () => new AxiosError('Request aborted', 'ECONNABORTED', decisionConfig())],
    ['a refresh that timed out behind the call', () => new RefreshTimeoutError('refresh timed out')],
  ])('%s keeps the decision text, not the shared copy, and logs one warning', async (_name, rejection) => {
    expect(await submitAgainst(rejection())).toEqual({
      kind: 'error',
      error: { title: 'Could not reach Allye to confirm this answer. Check your connection and try again.', isUnexpected: false },
    })
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('a session outage keeps the shared copy and logs one warning, not a second log as an unknown failure', async () => {
    expect(await submitAgainst(apiError(503, coded('AUTH_REFRESH_UNAVAILABLE')))).toEqual({
      kind: 'error',
      error: {
        title: "We couldn't confirm your session.",
        message: 'Try again in a moment.',
        code: 'AUTH_REFRESH_UNAVAILABLE',
        status: 503,
        isUnexpected: false,
      },
    })
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.error).not.toHaveBeenCalled()
  })
})

describe('useDecide: unexpected failures (AC-07)', () => {
  const GENERIC = { title: 'Something went wrong.', message: 'Please try again. If it keeps happening, reload the page.', isUnexpected: true }

  it('a 500 is generic and logged once, even with a known code', async () => {
    const outcome = await submitAgainst(apiError(500, coded('not_found')))

    expect(outcome).toMatchObject({ kind: 'error', error: { ...GENERIC, status: 500 } })
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an unknown code', coded('brand_new_code'), 'brand_new_code'],
    ['an inherited object key', coded('constructor'), 'constructor'],
    ['the validation pipe, whose message is not a code object', ['hash must be a string'], undefined],
  ])('a 4xx with %s is generic, not the server text, and logged once', async (_name, body, code) => {
    const outcome = await submitAgainst(apiError(400, body))

    expect(outcome).toMatchObject({ kind: 'error', error: { ...GENERIC, status: 400, code } })
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('a cancelled call reads like a lost connection and logs nothing', async () => {
    const outcome = await submitAgainst(new CanceledError('canceled'))

    expect(outcome).toEqual({
      kind: 'error',
      error: { title: 'Could not reach Allye to confirm this answer. Check your connection and try again.', isUnexpected: false },
    })
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('a 200 body that does not parse is generic and logged once: the decision may have landed, so a retry stays open', async () => {
    post.mockResolvedValueOnce({ data: { nonsense: true } })
    const { result } = renderHook(() => useDecide(pendingRow(), () => SECRET))
    await act(() => result.current.submit(ALLOW))

    expect(result.current.outcome).toMatchObject({ kind: 'error', error: GENERIC })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(result.current.submitting).toBe(false)
  })
})
