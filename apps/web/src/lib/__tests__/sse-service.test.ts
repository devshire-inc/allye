import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SSEService } from '../sse-service'

const handleRejected = vi.hoisted(() => vi.fn())
vi.mock('@/lib/team-header-rejected', async (orig) => ({
  ...(await orig<typeof import('@/lib/team-header-rejected')>()),
  handleTeamHeaderRejected: handleRejected,
}))

/** Private members of SSEService exercised directly by these tests. */
interface SSEServiceInternals {
  eventSource: EventSource | null
  listeners: Map<string, Set<unknown>>
  reconnectAttempts: number
  isManualDisconnect: boolean
  notifyListeners(eventType: string, payload: unknown): void
  handleConnectionError(): void
  refreshToken(): Promise<string | null>
}

type MockEventHandler = (event: { data: string }) => void

// Mock EventSource
class MockEventSource {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2

  url: string
  readyState = MockEventSource.OPEN
  onopen: ((this: EventSource, ev: Event) => unknown) | null = null
  onerror: ((this: EventSource, ev: Event) => unknown) | null = null
  onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null
  eventHandlers = new Map<string, Set<MockEventHandler>>()

  constructor(url: string) {
    this.url = url
    // Simulate open after microtask
    queueMicrotask(() => {
      if (this.onopen) this.onopen.call(this as unknown as EventSource, new Event('open'))
    })
  }

  addEventListener(type: string, handler: MockEventHandler) {
    if (!this.eventHandlers.has(type)) this.eventHandlers.set(type, new Set())
    this.eventHandlers.get(type)!.add(handler)
  }

  removeEventListener(type: string, handler: MockEventHandler) {
    this.eventHandlers.get(type)?.delete(handler)
  }

  close() {
    this.readyState = MockEventSource.CLOSED
  }

  // Test helper: simulate an event
  _emit(type: string, data: unknown) {
    const handlers = this.eventHandlers.get(type)
    if (handlers) {
      handlers.forEach(h => h({ data: JSON.stringify(data) }))
    }
  }

  // Test helper: simulate error
  _error() {
    if (this.onerror) this.onerror.call(this as unknown as EventSource, new Event('error'))
  }
}

// Create a proper localStorage mock that replaces the global
function createMockLocalStorage() {
  const store: Record<string, string> = {}
  return {
    store,
    getItem: vi.fn((key: string) => store[key] ?? null),
    setItem: vi.fn((key: string, value: string) => { store[key] = value }),
    removeItem: vi.fn((key: string) => { delete store[key] }),
    clear: vi.fn(() => { Object.keys(store).forEach(k => delete store[k]) }),
    get length() { return Object.keys(store).length },
    key: vi.fn((index: number) => Object.keys(store)[index] ?? null),
  }
}

