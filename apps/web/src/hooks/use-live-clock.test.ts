import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computeServerOffsetMs,
  durationMs,
  resetLiveClock,
  setLiveServerOffset,
  useLiveDuration,
  useLiveNow,
} from './use-live-clock'

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('use-live-clock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T12:00:00.000Z'))
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    resetLiveClock()
  })
  afterEach(() => {
    resetLiveClock()
    vi.useRealTimers()
  })

  it('computes the server offset and tolerates garbage', () => {
    expect(computeServerOffsetMs('2026-01-01T13:00:00.000Z', Date.parse('2026-01-01T12:00:00.000Z'))).toBe(3_600_000)
    expect(computeServerOffsetMs('nope', 123)).toBe(0)
  })

  it('durationMs uses end when present, else the corrected now', () => {
    expect(durationMs('2026-01-01T00:00:00Z', '2026-01-01T00:00:10Z', 999_999_999_999_999)).toBe(10_000)
    expect(durationMs('2026-01-01T00:00:00Z', null, Date.parse('2026-01-01T00:01:00Z'))).toBe(60_000)
    expect(durationMs('bad', null, 5)).toBe(0)
  })

  it('shares a single interval across subscribers and clears it on the last unmount', () => {
    const setSpy = vi.spyOn(globalThis, 'setInterval')
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')
    const a = renderHook(() => useLiveNow())
    const b = renderHook(() => useLiveNow())
    expect(setSpy).toHaveBeenCalledTimes(1)
    a.unmount()
    expect(clearSpy).not.toHaveBeenCalled()
    b.unmount()
    expect(clearSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ticks every second', () => {
    const { result } = renderHook(() => useLiveNow())
    const first = result.current
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(result.current - first).toBe(3000)
  })

  it('pauses while hidden and ticks immediately when visible again', () => {
    const { result } = renderHook(() => useLiveNow())
    act(() => setHidden(true))
    expect(vi.getTimerCount()).toBe(0)
    const frozen = result.current
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(result.current).toBe(frozen)
    act(() => setHidden(false))
    expect(result.current - frozen).toBe(10_000)
    expect(vi.getTimerCount()).toBe(1)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current - frozen).toBe(11_000)
  })

  it('applies the server offset when the local clock is one hour behind', () => {
    const local = Date.now()
    const server = new Date(local + 3_600_000).toISOString()
    const { result } = renderHook(() => useLiveDuration(new Date(local).toISOString(), null))
    expect(result.current).toBe(0)
    act(() => {
      setLiveServerOffset(computeServerOffsetMs(server, local))
    })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current).toBe(3_601_000)
  })

  it('stops ticking after unmount', () => {
    const { unmount } = renderHook(() => useLiveNow())
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
