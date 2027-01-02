import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  navigate: vi.fn(),
  login: vi.fn(),
  loginWithCode: vi.fn(),
  loginWithPasskey: vi.fn(),
  assign: vi.fn(),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ login: mocks.login, loginWithCode: mocks.loginWithCode, loginWithPasskey: mocks.loginWithPasskey }) }))
vi.mock('@/services/api', () => ({ default: { post: mocks.post } }))

import { useLoginFlow } from '../../hooks/use-login-flow'
import { clearPendingInvite, joinPassFor, savePendingInvite } from '../../lib/pending-invite-store'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

describe('useLoginFlow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearPendingInvite()
    vi.stubGlobal('location', { ...window.location, assign: mocks.assign })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('navigates with replace after sign in', async () => {
    mocks.login.mockResolvedValue({})
    const { result } = renderHook(() => useLoginFlow({ redirect: '/projects/x?y=1' }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.login).toHaveBeenCalledWith({ email: 'a@b.co', password: 'secret123' })
    expect(mocks.navigate).toHaveBeenCalledWith('/projects/x?y=1', { replace: true })
  })

  it.each(['//evil', 'https://evil.example', '/hq//evil', '/hq/\\evil', '/hq/%2F%2Fevil', 'javascript:alert(1)'])(
    'never navigates to %s',
    async (bad) => {
      mocks.login.mockResolvedValue({})
      const { result } = renderHook(() => useLoginFlow({ redirect: bad }))
      await act(() => result.current.submit('a@b.co', 'secret123'))
      expect(mocks.navigate).toHaveBeenCalledWith('/', { replace: true })
    },
  )

  it('a passkey sends the invite link along, and holds the pass it gets instead of a session', async () => {
    savePendingInvite('link')
    mocks.loginWithPasskey.mockResolvedValue({ joinPass: 'pass' })
    const { result } = renderHook(() => useLoginFlow({ redirect: '/accept-invite' }))
    await act(() => result.current.submitPasskey())
    expect(mocks.loginWithPasskey).toHaveBeenCalledWith({ inviteLinkToken: 'link' })
    expect(joinPassFor('link')).toBe('pass')
    expect(mocks.navigate).toHaveBeenCalledWith('/accept-invite', { replace: true })
  })

  it('a passkey leaves the next step to the screen that asked for the sign-in', async () => {
    mocks.loginWithPasskey.mockResolvedValue({})
    const onSignedIn = vi.fn()
    const { result } = renderHook(() => useLoginFlow({ redirect: '/oauth/consent?interaction_uid=abc', onSignedIn }))
    await act(() => result.current.submitPasskey())
    expect(onSignedIn).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ pending: false, passkeyPending: false, error: null })
  })

  it('goes straight to the redirect target after login, never to a status route', async () => {
    mocks.login.mockResolvedValue({})
    const { result } = renderHook(() => useLoginFlow({ redirect: '/projects' }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledWith('/projects', { replace: true })
  })

  it('leaves the next step to the screen that asked for the sign-in, but still asks for the second factor', async () => {
    mocks.login.mockResolvedValueOnce({}).mockResolvedValueOnce({ mfaRequired: true, mfaEnrolled: true })
    const onSignedIn = vi.fn()
    const consent = '/oauth/consent?interaction_uid=abc'
    const { result } = renderHook(() => useLoginFlow({ redirect: consent, onSignedIn }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(onSignedIn).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).not.toHaveBeenCalled()
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent(consent)}`, { replace: false })
    expect(onSignedIn).toHaveBeenCalledTimes(1)
  })

  it('carries the redirect to the MFA hop only when the target is not root', async () => {
    mocks.login.mockResolvedValue({ mfaRequired: true, mfaEnrolled: true })
    const { result } = renderHook(() => useLoginFlow({ redirect: '/oauth/consent?interaction_uid=abc&x=1' }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenCalledWith(
      `/mfa/verify?redirect=${encodeURIComponent('/oauth/consent?interaction_uid=abc')}`,
      { replace: true },
    )
    mocks.navigate.mockClear()
    mocks.login.mockResolvedValue({ mfaRequired: true, mfaEnrolled: false })
    const second = renderHook(() => useLoginFlow({ redirect: '//evil' }))
    await act(() => second.result.current.submit('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenCalledWith('/mfa/setup', { replace: true })
  })

  it('resends the verification email and shows the sent state', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    mocks.login.mockRejectedValue(
      axiosError(401, { error: { message: { code: 'EMAIL_NOT_VERIFIED', message: 'Verify first', email: 'srv@b.co' } } }),
    )
    mocks.post.mockResolvedValue({ data: {} })
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(result.current.unverifiedEmail).toBe('srv@b.co')
    expect(result.current.error).toBeNull()
    await act(() => result.current.resend())
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/resend-verification', { email: 'srv@b.co' })
    expect(result.current.resendCooldown).toBeGreaterThan(0)
    await act(() => result.current.resend())
    expect(mocks.post).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000)
    })
    expect(result.current.resendCooldown).toBe(0)
  })

  it('falls back to the typed email when the body carries none', async () => {
    mocks.login.mockRejectedValue(axiosError(401, { error: { message: { code: 'EMAIL_NOT_VERIFIED' } } }))
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.submit('typed@b.co', 'secret123'))
    expect(result.current.unverifiedEmail).toBe('typed@b.co')
  })

  it('maps other failures to a UserError and never shows Axios text', async () => {
    mocks.login.mockRejectedValue(axiosError(500, { error: { message: 'boom <secret> Request failed with status code 500' } }))
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(result.current.error).not.toBeNull()
    expect(JSON.stringify(result.current.error)).not.toMatch(/status code|boom|secret123/)
    expect(result.current.unverifiedEmail).toBeNull()
    expect(result.current.pending).toBe(false)
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('stores a PKCE verifier and the return path, then navigates to the API start URL', async () => {
    const { result } = renderHook(() => useLoginFlow({ redirect: '/projects/x?y=1' }))
    await act(() => result.current.signInWithProvider('github'))
    expect(mocks.assign).toHaveBeenCalledTimes(1)
    const url = new URL(mocks.assign.mock.calls[0][0] as string, 'http://localhost')
    expect(url.pathname).toBe('/api/auth/oauth/github/start')
    expect(url.searchParams.get('target')).toBe('web')
    expect(url.searchParams.get('redirect')).toBe('/hq/auth/callback')
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(takeVerifier()).toMatch(/^[A-Za-z0-9_-]{43,}$/)
    expect(takeReturnPath()).toBe('/projects/x?y=1')
  })

  it('on desktop opens the browser flow through main and keeps no verifier in web storage', async () => {
    const auth = {
      startOAuth: vi.fn().mockResolvedValue(undefined),
      onOAuthCode: vi.fn(() => vi.fn()),
      onOAuthIgnored: vi.fn(() => vi.fn()),
      oauthResult: vi.fn(),
      rendererReady: vi.fn(),
      rendererNotReady: vi.fn(),
    }
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { auth }
    try {
      const { result } = renderHook(() => useLoginFlow({ redirect: '/projects' }))
      await act(() => result.current.signInWithProvider('github'))
      expect(auth.startOAuth).toHaveBeenCalledWith('github', expect.any(String))
      expect(mocks.assign).not.toHaveBeenCalled()
      expect(takeVerifier()).toBeNull()
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })

  it('sanitizes a hostile redirect before storing the return path', async () => {
    const { result } = renderHook(() => useLoginFlow({ redirect: '//evil' }))
    await act(() => result.current.signInWithProvider('google'))
    expect(takeReturnPath()).toBe('/')
  })

  it('shows a message and keeps no verifier when social sign in cannot start', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota')
    })
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.signInWithProvider('google'))
    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(mocks.assign).not.toHaveBeenCalled()
    expect(takeVerifier()).toBeNull()
    spy.mockRestore()
  })

  it('navigates to mfa verify when MFA is required and enrolled', async () => {
    mocks.login.mockResolvedValue({ mfaRequired: true, mfaEnrolled: true })
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenCalledWith('/mfa/verify', { replace: true })
  })

  it('navigates to mfa setup when MFA is required and not enrolled', async () => {
    mocks.login.mockResolvedValue({ mfaRequired: true, mfaEnrolled: false })
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenCalledWith('/mfa/setup', { replace: true })
  })

  it('starts the Google OAuth flow', async () => {
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.signInWithProvider('google'))
    expect(mocks.assign.mock.calls[0][0]).toContain('/api/auth/oauth/google/start?')
  })

  it('starts the GitHub OAuth flow', async () => {
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.signInWithProvider('github'))
    expect(mocks.assign.mock.calls[0][0]).toContain('/api/auth/oauth/github/start?')
  })

  it('disables resend during the cooldown', async () => {
    mocks.login.mockRejectedValue(axiosError(401, { error: { message: { code: 'EMAIL_NOT_VERIFIED' } } }))
    mocks.post.mockResolvedValue({ data: {} })
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    await act(() => result.current.resend())
    expect(result.current.resendCooldown).toBe(30)
    await act(() => result.current.resend())
    expect(mocks.post).toHaveBeenCalledTimes(1)
  })

  it('shows the coded server message when resend fails', async () => {
    mocks.login.mockRejectedValue(axiosError(401, { error: { message: { code: 'EMAIL_NOT_VERIFIED' } } }))
    mocks.post.mockRejectedValue(axiosError(429, { error: { message: { code: 'RATE_LIMITED', message: 'Wait a minute before retrying' } } }))
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    await act(() => result.current.resend())
    expect(JSON.stringify(result.current.error)).toContain('Wait a minute before retrying')
    expect(result.current.resendCooldown).toBe(0)
  })

  it('shows the generic message and no Axios text when resend fails without a coded body', async () => {
    mocks.login.mockRejectedValue(axiosError(401, { error: { message: { code: 'EMAIL_NOT_VERIFIED' } } }))
    mocks.post.mockRejectedValue(axiosError(500, 'upstream <html>Request failed with status code 500</html>'))
    const { result } = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    await act(() => result.current.resend())
    expect(result.current.error).not.toBeNull()
    expect(result.current.error?.isUnexpected).toBe(true)
    expect(JSON.stringify(result.current.error)).not.toMatch(/status code|html|Request failed/)
  })

  it('resends to the email carried by the EMAIL_NOT_VERIFIED error, else the typed email', async () => {
    mocks.post.mockResolvedValue({ data: {} })
    mocks.login.mockRejectedValueOnce(
      axiosError(401, { error: { message: { code: 'EMAIL_NOT_VERIFIED', email: 'carried@b.co' } } }),
    )
    const first = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => first.result.current.submit('typed@b.co', 'secret123'))
    await act(() => first.result.current.resend())
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/resend-verification', { email: 'carried@b.co' })
    mocks.login.mockRejectedValueOnce(axiosError(401, { error: { message: { code: 'EMAIL_NOT_VERIFIED' } } }))
    const second = renderHook(() => useLoginFlow({ redirect: null }))
    await act(() => second.result.current.submit('typed@b.co', 'secret123'))
    await act(() => second.result.current.resend())
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/resend-verification', { email: 'typed@b.co' })
  })

  it('sends the invite link token when the return path is the accept page, and comes back there with the pass', async () => {
    savePendingInvite('lt')
    mocks.login.mockResolvedValue({ joinPass: 'jp' })
    const { result } = renderHook(() => useLoginFlow({ redirect: '/accept-invite' }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.login).toHaveBeenCalledWith({ email: 'a@b.co', password: 'secret123', inviteLinkToken: 'lt' })
    expect(joinPassFor('lt')).toBe('jp')
    expect(mocks.navigate).toHaveBeenCalledWith('/accept-invite', { replace: true })
  })

  it('never sends a stored invite link token with another return path', async () => {
    savePendingInvite('lt')
    mocks.login.mockResolvedValue({})
    const { result } = renderHook(() => useLoginFlow({ redirect: '/projects' }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.login).toHaveBeenCalledWith({ email: 'a@b.co', password: 'secret123' })
  })

  it('sends the invite link token with a code too, and comes back with the pass', async () => {
    savePendingInvite('lt')
    mocks.loginWithCode.mockResolvedValue({ joinPass: 'jp' })
    const { result } = renderHook(() => useLoginFlow({ redirect: '/accept-invite' }))
    await act(async () => expect(await result.current.submitCode('a@b.co', '12345678')).toBe('accepted'))
    expect(mocks.loginWithCode).toHaveBeenCalledWith({ email: 'a@b.co', code: '12345678', inviteLinkToken: 'lt' })
    expect(joinPassFor('lt')).toBe('jp')
    expect(mocks.navigate).toHaveBeenCalledWith('/accept-invite', { replace: true })
  })

  it('carries the invite to the MFA hop', async () => {
    savePendingInvite('lt')
    mocks.login.mockResolvedValue({ mfaRequired: true, mfaEnrolled: true })
    const { result } = renderHook(() => useLoginFlow({ redirect: '/accept-invite' }))
    await act(() => result.current.submit('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent('/accept-invite')}`, { replace: true })
    expect(joinPassFor('lt')).toBeNull()
  })
})
