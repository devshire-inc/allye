import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import {
  useDeviceType,
  useIsPhone,
  useIsMobile,
} from '@/hooks/use-mobile'

function setWidth(w: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: w })
}

describe('use-mobile hooks', () => {
  beforeEach(() => {
    setWidth(1280)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
  })

  afterEach(() => {
    setWidth(1280)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
  })

  it('reports phone below 640px', () => {
    setWidth(500)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    const { result } = renderHook(() => ({
      device: useDeviceType(),
      phone: useIsPhone(),
      mobile: useIsMobile(),
    }))
    expect(result.current.device).toBe('phone')
    expect(result.current.phone).toBe(true)
    expect(result.current.mobile).toBe(true)
  })

  it('reports tablet between 640 and 1024', () => {
    setWidth(800)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    const { result } = renderHook(() => ({
      device: useDeviceType(),
      mobile: useIsMobile(),
    }))
    expect(result.current.device).toBe('tablet')
    expect(result.current.mobile).toBe(true)
  })

  it('reports desktop at 1024 and above', () => {
    setWidth(1200)
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    const { result } = renderHook(() => ({
      device: useDeviceType(),
      mobile: useIsMobile(),
    }))
    expect(result.current.device).toBe('desktop')
    expect(result.current.mobile).toBe(false)
  })
})
