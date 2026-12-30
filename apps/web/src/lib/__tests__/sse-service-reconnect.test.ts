import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SSEService } from '../sse-service'
import { RefreshTimeoutError, shareTokenRefresh } from '../token-refresh'

class MockEventSource {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  static instances: MockEventSource[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    MockEventSource.instances.push(this)
  }
  addEventListener() {}
  close() {
    this.readyState = MockEventSource.CLOSED
  }
  open() {
    this.readyState = MockEventSource.OPEN
    this.onopen?.()
  }
  drop() {
    this.onerror?.()
  }
}

const lastStream = () => MockEventSource.instances[MockEventSource.instances.length - 1]
const openStreams = () => MockEventSource.instances.filter((es) => es.readyState !== MockEventSource.CLOSED)

const refreshed = (token = 'new-access') => ({
  ok: true,
  status: 200,
  json: async () => ({ data: { accessToken: token, refreshToken: 'new-refresh' } }),
})
const answered = (status: number, json: () => Promise<unknown> = async () => ({})) => ({ ok: false, status, json })
/** What `response.json()` does on an HTML page. */
const notJson = () => Promise.reject(new SyntaxError('Unexpected token < in JSON'))
/** A fetch that hangs like one on a suspended phone: only its abort signal ends it. */
const hanging = (_url: string, init?: RequestInit) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
  })

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('SSEService reconnect', () => {
  const originalEventSource = globalThis.EventSource
  const originalFetch = globalThis.fetch
  let service: SSEService
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    MockEventSource.instances = []
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    fetchMock = vi.fn().mockResolvedValue(refreshed())
    globalThis.fetch = fetchMock as unknown as typeof fetch
    localStorage.clear()
    localStorage.setItem('refresh_token', 'refresh')
    service = new SSEService()
  })

  afterEach(async () => {
    service.disconnect()
    setVisibility('visible')
    globalThis.EventSource = originalEventSource
    globalThis.fetch = originalFetch
    localStorage.clear()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function connectAndDrop() {
    service.connect('token')
    lastStream().open()
    lastStream().drop()
  }

  describe('a transient refresh failure retries', () => {
    it.each([
      ['a network error', () => fetchMock.mockRejectedValueOnce(new TypeError('Load failed'))],
      ['a 500', () => fetchMock.mockResolvedValueOnce(answered(500))],
      ['a 503', () => fetchMock.mockResolvedValueOnce(answered(503))],
      ['a 429', () => fetchMock.mockResolvedValueOnce(answered(429))],
      // ALY-273 AC-27: a 403 ends the session only with the API's JSON envelope
      ['a 403 with an HTML body', () => fetchMock.mockResolvedValueOnce(answered(403, notJson))],
      ['a 403 with a null body', () => fetchMock.mockResolvedValueOnce(answered(403, async () => null))],
      ['a 403 with a JSON array', () => fetchMock.mockResolvedValueOnce(answered(403, async () => []))],
      [
        'a 200 without an access token',
        () => fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: {} }) }),
      ],
    ])('recovers after %s', async (_name, fail) => {
      fail()
      connectAndDrop()

      await vi.advanceTimersByTimeAsync(3000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(MockEventSource.instances).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(6000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(MockEventSource.instances).toHaveLength(2)
      expect(lastStream().url).toContain('token=new-access')
    })

    it('abandons a refresh that never settles, as a suspended phone leaves it, and tries again', async () => {
      fetchMock.mockImplementationOnce(hanging)
      connectAndDrop()

      await vi.advanceTimersByTimeAsync(3000)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(15_000 + 6000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(MockEventSource.instances).toHaveLength(2)
    })

    it('abandons a team probe that never settles and still reconnects', async () => {
      localStorage.setItem('allye_current_team_id', 'team')
      fetchMock.mockResolvedValueOnce(refreshed()).mockImplementationOnce(hanging)
      connectAndDrop()

      await vi.advanceTimersByTimeAsync(3000)
      expect(MockEventSource.instances).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(15_000)
      expect(MockEventSource.instances).toHaveLength(2)
    })

    it('keeps retrying past any attempt count, with the delay capped at 60 s', async () => {
      fetchMock.mockRejectedValue(new TypeError('Load failed'))
      connectAndDrop()

      // 3, 6, 12, 24, 48 and then 60 s per attempt
      await vi.advanceTimersByTimeAsync(3000 + 6000 + 12_000 + 24_000 + 48_000)
      expect(fetchMock).toHaveBeenCalledTimes(5)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(fetchMock).toHaveBeenCalledTimes(5)
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenCalledTimes(6)
      await vi.advanceTimersByTimeAsync(60_000 * 20)
      expect(fetchMock).toHaveBeenCalledTimes(26)

      fetchMock.mockResolvedValue(refreshed())
      await vi.advanceTimersByTimeAsync(60_000)
      expect(MockEventSource.instances).toHaveLength(2)
    })

    it('adds at most 20% of jitter to the delay', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.999)
      connectAndDrop()

      await vi.advanceTimersByTimeAsync(3000)
      expect(fetchMock).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(600)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('a real session failure stops', () => {
    it.each([400, 401, 403])('stops on a %s from the refresh endpoint', async (status) => {
      // the default body of `answered` is the API's JSON object, the envelope a 403 needs
      fetchMock.mockResolvedValue(answered(status))
      connectAndDrop()

      await vi.advanceTimersByTimeAsync(3000)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(600_000)
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(MockEventSource.instances).toHaveLength(1)
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('refresh token is missing or was rejected'))
    })

    it.each([400, 401])('stops on a %s whatever the body, which is never read', async (status) => {
      fetchMock.mockResolvedValue(answered(status, notJson))
      connectAndDrop()

      await vi.advanceTimersByTimeAsync(3000 + 600_000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(MockEventSource.instances).toHaveLength(1)
    })

    it('stops without a request when there is no refresh token', async () => {
      localStorage.removeItem('refresh_token')
      connectAndDrop()

      await vi.advanceTimersByTimeAsync(600_000)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(MockEventSource.instances).toHaveLength(1)
    })

    it('connects again on the next login', async () => {
      fetchMock.mockResolvedValue(answered(401))
      connectAndDrop()
      await vi.advanceTimersByTimeAsync(3000)

      service.connect('after-login')
      expect(lastStream().url).toContain('token=after-login')
      expect(MockEventSource.instances).toHaveLength(2)
    })

    it('never writes back tokens of a session that ended during the refresh', async () => {
      let answer!: (value: unknown) => void
      fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      connectAndDrop()
      await vi.advanceTimersByTimeAsync(3000)

      localStorage.removeItem('access_token')
      localStorage.removeItem('refresh_token')
      answer(refreshed())
      await vi.advanceTimersByTimeAsync(0)

      expect(localStorage.getItem('access_token')).toBeNull()
      expect(localStorage.getItem('refresh_token')).toBeNull()
    })
  })

  describe('foreground and online reconnect', () => {
    const wakeUps: Array<[string, () => void]> = [
      ['visibilitychange to visible', () => setVisibility('visible')],
      ['pageshow', () => window.dispatchEvent(new Event('pageshow'))],
      ['online', () => window.dispatchEvent(new Event('online'))],
    ]

    it.each(wakeUps)('%s reconnects a stream that is down, without waiting out the backoff', async (_name, wake) => {
      connectAndDrop()

      wake()
      await vi.advanceTimersByTimeAsync(0)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(MockEventSource.instances).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(600_000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it.each(wakeUps)('%s leaves a stream that is up alone', async (_name, wake) => {
      service.connect('token')
      lastStream().open()

      wake()
      await vi.advanceTimersByTimeAsync(0)

      expect(fetchMock).not.toHaveBeenCalled()
      expect(MockEventSource.instances).toHaveLength(1)
    })

    it('leaves a stream that is still connecting alone', async () => {
      service.connect('token')

      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)

      expect(fetchMock).not.toHaveBeenCalled()
      expect(MockEventSource.instances).toHaveLength(1)
    })

    it('ignores a page going to the background', async () => {
      connectAndDrop()

      setVisibility('hidden')
      await vi.advanceTimersByTimeAsync(0)

      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('replaces a stream that closed while frozen without an error event, and reports it down', async () => {
      const onConnection = vi.fn()
      service.onConnectionChange(onConnection)
      service.connect('token')
      lastStream().open()
      lastStream().close()

      window.dispatchEvent(new Event('pageshow'))
      await vi.advanceTimersByTimeAsync(0)

      expect(onConnection.mock.calls.map((call) => call[0])).toEqual(['open', 'error'])
      expect(openStreams()).toHaveLength(1)
      expect(MockEventSource.instances).toHaveLength(2)
    })

    it('does nothing after a manual disconnect', async () => {
      connectAndDrop()
      service.disconnect()

      setVisibility('visible')
      window.dispatchEvent(new Event('online'))
      window.dispatchEvent(new Event('pageshow'))
      await vi.advanceTimersByTimeAsync(600_000)

      expect(fetchMock).not.toHaveBeenCalled()
      expect(MockEventSource.instances).toHaveLength(1)
    })
  })

  describe('no duplicate streams', () => {
    it('makes one attempt when every wake-up fires at once', async () => {
      connectAndDrop()

      setVisibility('visible')
      window.dispatchEvent(new Event('pageshow'))
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(openStreams()).toHaveLength(1)
    })

    it('makes one attempt when a wake-up lands while the timed attempt runs', async () => {
      let answer!: (value: unknown) => void
      fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      connectAndDrop()
      await vi.advanceTimersByTimeAsync(3000)

      window.dispatchEvent(new Event('online'))
      answer(refreshed())
      await vi.advanceTimersByTimeAsync(600_000)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(openStreams()).toHaveLength(1)
    })

    it('drops a running attempt when connect wins the race', async () => {
      let answer!: (value: unknown) => void
      fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      connectAndDrop()
      await vi.advanceTimersByTimeAsync(3000)

      service.connect('team-switch')
      answer(refreshed())
      await vi.advanceTimersByTimeAsync(600_000)

      expect(openStreams()).toHaveLength(1)
      expect(lastStream().url).toContain('token=team-switch')
    })

    it('drops the pending timer when connect wins the race', async () => {
      connectAndDrop()

      service.connect('team-switch')
      await vi.advanceTimersByTimeAsync(600_000)

      expect(fetchMock).not.toHaveBeenCalled()
      expect(openStreams()).toHaveLength(1)
    })
  })

  describe('the refresh is shared with the axios interceptor', () => {
    it('joins the refresh in flight instead of starting a second one', async () => {
      connectAndDrop()
      let finish!: (value: { accessToken: string }) => void
      const axiosRefresh = shareTokenRefresh(
        () => new Promise<{ accessToken: string }>((resolve) => (finish = resolve)),
      )

      await vi.advanceTimersByTimeAsync(3000)
      finish({ accessToken: 'from-axios' })
      await axiosRefresh
      await vi.advanceTimersByTimeAsync(0)

      expect(fetchMock).not.toHaveBeenCalled()
      expect(lastStream().url).toContain('token=from-axios')
    })

    it('runs its own refresh when the joined one fails, so it reads the real status', async () => {
      connectAndDrop()
      fetchMock.mockResolvedValue(answered(401))
      let fail!: (reason: unknown) => void
      const axiosRefresh = shareTokenRefresh(() => new Promise<never>((_, reject) => (fail = reject)))

      await vi.advanceTimersByTimeAsync(3000)
      fail(new Error('Network Error'))
      await expect(axiosRefresh).rejects.toThrow('Network Error')
      await vi.advanceTimersByTimeAsync(0)

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('refresh token is missing or was rejected'))
    })

    it('goes on when the joined flight hangs to its deadline, and an attempt it abandoned sends nothing', async () => {
      const axiosRefresh = shareTokenRefresh(() => new Promise<never>(() => {}), 30_000)
      const axiosFailure = expect(axiosRefresh).rejects.toBeInstanceOf(RefreshTimeoutError)
      connectAndDrop()

      // The first attempt joins at 3 s and gives up at 18 s, still queued on the flight; the next joins at 24 s
      await vi.advanceTimersByTimeAsync(29_999)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(MockEventSource.instances).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(1)
      await axiosFailure

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(false)
      expect(MockEventSource.instances).toHaveLength(2)
      expect(lastStream().url).toContain('token=new-access')
    })
  })

  describe('a stream closed by the server', () => {
    async function closeAfter(ms: number) {
      lastStream().open()
      await vi.advanceTimersByTimeAsync(ms)
      lastStream().drop()
    }

    it('backs off when each stream dies right after opening (eviction by the 11th stream)', async () => {
      service.connect('token')

      const delays = [3000, 6000, 12_000, 24_000]
      for (const delay of delays) {
        const before = MockEventSource.instances.length
        await closeAfter(100)
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(MockEventSource.instances).toHaveLength(before)
        await vi.advanceTimersByTimeAsync(1)
        expect(MockEventSource.instances).toHaveLength(before + 1)
      }
    })

    it('backs off when each stream dies at the 60 s revalidation', async () => {
      service.connect('token')

      await closeAfter(60_000)
      await vi.advanceTimersByTimeAsync(3000)
      await closeAfter(60_000)
      await vi.advanceTimersByTimeAsync(3000)
      expect(MockEventSource.instances).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(3000)
      expect(MockEventSource.instances).toHaveLength(3)
    })

    it('starts over from the base delay after a stream that stayed up (the token expiry close)', async () => {
      service.connect('token')
      await closeAfter(100)
      await vi.advanceTimersByTimeAsync(3000)
      await closeAfter(100)
      await vi.advanceTimersByTimeAsync(6000)

      await closeAfter(90_000)
      await vi.advanceTimersByTimeAsync(3000)

      expect(MockEventSource.instances).toHaveLength(4)
    })
  })

  describe('teardown', () => {
    it('removes the wake-up listeners and the pending timer on disconnect', () => {
      const removeDocument = vi.spyOn(document, 'removeEventListener')
      const removeWindow = vi.spyOn(window, 'removeEventListener')
      connectAndDrop()
      expect(vi.getTimerCount()).toBe(1)

      service.disconnect()

      expect(vi.getTimerCount()).toBe(0)
      expect(removeDocument).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
      expect(removeWindow.mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining(['pageshow', 'online']))
    })

    it('adds each wake-up listener once across reconnects', async () => {
      const addWindow = vi.spyOn(window, 'addEventListener')
      service.connect('token')
      lastStream().open()
      lastStream().drop()
      await vi.advanceTimersByTimeAsync(3000)

      const onlineHandlers = new Set(addWindow.mock.calls.filter((call) => call[0] === 'online').map((call) => call[1]))
      expect(onlineHandlers.size).toBe(1)
    })

    it('drops a running attempt on disconnect', async () => {
      let answer!: (value: unknown) => void
      fetchMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      connectAndDrop()
      await vi.advanceTimersByTimeAsync(3000)

      service.disconnect()
      answer(refreshed())
      await vi.advanceTimersByTimeAsync(600_000)

      expect(MockEventSource.instances).toHaveLength(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('restarts the backoff from the base delay after a disconnect', async () => {
      fetchMock.mockRejectedValue(new TypeError('Load failed'))
      connectAndDrop()
      await vi.advanceTimersByTimeAsync(3000 + 6000)

      service.disconnect()
      fetchMock.mockResolvedValue(refreshed())
      connectAndDrop()
      await vi.advanceTimersByTimeAsync(3000)

      expect(MockEventSource.instances).toHaveLength(3)
    })
  })
})