describe('SSEService', () => {
  let service: SSEService
  let mockStorage: ReturnType<typeof createMockLocalStorage>
  const originalLocalStorage = window.localStorage

  beforeEach(() => {
    service = new SSEService()
    mockStorage = createMockLocalStorage()
    Object.defineProperty(window, 'localStorage', { value: mockStorage, writable: true, configurable: true })

    // Replace global EventSource
    ;(globalThis as { EventSource: unknown }).EventSource = MockEventSource
    vi.useFakeTimers()
    // No jitter: the delays below are exact
    vi.spyOn(Math, 'random').mockReturnValue(0)
  })

  afterEach(() => {
    service.disconnect()
    Object.defineProperty(window, 'localStorage', { value: originalLocalStorage, writable: true, configurable: true })
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('should not connect without a token', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    service.connect('')
    expect(service.isConnected()).toBe(false)
    spy.mockRestore()
  })

  it('should connect with a token', () => {
    service.connect('test-token')
    expect(service.isConnected()).toBe(true)
  })

  it('should warn when already connected', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    service.connect('test-token')
    service.connect('test-token')
    expect(spy).toHaveBeenCalledWith('SSE already connected')
    spy.mockRestore()
  })

  it('should disconnect', () => {
    service.connect('test-token')
    service.disconnect()
    expect(service.isConnected()).toBe(false)
  })

  it('should register and notify listeners via on()', async () => {
    service.connect('test-token')
    const callback = vi.fn()
    const payload = { id: 'wi-1', title: 'Test' }

    service.on('test-event', callback)
    ;(service as unknown as SSEServiceInternals).notifyListeners('test-event', payload)

    expect(callback).toHaveBeenCalledWith(payload)
  })

  it('should remove listeners via off()', () => {
    const callback = vi.fn()
    service.on('test-event', callback)
    service.off('test-event', callback)

    ;(service as unknown as SSEServiceInternals).notifyListeners('test-event', { id: '1' })
    expect(callback).not.toHaveBeenCalled()
  })

  it('should clean up listener set when last listener is removed', () => {
    const callback = vi.fn()
    service.on('test-event', callback)
    service.off('test-event', callback)

    expect((service as unknown as SSEServiceInternals).listeners.has('test-event')).toBe(false)
  })

  it('should handle off() for non-existent event type', () => {
    const callback = vi.fn()
    // Should not throw
    service.off('non-existent', callback)
  })

  it('should silently handle callback errors in notifyListeners', () => {
    const throwingCallback = vi.fn().mockImplementation(() => { throw new Error('boom') })
    const normalCallback = vi.fn()
    service.on('test-event', throwingCallback)
    service.on('test-event', normalCallback)

    ;(service as unknown as SSEServiceInternals).notifyListeners('test-event', { id: '1' })

    expect(throwingCallback).toHaveBeenCalled()
    expect(normalCallback).toHaveBeenCalled() // should still be called
  })

  it('should include teamId in URL when available', () => {
    mockStorage.store['allye_current_team_id'] = 'team-123'
    service.connect('test-token')
    expect(service.isConnected()).toBe(true)
  })

  it('should not reconnect after manual disconnect', () => {
    service.connect('test-token')
    service.disconnect()

    ;(service as unknown as SSEServiceInternals).isManualDisconnect = true
    ;(service as unknown as SSEServiceInternals).handleConnectionError()

    vi.advanceTimersByTime(10000)
    expect(service.isConnected()).toBe(false)
  })

  // ──────────────────────────────────────────────────────────────────────
  // Event listener tests (all registered event types)
  // ──────────────────────────────────────────────────────────────────────

  describe('event listeners', () => {
    const eventTypes = [
      'activity-event.created',
      'comment.created',
      'comment.updated',
      'comment.deleted',
      'comment.reaction',
    ]

    let capturedEventSource: MockEventSource

    beforeEach(() => {
      const OriginalMock = MockEventSource
      ;(globalThis as { EventSource: unknown }).EventSource = class extends OriginalMock {
        constructor(url: string) {
          super(url)
          // eslint-disable-next-line @typescript-eslint/no-this-alias -- the test must capture the instance the SUT constructs
          capturedEventSource = this
        }
      }
    })

    eventTypes.forEach((eventType) => {
      it(`should notify listeners when "${eventType}" event is received`, async () => {
        const callback = vi.fn()
        service.on(eventType, callback)
        service.connect('test-token')

        // Wait for microtask (onopen fires)
        await vi.advanceTimersByTimeAsync(0)

        const payload = { id: '123', type: eventType }
        capturedEventSource._emit(eventType, payload)

        expect(callback).toHaveBeenCalledWith(payload)
      })
    })

    it('should handle invalid JSON in event data without throwing', async () => {
      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      // Directly invoke the handler with non-JSON data — should not throw
      const handlers = capturedEventSource.eventHandlers.get('activity-event.created')
      expect(handlers).toBeDefined()
      expect(() => {
        handlers.forEach((h) => h({ data: 'not valid json' }))
      }).not.toThrow()
    })

    it('should handle invalid JSON for each event type without throwing', async () => {
      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      for (const eventType of eventTypes) {
        const handlers = capturedEventSource.eventHandlers.get(eventType)
        expect(handlers).toBeDefined()
        expect(() => {
          handlers.forEach((h) => h({ data: '{broken' }))
        }).not.toThrow()
      }
    })

    it('should notify multiple listeners for the same event type', async () => {
      const cb1 = vi.fn()
      const cb2 = vi.fn()
      service.on('activity-event.created', cb1)
      service.on('activity-event.created', cb2)
      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      const payload = { id: '456' }
      capturedEventSource._emit('activity-event.created', payload)

      expect(cb1).toHaveBeenCalledWith(payload)
      expect(cb2).toHaveBeenCalledWith(payload)
    })
  })

  // ──────────────────────────────────────────────────────────────────────
  // onopen callback
  // ──────────────────────────────────────────────────────────────────────

  describe('onopen callback', () => {
    it('should keep reconnectAttempts when onopen fires: only a stable stream resets the backoff', async () => {
      ;(service as unknown as SSEServiceInternals).reconnectAttempts = 3
      service.connect('test-token')

      // The MockEventSource fires onopen via queueMicrotask
      await vi.advanceTimersByTimeAsync(0)

      expect((service as unknown as SSEServiceInternals).reconnectAttempts).toBe(3)
    })
  })

  // ──────────────────────────────────────────────────────────────────────
  // notifyListeners edge cases
  // ──────────────────────────────────────────────────────────────────────

  describe('notifyListeners edge cases', () => {
    it('should not throw when notifying an event type with no registered listeners', () => {
      expect(() => {
        ;(service as unknown as SSEServiceInternals).notifyListeners('unregistered-event', { id: '1' })
      }).not.toThrow()
    })
  })

  // ──────────────────────────────────────────────────────────────────────
  // handleConnectionError → reconnect flow
  // ──────────────────────────────────────────────────────────────────────

  describe('handleConnectionError reconnect flow', () => {
    let capturedEventSource: MockEventSource

    beforeEach(() => {
      const OriginalMock = MockEventSource
      ;(globalThis as { EventSource: unknown }).EventSource = class extends OriginalMock {
        constructor(url: string) {
          super(url)
          // eslint-disable-next-line @typescript-eslint/no-this-alias -- the test must capture the instance the SUT constructs
          capturedEventSource = this
        }
      }
    })

    it('should reconnect after error when refreshToken succeeds', async () => {
      mockStorage.store['refresh_token'] = 'my-refresh-token'

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { accessToken: 'new-access-token', refreshToken: 'new-refresh-token' } }),
      })
      ;(globalThis as { fetch: unknown }).fetch = mockFetch

      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      // Trigger error
      capturedEventSource._error()

      // The first reconnect delay is 3000ms (3000 * 2^0)
      await vi.advanceTimersByTimeAsync(3000)

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/auth/refresh-token'),
        expect.objectContaining({ method: 'POST' }),
      )
      // After successful refresh, service should reconnect
      expect(service.isConnected()).toBe(true)
    })

    it('should not reconnect when refreshToken returns null (no refresh_token)', async () => {
      // No refresh_token in localStorage
      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      capturedEventSource._error()

      await vi.advanceTimersByTimeAsync(3000)

      expect(service.isConnected()).toBe(false)
    })

    it('should not reconnect when fetch returns non-ok response', async () => {
      mockStorage.store['refresh_token'] = 'my-refresh-token'

      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
      })
      ;(globalThis as { fetch: unknown }).fetch = mockFetch

      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      capturedEventSource._error()
      await vi.advanceTimersByTimeAsync(3000)

      expect(service.isConnected()).toBe(false)
    })

    it('should stay down but keep retrying when fetch throws', async () => {
      mockStorage.store['refresh_token'] = 'my-refresh-token'

      const mockFetch = vi.fn().mockRejectedValue(new Error('Network error'))
      ;(globalThis as { fetch: unknown }).fetch = mockFetch

      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      capturedEventSource._error()
      await vi.advanceTimersByTimeAsync(3000)

      expect(service.isConnected()).toBe(false)
      await vi.advanceTimersByTimeAsync(6000)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('should use exponential backoff for reconnect delays', async () => {
      mockStorage.store['refresh_token'] = 'my-refresh-token'

      // First call: refresh succeeds, second call: refresh succeeds
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { accessToken: 'new-token', refreshToken: 'new-rt' } }),
      })
      ;(globalThis as { fetch: unknown }).fetch = mockFetch

      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      // First error: delay = 3000 * 2^0 = 3000ms
      capturedEventSource._error()

      // Advance just short of 3000ms — should not have reconnected yet
      await vi.advanceTimersByTimeAsync(2999)
      expect(mockFetch).not.toHaveBeenCalled()

      // Advance the remaining 1ms
      await vi.advanceTimersByTimeAsync(1)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    describe('403 TEAM_HEADER_REJECTED probe (ALY-222)', () => {
      const refreshOk = {
        ok: true,
        status: 200,
        json: async () => ({ data: { accessToken: 'new-access-token', refreshToken: 'new-rt' } }),
      }
      const rejected = {
        ok: false,
        status: 403,
        json: async () => ({ statusCode: 403, code: 'TEAM_HEADER_REJECTED', message: 'x' }),
      }

      beforeEach(() => {
        handleRejected.mockReset()
        mockStorage.store['refresh_token'] = 'my-refresh-token'
        mockStorage.store['allye_current_team_id'] = 'stale-team'
      })

      it('runs the shared handler and reconnects with the new team id', async () => {
        handleRejected.mockImplementation(async () => {
          mockStorage.store['allye_current_team_id'] = 'fresh-team'
          return { status: 'switched', teamId: 'fresh-team', teamName: 'Fresh' }
        })
        const mockFetch = vi.fn().mockResolvedValueOnce(refreshOk).mockResolvedValueOnce(rejected)
        ;(globalThis as { fetch: unknown }).fetch = mockFetch

        service.connect('test-token')
        await vi.advanceTimersByTimeAsync(0)
        capturedEventSource._error()
        await vi.advanceTimersByTimeAsync(3000)

        const probeUrl = String(mockFetch.mock.calls[1][0])
        expect(probeUrl).toContain('/api/events/stream?token=new-access-token')
        expect(probeUrl).toContain('teamId=stale-team')
        expect(handleRejected).toHaveBeenCalledTimes(1)
        expect(capturedEventSource.url).toContain('teamId=fresh-team')
        expect(capturedEventSource.url).not.toContain('stale-team')
        expect(service.isConnected()).toBe(true)
      })

      it('does not reconnect when the shared handler blocks (server still rejects the adopted team)', async () => {
        handleRejected.mockResolvedValue({ status: 'blocked' })
        const mockFetch = vi.fn().mockResolvedValueOnce(refreshOk).mockResolvedValueOnce(rejected)
        ;(globalThis as { fetch: unknown }).fetch = mockFetch

        service.connect('test-token')
        await vi.advanceTimersByTimeAsync(0)
        capturedEventSource._error()
        await vi.advanceTimersByTimeAsync(3000)

        expect(handleRejected).toHaveBeenCalledWith('stale-team')
        expect(service.isConnected()).toBe(false)
      })

      it('does not run the handler when the probe answers anything else, and connects as before', async () => {
        const mockFetch = vi
          .fn()
          .mockResolvedValueOnce(refreshOk)
          .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
        ;(globalThis as { fetch: unknown }).fetch = mockFetch

        service.connect('test-token')
        await vi.advanceTimersByTimeAsync(0)
        capturedEventSource._error()
        await vi.advanceTimersByTimeAsync(3000)

        expect(handleRejected).not.toHaveBeenCalled()
        expect(capturedEventSource.url).toContain('teamId=stale-team')
        expect(service.isConnected()).toBe(true)
      })

      it('ignores a non-matching 403 code and a failing probe', async () => {
        const mockFetch = vi
          .fn()
          .mockResolvedValueOnce(refreshOk)
          .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ code: 'FORBIDDEN' }) })
          .mockResolvedValueOnce(refreshOk)
          .mockRejectedValueOnce(new Error('network'))
        ;(globalThis as { fetch: unknown }).fetch = mockFetch

        service.connect('test-token')
        await vi.advanceTimersByTimeAsync(0)
        capturedEventSource._error()
        await vi.advanceTimersByTimeAsync(3000)
        expect(service.isConnected()).toBe(true)

        // The stream died right after opening: the second attempt waits twice as long
        capturedEventSource._error()
        await vi.advanceTimersByTimeAsync(6000)
        expect(handleRejected).not.toHaveBeenCalled()
        expect(service.isConnected()).toBe(true)
      })
    })

    it('should close the existing eventSource on error before reconnecting', async () => {
      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      const closeSpy = vi.spyOn(capturedEventSource, 'close')
      capturedEventSource._error()

      expect(closeSpy).toHaveBeenCalled()
      expect((service as unknown as SSEServiceInternals).eventSource).toBeNull()
    })
  })

  // ──────────────────────────────────────────────────────────────────────
  // refreshToken method
  // ──────────────────────────────────────────────────────────────────────

  describe('refreshToken', () => {
    it('should return null when no refresh_token in localStorage', async () => {
      const result = await (service as unknown as SSEServiceInternals).refreshToken()
      expect(result).toBeNull()
    })

    it('should return null when fetch returns non-ok response', async () => {
      mockStorage.store['refresh_token'] = 'my-refresh-token'

      ;(globalThis as { fetch: unknown }).fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
      })

      const result = await (service as unknown as SSEServiceInternals).refreshToken()
      expect(result).toBeNull()
    })

    it('should return accessToken and update localStorage on successful refresh', async () => {
      mockStorage.store['refresh_token'] = 'old-refresh-token'

      ;(globalThis as { fetch: unknown }).fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: {
            accessToken: 'new-access-token',
            refreshToken: 'new-refresh-token',
          },
        }),
      })

      const result = await (service as unknown as SSEServiceInternals).refreshToken()

      expect(result).toBe('new-access-token')
      expect(mockStorage.setItem).toHaveBeenCalledWith('access_token', 'new-access-token')
      expect(mockStorage.setItem).toHaveBeenCalledWith('refresh_token', 'new-refresh-token')
    })

    it('should handle response without nested data wrapper', async () => {
      mockStorage.store['refresh_token'] = 'old-refresh-token'

      ;(globalThis as { fetch: unknown }).fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          accessToken: 'direct-access-token',
          refreshToken: 'direct-refresh-token',
        }),
      })

      const result = await (service as unknown as SSEServiceInternals).refreshToken()

      expect(result).toBe('direct-access-token')
      expect(mockStorage.setItem).toHaveBeenCalledWith('access_token', 'direct-access-token')
    })

    it('should not update refresh_token in localStorage when newRefreshToken is falsy', async () => {
      mockStorage.store['refresh_token'] = 'old-refresh-token'

      ;(globalThis as { fetch: unknown }).fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: {
            accessToken: 'new-access-token',
            refreshToken: null,
          },
        }),
      })

      const result = await (service as unknown as SSEServiceInternals).refreshToken()

      expect(result).toBe('new-access-token')
      expect(mockStorage.setItem).toHaveBeenCalledWith('access_token', 'new-access-token')
      // Should NOT have called setItem for refresh_token
      expect(mockStorage.setItem).not.toHaveBeenCalledWith('refresh_token', expect.anything())
    })

    it('should reject when fetch throws an error: a transient failure says nothing about the session', async () => {
      mockStorage.store['refresh_token'] = 'my-refresh-token'

      ;(globalThis as { fetch: unknown }).fetch = vi.fn().mockRejectedValue(new Error('Network failure'))

      await expect((service as unknown as SSEServiceInternals).refreshToken()).rejects.toThrow('Network failure')
    })

    it('should send correct request body and headers', async () => {
      mockStorage.store['refresh_token'] = 'my-refresh-token'

      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { accessToken: 'tok', refreshToken: null } }),
      })
      ;(globalThis as { fetch: unknown }).fetch = mockFetch

      await (service as unknown as SSEServiceInternals).refreshToken()

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/auth/refresh-token'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: 'my-refresh-token' }),
          signal: expect.any(AbortSignal),
        },
      )
    })
  })

  // ──────────────────────────────────────────────────────────────────────
  // onerror handler integration
  // ──────────────────────────────────────────────────────────────────────

  describe('onerror handler', () => {
    let capturedEventSource: MockEventSource

    beforeEach(() => {
      const OriginalMock = MockEventSource
      ;(globalThis as { EventSource: unknown }).EventSource = class extends OriginalMock {
        constructor(url: string) {
          super(url)
          // eslint-disable-next-line @typescript-eslint/no-this-alias -- the test must capture the instance the SUT constructs
          capturedEventSource = this
        }
      }
    })

    it('should call handleConnectionError when onerror fires', async () => {
      service.connect('test-token')
      await vi.advanceTimersByTimeAsync(0)

      const spy = vi.spyOn(service as unknown as SSEServiceInternals, 'handleConnectionError')
      capturedEventSource._error()

      expect(spy).toHaveBeenCalled()
    })
  })
})
