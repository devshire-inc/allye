import { describe, it, expect, vi, afterEach } from 'vitest'
import { SSEService } from '../sse-service'
import { PROJECTS_SSE_EVENTS } from '@/types/projects.types'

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

const originalEventSource = globalThis.EventSource

afterEach(() => {
  globalThis.EventSource = originalEventSource
})

describe('SSEService — Projects events (contract §6.6)', () => {
  it('registers every Projects event name and forwards payloads', () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    const service = new SSEService()
    service.connect('token')
    const es = MockEventSource.instance as MockEventSource
    for (const name of PROJECTS_SSE_EVENTS) expect(es.handlers.has(name)).toBe(true)

    const cb = vi.fn()
    service.on('task.status_changed', cb)
    es.handlers.get('task.status_changed')?.({ data: JSON.stringify({ id: 't1', project_id: 'p1', to: 'done' }) })
    expect(cb).toHaveBeenCalledWith({ id: 't1', project_id: 'p1', to: 'done' })
  })

  it('does not register legacy work item listeners', () => {
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource
    const service = new SSEService()
    service.connect('token')
    expect((MockEventSource.instance as MockEventSource).handlers.has('work-item.updated')).toBe(false)
  })
})
