import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ getLegalVersions: vi.fn() }))
vi.mock('@/lib/api/legal', () => ({ getLegalVersions: mocks.getLegalVersions }))

import { useLegalVersions } from '../../hooks/use-legal-versions'

beforeEach(() => vi.resetAllMocks())

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useLegalVersions', () => {
  it('loads on mount', async () => {
    mocks.getLegalVersions.mockResolvedValue({ terms: 't1', privacy: 'p1' })
    const { result } = renderHook(() => useLegalVersions())
    expect(result.current.status).toBe('loading')
    expect(result.current.versions).toBeNull()
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.versions).toEqual({ terms: 't1', privacy: 'p1' })
  })

  it('reports an error', async () => {
    mocks.getLegalVersions.mockRejectedValue(new Error('x'))
    const { result } = renderHook(() => useLegalVersions())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.versions).toBeNull()
  })

  it('refetch goes loading then ready with the new versions', async () => {
    mocks.getLegalVersions.mockResolvedValueOnce({ terms: 't1', privacy: 'p1' })
    const { result } = renderHook(() => useLegalVersions())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const d = deferred<{ terms: string; privacy: string }>()
    mocks.getLegalVersions.mockReturnValueOnce(d.promise)
    let p!: Promise<void>
    act(() => {
      p = result.current.refetch()
    })
    expect(result.current.status).toBe('loading')
    await act(async () => {
      d.resolve({ terms: 't2', privacy: 'p2' })
      await p
    })
    expect(result.current.status).toBe('ready')
    expect(result.current.versions).toEqual({ terms: 't2', privacy: 'p2' })
  })

  it('a failed refetch is an error without the old versions', async () => {
    mocks.getLegalVersions.mockResolvedValueOnce({ terms: 't1', privacy: 'p1' })
    const { result } = renderHook(() => useLegalVersions())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    mocks.getLegalVersions.mockRejectedValueOnce(new Error('x'))
    await act(async () => {
      await result.current.refetch()
    })
    expect(result.current.status).toBe('error')
    expect(result.current.versions).toBeNull()
  })

  it('ignores a superseded call', async () => {
    const first = deferred<{ terms: string; privacy: string }>()
    mocks.getLegalVersions.mockReturnValueOnce(first.promise)
    const { result } = renderHook(() => useLegalVersions())
    mocks.getLegalVersions.mockResolvedValueOnce({ terms: 'new', privacy: 'new' })
    await act(async () => {
      await result.current.refetch()
    })
    await act(async () => {
      first.resolve({ terms: 'old', privacy: 'old' })
      await first.promise
    })
    expect(result.current.versions).toEqual({ terms: 'new', privacy: 'new' })
  })

  it('ignores a result after unmount', async () => {
    const d = deferred<{ terms: string; privacy: string }>()
    mocks.getLegalVersions.mockReturnValueOnce(d.promise)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { unmount } = renderHook(() => useLegalVersions())
    unmount()
    await act(async () => {
      d.resolve({ terms: 't', privacy: 'p' })
      await d.promise
    })
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })
})
