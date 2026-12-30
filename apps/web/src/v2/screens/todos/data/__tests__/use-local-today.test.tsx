import { act, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { msUntilNextLocalMidnight, useLocalToday } from '../use-local-today'

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
}

afterEach(() => {
  vi.useRealTimers()
  setVisibility('visible')
})

describe('useLocalToday', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('returns the local calendar date and the offset in minutes EAST of UTC', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 10, 0, 0))
    const { result } = renderHook(() => useLocalToday())
    expect(result.current.today).toBe('2026-10-18')
    expect(result.current.utcOffset).toBe(-new Date(2026, 9, 18, 10).getTimezoneOffset() || 0)
  })

  it('offset sign: minutes EAST of UTC is the negative of getTimezoneOffset', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 10))
    const spy = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(180)
    const { result } = renderHook(() => useLocalToday())
    spy.mockRestore()
    expect(result.current.utcOffset).toBe(-180)
  })

  it('uses the local date, not the UTC date, late in the evening', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 23, 30, 0))
    const { result } = renderHook(() => useLocalToday())
    expect(result.current.today).toBe('2026-10-18')
  })

  it('rolls over at local midnight and keeps ticking afterwards', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 23, 59, 30))
    const { result } = renderHook(() => useLocalToday())
    expect(result.current.today).toBe('2026-10-18')
    act(() => {
      vi.advanceTimersByTime(31_000)
    })
    expect(result.current.today).toBe('2026-10-19')
    act(() => {
      vi.advanceTimersByTime(24 * 3_600_000 + 60_000)
    })
    expect(result.current.today).toBe('2026-10-20')
  })

  it('recomputes on visibilitychange and window focus after sleeping through midnight', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 22, 0, 0))
    const { result } = renderHook(() => useLocalToday())
    // The computer sleeps: the clock jumps without any timer firing.
    vi.setSystemTime(new Date(2026, 9, 19, 8, 0, 0))
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(result.current.today).toBe('2026-10-19')
    vi.setSystemTime(new Date(2026, 9, 20, 8, 0, 0))
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(result.current.today).toBe('2026-10-20')
  })

  it('ignores visibilitychange while the tab is hidden', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 22, 0, 0))
    const { result } = renderHook(() => useLocalToday())
    vi.setSystemTime(new Date(2026, 9, 19, 8, 0, 0))
    setVisibility('hidden')
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(result.current.today).toBe('2026-10-18')
  })

  it('corrects a clock jump on the next timer tick (drift guard)', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 22, 0, 0))
    const { result } = renderHook(() => useLocalToday())
    vi.setSystemTime(new Date(2026, 9, 19, 8, 0, 0))
    act(() => {
      vi.advanceTimersByTime(61_000)
    })
    expect(result.current.today).toBe('2026-10-19')
  })

  it('clears its timer and listeners on unmount', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 22, 0, 0))
    const { unmount } = renderHook(() => useLocalToday())
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not change identity of the value when nothing changed', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 12, 0, 0))
    const { result } = renderHook(() => useLocalToday())
    const first = result.current
    act(() => {
      vi.advanceTimersByTime(61_000)
    })
    expect(result.current).toBe(first)
  })
})


const H = 3_600_000

/** Runs `fn` with the process time zone really switched (Node re-reads TZ on assignment). */
function inZone(zone: string, fn: () => void) {
  describe(`real process TZ ${zone}`, () => {
    let original: string | undefined
    beforeAll(() => {
      original = process.env.TZ
      process.env.TZ = zone
      // Sanity: the switch really happened.
      const probe = new Date(2026, 2, 29, 12).getTimezoneOffset()
      if (zone === 'Europe/Lisbon') expect(probe).toBe(-60)
      if (zone === 'America/Sao_Paulo') expect(new Date(2026, 9, 18, 12).getTimezoneOffset()).toBe(180)
    })
    afterAll(() => {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    })
    beforeEach(() => {
      vi.useFakeTimers()
    })
    fn()
  })
}

