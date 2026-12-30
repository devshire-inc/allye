import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeDraftMirror, resetLocalDraftsForTests } from '@/lib/local-drafts'
import { flushAndReload } from '@v2/switch/flush-reload'

// ALY-273.5 (BR-03, AC-17): a user-pressed Reload runs the existing flush path first, then the blur reload.

const SCOPE = { tenant: 't1', user: 'u1', team: 'tm1', entity: 'spec-1', field: 'content', kind: 'spec' } as const
const reload = vi.fn()

beforeEach(() => {
  reload.mockReset()
  vi.stubGlobal('location', { ...window.location, reload })
  resetLocalDraftsForTests()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  resetLocalDraftsForTests()
})

describe('flushAndReload', () => {
  it('reloads straight away when no flusher is registered', async () => {
    await flushAndReload()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('runs every registered flusher before the reload', async () => {
    const order: string[] = []
    reload.mockImplementation(() => order.push('reload'))
    makeDraftMirror(SCOPE).registerFlush(async () => {
      await Promise.resolve()
      order.push('flush')
    })
    await flushAndReload()
    expect(order).toEqual(['flush', 'reload'])
  })

  it('reloads after a flusher that throws', async () => {
    makeDraftMirror(SCOPE).registerFlush(() => {
      throw new Error('boom')
    })
    await expect(flushAndReload()).resolves.toBeUndefined()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reloads after the 2 s bound when a flusher never settles', async () => {
    vi.useFakeTimers()
    makeDraftMirror(SCOPE).registerFlush(() => new Promise<void>(() => undefined))
    const done = flushAndReload()
    await vi.advanceTimersByTimeAsync(1999)
    expect(reload).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await done
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('blurs the focused element before the reload', async () => {
    const input = document.createElement('input')
    document.body.append(input)
    input.focus()
    const blur = vi.spyOn(input, 'blur')
    await flushAndReload()
    expect(blur).toHaveBeenCalledTimes(1)
    input.remove()
  })
})
