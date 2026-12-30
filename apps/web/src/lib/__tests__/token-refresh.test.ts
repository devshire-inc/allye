import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  REFRESH_BUDGET_MS,
  REFRESH_DEADLINE_MS,
  RefreshDroppedError,
  RefreshTimeoutError,
  SESSION_REJECTED_STATUSES,
  SessionRejectedError,
  isSessionRejected,
  retryRefresh,
  shareTokenRefresh,
} from '../token-refresh'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('shareTokenRefresh', () => {
  it('runs one refresh for concurrent callers and hands them the same result', async () => {
    const pending = deferred<string>()
    const first = vi.fn(() => pending.promise)
    const second = vi.fn(async () => 'never')

    const results = Promise.all([shareTokenRefresh(first), shareTokenRefresh(second)])
    pending.resolve('tokens')

    await expect(results).resolves.toEqual(['tokens', 'tokens'])
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
  })

  it('never hands the failure of the joined refresh to a joiner: the joiner runs its own', async () => {
    const pending = deferred<string>()
    const owner = shareTokenRefresh(() => pending.promise)
    const joiner = shareTokenRefresh(async () => 'own tokens')

    pending.reject(new Error('owner timed out'))

    await expect(owner).rejects.toThrow('owner timed out')
    await expect(joiner).resolves.toBe('own tokens')
  })

  it('starts a new refresh once the last one settled', async () => {
    await shareTokenRefresh(async () => 'first')
    await expect(shareTokenRefresh(async () => 'second')).resolves.toBe('second')
  })
})

/** What a promise has done so far: lets a test read an outcome that may never come. */
function track<T>(promise: Promise<T>) {
  const seen: { status: 'pending' | 'resolved' | 'rejected'; value?: T; error?: unknown } = { status: 'pending' }
  promise.then(
    (value) => Object.assign(seen, { status: 'resolved', value }),
    (error) => Object.assign(seen, { status: 'rejected', error }),
  )
  return seen
}

const never = () => new Promise<string>(() => {})

