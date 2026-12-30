// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Logger } from '@/services/logger.service'

afterEach(() => vi.restoreAllMocks())

function captured(spy: ReturnType<typeof vi.spyOn>): string {
  return JSON.stringify(spy.mock.calls)
}

describe('logger scrubs /kb page paths', () => {
  it('error: message, error message, stack and context', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const error = new Error('GET /kb/ALY/leaky-title-k7Xp3mQ9ab failed')
    error.stack = 'Error: x\n    at https://app.example/hq/kb/ALY/leaky-title-k7Xp3mQ9ab:1:1'
    Logger.error('render /kb/~me/private-notes-AbCdEfGhIj crashed', error, {
      url: 'https://app.example/hq/kb/ALY/leaky-title-k7Xp3mQ9ab?q=secret#frag',
      nested: { path: '/kb/ALY/leaky-title-k7Xp3mQ9ab' },
    })
    const out = captured(spy)
    expect(out).not.toMatch(/leaky|private-notes|secret/)
    expect(out).toContain('/kb/ALY/k7Xp3mQ9ab')
    expect(out).toContain('/kb/~me/AbCdEfGhIj')
  })

  it('scrubs deep structures, non-plain objects and encoded forms', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let deep: Record<string, unknown> = { path: '/kb/ALY/deep-leak-k7Xp3mQ9ab' }
    for (let i = 0; i < 10; i++) deep = { child: deep }
    class Holder {
      constructor(public href = 'https://app.example/hq/kb/ALY/class-leak-k7Xp3mQ9ab') {}
    }
    Logger.error('boom', undefined, {
      deep,
      holder: new Holder(),
      encoded: '/login?redirect=%2Fkb%2FALY%2Fencoded-leak-k7Xp3mQ9ab',
    })
    const out = captured(spy)
    expect(out).not.toMatch(/deep-leak|class-leak|encoded-leak/)
  })

  it('warn and info keep other text intact', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    Logger.warn('slow request /api/kb/pages/abc', { status: 504 })
    expect(captured(warn)).toContain('/api/kb/pages/abc')
    expect(captured(warn)).toContain('504')
  })
})
