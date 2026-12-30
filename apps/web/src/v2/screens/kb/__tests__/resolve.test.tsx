import { renderHook, waitFor } from '@testing-library/react'
import { useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { kbService } from '@/services/kb.service'
import { queryKeys } from '@/lib/query-keys'
import { useKbResolve } from '../useKbResolve'
import { KB_NO_CAPABILITIES } from '../kb-shell-context'
import { kbWrapper, makeKbPage, makeQueryClient } from './harness'

vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { resolvePage: vi.fn() } }
})

const resolvePage = vi.mocked(kbService.resolvePage)

function useProbe(props: Parameters<typeof useKbResolve>[0]) {
  const state = useKbResolve(props)
  const { pathname, hash } = useLocation()
  return { state, pathname, hash }
}

describe('useKbResolve', () => {
  beforeEach(() => {
    resolvePage.mockReset()
  })

  it('resolves by short id only and exposes page, space, capabilities and canonical path', async () => {
    const page = makeKbPage({ capabilities: { read: true, write: false, delete: false } })
    resolvePage.mockResolvedValue(page)
    const { result } = renderHook(() => useProbe({ spaceKey: 'ALY', slugAndShortId: 'stale-slug-abcdefghij' }), {
      wrapper: kbWrapper('/kb/ALY/stale-slug-abcdefghij'),
    })
    await waitFor(() => expect(result.current.state.status).toBe('ready'))
    expect(resolvePage).toHaveBeenCalledWith('/kb/ALY/abcdefghij')
    expect(result.current.state).toMatchObject({
      status: 'ready',
      page,
      spaceKey: 'ALY',
      capabilities: { read: true, write: false, delete: false },
      canonicalPath: '/kb/ALY/intro-abcdefghij',
    })
  })

  it('warms the page cache', async () => {
    const client = makeQueryClient()
    resolvePage.mockResolvedValue(makeKbPage())
    renderHook(() => useKbResolve({ spaceKey: 'ALY', slugAndShortId: 'intro-abcdefghij' }), {
      wrapper: kbWrapper('/kb/ALY/intro-abcdefghij', client),
    })
    await waitFor(() => expect(client.getQueryData(queryKeys.kb.page('page-1'))).toBeTruthy())
  })

  it('replaces a non-canonical location with url_path and keeps the fragment', async () => {
    resolvePage.mockResolvedValue(makeKbPage({ canonical: false, url_path: '/kb/ALY/new-slug-abcdefghij' }))
    const { result } = renderHook(() => useProbe({ spaceKey: 'ALY', slugAndShortId: 'old-abcdefghij' }), {
      wrapper: kbWrapper('/kb/ALY/old-abcdefghij#h-1'),
    })
    await waitFor(() => expect(result.current.pathname).toBe('/kb/ALY/new-slug-abcdefghij'))
    expect(result.current.hash).toBe('#h-1')
  })

  it('does not navigate for a canonical page', async () => {
    resolvePage.mockResolvedValue(makeKbPage())
    const { result } = renderHook(() => useProbe({ spaceKey: 'ALY', slugAndShortId: 'intro-abcdefghij' }), {
      wrapper: kbWrapper('/kb/ALY/intro-abcdefghij'),
    })
    await waitFor(() => expect(result.current.state.status).toBe('ready'))
    expect(result.current.pathname).toBe('/kb/ALY/intro-abcdefghij')
  })

  it.each([
    ['search', 'intro-abcdefghij'],
    ['trash', 'intro-abcdefghij'],
    ['ALY', 'short'],
    ['ALY', 'intro-ABC'],
    ['A/B', 'intro-abcdefghij'],
  ])('malformed %s / %s is not-found with no API call', (spaceKey, slug) => {
    const { result } = renderHook(() => useKbResolve({ spaceKey, slugAndShortId: slug }), { wrapper: kbWrapper('/kb') })
    expect(result.current.status).toBe('not-found')
    expect(result.current.capabilities).toEqual(KB_NO_CAPABILITIES)
    expect(resolvePage).not.toHaveBeenCalled()
  })

  it('without a page segment it is ready with no page and takes the space from ?space= (spaceParam)', () => {
    const { result } = renderHook(() => useKbResolve({ spaceKey: null, slugAndShortId: undefined, spaceParam: 'ALY' }), {
      wrapper: kbWrapper('/kb?space=ALY'),
    })
    expect(result.current).toMatchObject({ status: 'ready', page: null, spaceKey: 'ALY' })
    expect(resolvePage).not.toHaveBeenCalled()
  })

  it('capabilities are none until the page answers', async () => {
    resolvePage.mockImplementation(() => new Promise(() => undefined))
    const { result } = renderHook(() => useKbResolve({ spaceKey: 'ALY', slugAndShortId: 'intro-abcdefghij' }), {
      wrapper: kbWrapper('/kb/ALY/intro-abcdefghij'),
    })
    await waitFor(() => expect(resolvePage).toHaveBeenCalledTimes(1))
    expect(result.current.status).toBe('loading')
    expect(result.current.capabilities).toEqual(KB_NO_CAPABILITIES)
  })
})
