import { act, renderHook, waitFor } from '@testing-library/react'
import { AxiosError } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  loginWithSocialTokens: vi.fn(),
  verify: vi.fn(),
  complete: vi.fn(),
  sudoVerify: vi.fn(),
  toastSuccess: vi.fn(),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => ({ loginWithSocialTokens: mocks.loginWithSocialTokens }) }))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaVerify: mocks.verify,
  mfaComplete: mocks.complete,
  mfaSudoVerify: mocks.sudoVerify,
}))
vi.mock('@/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock('@v2/ui', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  toast: { success: mocks.toastSuccess, error: vi.fn() },
}))

import { clearMfaTicket, getMfaTicket, setMfaTicket } from '@/lib/mfa-ticket-store'
import { useMfaVerify } from '../../hooks/use-mfa-verify'
import { clearPendingInvite, joinPassFor, savePendingInvite } from '../../lib/pending-invite-store'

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

describe('useMfaVerify', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearPendingInvite()
    clearMfaTicket()
    setMfaTicket('ticket-1', 'login_mfa')
    mocks.verify.mockResolvedValue(undefined)
    mocks.complete.mockResolvedValue({ accessToken: 'app-access', refreshToken: 'app-refresh' })
    mocks.sudoVerify.mockResolvedValue({ accessToken: 'sudo-access', refreshToken: 'sudo-refresh' })
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
  })

  async function ready(redirect: string | null = null) {
    const hook = renderHook(() => useMfaVerify({ redirect }))
    await waitFor(() => expect(hook.result.current.status).toBe('ready'))
    return hook
  }

  it('hands off to setup with the same ticket when the login needs enrollment', async () => {
    setMfaTicket('ticket-2', 'setup')
    renderHook(() => useMfaVerify({ redirect: '/oauth/consent?interaction_uid=abc_1' }))
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/setup?redirect=${encodeURIComponent('/oauth/consent?interaction_uid=abc_1')}`),
    )
    expect(getMfaTicket()).toEqual({ ticket: 'ticket-2', purpose: 'setup' })

    mocks.navigate.mockClear()
    renderHook(() => useMfaVerify({ redirect: null }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/mfa/setup'))
  })

  it('verifies, completes with the SAME ticket and clears it', async () => {
    const { result } = await ready('/oauth/consent?interaction_uid=abc_1')
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.verify).toHaveBeenCalledWith('ticket-1', '123456')
    expect(mocks.complete).toHaveBeenCalledWith('ticket-1')
    expect(getMfaTicket()).toBeNull()
    expect(mocks.loginWithSocialTokens).toHaveBeenCalledWith('app-access', 'app-refresh', '/oauth/consent?interaction_uid=abc_1')
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Signed in successfully')
    expect(mocks.navigate).toHaveBeenCalledWith('/oauth/consent?interaction_uid=abc_1')
  })

  it('a wrong code keeps the ticket and a right one reuses it', async () => {
    const { result } = await ready()
    mocks.verify.mockRejectedValueOnce(apiError(401, { statusCode: 401, code: 'MFA_CODE_INVALID', message: 'x' }))
    act(() => result.current.setCode('000000'))
    await act(async () => {
      await result.current.verify()
    })
    expect(result.current.error?.title).toBe('Invalid code. Please try again.')
    expect(result.current.code).toBe('')
    expect(getMfaTicket()).toEqual({ ticket: 'ticket-1', purpose: 'login_mfa' })
    expect(mocks.complete).not.toHaveBeenCalled()

    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.verify).toHaveBeenNthCalledWith(2, 'ticket-1', '123456')
    expect(mocks.complete).toHaveBeenCalledWith('ticket-1')
    expect(mocks.navigate).toHaveBeenCalledWith('/')
  })

  it('does not resend an accepted code when only the complete step failed', async () => {
    const { result } = await ready()
    mocks.complete.mockRejectedValueOnce(new Error('boom'))
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(result.current.error?.title).toBe('Invalid code. Please try again.')
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.verify).toHaveBeenCalledTimes(1)
    expect(mocks.complete).toHaveBeenCalledTimes(2)
  })

  it('a sudo ticket finishes with sudo-verify instead of complete', async () => {
    setMfaTicket('sudo-1', 'sudo')
    const { result } = await ready()
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.verify).toHaveBeenCalledWith('sudo-1', '123456')
    expect(mocks.sudoVerify).toHaveBeenCalledWith('sudo-1')
    expect(mocks.complete).not.toHaveBeenCalled()
    expect(mocks.loginWithSocialTokens).toHaveBeenCalledWith('sudo-access', 'sudo-refresh', '/')
  })

  it('MFA_TICKET_INVALID clears the ticket and goes to login with the expired message', async () => {
    const { result } = await ready()
    mocks.verify.mockRejectedValueOnce(apiError(401, { statusCode: 401, code: 'MFA_TICKET_INVALID', message: 'x' }))
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(getMfaTicket()).toBeNull()
    expect(mocks.navigate).toHaveBeenCalledWith('/login', { replace: true, state: { notice: EXPIRED } })
    expect(result.current.error).toBeNull()
  })

  it('MFA_LOCKED shows the lock message and keeps the page and ticket', async () => {
    const { result } = await ready()
    mocks.verify.mockRejectedValueOnce(apiError(429, { statusCode: 429, code: 'MFA_LOCKED', message: 'x' }))
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(result.current.error?.title).toBe('Too many wrong codes. Wait before you try again.')
    expect(getMfaTicket()).not.toBeNull()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('post-MFA navigation goes to safeReturnPath(redirect) for a plain in-app path', async () => {
    const { result } = await ready('/projects/x?y=1')
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.navigate).toHaveBeenCalledWith('/projects/x?y=1')
  })

  it.each(['//evil', 'https://evil.example', '/hq//evil'])('never navigates to %s after verify', async (bad) => {
    const { result } = await ready(bad)
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(mocks.navigate).toHaveBeenCalledWith('/')
  })

  it('returns to the consent path or login when there is no ticket (page reload)', async () => {
    clearMfaTicket()
    renderHook(() => useMfaVerify({ redirect: '/oauth/consent?interaction_uid=abc_1&x=1' }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/oauth/consent?interaction_uid=abc_1'))
    mocks.navigate.mockClear()
    renderHook(() => useMfaVerify({ redirect: '/projects' }))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/login'))
  })

  it('never stores Supabase tokens or the ticket in web storage', async () => {
    const { result } = await ready()
    await act(async () => {
      await result.current.verify('123456')
    })
    expect(sessionStorage.getItem('mfa_supabase_token')).toBeNull()
    expect(sessionStorage.getItem('mfa_supabase_refresh')).toBeNull()
    expect(JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)])).not.toContain('ticket-1')
  })

  it('completes with the invite link token and comes back to the accept page with the pass, without a session', async () => {
    savePendingInvite('lt')
    mocks.complete.mockResolvedValue({ joinPass: 'jp' })
    const { result } = await ready('/accept-invite')
    await act(() => result.current.verify('123456'))
    expect(mocks.complete).toHaveBeenCalledWith('ticket-1', 'lt')
    expect(getMfaTicket()).toBeNull()
    expect(joinPassFor('lt')).toBe('jp')
    expect(mocks.loginWithSocialTokens).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.navigate).toHaveBeenCalledWith('/accept-invite')
  })

  it('never sends a stored invite link token with another return path', async () => {
    savePendingInvite('lt')
    const { result } = await ready('/projects')
    await act(() => result.current.verify('123456'))
    expect(mocks.complete).toHaveBeenCalledWith('ticket-1')
  })

  it('an expired ticket leads back to a sign-in that still returns to the invite', async () => {
    const { result } = await ready('/accept-invite')
    mocks.verify.mockRejectedValueOnce(apiError(401, { statusCode: 401, code: 'MFA_TICKET_INVALID', message: 'x' }))
    await act(() => result.current.verify('123456'))
    expect(result.current).toMatchObject({ status: 'error', backTarget: '/login?redirect=/accept-invite' })
    expect(result.current.error?.title).toBe(EXPIRED)
    expect(getMfaTicket()).toBeNull()
  })
})
