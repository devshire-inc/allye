import { describe, expect, it, vi } from 'vitest'
import { runBulk } from '../kb-bulk'
import { kbCodedError } from './harness'

describe('runBulk (BR-05, AC-06, AC-09)', () => {
  it('runs one at a time in the given order', async () => {
    const order: string[] = []
    let running = 0
    let peak = 0
    const result = await runBulk(['a', 'b', 'c'], async (id) => {
      running += 1
      peak = Math.max(peak, running)
      await Promise.resolve()
      order.push(id)
      running -= 1
    })
    expect(order).toEqual(['a', 'b', 'c'])
    expect(peak).toBe(1)
    expect(result).toEqual({ done: ['a', 'b', 'c'], failed: [], stoppedByRateLimit: false, notRun: [] })
  })

  it('a failure fails only that page and the loop continues', async () => {
    const boom = kbCodedError('Depth limit', 403, 'KB_FORBIDDEN')
    const action = vi.fn(async (id: string) => {
      if (id === 'b') throw boom
    })
    const result = await runBulk(['a', 'b', 'c'], action)
    expect(action).toHaveBeenCalledTimes(3)
    expect(result.done).toEqual(['a', 'c'])
    expect(result.failed).toEqual([{ id: 'b', error: boom }])
    expect(result.stoppedByRateLimit).toBe(false)
  })

  it('stops on a 429, reports the page that met it and the ones never tried, and does not undo', async () => {
    const limit = kbCodedError('Slow down', 429, 'KB_LIMIT_EXCEEDED')
    const action = vi.fn(async (id: string) => {
      if (id === 'b') throw limit
    })
    const result = await runBulk(['a', 'b', 'c', 'd'], action)
    expect(action).toHaveBeenCalledTimes(2)
    expect(result).toEqual({ done: ['a'], failed: [{ id: 'b', error: limit }], stoppedByRateLimit: true, notRun: ['c', 'd'] })
  })

  it('an empty list does nothing', async () => {
    expect(await runBulk([], vi.fn())).toEqual({ done: [], failed: [], stoppedByRateLimit: false, notRun: [] })
  })
})
