import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { usePersistedState } from '../use-persisted-state'

beforeEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('usePersistedState', () => {
  it('returns defaultValue when nothing is stored', () => {
    const { result } = renderHook(() => usePersistedState('test:key', 'default'))
    expect(result.current[0]).toBe('default')
  })

  it('reads initial value from localStorage', () => {
    localStorage.setItem('test:stored', JSON.stringify('stored-value'))
    const { result } = renderHook(() => usePersistedState('test:stored', 'default'))
    expect(result.current[0]).toBe('stored-value')
  })

  it('falls back to default on corrupt JSON', () => {
    localStorage.setItem('test:corrupt', 'not-json{{{')
    const { result } = renderHook(() => usePersistedState('test:corrupt', 42))
    expect(result.current[0]).toBe(42)
  })

  it('writes to localStorage on setState', () => {
    const { result } = renderHook(() => usePersistedState('test:write', 'initial'))

    act(() => {
      result.current[1]('updated')
    })

    expect(result.current[0]).toBe('updated')
    expect(JSON.parse(localStorage.getItem('test:write')!)).toBe('updated')
  })

  it('supports functional updater', () => {
    const { result } = renderHook(() => usePersistedState('test:func', 10))

    act(() => {
      result.current[1]((prev) => prev + 5)
    })

    expect(result.current[0]).toBe(15)
    expect(JSON.parse(localStorage.getItem('test:func')!)).toBe(15)
  })

  it('handles object values', () => {
    const { result } = renderHook(() =>
      usePersistedState('test:obj', { a: 1, b: 'hello' }),
    )

    act(() => {
      result.current[1]({ a: 2, b: 'world' })
    })

    expect(result.current[0]).toEqual({ a: 2, b: 'world' })
    expect(JSON.parse(localStorage.getItem('test:obj')!)).toEqual({ a: 2, b: 'world' })
  })

  it('handles array values', () => {
    const { result } = renderHook(() => usePersistedState('test:arr', [1, 2, 3]))

    act(() => {
      result.current[1]((prev) => [...prev, 4])
    })

    expect(result.current[0]).toEqual([1, 2, 3, 4])
  })

  it('responds to storage events from other tabs', () => {
    const { result } = renderHook(() => usePersistedState('test:sync', 'original'))

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'test:sync',
          newValue: JSON.stringify('from-other-tab'),
        }),
      )
    })

    expect(result.current[0]).toBe('from-other-tab')
  })

  it('ignores storage events for different keys', () => {
    const { result } = renderHook(() => usePersistedState('test:mine', 'mine'))

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'test:other',
          newValue: JSON.stringify('irrelevant'),
        }),
      )
    })

    expect(result.current[0]).toBe('mine')
  })

  it('resets to default when storage event has null newValue', () => {
    localStorage.setItem('test:clear', JSON.stringify('was-set'))
    const { result } = renderHook(() => usePersistedState('test:clear', 'default'))
    expect(result.current[0]).toBe('was-set')

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'test:clear',
          newValue: null,
        }),
      )
    })

    expect(result.current[0]).toBe('default')
  })

  it('ignores corrupt storage events gracefully', () => {
    const { result } = renderHook(() => usePersistedState('test:bad-event', 'safe'))

    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'test:bad-event',
          newValue: 'not{valid}json',
        }),
      )
    })

    expect(result.current[0]).toBe('safe')
  })

  it('handles localStorage.setItem failure gracefully', () => {
    const { result } = renderHook(() => usePersistedState('test:quota', 'initial'))

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError')
    })

    act(() => {
      result.current[1]('in-memory-only')
    })

    expect(result.current[0]).toBe('in-memory-only')
  })

  it('cleans up storage event listener on unmount', () => {
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const { unmount } = renderHook(() => usePersistedState('test:cleanup', 'val'))

    unmount()

    expect(removeSpy).toHaveBeenCalledWith('storage', expect.any(Function))
  })

  it('works with boolean values', () => {
    const { result } = renderHook(() => usePersistedState('test:bool', false))

    act(() => {
      result.current[1](true)
    })

    expect(result.current[0]).toBe(true)
    expect(JSON.parse(localStorage.getItem('test:bool')!)).toBe(true)
  })

  it('works with null as a valid stored value', () => {
    localStorage.setItem('test:null', JSON.stringify(null))
    const { result } = renderHook(() =>
      usePersistedState<string | null>('test:null', 'fallback'),
    )
    expect(result.current[0]).toBeNull()
  })
})
