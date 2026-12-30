import { describe, it, expect, vi, afterEach } from 'vitest'
import { SSEService } from '../sse-service'
import { LIVE_SSE_EVENT_NAMES } from '@/types/live.types'

class MockEventSource {
  static OPEN = 1
  static instance: MockEventSource | null = null
  readyState = 1
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  handlers = new Map<string, (event: { data: string }) => void>()
  constructor(public url: string) {
    MockEventSource.instance = this
  }
  addEventListener(type: string, handler: (event: { data: string }) => void) {
    this.handlers.set(type, handler)
  }
  close() {
    this.readyState = 2
  }
}

const original = globalThis.EventSource
afterEach(() => {
  globalThis.EventSource = original
})

describe('SSEService live events and connection transitions (ALY-204)', () => {
  it('registers the seven live.* names and `request`, and forwards parsed payloads, swallowing bad JSON', () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    const service = new SSEService()
    service.connect('t')
    const es = MockEventSource.instance as MockEventSource
    expect(LIVE_SSE_EVENT_NAMES).toHaveLength(8)
    expect(es.handlers.has('live.tool')).toBe(true)
    expect(es.handlers.has('request')).toBe(true)
    for (const name of LIVE_SSE_EVENT_NAMES) expect(es.handlers.has(name)).toBe(true)
    const cb = vi.fn()
    service.on('live.event', cb)
    es.handlers.get('live.event')?.({ data: '{"event":{"id":"e"}}' })
    es.handlers.get('live.event')?.({ data: '{oops' })
    expect(cb).toHaveBeenCalledTimes(1)
    const onRequest = vi.fn()
    service.on('request', onRequest)
    es.handlers.get('request')?.({ data: '{"id":"r"}' })
    expect(onRequest).toHaveBeenCalledWith({ id: 'r' })
  })

  it('notifies open and error to connection listeners until unsubscribed', () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    const service = new SSEService()
    const cb = vi.fn()
    const unsubscribe = service.onConnectionChange(cb)
    service.connect('t')
    const es = MockEventSource.instance as MockEventSource
    es.onopen?.()
    es.onerror?.()
    expect(cb.mock.calls.map((c) => c[0])).toEqual(['open', 'error'])
    unsubscribe()
    es.onopen?.()
    expect(cb).toHaveBeenCalledTimes(2)
    service.disconnect()
  })
})
