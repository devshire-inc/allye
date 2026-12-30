import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useMediaQuery, useIsDesktop, useIsMobileBreakpoint } from '../use-media-query'

describe('useMediaQuery', () => {
  let listeners: Map<string, ((e: MediaQueryListEvent) => void)[]>
  let matchesMap: Map<string, boolean>

  beforeEach(() => {
    listeners = new Map()
    matchesMap = new Map()

    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
      if (!listeners.has(query)) listeners.set(query, [])
      return {
        matches: matchesMap.get(query) ?? false,
        media: query,
        addEventListener: (_: string, handler: (e: MediaQueryListEvent) => void) => {
          listeners.get(query)!.push(handler)
        },
        removeEventListener: (_: string, handler: (e: MediaQueryListEvent) => void) => {
          const arr = listeners.get(query)!
          const idx = arr.indexOf(handler)
          if (idx >= 0) arr.splice(idx, 1)
        },
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      } as unknown as MediaQueryList
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('should return false when query does not match', () => {
    matchesMap.set('(min-width: 1024px)', false)
    const { result } = renderHook(() => useMediaQuery('(min-width: 1024px)'))
    expect(result.current).toBe(false)
  })

  it('should return true when query matches', () => {
    matchesMap.set('(min-width: 1024px)', true)
    const { result } = renderHook(() => useMediaQuery('(min-width: 1024px)'))
    expect(result.current).toBe(true)
  })

  it('should update when media query changes', () => {
    matchesMap.set('(min-width: 1024px)', false)
    const { result } = renderHook(() => useMediaQuery('(min-width: 1024px)'))
    expect(result.current).toBe(false)

    act(() => {
      matchesMap.set('(min-width: 1024px)', true)
      const handlers = listeners.get('(min-width: 1024px)') ?? []
      handlers.forEach(h => h({ matches: true } as MediaQueryListEvent))
    })
    expect(result.current).toBe(true)
  })

  it('should clean up listener on unmount', () => {
    matchesMap.set('(min-width: 768px)', false)
    const { unmount } = renderHook(() => useMediaQuery('(min-width: 768px)'))
    expect(listeners.get('(min-width: 768px)')!.length).toBe(1)
    unmount()
    expect(listeners.get('(min-width: 768px)')!.length).toBe(0)
  })
})

describe('useIsDesktop', () => {
  it('should call useMediaQuery with desktop breakpoint', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(() => ({
      matches: true,
      media: '',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList))

    const { result } = renderHook(() => useIsDesktop())
    expect(result.current).toBe(true)
  })
})

describe('useIsMobileBreakpoint', () => {
  it('should call useMediaQuery with mobile breakpoint', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(() => ({
      matches: true,
      media: '',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList))

    const { result } = renderHook(() => useIsMobileBreakpoint())
    expect(result.current).toBe(true)
  })
})
