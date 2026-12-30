import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UPDATE_STALL_MS, useAppUpdater } from '../use-app-updater'

function mockApi() {
  const h: Record<string, (arg?: never) => void> = {}
  const unl = { a: vi.fn(), p: vi.fn(), d: vi.fn() }
  const api = {
    onUpdateAvailable: vi.fn((c) => ((h.a = c), unl.a)),
    onUpdateProgress: vi.fn((c) => ((h.p = c), unl.p)),
    onUpdateDownloaded: vi.fn((c) => ((h.d = c), unl.d)),
    downloadUpdate: vi.fn(),
    installUpdate: vi.fn(),
    platform: 'linux',
  }
  window.electronAPI = api as never
  return { api, h, unl }
}

afterEach(() => {
  delete window.electronAPI
})

describe('useAppUpdater', () => {
  it('walks idle -> available -> downloading -> downloaded and never acts automatically', () => {
    const { api, h } = mockApi()
    const { result } = renderHook(() => useAppUpdater())
    expect(result.current.state).toEqual({ status: 'idle' })
    act(() => h.a({ version: '1.2.0', releaseDate: '2026-01-01' } as never))
    expect(result.current.state).toEqual({ status: 'available', version: '1.2.0', releaseDate: '2026-01-01' })
    expect(api.downloadUpdate).not.toHaveBeenCalled()
    act(() => result.current.install())
    expect(api.installUpdate).not.toHaveBeenCalled()
    act(() => result.current.download())
    act(() => result.current.download())
    expect(api.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(result.current.state.status).toBe('downloading')
    act(() => h.p({ percent: 42, bytesPerSecond: 1, transferred: 2, total: 3 } as never))
    expect(result.current.state).toMatchObject({ status: 'downloading', percent: 42 })
    act(() => h.d())
    expect(result.current.state).toMatchObject({ status: 'downloaded', version: '1.2.0' })
    act(() => result.current.install())
    act(() => result.current.install())
    expect(api.installUpdate).toHaveBeenCalledTimes(1)
  })

  it('moves to error when download throws and retries', () => {
    const { api, h } = mockApi()
    const { result } = renderHook(() => useAppUpdater())
    act(() => h.a({ version: '1', releaseDate: 'd' } as never))
    api.downloadUpdate.mockImplementationOnce(() => {
      throw new Error('net')
    })
    act(() => result.current.download())
    expect(result.current.state).toMatchObject({ status: 'error', message: 'net' })
    act(() => result.current.download())
    expect(api.downloadUpdate).toHaveBeenCalledTimes(2)
    expect(result.current.state.status).toBe('downloading')
  })

  it('ignores update-available while downloading, downloaded or installing', () => {
    const { api, h } = mockApi()
    const { result } = renderHook(() => useAppUpdater())
    act(() => h.a({ version: '1', releaseDate: 'd' } as never))
    act(() => result.current.download())
    act(() => h.a({ version: '2', releaseDate: 'd2' } as never))
    expect(result.current.state).toMatchObject({ status: 'downloading', version: '1' })
    act(() => h.d())
    act(() => h.a({ version: '2', releaseDate: 'd2' } as never))
    expect(result.current.state).toMatchObject({ status: 'downloaded', version: '1' })
    act(() => result.current.download())
    expect(api.downloadUpdate).toHaveBeenCalledTimes(1)
    act(() => result.current.install())
    act(() => h.a({ version: '2', releaseDate: 'd2' } as never))
    expect(result.current.state.status).toBe('installing')
  })

  it('unsubscribes on unmount and no-ops outside Electron', () => {
    const { unl } = mockApi()
    renderHook(() => useAppUpdater()).unmount()
    expect(unl.a).toHaveBeenCalled()
    expect(unl.p).toHaveBeenCalled()
    expect(unl.d).toHaveBeenCalled()
    delete window.electronAPI
    const { result } = renderHook(() => useAppUpdater())
    act(() => {
      result.current.download()
      result.current.install()
    })
    expect(result.current.state).toEqual({ status: 'idle' })
  })

  describe('stall guard', () => {
    afterEach(() => {
      vi.useRealTimers()
    })
    const start = () => {
      vi.useFakeTimers()
      const m = mockApi()
      const r = renderHook(() => useAppUpdater())
      act(() => m.h.a({ version: '1', releaseDate: 'd' } as never))
      act(() => r.result.current.download())
      return { ...m, ...r }
    }

    it('errors after a silent stall and retries once on download()', () => {
      const { api, result } = start()
      act(() => vi.advanceTimersByTime(UPDATE_STALL_MS))
      expect(result.current.state).toMatchObject({ status: 'error', version: '1' })
      act(() => result.current.download())
      expect(api.downloadUpdate).toHaveBeenCalledTimes(2)
      expect(result.current.state.status).toBe('downloading')
    })

    it('progress events keep the download alive and downloaded clears the timer', () => {
      const { h, result } = start()
      const p = { percent: 1, bytesPerSecond: 1, transferred: 1, total: 2 } as never
      act(() => vi.advanceTimersByTime(UPDATE_STALL_MS - 1))
      act(() => h.p(p))
      act(() => vi.advanceTimersByTime(UPDATE_STALL_MS - 1))
      expect(result.current.state.status).toBe('downloading')
      act(() => h.d())
      act(() => vi.advanceTimersByTime(UPDATE_STALL_MS * 2))
      expect(result.current.state.status).toBe('downloaded')
    })

    it('unmount clears the timer', () => {
      const { unmount } = start()
      expect(vi.getTimerCount()).toBe(1)
      unmount()
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})