inZone('Europe/Lisbon', () => {
  it('sends +60 in summer and 0 in winter (minutes east)', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 12))
    expect(renderHook(() => useLocalToday()).result.current.utcOffset).toBe(60)
    vi.setSystemTime(new Date(2026, 0, 18, 12))
    expect(renderHook(() => useLocalToday()).result.current.utcOffset).toBe(0)
  })

  it('msUntilNextLocalMidnight follows the calendar on the 23h spring-forward day', () => {
    expect(msUntilNextLocalMidnight(new Date(2026, 2, 29, 0, 30))).toBe(22.5 * H)
    expect(msUntilNextLocalMidnight(new Date(2026, 2, 29, 23, 0))).toBe(1 * H)
    // +24h would have said 23.5h / 1h on the wrong day
    expect(msUntilNextLocalMidnight(new Date(2026, 2, 28, 23, 0))).toBe(1 * H)
  })

  it('msUntilNextLocalMidnight follows the calendar on the 25h fall-back day', () => {
    expect(msUntilNextLocalMidnight(new Date(2026, 9, 25, 0, 30))).toBe(24.5 * H)
    expect(msUntilNextLocalMidnight(new Date(2026, 9, 25, 23, 0))).toBe(1 * H)
  })

  it('rolls over exactly at the calendar midnight of the 23h day (a +24h timer would be late)', () => {
    vi.setSystemTime(new Date(2026, 2, 29, 0, 30))
    const { result } = renderHook(() => useLocalToday())
    expect(result.current.today).toBe('2026-03-29')
    expect(result.current.utcOffset).toBe(0)
    const wait = msUntilNextLocalMidnight(new Date())
    expect(wait).toBe(22.5 * H)
    act(() => {
      vi.advanceTimersByTime(wait - 2_000)
    })
    expect(result.current.today).toBe('2026-03-29')
    act(() => {
      vi.advanceTimersByTime(2_000 + 61_000)
    })
    // 23.5h later (the +24h answer) would still be the 29th; calendar arithmetic says the 30th.
    expect(result.current.today).toBe('2026-03-30')
  })

  it('rolls over on the 25h day and does not roll early', () => {
    vi.setSystemTime(new Date(2026, 9, 25, 0, 30))
    const { result } = renderHook(() => useLocalToday())
    act(() => {
      vi.advanceTimersByTime(23.5 * H)
    })
    expect(result.current.today).toBe('2026-10-25')
    act(() => {
      vi.advanceTimersByTime(1 * H + 61_000)
    })
    expect(result.current.today).toBe('2026-10-26')
  })

  it('reports the new offset after the spring-forward change', () => {
    vi.setSystemTime(new Date(2026, 2, 29, 0, 59, 30))
    const { result } = renderHook(() => useLocalToday())
    expect(result.current.utcOffset).toBe(0)
    act(() => {
      vi.advanceTimersByTime(90_000)
    })
    expect(result.current.utcOffset).toBe(60)
  })
})

inZone('America/Sao_Paulo', () => {
  it('sends -180 (minutes east of UTC is negative west of Greenwich)', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 10))
    expect(renderHook(() => useLocalToday()).result.current.utcOffset).toBe(-180)
  })

  it('uses the local date late in the evening (UTC date is already tomorrow)', () => {
    vi.setSystemTime(new Date(2026, 9, 18, 22, 30))
    expect(renderHook(() => useLocalToday()).result.current.today).toBe('2026-10-18')
  })

  it('msUntilNextLocalMidnight on the 25h day of 2018-02-17 (clocks back at 00:00 on the 18th)', () => {
    expect(msUntilNextLocalMidnight(new Date(2018, 1, 17, 22, 0))).toBe(3 * H)
  })

  it('rolls over across the 2018 DST end', () => {
    vi.setSystemTime(new Date(2018, 1, 17, 23, 59, 40))
    const { result } = renderHook(() => useLocalToday())
    expect(result.current.today).toBe('2018-02-17')
    act(() => {
      vi.advanceTimersByTime(21_000 + 3_600_000 + 61_000)
    })
    expect(result.current.today).toBe('2018-02-18')
  })

  it('rolls over on a plain 24h day', () => {
    vi.setSystemTime(new Date(2026, 1, 28, 23, 59, 40))
    const { result } = renderHook(() => useLocalToday())
    act(() => {
      vi.advanceTimersByTime(21_000)
    })
    expect(result.current.today).toBe('2026-03-01')
  })
})
