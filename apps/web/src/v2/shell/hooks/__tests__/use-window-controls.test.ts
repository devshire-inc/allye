import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useWindowControls } from '../use-window-controls'

function mockApi(initial = false) {
  let cb: (m: boolean) => void = () => {}
  const unlisten = vi.fn()
  const api = {
    isMaximized: vi.fn().mockResolvedValue(initial),
    onMaximizedChange: vi.fn((c: (m: boolean) => void) => {
      cb = c
      return unlisten
    }),
    minimize: vi.fn(),
    maximize: vi.fn(),
    close: vi.fn(),
    platform: 'linux',
  }
  window.electronAPI = api as never
  return { api, unlisten, emit: (m: boolean) => cb(m) }
}

afterEach(() => {
  delete window.electronAPI
})

describe('useWindowControls', () => {
  it('tracks initial and changed maximized state and unlistens on unmount', async () => {
    const { api, unlisten, emit } = mockApi(true)
    const { result, unmount } = renderHook(() => useWindowControls())
    expect(result.current.available).toBe(true)
    await vi.waitFor(() => expect(result.current.isMaximized).toBe(true))
    act(() => emit(false))
    expect(result.current.isMaximized).toBe(false)
    act(() => {
      result.current.minimize()
      result.current.maximize()
      result.current.close()
    })
    expect(api.minimize).toHaveBeenCalled()
    expect(api.maximize).toHaveBeenCalled()
    expect(api.close).toHaveBeenCalled()
    unmount()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('is a safe no-op outside Electron', () => {
    const { result } = renderHook(() => useWindowControls())
    expect(result.current.available).toBe(false)
    expect(result.current.isMaximized).toBe(false)
    expect(() => {
      result.current.minimize()
      result.current.maximize()
      result.current.close()
    }).not.toThrow()
  })
})
