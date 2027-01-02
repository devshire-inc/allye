import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ConsentInteractionView } from '@/services/oauth.service'
import type * as OAuthModule from '@/services/oauth.service'

import { clearMfaTicket, getMfaTicket } from '@/lib/mfa-ticket-store'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  logout: vi.fn(),
  details: vi.fn(),
  decide: vi.fn(),
  setupSession: vi.fn(),
  sudoStart: vi.fn(),
  getStatus: vi.fn(),
  requestSudo: vi.fn(),
  loggerError: vi.fn(),
  assign: vi.fn(),
}))
let authState = { isAuthenticated: true, isLoading: false }
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({
    ...authState,
    user: { id: 'user-1', name: 'Test User', email: 'test@example.invalid' },
    logout: mocks.logout,
  }),
}))
vi.mock('@/contexts/sudo.context', () => ({ useSudo: () => ({ requestSudo: mocks.requestSudo }) }))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaSetupSession: mocks.setupSession,
  mfaSudoStart: mocks.sudoStart,
}))
vi.mock('@/services/mfa.service', () => ({ mfaService: { getStatus: mocks.getStatus } }))
vi.mock('@/services/oauth.service', async (original) => ({
  ...(await original<typeof OAuthModule>()),
  oauthService: { getConsentInteraction: mocks.details, decideConsent: mocks.decide },
}))
vi.mock('@/services/logger.service', () => ({ Logger: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { OAuthInteractionError } from '@/services/oauth.service'
import { installPasskeyDevice } from '@/test/passkey-device'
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
    mocks.getStatus.mockResolvedValue({ enrolled: true })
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
    expect(getMfaTicket()).toEqual({ ticket: 'sudo-1', purpose: 'sudo' })
    expect(sessionStorage.getItem('mfa_supabase_token')).toBeNull()
    expect(sessionStorage.getItem('mfa_supabase_refresh')).toBeNull()
    expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent(CONSENT)}`)
    expect(mocks.assign).not.toHaveBeenCalled()
  })

  it('opens the set-up at once after a recent sign-in when the user has no verified factor', async () => {
    mocks.getStatus.mockResolvedValue({ enrolled: false })
    // What the API answers after a sign-in without a second factor
    mocks.sudoStart.mockRejectedValue(axiosError(401, { error: { message: { code: 'SUDO_SESSION_UNAVAILABLE', message: 'x' } } }))
    mocks.setupSession.mockResolvedValue('setup-1')
    const { result } = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
    await act(() => result.current.decide('approve'))
    expect(mocks.setupSession.mock.calls).toEqual([[]])
    expect(getMfaTicket()).toEqual({ ticket: 'setup-1', purpose: 'setup' })
    expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/setup?redirect=${encodeURIComponent(CONSENT)}`)
  })

  it('shows a message when two factor authentication cannot start, and the consent stays', async () => {
    mocks.getStatus.mockResolvedValue({ enrolled: false })
    mocks.setupSession.mockRejectedValue(new Error('boom'))
    const { result } = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
    await act(() => result.current.decide('approve'))
    expect(result.current.error?.title).toBe('Two-factor authentication could not start. Try again.')
    expect(result.current.step).toBe('consent')
    expect(result.current.canApprove).toBe(true)
    expect(getMfaTicket()).toBeNull()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it.each([
    ['cannot be read', () => Promise.reject(new Error('down'))],
    ['is malformed', () => Promise.resolve({})],
  ])('starts no set-up when the second-factor status %s', async (_case, answer) => {
    mocks.getStatus.mockImplementation(answer)
    const { result } = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
    await act(() => result.current.decide('approve'))
    expect(result.current.error?.title).toBe('Two-factor authentication could not start. Try again.')
    expect(mocks.setupSession).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('goes nowhere when the person left while the set-up was starting', async () => {
    mocks.getStatus.mockResolvedValue({ enrolled: false })
    let answer!: (ticket: string) => void
    mocks.setupSession.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const { result, unmount } = await loaded()
    mocks.decide.mockRejectedValue(new OAuthInteractionError(403, 'mfa_required'))
    act(() => void result.current.decide('approve'))
    await waitFor(() => expect(mocks.setupSession).toHaveBeenCalled())
    unmount()
    await act(async () => answer('setup-1'))
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(getMfaTicket()).toBeNull()
  })

  describe('with a passkey', () => {
    const refused = () => new OAuthInteractionError(403, 'mfa_required')

    it.each([{ enrolled: true, passkeys: 1 }, { enrolled: false, passkeys: 1, passkeyOnly: true }])(
      'confirms in the step-up dialog, loads the request again and then accepts the approval: %j',
      async (status) => {
        const device = installPasskeyDevice()
        mocks.getStatus.mockResolvedValue(status)
        mocks.requestSudo.mockResolvedValue(true)
        const { result } = await loaded()
        mocks.decide.mockRejectedValueOnce(refused())
        await act(() => result.current.decide('approve'))
        await waitFor(() => expect(mocks.details).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(result.current.canApprove).toBe(true))
        expect(mocks.requestSudo).toHaveBeenCalledTimes(1)
        expect(mocks.navigate).not.toHaveBeenCalled()
        expect(mocks.setupSession).not.toHaveBeenCalled()
        expect(mocks.sudoStart).not.toHaveBeenCalled()
        await act(() => result.current.decide('approve'))
        expect(mocks.assign).toHaveBeenCalledWith(REDIRECT)
        device.remove()
      },
    )

    it('keeps the request when the person closes the dialog', async () => {
      const device = installPasskeyDevice()
      mocks.getStatus.mockResolvedValue({ enrolled: true, passkeys: 1 })
      mocks.requestSudo.mockResolvedValue(false)
      const { result } = await loaded()
      mocks.decide.mockRejectedValueOnce(refused())
      await act(() => result.current.decide('approve'))
      expect(result.current).toMatchObject({ step: 'consent', canApprove: true, error: null })
      expect(mocks.details).toHaveBeenCalledTimes(1)
      device.remove()
    })

    it('goes on with the code page as before where the passkey cannot be used', async () => {
      mocks.getStatus.mockResolvedValue({ enrolled: true, passkeys: 1 })
      const { result } = await loaded()
      mocks.decide.mockRejectedValueOnce(refused())
      await act(() => result.current.decide('approve'))
      expect(mocks.requestSudo).not.toHaveBeenCalled()
      expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent(CONSENT)}`)
    })

    it('opens no set-up of an authenticator app when the passkey is the only proof but cannot be used here', async () => {
      mocks.getStatus.mockResolvedValue({ enrolled: false, passkeys: 1, passkeyOnly: true })
      mocks.requestSudo.mockResolvedValue(false)
      const { result } = await loaded()
      mocks.decide.mockRejectedValueOnce(refused())
      await act(() => result.current.decide('approve'))
      expect(mocks.requestSudo).toHaveBeenCalledTimes(1)
      expect(mocks.setupSession).not.toHaveBeenCalled()
    })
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
