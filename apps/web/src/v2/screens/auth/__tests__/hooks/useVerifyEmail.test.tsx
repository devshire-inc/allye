import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { StrictMode, createElement, type PropsWithChildren } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ post: vi.fn(), navigate: vi.fn() }))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))

import { useVerifyEmail } from '../../hooks/use-verify-email'

function wrapperFor(url: string, strict = false) {
  return ({ children }: PropsWithChildren) => {
    const router = createElement(MemoryRouter, { initialEntries: [url] }, children)
    return strict ? createElement(StrictMode, null, router) : router
  }
}

function bridgeError(status: number, code: string): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data: { statusCode: status, code, message: 'x' },
    headers: {},
    config: { headers: {} } as never,
  })
}

describe('useVerifyEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.post.mockResolvedValue({ data: { message: 'Email verified' } })
    window.history.replaceState({}, '', '/hq/verify-email')
  })
  afterEach(() => {
    vi.useRealTimers()
    window.history.replaceState({}, '', '/')
  })

  it('waits for the user: no request on load with a link token, then posts it on confirm', async () => {
    window.history.replaceState({}, '', '/hq/verify-email?t=link-tok')
    const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor('/verify-email?t=link-tok', true) })
    await waitFor(() => expect(result.current.status).toBe('confirm'))
    expect(window.location.search).toBe('')
    expect(mocks.post).not.toHaveBeenCalled()
    await act(() => result.current.confirm())
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/verify-email', { linkToken: 'link-tok' })
    expect(result.current.status).toBe('success')
  })

  it.each(['?token=old', '#token_hash=hash-token', '?token=old#token_hash=hash-token'])(
    'AC-11: %s is removed from the URL, sends nothing and is not valid',
    async (tail) => {
      window.history.replaceState({}, '', `/hq/verify-email${tail}`)
      const query = tail.split('#')[0]
      const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor(`/verify-email${query}`, true) })
      await waitFor(() => expect(result.current.status).toBe('expired'))
      expect(window.location.search + window.location.hash).toBe('')
      await act(() => result.current.confirm())
      expect(mocks.post).not.toHaveBeenCalled()
    },
  )

  it('ignores a second confirm while the first is in flight', async () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor('/verify-email?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('confirm'))
    act(() => {
      void result.current.confirm()
      void result.current.confirm()
    })
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })

  it('navigates to login with a success notice after verification', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor('/verify-email?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('confirm'))
    await act(() => result.current.confirm())
    expect(mocks.navigate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2100)
    expect(mocks.navigate).toHaveBeenCalledWith('/login', { state: { notice: 'Your email is confirmed. Sign in to continue.' } })
  })

  it('is expired without a token', async () => {
    const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor('/verify-email') })
    await waitFor(() => expect(result.current.status).toBe('expired'))
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('shows the table message of a failed verification', async () => {
    mocks.post.mockRejectedValue(bridgeError(410, 'LINK_EXPIRED'))
    const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor('/verify-email?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('confirm'))
    await act(() => result.current.confirm())
    expect(result.current.status).toBe('error')
    expect(result.current.error?.title).toBe('This link has expired or was already used. Request a new one.')
    expect(result.current.error?.action).toEqual({ label: 'Request a new link', path: '/login' })
  })

  it('says the email is already confirmed when the link was already used', async () => {
    mocks.post.mockRejectedValue(bridgeError(409, 'LINK_USED'))
    const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor('/verify-email?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('confirm'))
    await act(() => result.current.confirm())
    expect(result.current.error?.title).toBe('Your email is already confirmed')
  })

  it('returns to confirm with the error after a non-link failure so the user can retry', async () => {
    mocks.post.mockRejectedValueOnce(bridgeError(503, 'MAIL_UNAVAILABLE'))
    const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor('/verify-email?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('confirm'))
    await act(() => result.current.confirm())
    expect(result.current.status).toBe('confirm')
    expect(result.current.error?.title).toBe('We could not send the email. Try again in a few minutes.')
    await act(() => result.current.confirm())
    expect(mocks.post).toHaveBeenCalledTimes(2)
    expect(result.current.status).toBe('success')
  })

  it('keeps a link error terminal', async () => {
    mocks.post.mockRejectedValue(bridgeError(410, 'LINK_EXPIRED'))
    const { result } = renderHook(() => useVerifyEmail(), { wrapper: wrapperFor('/verify-email?t=link-tok') })
    await waitFor(() => expect(result.current.status).toBe('confirm'))
    await act(() => result.current.confirm())
    await act(() => result.current.confirm())
    expect(result.current.status).toBe('error')
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })
})
