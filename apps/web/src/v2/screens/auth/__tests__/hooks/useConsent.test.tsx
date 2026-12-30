import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ConsentInteractionView } from '@/services/oauth.service'
import type * as OAuthModule from '@/services/oauth.service'

import { clearMfaTicket, getMfaTicket } from '@/lib/mfa-ticket-store'

import { takeReturnPath, takeVerifier } from '@/lib/oauth-pkce'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  details: vi.fn(),
  decide: vi.fn(),
  setupSession: vi.fn(),
  sudoStart: vi.fn(),
  factors: vi.fn(),
  loggerError: vi.fn(),
  assign: vi.fn(),
}))
let authState = { isAuthenticated: true, isLoading: false }
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({
    ...authState,
    user: { id: 'user-1', name: 'Test User', email: 'test@example.invalid' },
    login: mocks.login,
    logout: mocks.logout,
  }),
}))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaSetupSession: mocks.setupSession,
  mfaSudoStart: mocks.sudoStart,
  mfaFactors: mocks.factors,
}))
vi.mock('@/services/oauth.service', async (original) => ({
  ...(await original<typeof OAuthModule>()),
  oauthService: { getConsentInteraction: mocks.details, decideConsent: mocks.decide },
}))
vi.mock('@/services/logger.service', () => ({ Logger: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { OAuthInteractionError } from '@/services/oauth.service'
import { useOAuthConsent } from '../../hooks/use-oauth-consent'

const CSRF = 'c'.repeat(43)
const view: ConsentInteractionView = {
  interaction_uid: 'abc_1',
  client: { id: 'client', display_name: 'Registered Client' },
  resource: 'https://mcp.allye.app/mcp',
  scopes: ['mcp:tools'],
  eligible_tenants: [{ id: 'tenant-a', name: 'Tenant A', mfa_required: false }],
  expires_at: '2030-01-01T00:00:00.000Z',
  csrf_token: CSRF,
}
const CONSENT = `/oauth/consent?interaction_uid=${encodeURIComponent('abc_1')}`
const REDIRECT = 'https://api.allye.app/oauth/v2/authorize/xyz'

function axiosError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

async function loaded(options: Parameters<typeof useOAuthConsent>[0] = { uid: 'abc_1' }) {
  const hook = renderHook(() => useOAuthConsent(options))
  await waitFor(() => expect(hook.result.current.step).toBe('consent'))
  return hook
}

describe('useOAuthConsent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearMfaTicket()
    authState = { isAuthenticated: true, isLoading: false }
    vi.stubGlobal('location', { ...window.location, origin: 'https://app.allye.test', assign: mocks.assign })
    mocks.details.mockResolvedValue(view)
    mocks.decide.mockResolvedValue({ redirect_uri: REDIRECT })
    mocks.sudoStart.mockResolvedValue('sudo-1')
    mocks.factors.mockResolvedValue([{ id: 'f1', type: 'totp', status: 'verified' }])
  })
  afterEach(() => vi.unstubAllGlobals())

  it('sends the approve and deny bodies with the csrf token', async () => {
    const { result } = await loaded()
    await act(() => result.current.decide('approve'))
    expect(mocks.decide).toHaveBeenCalledWith('abc_1', { decision: 'approve', tenant_id: 'tenant-a', csrf_token: CSRF })

    const second = await loaded()
    await act(() => second.result.current.decide('deny'))
    expect(mocks.decide).toHaveBeenLastCalledWith('abc_1', { decision: 'deny', csrf_token: CSRF })
  })

  it('assigns only the returned redirect once', async () => {
    const { result } = await loaded()
    await act(async () => {
      await Promise.all([result.current.decide('approve'), result.current.decide('approve')])
    })
    await act(() => result.current.decide('approve'))
    expect(mocks.assign).toHaveBeenCalledTimes(1)
    expect(mocks.assign).toHaveBeenCalledWith(REDIRECT)
    expect(mocks.decide).toHaveBeenCalledTimes(1)
    expect(result.current.step).toBe('redirecting')
  })

  it('shows no view and does not fetch for a missing, repeated or malformed uid', async () => {
    for (const uid of [null, ['a', 'b'], 'bad uid!', 'x'.repeat(257)] as const) {
      const { result } = renderHook(() => useOAuthConsent({ uid }))
      await waitFor(() => expect(result.current.step).toBe('error'))
      expect(result.current.validUid).toBe(false)
      expect(result.current.error?.title).toBe('Invalid authorization request. Start a new connection in your application.')
    }
    expect(mocks.details).not.toHaveBeenCalled()
  })

  it('refetches the interaction after password login', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    mocks.login.mockResolvedValue({ mfaRequired: false })
    const { result } = renderHook(() => useOAuthConsent({ uid: 'abc_1' }))
    await waitFor(() => expect(result.current.step).toBe('login'))
    authState = { isAuthenticated: true, isLoading: false }
    await act(() => result.current.login('a@b.co', 'secret123'))
    expect(mocks.login).toHaveBeenCalledWith({ email: 'a@b.co', password: 'secret123' })
    await waitFor(() => expect(mocks.details).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(result.current.step).toBe('consent'))
  })

  it('preserves only the interaction uid through password login and MFA navigation', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    mocks.login.mockResolvedValue({ mfaRequired: true, mfaEnrolled: true })
    const { result } = renderHook(() => useOAuthConsent({ uid: 'abc_1' }))
    await waitFor(() => expect(result.current.step).toBe('login'))
    await act(() => result.current.login('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent(CONSENT)}`)
    mocks.login.mockResolvedValue({ mfaRequired: true, mfaEnrolled: false })
    await act(() => result.current.login('a@b.co', 'secret123'))
    expect(mocks.navigate).toHaveBeenLastCalledWith(`/mfa/setup?redirect=${encodeURIComponent(CONSENT)}`)
  })

  it('shows the coded server message when password login fails', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    mocks.login.mockRejectedValue(axiosError(401, { error: { message: { code: 'INVALID_CREDENTIALS', message: 'Bad credentials' } } }))
    const { result } = renderHook(() => useOAuthConsent({ uid: 'abc_1' }))
    await waitFor(() => expect(result.current.step).toBe('login'))
    await act(() => result.current.login('a@b.co', 'x'))
    expect(result.current.error?.title).toBe('Bad credentials')
    mocks.login.mockRejectedValue(new Error('boom'))
    await act(() => result.current.login('a@b.co', 'x'))
    expect(result.current.error?.title).toBe('Sign in failed. Try again.')
  })

  it('starts the API PKCE flow with the consent path as return path', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    const { result } = renderHook(() => useOAuthConsent({ uid: 'abc_1' }))
    await waitFor(() => expect(result.current.step).toBe('login'))
    await act(() => result.current.socialLogin('google'))
    expect(mocks.assign).toHaveBeenCalledTimes(1)
    const url = new URL(mocks.assign.mock.calls[0][0] as string, 'http://localhost')
    expect(url.pathname).toBe('/api/auth/oauth/google/start')
    expect(url.searchParams.get('target')).toBe('web')
    expect(url.searchParams.get('redirect')).toBe('/hq/auth/callback')
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(takeVerifier()).toMatch(/^[A-Za-z0-9_-]{43,}$/)
    expect(takeReturnPath()).toBe(CONSENT)
  })

  it('on desktop opens the browser flow through main and clears the pending state', async () => {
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
      authState = { isAuthenticated: false, isLoading: false }
      const { result } = renderHook(() => useOAuthConsent({ uid: 'abc_1' }))
      await waitFor(() => expect(result.current.step).toBe('login'))
      await act(() => result.current.socialLogin('github'))
      expect(auth.startOAuth).toHaveBeenCalledWith('github', expect.any(String))
      expect(mocks.assign).not.toHaveBeenCalled()
      expect(takeVerifier()).toBeNull()
      expect(result.current.loginPending).toBe(false)
    } finally {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })

  it('shows a message when social sign in cannot start', async () => {
    authState = { isAuthenticated: false, isLoading: false }
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota token=secret')
    })
    const { result } = renderHook(() => useOAuthConsent({ uid: 'abc_1' }))
    await waitFor(() => expect(result.current.step).toBe('login'))
    await act(() => result.current.socialLogin('google'))
    expect(result.current.error?.title).toBe('Social sign in could not start. Try again.')
    expect(takeVerifier()).toBeNull()
    expect(mocks.assign).not.toHaveBeenCalled()
    expect(result.current.loginPending).toBe(false)
    spy.mockRestore()
  })

  it('returns to login when the interaction answers 401', async () => {
    mocks.details.mockRejectedValue(new OAuthInteractionError(401, 'invalid_identity'))
    const { result } = renderHook(() => useOAuthConsent({ uid: 'abc_1' }))
    await waitFor(() => expect(result.current.step).toBe('login'))
    expect(result.current.error?.title).toBe('Sign in again to continue this authorization.')

    mocks.details.mockResolvedValue(view)
    const decided = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(401, 'invalid_identity'))
    await act(() => decided.result.current.decide('approve'))
    expect(decided.result.current.step).toBe('login')
    expect(decided.result.current.view).toBeNull()
  })

  it('starts a sudo ticket for MFA without asking a password when a factor exists', async () => {
    const { result } = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
    await act(() => result.current.decide('approve'))
    expect(mocks.setupSession).not.toHaveBeenCalled()
    expect(mocks.sudoStart).toHaveBeenCalledTimes(1)
    expect(mocks.factors).toHaveBeenCalledWith('sudo-1')
    expect(getMfaTicket()).toEqual({ ticket: 'sudo-1', purpose: 'sudo' })
    expect(sessionStorage.getItem('mfa_supabase_token')).toBeNull()
    expect(sessionStorage.getItem('mfa_supabase_refresh')).toBeNull()
    expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent(CONSENT)}`)
    expect(mocks.assign).not.toHaveBeenCalled()
  })

  it('asks for a password when the user has no verified factor and does not navigate', async () => {
    mocks.factors.mockResolvedValue([])
    const { result } = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
    await act(() => result.current.decide('approve'))
    expect(result.current.needsMfaPassword).toBe(true)
    expect(result.current.canApprove).toBe(false)
    expect(result.current.step).toBe('consent')
    expect(mocks.navigate).not.toHaveBeenCalled()

    act(() => result.current.setMfaPassword('pw'))
    act(() => result.current.setTenantId('tenant-a'))
    expect(result.current.needsMfaPassword).toBe(false)
    expect(result.current.mfaPassword).toBe('')
  })

  it('enrolls through a password based setup ticket after the prompt', async () => {
    mocks.factors.mockResolvedValue([])
    const { result } = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
    await act(() => result.current.decide('approve'))
    expect(mocks.setupSession).not.toHaveBeenCalled()
    expect(result.current.needsMfaPassword).toBe(true)

    mocks.setupSession.mockResolvedValue('setup-1')
    act(() => result.current.setMfaPassword('pw'))
    await act(() => result.current.submitMfaPassword())
    expect(mocks.setupSession).toHaveBeenCalledWith('pw')
    expect(getMfaTicket()).toEqual({ ticket: 'setup-1', purpose: 'setup' })
    expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/setup?redirect=${encodeURIComponent(CONSENT)}`)
  })

  it('shows a message when two factor authentication cannot start', async () => {
    mocks.factors.mockResolvedValue([])
    const { result } = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
    await act(() => result.current.decide('approve'))
    mocks.setupSession.mockRejectedValue(new Error('boom'))
    act(() => result.current.setMfaPassword('pw'))
    await act(() => result.current.submitMfaPassword())
    expect(result.current.error?.title).toBe('Two-factor authentication could not start. Try again.')
    expect(result.current.step).toBe('consent')
  })

  it('drops the view and refetches after a decision error', async () => {
    const { result } = await loaded()
    mocks.decide.mockRejectedValueOnce(new OAuthInteractionError(409, 'interaction_invalid'))
    await act(() => result.current.decide('approve'))
    await waitFor(() => expect(mocks.details).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.step).toBe('consent'))
    expect(mocks.assign).not.toHaveBeenCalled()
  })

  it('keeps the server message after a failed decision and refetch', async () => {
    const { result } = await loaded()
    mocks.decide.mockRejectedValueOnce(new OAuthInteractionError(409, 'membership_required'))
    await act(() => result.current.decide('approve'))
    await waitFor(() => expect(mocks.details).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.step).toBe('consent'))
    expect(result.current.view?.csrf_token).toBe(CSRF)
    expect(result.current.error?.title).toBe(
      'You no longer have access to that tenant. Choose another tenant or contact an administrator.',
    )
    act(() => result.current.retry())
    expect(result.current.error).toBeNull()
  })

  it('shows the generic message when the decision fails unexpectedly', async () => {
    const { result } = await loaded()
    mocks.decide.mockRejectedValueOnce(new Error('boom'))
    mocks.details.mockRejectedValue(new OAuthInteractionError(503, 'temporarily_unavailable'))
    await act(() => result.current.decide('approve'))
    await waitFor(() => expect(result.current.step).toBe('error'))
  })

  it('keeps the csrf token out of url storage and logs', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level))
    const { result } = await loaded()
    mocks.decide.mockRejectedValueOnce(new Error(`failed ${CSRF}`))
    await act(() => result.current.decide('approve'))
    const leaked = JSON.stringify([
      Object.entries(sessionStorage),
      Object.entries(localStorage),
      mocks.navigate.mock.calls,
      mocks.assign.mock.calls,
      mocks.loggerError.mock.calls.map((call) => String(call[0])),
      consoleSpies.map((spy) => spy.mock.calls),
      window.location.href,
    ])
    expect(leaked).not.toContain(CSRF)
    expect(JSON.stringify(result.current.error)).not.toContain(CSRF)
    consoleSpies.forEach((spy) => spy.mockRestore())
  })
})
