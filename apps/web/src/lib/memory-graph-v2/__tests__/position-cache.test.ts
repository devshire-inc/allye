// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { createPositionCache } from '@/lib/memory-graph-v2/position-cache'

const seed = (n: { id: string }) => ({ x: n.id.length * 1000, y: -1 })

describe('createPositionCache', () => {
  it('keeps x/y of ids that survive and seeds the new ones (AC-05, BR-04)', () => {
    const cache = createPositionCache()
    cache.capture([{ id: 'a', x: 10, y: 20 }, { id: 'b', x: -5, y: 7 }, { id: 'c', x: 1, y: 1 }])
    const seedSpy = vi.fn(seed)
    const out = cache.apply([{ id: 'a' }, { id: 'b' }, { id: 'dd' }], seedSpy)
    expect(out.map((n) => [n.id, n.x, n.y])).toEqual([
      ['a', 10, 20],
      ['b', -5, 7],
      ['dd', 2000, -1],
    ])
    expect(seedSpy).toHaveBeenCalledTimes(1)
    expect(seedSpy).toHaveBeenCalledWith({ id: 'dd' })
  })

  it('resets vx/vy to 0 so kept nodes do not fly off with stale velocity', () => {
    const cache = createPositionCache()
    const moving = [{ id: 'a', x: 1, y: 2, vx: 40, vy: -40 }]
    cache.capture(moving)
    const [a] = cache.apply(moving, seed)
    expect(a).toMatchObject({ x: 1, y: 2, vx: 0, vy: 0 })
  })

  it('ignores NaN, undefined and infinite coordinates on capture', () => {
    const cache = createPositionCache()
    cache.capture([
      { id: 'nan', x: NaN, y: 3 },
      { id: 'undef' },
      { id: 'half', x: 4 },
      { id: 'inf', x: Infinity, y: 0 },
    ])
    for (const id of ['nan', 'undef', 'half', 'inf']) expect(cache.has(id)).toBe(false)
    const out = cache.apply([{ id: 'nan' }, { id: 'undef' }], seed)
    expect(out.map((n) => n.x)).toEqual([3000, 5000])
  })

  it('a later capture overrides earlier positions; ids not re-captured are kept', () => {
    const cache = createPositionCache()
    cache.capture([{ id: 'a', x: 1, y: 1 }, { id: 'c', x: 9, y: 9 }])
    cache.capture([{ id: 'a', x: 2, y: 3 }])
    expect(cache.apply([{ id: 'a' }, { id: 'c' }], seed).map((n) => [n.x, n.y])).toEqual([[2, 3], [9, 9]])
  })

  it('never mutates its inputs and returns new objects', () => {
    const cache = createPositionCache()
    const captured = [{ id: 'a', x: 1, y: 2 }]
    cache.capture(captured)
    captured[0].x = 99
    const input = [{ id: 'a', title: 't' }, { id: 'b', title: 'u' }]
    const snapshot = structuredClone(input)
    const out = cache.apply(input, seed)
    expect(input).toEqual(snapshot)
    expect(out[0]).not.toBe(input[0])
    expect(out[0]).toMatchObject({ id: 'a', title: 't', x: 1, y: 2 })
  })

  it('re-capturing an id updates its stored entry in place, skipping non-finite values', () => {
    const cache = createPositionCache()
    cache.capture([{ id: 'a', x: 1, y: 2 }])
    const entry = cache.get('a')
    cache.capture([{ id: 'a', x: 5, y: 6 }])
    expect(cache.get('a')).toBe(entry)
    expect(cache.get('a')).toEqual({ x: 5, y: 6 })
    cache.capture([{ id: 'a', x: NaN, y: 7 }, { id: 'a', y: 8 }])
    expect(cache.get('a')).toBe(entry)
    expect(cache.get('a')).toEqual({ x: 5, y: 6 })
    expect(cache.get('missing')).toBeUndefined()
    // apply copies, so later in-place updates never leak into built nodes
    const [built] = cache.apply([{ id: 'a' }], seed)
    cache.capture([{ id: 'a', x: 9, y: 9 }])
    expect(built).toMatchObject({ x: 5, y: 6 })
  })

  it('has() reports only captured ids with finite positions', () => {
    const cache = createPositionCache()
    expect(cache.has('a')).toBe(false)
    cache.capture([{ id: 'a', x: 0, y: 0 }])
    expect(cache.has('a')).toBe(true)
    expect(cache.has('b')).toBe(false)
  })
})