describe('the flight deadline', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(REFRESH_DEADLINE_MS * 4)
    vi.useRealTimers()
  })

  it('ends a flight that hangs at the deadline with a RefreshTimeoutError, and not before', async () => {
    const owner = track(shareTokenRefresh(never))

    await vi.advanceTimersByTimeAsync(REFRESH_DEADLINE_MS - 1)
    expect(owner.status).toBe('pending')

    await vi.advanceTimersByTimeAsync(1)
    expect(owner.status).toBe('rejected')
    expect(owner.error).toBeInstanceOf(RefreshTimeoutError)
  })

  it('releases a queued joiner at the deadline: it runs its own start', async () => {
    const owner = track(shareTokenRefresh(never))
    const start = vi.fn(async () => 'own tokens')
    const joiner = track(shareTokenRefresh(start))

    await vi.advanceTimersByTimeAsync(REFRESH_DEADLINE_MS - 1)
    expect(joiner.status).toBe('pending')
    expect(start).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(owner.status).toBe('rejected')
    expect(joiner).toEqual({ status: 'resolved', value: 'own tokens' })
  })

  it('drops a late success from the view of a joiner', async () => {
    const hung = deferred<string>()
    const own = deferred<string>()
    const owner = track(shareTokenRefresh(() => hung.promise))
    const joiner = track(shareTokenRefresh(() => own.promise))

    await vi.advanceTimersByTimeAsync(REFRESH_DEADLINE_MS)
    hung.resolve('late tokens')
    await vi.advanceTimersByTimeAsync(0)
    expect(joiner.status).toBe('pending')

    own.resolve('own tokens')
    await vi.advanceTimersByTimeAsync(0)
    expect(owner.status).toBe('rejected')
    expect(joiner).toEqual({ status: 'resolved', value: 'own tokens' })
  })

  it('never lets an abandoned flight free the newer one: the next caller joins it', async () => {
    const hung = deferred<string>()
    const newer = deferred<string>()
    track(shareTokenRefresh(() => hung.promise))
    await vi.advanceTimersByTimeAsync(REFRESH_DEADLINE_MS)

    const second = track(shareTokenRefresh(() => newer.promise))
    hung.reject(new Error('abandoned, answered late'))
    await vi.advanceTimersByTimeAsync(0)

    const third = vi.fn(async () => 'third')
    const joiner = track(shareTokenRefresh(third))
    newer.resolve('newer tokens')
    await vi.advanceTimersByTimeAsync(0)

    expect(third).not.toHaveBeenCalled()
    expect(second).toEqual({ status: 'resolved', value: 'newer tokens' })
    expect(joiner).toEqual({ status: 'resolved', value: 'newer tokens' })
  })

  it('aborts the signal handed to start at the deadline, and only then', async () => {
    let signal!: AbortSignal
    track(
      shareTokenRefresh((flightSignal) => {
        signal = flightSignal
        return never()
      }),
    )

    await vi.advanceTimersByTimeAsync(REFRESH_DEADLINE_MS - 1)
    expect(signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
  })

  it('rejects with its own error even when start rejects at once on the abort', async () => {
    const owner = track(
      shareTokenRefresh(
        (signal) =>
          new Promise<string>((_, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
          }),
      ),
    )

    await vi.advanceTimersByTimeAsync(REFRESH_DEADLINE_MS)

    expect(owner.error).toBeInstanceOf(RefreshTimeoutError)
  })

  it('takes the deadline of the flight from its owner', async () => {
    const owner = track(shareTokenRefresh(never, 30_000))
    const joiner = track(shareTokenRefresh(async () => 'own tokens', 1000))

    await vi.advanceTimersByTimeAsync(29_999)
    expect(owner.status).toBe('pending')
    expect(joiner.status).toBe('pending')

    await vi.advanceTimersByTimeAsync(1)
    expect(owner.error).toBeInstanceOf(RefreshTimeoutError)
    expect(joiner).toEqual({ status: 'resolved', value: 'own tokens' })
  })

  it('leaves no timer behind once the flight settled', async () => {
    const owner = track(shareTokenRefresh(async () => 'tokens'))

    await vi.advanceTimersByTimeAsync(0)

    expect(owner).toEqual({ status: 'resolved', value: 'tokens' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the name and code toUserError reads as a silent cancellation off its timeout', async () => {
    const owner = track(shareTokenRefresh(never))

    await vi.advanceTimersByTimeAsync(REFRESH_DEADLINE_MS)

    expect(['AbortError', 'CanceledError']).not.toContain((owner.error as Error).name)
    expect((owner.error as { code?: string }).code).not.toBe('ERR_CANCELED')
  })
})

describe('retryRefresh', () => {
  const live = () => new AbortController().signal

  /** An attempt that fails after `ms`, recording when it started and the timeout it got. */
  function failingAttempt(ms: (timeoutMs: number) => number = () => 0) {
    const origin = Date.now()
    const calls: Array<{ at: number; timeoutMs: number }> = []
    const attempt = (timeoutMs: number) =>
      new Promise<string>((_, reject) => {
        calls.push({ at: Date.now() - origin, timeoutMs })
        const fail = () => reject(new Error(`attempt ${calls.length} failed`))
        const failsAfter = ms(timeoutMs)
        if (failsAfter === 0) fail()
        else setTimeout(fail, failsAfter)
      })
    return { attempt, calls }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('pins the two clocks of a flight: 15 s by default, 30 s for the axios budget', () => {
    expect(REFRESH_DEADLINE_MS).toBe(15_000)
    expect(REFRESH_BUDGET_MS).toBe(30_000)
  })

  it('returns the first success with no further attempt and no timer behind', async () => {
    const attempt = vi.fn(async () => 'tokens')

    await expect(retryRefresh(attempt, live())).resolves.toBe('tokens')

    expect(attempt).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('makes 3 attempts at 0, 1 and 3 s and throws the last error', async () => {
    const { attempt, calls } = failingAttempt()
    const result = track(retryRefresh(attempt, live()))

    await vi.advanceTimersByTimeAsync(10_000)

    expect(calls.map((call) => call.at)).toEqual([0, 1000, 3000])
    expect((result.error as Error).message).toBe('attempt 3 failed')
  })

  it('adds up to 20% of jitter to each sleep', async () => {
    vi.mocked(Math.random).mockReturnValue(0.5)
    const { attempt, calls } = failingAttempt()
    track(retryRefresh(attempt, live()))

    await vi.advanceTimersByTimeAsync(10_000)

    expect(calls.map((call) => call.at)).toEqual([0, 1100, 3300])
  })

  it('resolves with a later attempt that succeeds', async () => {
    const attempt = vi
      .fn<(timeoutMs: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce('tokens')
    const result = track(retryRefresh(attempt, live()))

    await vi.advanceTimersByTimeAsync(1000)

    expect(result).toEqual({ status: 'resolved', value: 'tokens' })
    expect(attempt).toHaveBeenCalledTimes(2)
  })

  it('caps each attempt at 15 s and at what is left of the budget, so a hang gets 2 attempts', async () => {
    const { attempt, calls } = failingAttempt((timeoutMs) => timeoutMs)
    const result = track(retryRefresh(attempt, live()))

    await vi.advanceTimersByTimeAsync(40_000)

    expect(calls).toEqual([
      { at: 0, timeoutMs: 15_000 },
      { at: 16_000, timeoutMs: 14_000 },
    ])
    expect((result.error as Error).message).toBe('attempt 2 failed')
  })

  it('does not start an attempt with under 1 s of budget left', async () => {
    // Fails at 15 s, sleeps to 16 s, fails at 27 001, sleeps to 29 001: 999 ms left
    const durations = [15_000, 11_001]
    const { attempt, calls } = failingAttempt(() => durations.shift() ?? 0)
    track(retryRefresh(attempt, live()))

    await vi.advanceTimersByTimeAsync(40_000)

    expect(calls).toHaveLength(2)
  })

  it('starts an attempt with exactly 1 s of budget left, with that as its timeout', async () => {
    const durations = [15_000, 11_000]
    const { attempt, calls } = failingAttempt(() => durations.shift() ?? 0)
    track(retryRefresh(attempt, live()))

    await vi.advanceTimersByTimeAsync(40_000)

    expect(calls[2]).toEqual({ at: 29_000, timeoutMs: 1000 })
  })

  it.each([
    ['a 401 answer', { response: { status: 401 } }],
    ['a SessionRejectedError', new SessionRejectedError('No refresh token')],
    ['a RefreshDroppedError', new RefreshDroppedError('dropped')],
  ])('rethrows %s at once', async (_name, error) => {
    const attempt = vi.fn(() => Promise.reject(error))

    await expect(retryRefresh(attempt, live())).rejects.toBe(error)

    expect(attempt).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never reads as a cancellation when dropped', () => {
    const dropped = new RefreshDroppedError('dropped')

    expect(['AbortError', 'CanceledError']).not.toContain(dropped.name)
    expect((dropped as { code?: string }).code).not.toBe('ERR_CANCELED')
    expect(isSessionRejected(dropped)).toBe(false)
  })

  it('starts nothing on a signal already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const attempt = vi.fn(async () => 'tokens')

    await expect(retryRefresh(attempt, controller.signal)).rejects.toBeInstanceOf(RefreshDroppedError)

    expect(attempt).not.toHaveBeenCalled()
  })

  it('cancels the sleep on an abort and starts no further attempt', async () => {
    const controller = new AbortController()
    const { attempt, calls } = failingAttempt()
    const result = track(retryRefresh(attempt, controller.signal))

    await vi.advanceTimersByTimeAsync(500)
    expect(vi.getTimerCount()).toBe(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(0)

    expect(vi.getTimerCount()).toBe(0)
    expect(result.error).toBeInstanceOf(RefreshDroppedError)
    expect(calls).toHaveLength(1)
  })

  it('does not sleep or try again when the abort came during the attempt', async () => {
    const controller = new AbortController()
    const { attempt, calls } = failingAttempt(() => 100)
    const result = track(retryRefresh(attempt, controller.signal))

    await vi.advanceTimersByTimeAsync(50)
    controller.abort()
    await vi.advanceTimersByTimeAsync(50)

    expect(vi.getTimerCount()).toBe(0)
    expect(result.error).toBeInstanceOf(RefreshDroppedError)
    expect(calls).toHaveLength(1)
  })

  it('shares its origin with the deadline of the flight it runs in', async () => {
    const { attempt, calls } = failingAttempt((timeoutMs) => timeoutMs)
    const owner = track(shareTokenRefresh((signal) => retryRefresh(attempt, signal), REFRESH_BUDGET_MS))

    await vi.advanceTimersByTimeAsync(REFRESH_BUDGET_MS + 5000)

    expect(calls).toHaveLength(2)
    expect(owner.status).toBe('rejected')
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('isSessionRejected', () => {
  it('names exactly the statuses that end a session', () => {
    expect(SESSION_REJECTED_STATUSES).toEqual([400, 401, 403])
  })

  it.each([
    ['a SessionRejectedError', new SessionRejectedError('No refresh token'), true],
    ['a 400 response', { response: { status: 400 } }, true],
    ['a 401 response', { response: { status: 401 } }, true],
    ['a 403 response with the API error envelope', { response: { status: 403, data: { statusCode: 403, code: 'FORBIDDEN' } } }, true],
    ['a 403 response with an empty JSON object', { response: { status: 403, data: {} } }, true],
    ['a 403 response with an HTML body', { response: { status: 403, data: '<!doctype html><title>Forbidden</title>' } }, false],
    ['a 403 response with no body', { response: { status: 403 } }, false],
    ['a 403 response with a null body', { response: { status: 403, data: null } }, false],
    ['a 403 response with an array body', { response: { status: 403, data: [] } }, false],
    ['a 401 response with an HTML body', { response: { status: 401, data: '<html></html>' } }, true],
    ['a 400 response with an HTML body', { response: { status: 400, data: '<html></html>' } }, true],
    ['a 404 response with the API error envelope', { response: { status: 404, data: { statusCode: 404 } } }, false],
    ['a 429 response with the API error envelope', { response: { status: 429, data: { statusCode: 429 } } }, false],
    ['a 500 response with the API error envelope', { response: { status: 500, data: { statusCode: 500 } } }, false],
    ['a 502 response with an HTML body', { response: { status: 502, data: '<html>Bad gateway</html>' } }, false],
    ['a 404 response', { response: { status: 404 } }, false],
    ['a 408 response', { response: { status: 408 } }, false],
    ['a 410 response', { response: { status: 410 } }, false],
    ['a 422 response', { response: { status: 422 } }, false],
    ['a 429 response', { response: { status: 429 } }, false],
    ['a 500 response', { response: { status: 500 } }, false],
    ['a 503 response', { response: { status: 503 } }, false],
    ['a status that is not a number', { response: { status: '401' } }, false],
    ['a response without a status', { response: {} }, false],
    ['an error without a response, as on a network failure', new Error('Network Error'), false],
    ['a RefreshTimeoutError', new RefreshTimeoutError('no answer'), false],
    ['null', null, false],
    ['undefined', undefined, false],
    ['a string', 'failed', false],
  ])('classifies %s', (_name, error, rejected) => {
    expect(isSessionRejected(error)).toBe(rejected)
  })
})
