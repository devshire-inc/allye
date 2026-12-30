import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getMfaTicket } from '@/lib/mfa-ticket-store'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  loginWithSocialTokens: vi.fn(),
  oauthExchange: vi.fn(),
  info: vi.fn(),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ loginWithSocialTokens: mocks.loginWithSocialTokens }) }))
vi.mock('@/lib/api/auth-bridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/auth-bridge')>()),
  oauthExchange: mocks.oauthExchange,
}))
vi.mock('@v2/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@v2/ui')>()),
  toast: { info: mocks.info, success: vi.fn(), error: vi.fn() },
}))

import { useDesktopOAuth } from '../../hooks/use-desktop-oauth'

function codeError(code: string): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 400,
    statusText: '',
    data: { statusCode: 400, code, message: code },
    headers: {},
    config: { headers: {} } as never,
  })
}

describe('useDesktopOAuth', () => {
  let codeCb: (payload: { code: string; codeVerifier: string }) => void
  let ignoredCb: () => void
  const unlistenCode = vi.fn()
  const unlistenIgnored = vi.fn()
  const auth = {
    startOAuth: vi.fn(),
    onOAuthCode: vi.fn((cb: typeof codeCb) => {
      codeCb = cb
      return unlistenCode
    }),
    onOAuthIgnored: vi.fn((cb: () => void) => {
      ignoredCb = cb
      return unlistenIgnored
    }),
    oauthResult: vi.fn(),
    rendererReady: vi.fn(),
    rendererNotReady: vi.fn(),
  }
  const onError = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { auth }
  })
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  const mount = (returnPath = '/projects') => renderHook(() => useDesktopOAuth({ returnPath, onError }))

  it('registers both listeners, then signals ready, and undoes both on unmount', () => {
    const { unmount } = mount()
    expect(auth.onOAuthCode).toHaveBeenCalledTimes(1)
    expect(auth.onOAuthIgnored).toHaveBeenCalledTimes(1)
    expect(auth.rendererReady).toHaveBeenCalledTimes(1)
    expect(auth.rendererReady.mock.invocationCallOrder[0]).toBeGreaterThan(auth.onOAuthCode.mock.invocationCallOrder[0])
    unmount()
    expect(unlistenCode).toHaveBeenCalled()
    expect(unlistenIgnored).toHaveBeenCalled()
    expect(auth.rendererNotReady).toHaveBeenCalledTimes(1)
  })

  it('does nothing outside Electron', () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    const { result } = mount()
    expect(result.current.isDesktop).toBe(false)
    expect(auth.rendererReady).not.toHaveBeenCalled()
  })

  it('starts the browser flow through main with the API base', async () => {
    auth.startOAuth.mockResolvedValue(undefined)
    const { result } = mount()
    await act(() => result.current.start('github'))
    expect(auth.startOAuth).toHaveBeenCalledWith('github', expect.any(String))
    expect(onError).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.any(String) }))
  })

  it('reports a start failure through the user error mapper', async () => {
    auth.startOAuth.mockRejectedValue(new Error('boom'))
    const { result } = mount()
    await act(() => result.current.start('google'))
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ title: expect.any(String) }))
  })

  it('exchanges the code with its verifier, starts the session and navigates to the return path', async () => {
    mocks.oauthExchange.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' })
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
    mount('/projects/x')
    await act(async () => codeCb({ code: 'code-1234567890abcd', codeVerifier: 'verifier' }))
    expect(mocks.oauthExchange).toHaveBeenCalledWith({ code: 'code-1234567890abcd', codeVerifier: 'verifier' })
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/projects/x', { replace: true }))
    expect(mocks.loginWithSocialTokens).toHaveBeenCalledWith('a', 'r', '/projects/x')
    expect(auth.oauthResult).toHaveBeenCalledWith(true)
  })

  it('holds the MFA ticket and continues on the MFA path with the return path', async () => {
    mocks.oauthExchange.mockResolvedValue({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket-1' })
    mount('/projects/x')
    await act(async () => codeCb({ code: 'code-1234567890abcd', codeVerifier: 'verifier' }))
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent('/projects/x')}`, { replace: true }),
    )
    expect(getMfaTicket()).toEqual(expect.objectContaining({ ticket: 'ticket-1', purpose: 'login_mfa' }))
    expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
  })

  it('shows the table message for OAUTH_CODE_INVALID and does not navigate', async () => {
    mocks.oauthExchange.mockRejectedValue(codeError('OAUTH_CODE_INVALID'))
    mount()
    await act(async () => codeCb({ code: 'code-1234567890abcd', codeVerifier: 'verifier' }))
    await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'OAUTH_CODE_INVALID' })))
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(auth.oauthResult).toHaveBeenCalledWith(false)
    expect(mocks.info).not.toHaveBeenCalled()
  })

  it('toasts when a link is not valid or no sign-in is waiting and never exchanges', () => {
    mount()
    act(() => ignoredCb())
    expect(mocks.info).toHaveBeenCalledWith('That sign-in link is not valid or no sign-in is waiting. Start again from the sign-in screen.')
    expect(mocks.oauthExchange).not.toHaveBeenCalled()
  })
})
