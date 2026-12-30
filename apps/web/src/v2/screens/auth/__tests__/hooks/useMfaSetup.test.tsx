import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { StrictMode, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  loginWithSocialTokens: vi.fn(),
  enroll: vi.fn(),
  verifyEnrollment: vi.fn(),
  complete: vi.fn(),
  toastSuccess: vi.fn(),
  loggerError: vi.fn(),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ loginWithSocialTokens: mocks.loginWithSocialTokens }) }))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaEnroll: mocks.enroll,
  mfaVerifyEnrollment: mocks.verifyEnrollment,
  mfaComplete: mocks.complete,
}))
vi.mock('@/services/logger.service', () => ({ Logger: { error: mocks.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('@v2/ui', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  toast: { success: mocks.toastSuccess, error: vi.fn() },
}))

import { clearMfaTicket, getMfaTicket, setMfaTicket } from '@/lib/mfa-ticket-store'
import { useMfaSetup } from '../../hooks/use-mfa-setup'

const SECRET = 'JBSWY3DPEHPK3PXP-SECRET'
const URI = `otpauth://totp/Allye?secret=${SECRET}`
const EXPIRED = 'Your verification session expired. Sign in again.'

function apiError(status: number, data: unknown): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

describe('useMfaSetup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearMfaTicket()
    setMfaTicket('ticket-1', 'setup')
    mocks.enroll.mockResolvedValue({ factorId: 'factor-1', uri: URI, secret: SECRET })
    mocks.verifyEnrollment.mockResolvedValue(undefined)
    mocks.complete.mockResolvedValue({ accessToken: 'app-access', refreshToken: 'app-refresh' })
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
  })

  async function ready(redirect: string | null = null, wrapper?: ({ children }: { children: ReactNode }) => ReactNode) {
    const hook = renderHook(() => useMfaSetup({ redirect }), { wrapper })
    await waitFor(() => expect(hook.result.current.status).toBe('scan'))
    return hook
  }

  it('enrolls a totp factor with the in-memory ticket', async () => {
    const { result } = await ready()
    expect(mocks.enroll).toHaveBeenCalledTimes(1)
    expect(mocks.enroll).toHaveBeenCalledWith('ticket-1')
    expect(result.current.qrUri).toBe(URI)
    expect(result.current.secret).toBe(SECRET)
  })

  it('enrolls once under a double effect', async () => {
    await ready(null, ({ children }) => <StrictMode>{children}</StrictMode>)
    expect(mocks.enroll).toHaveBeenCalledTimes(1)
  })

  it('verifies the enrollment and completes with the SAME ticket, then clears it', async () => {
    const { result } = await ready()
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.verifyEnrollment).toHaveBeenCalledWith('ticket-1', 'factor-1', '123456')
    expect(mocks.complete).toHaveBeenCalledWith('ticket-1')
    expect(getMfaTicket()).toBeNull()
    expect(mocks.loginWithSocialTokens).toHaveBeenCalledWith('app-access', 'app-refresh', '/')
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Two-factor authentication enabled!')
  })

  it('a wrong code keeps the ticket and a right one reuses it', async () => {
    const { result } = await ready()
    mocks.verifyEnrollment.mockRejectedValueOnce(apiError(401, { statusCode: 401, code: 'MFA_CODE_INVALID', message: 'wrong' }))
    await act(async () => {
      await result.current.verify('000000')
    })
    expect(result.current.error?.title).toBe('Invalid code. Please try again.')
    expect(result.current.code).toBe('')
    expect(result.current.status).toBe('scan')
    expect(getMfaTicket()).toEqual({ ticket: 'ticket-1', purpose: 'setup' })
    expect(mocks.complete).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.verifyEnrollment).toHaveBeenNthCalledWith(2, 'ticket-1', 'factor-1', '123456')
    expect(mocks.enroll).toHaveBeenCalledTimes(1)
    expect(mocks.complete).toHaveBeenCalledWith('ticket-1')
    expect(mocks.navigate).toHaveBeenCalledWith('/')
  })

  it('does not verify the enrollment twice when only the complete step failed', async () => {
    const { result } = await ready()
    mocks.complete.mockRejectedValueOnce(new Error('network'))
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(result.current.error?.title).toBe('Invalid code. Please try again.')
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.verifyEnrollment).toHaveBeenCalledTimes(1)
    expect(mocks.complete).toHaveBeenCalledTimes(2)
    expect(mocks.navigate).toHaveBeenCalledWith('/')
  })

  it('MFA_TICKET_INVALID on verify clears the ticket and goes to login with the expired message', async () => {
    const { result } = await ready()
    mocks.verifyEnrollment.mockRejectedValueOnce(apiError(401, { statusCode: 401, code: 'MFA_TICKET_INVALID', message: 'x' }))
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(getMfaTicket()).toBeNull()
    expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true, state: { notice: EXPIRED } })
  })

  it('MFA_TICKET_INVALID on enroll goes to login', async () => {
    mocks.enroll.mockRejectedValue(apiError(401, { statusCode: 401, code: 'MFA_TICKET_INVALID', message: 'x' }))
    renderHook(() => useMfaSetup({ redirect: null }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true, state: { notice: EXPIRED } }))
    expect(getMfaTicket()).toBeNull()
  })

  it('MFA_LOCKED shows the lock message and keeps the page', async () => {
    const { result } = await ready()
    mocks.verifyEnrollment.mockRejectedValueOnce(apiError(429, { statusCode: 429, code: 'MFA_LOCKED', message: 'x' }))
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(result.current.error?.title).toBe('Too many wrong codes. Wait before you try again.')
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('returns only the bound interaction path after setup', async () => {
    const { result } = await ready('/oauth/consent?interaction_uid=abc_1&scope=admin&client_name=Forged')
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.navigate).toHaveBeenCalledWith('/oauth/consent?interaction_uid=abc_1')
  })

  it('post-MFA navigation goes to safeReturnPath(redirect) for a plain in-app path', async () => {
    const { result } = await ready('/projects/x?y=1')
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.navigate).toHaveBeenCalledWith('/projects/x?y=1')
  })

  it.each(['//evil', 'https://evil.example', '/hq/\\evil', '/hq/%2F%2Fevil'])('never navigates to %s after setup', async (bad) => {
    const { result } = await ready(bad)
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.navigate).toHaveBeenCalledWith('/')
  })

  it('returns to login or consent when there is no setup ticket (reload or wrong purpose)', async () => {
    clearMfaTicket()
    renderHook(() => useMfaSetup({ redirect: null }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login'))
    expect(mocks.enroll).not.toHaveBeenCalled()

    mocks.navigate.mockClear()
    setMfaTicket('t', 'login_mfa')
    renderHook(() => useMfaSetup({ redirect: '/oauth/consent?interaction_uid=abc_1' }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/oauth/consent?interaction_uid=abc_1'))
    expect(mocks.enroll).not.toHaveBeenCalled()

    mocks.navigate.mockClear()
    renderHook(() => useMfaSetup({ redirect: '/projects' }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login'))
  })

  it('shows the enroll error, or the fallback when it has no message', async () => {
    mocks.enroll.mockRejectedValue(apiError(503, { statusCode: 503, code: 'MFA_UNAVAILABLE', message: 'x' }))
    const failed = renderHook(() => useMfaSetup({ redirect: null }))
    await waitFor(() => expect(failed.result.current.status).toBe('error'))
    expect(failed.result.current.error).not.toBeNull()

    mocks.enroll.mockRejectedValue(new Error('boom'))
    const generic = renderHook(() => useMfaSetup({ redirect: null }))
    await waitFor(() => expect(generic.result.current.status).toBe('error'))
    expect(generic.result.current.error?.title).toBe('Failed to set up MFA')
  })

  it('shows the generic message for an unexpected verify error', async () => {
    const { result } = await ready()
    mocks.complete.mockRejectedValueOnce(new Error('boom'))
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(result.current.error?.title).toBe('Invalid code. Please try again.')
  })

  it('never writes a Supabase token or the secret to storage, logs or navigation', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level))
    const hook = await ready()
    await act(async () => {
      await hook.result.current.verify('123456')
    })
    hook.unmount()
    expect(sessionStorage.getItem('mfa_supabase_token')).toBeNull()
    expect(sessionStorage.getItem('mfa_supabase_refresh')).toBeNull()
    const everything = JSON.stringify([
      mocks.loggerError.mock.calls,
      consoleSpies.map((spy) => spy.mock.calls),
      Object.entries(sessionStorage),
      Object.entries(localStorage),
      mocks.navigate.mock.calls,
    ])
    expect(everything).not.toContain(SECRET)
    expect(everything).not.toContain('ticket-1')
    consoleSpies.forEach((spy) => spy.mockRestore())

    // A late enroll after unmount never populates anything.
    let release!: (value: unknown) => void
    mocks.enroll.mockReturnValue(new Promise((resolve) => (release = resolve)))
    setMfaTicket('ticket-2', 'setup')
    const late = renderHook(() => useMfaSetup({ redirect: null }))
    await waitFor(() => expect(mocks.enroll).toHaveBeenCalledTimes(2))
    late.unmount()
    await act(async () => {
      release({ factorId: 'f', uri: URI, secret: SECRET })
    })
    expect(late.result.current.secret).toBeNull()
    expect(late.result.current.qrUri).toBeNull()
  })

  it('steps between scan and verify and clears code and error going back', async () => {
    const { result } = await ready()
    act(() => result.current.showVerify())
    expect(result.current.status).toBe('verify')
    act(() => result.current.setCode('12'))
    act(() => result.current.backToScan())
    expect(result.current.status).toBe('scan')
    expect(result.current.code).toBe('')
  })

  it.each(['enroll', 'verify'])('an expired ticket on %s is said here, with a way back that keeps the invite (ALY-332)', async (step) => {
    const expired = apiError(401, { statusCode: 401, code: 'MFA_TICKET_INVALID', message: 'x' })
    if (step === 'enroll') mocks.enroll.mockRejectedValue(expired)
    else mocks.verifyEnrollment.mockRejectedValue(expired)
    const { result } = renderHook(() => useMfaSetup({ redirect: '/accept-invite' }))
    if (step === 'verify') {
      await waitFor(() => expect(result.current.status).toBe('scan'))
      await act(() => result.current.verify('123456'))
    }
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error?.title).toBe(EXPIRED)
    expect(result.current.backTarget).toBe('/login?redirect=/accept-invite')
    expect(getMfaTicket()).toBeNull()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('a lost ticket (page reload) leads to a sign-in that keeps the invite', async () => {
    clearMfaTicket()
    renderHook(() => useMfaSetup({ redirect: '/accept-invite' }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login?redirect=/accept-invite'))
  })
})
