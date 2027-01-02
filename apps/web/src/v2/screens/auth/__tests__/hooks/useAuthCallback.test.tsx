import { StrictMode, createElement, type PropsWithChildren } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearMfaTicket, getMfaTicket } from '@/lib/mfa-ticket-store'
import { storeVerifier, takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  navigate: vi.fn(),
  loginWithSocialTokens: vi.fn(),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ loginWithSocialTokens: mocks.loginWithSocialTokens }) }))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))

import { useAuthCallback } from '../../hooks/use-auth-callback'
import { clearPendingInvite, joinPassFor, savePendingInvite } from '../../lib/pending-invite-store'

const CODE = 'c'.repeat(43)
const VERIFIER = 'v'.repeat(43)
const INVALID_COPY = 'We could not complete sign-in with that provider. Try again.'

function at(url: string) {
  window.history.replaceState({}, '', url)
}

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

describe('useAuthCallback (API PKCE flow)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearPendingInvite()
    clearMfaTicket()
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
    mocks.post.mockResolvedValue({ data: { data: { accessToken: 'web-access', refreshToken: 'web-refresh' } } })
    at('/hq/auth/callback')
  })
  afterEach(() => at('/'))

  it('strips the code from the URL before the exchange resolves', async () => {
    mocks.post.mockReturnValue(new Promise(() => {}))
    storeVerifier(VERIFIER, '/projects')
    at(`/hq/auth/callback?code=${CODE}&keep=1`)
    renderHook(() => useAuthCallback())
    expect(window.location.search).toBe('?keep=1')
    expect(window.location.search).not.toContain(CODE)
    await waitFor(() => expect(mocks.post).toHaveBeenCalled())
  })

  it('exchanges { code, codeVerifier }, removes the verifier and signs in at the stored return path', async () => {
    storeVerifier(VERIFIER, '/projects/x?y=1')
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('success'))
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/oauth/exchange', { code: CODE, codeVerifier: VERIFIER })
    expect(takeVerifier()).toBeNull()
    expect(takeReturnPath()).toBeNull()
    expect(mocks.loginWithSocialTokens).toHaveBeenCalledWith('web-access', 'web-refresh', '/projects/x?y=1')
    expect(mocks.navigate).toHaveBeenCalledWith('/projects/x?y=1', { replace: true })
  })

  it.each([
    ['/projects/x', '/login?redirect=%2Fprojects%2Fx'],
    ['/oauth/consent?interaction_uid=abc', '/oauth/consent?interaction_uid=abc'],
    ['/', '/login'],
  ])('who must use a passkey is told so, and goes back to a sign-in that still opens %s', async (wanted, back) => {
    mocks.post.mockRejectedValue(axiosError(401, { error: { statusCode: 401, message: { code: 'PASSKEY_REQUIRED', message: 'server text' } } }))
    storeVerifier(VERIFIER, wanted)
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error?.title).toBe('Your organization requires two-step verification. Sign in with your passkey.')
    expect(result.current.backTarget).toBe(back)
    expect(getMfaTicket()).toBeNull()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('never navigates to an unsafe stored return path', async () => {
    storeVerifier(VERIFIER, '//evil.example')
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('success'))
    expect(mocks.navigate).toHaveBeenCalledWith('/', { replace: true })
  })

  it('exchanges once under StrictMode', async () => {
    storeVerifier(VERIFIER)
    at(`/hq/auth/callback?code=${CODE}`)
    const wrapper = ({ children }: PropsWithChildren) => createElement(StrictMode, null, children)
    const { result } = renderHook(() => useAuthCallback(), { wrapper })
    await waitFor(() => expect(result.current.status).toBe('success'))
    expect(mocks.post).toHaveBeenCalledTimes(1)
    expect(mocks.loginWithSocialTokens).toHaveBeenCalledTimes(1)
  })

  it('fails with the OAUTH_CODE_INVALID message and no request when the verifier is missing', async () => {
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error?.title).toBe(INVALID_COPY)
    expect(window.location.search).toBe('')
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('fails the same way when there is no code and no error', async () => {
    storeVerifier(VERIFIER)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error?.title).toBe(INVALID_COPY)
    expect(takeVerifier()).toBeNull()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('rejects a malformed code without a request', async () => {
    storeVerifier(VERIFIER)
    at('/hq/auth/callback?code=%3Cscript%3E')
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(mocks.post).not.toHaveBeenCalled()
    expect(takeVerifier()).toBeNull()
  })

  it('sets the MFA ticket and goes to /mfa/verify for an enrolled user', async () => {
    mocks.post.mockResolvedValue({ data: { data: { mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket-1' } } })
    storeVerifier(VERIFIER, '/projects')
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('success'))
    expect(getMfaTicket()).toEqual({ ticket: 'ticket-1', purpose: 'login_mfa' })
    expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent('/projects')}`, { replace: true })
    expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
  })

  it('sets a setup ticket and goes to /mfa/setup for a user without a factor, root target without redirect', async () => {
    mocks.post.mockResolvedValue({ data: { data: { mfaRequired: true, mfaEnrolled: false, mfaTicket: 'ticket-2' } } })
    storeVerifier(VERIFIER)
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('success'))
    expect(getMfaTicket()).toEqual({ ticket: 'ticket-2', purpose: 'setup' })
    expect(mocks.navigate).toHaveBeenCalledWith('/mfa/setup', { replace: true })
  })

  it('shows the OAUTH_CODE_INVALID message when the exchange rejects the code', async () => {
    mocks.post.mockRejectedValue(axiosError(400, { statusCode: 400, code: 'OAUTH_CODE_INVALID', message: 'Invalid code' }))
    storeVerifier(VERIFIER)
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error?.title).toBe(INVALID_COPY)
    expect(takeVerifier()).toBeNull()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('never shows raw error text for a non-API failure', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.post.mockRejectedValue(new Error(`exchange failed for ${CODE} ${VERIFIER}`))
    storeVerifier(VERIFIER)
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(JSON.stringify(result.current.error)).not.toContain(CODE)
    expect(JSON.stringify(result.current.error)).not.toContain(VERIFIER)
    log.mockRestore()
  })

  it('maps an OAUTH_REDIRECT_NOT_ALLOWED error query to its message and drops the stored attempt', async () => {
    storeVerifier(VERIFIER, '/projects')
    at('/hq/auth/callback?error=OAUTH_REDIRECT_NOT_ALLOWED')
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error?.title).toBe('That sign-in destination is not allowed.')
    expect(window.location.search).toBe('')
    expect(takeVerifier()).toBeNull()
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('shows the generic sign-in message for an unknown error query value', async () => {
    storeVerifier(VERIFIER)
    at('/hq/auth/callback?error=access_denied&error_description=Leaked%20text')
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error?.title).toBe(INVALID_COPY)
    expect(JSON.stringify(result.current.error)).not.toContain('Leaked')
    expect(window.location.search).toBe('')
  })

  it('ignores tokens in the URL hash: no exchange, hash removed, no session', async () => {
    storeVerifier(VERIFIER)
    at('/hq/auth/callback#access_token=fixture-identity&refresh_token=r')
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(mocks.post).not.toHaveBeenCalled()
    expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
    expect(window.location.hash).toBe('')
  })

  it('does not handle a code when the session cannot be established (error status)', async () => {
    mocks.loginWithSocialTokens.mockRejectedValue(new Error('profile failed'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    storeVerifier(VERIFIER)
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(mocks.navigate).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('sends the invite link token when the return path is the accept page, and comes back there with the pass', async () => {
    savePendingInvite('lt')
    mocks.post.mockResolvedValue({ data: { data: { joinPass: 'jp' } } })
    storeVerifier(VERIFIER, '/accept-invite')
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('success'))
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/oauth/exchange', { code: CODE, codeVerifier: VERIFIER, inviteLinkToken: 'lt' })
    expect(joinPassFor('lt')).toBe('jp')
    expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
    expect(mocks.navigate).toHaveBeenCalledWith('/accept-invite', { replace: true })
  })

  it('never sends a stored invite link token with another return path', async () => {
    savePendingInvite('lt')
    storeVerifier(VERIFIER, '/projects')
    at(`/hq/auth/callback?code=${CODE}`)
    const { result } = renderHook(() => useAuthCallback())
    await waitFor(() => expect(result.current.status).toBe('success'))
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/oauth/exchange', { code: CODE, codeVerifier: VERIFIER })
  })

  it.each([
    ['a cancelled sign-in', '?error=access_denied'],
    ['a sign-in destination that is refused', '?error=OAUTH_REDIRECT_NOT_ALLOWED'],
    ['a missing code', ''],
    ['a refused exchange', `?code=${CODE}`],
  ])('leads back to the invite after %s, and to the plain sign-in without one', async (_case, query) => {
    mocks.post.mockRejectedValue(axiosError(400, { statusCode: 400, code: 'OAUTH_CODE_INVALID', message: 'x' }))
    for (const [returnPath, back] of [['/accept-invite', '/login?redirect=/accept-invite'], ['/projects', '/login'], ['//evil', '/login']]) {
      storeVerifier(VERIFIER, returnPath)
      at(`/hq/auth/callback${query}`)
      const { result, unmount } = renderHook(() => useAuthCallback())
      await waitFor(() => expect(result.current.status).toBe('error'))
      expect(result.current.backTarget).toBe(back)
      unmount()
    }
  })

  it('keeps the way back to the invite when the account of the provider is queued', async () => {
    mocks.post.mockResolvedValue({ data: { data: { outcome: 'queued' } } })
    storeVerifier(VERIFIER, '/accept-invite')
    at(`/hq/auth/callback?code=${CODE}`)
    renderHook(() => useAuthCallback())
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login?redirect=/accept-invite', { replace: true, state: { queued: true } }))
  })
})
