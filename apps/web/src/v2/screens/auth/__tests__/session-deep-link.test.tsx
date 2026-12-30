import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sessionReturnPath } from '@/lib/auth-return-path'
import { scrubKbPath } from '@/lib/kb-url'
import { clearMfaTicket, setMfaTicket } from '@/lib/mfa-ticket-store'
import { storeVerifier } from '@/lib/oauth-pkce'

// ALY-275 AC-12: the writer (ProtectedRoute, api.ts) puts `/live?session=<id>` in `?redirect=`; every reader in the
// auth screens must end on that same URL, and an invalid id must end on plain `/live`. The social terms step
// (SocialTerms) is covered in social-continuation.test.tsx.
const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  login: vi.fn(),
  loginWithSocialTokens: vi.fn(),
  post: vi.fn(),
  mfaVerify: vi.fn(),
  mfaComplete: vi.fn(),
  mfaEnroll: vi.fn(),
  mfaVerifyEnrollment: vi.fn(),
  acceptTerms: vi.fn(),
  refreshProfile: vi.fn(),
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({
    login: mocks.login,
    loginWithSocialTokens: mocks.loginWithSocialTokens,
    refreshProfile: mocks.refreshProfile,
    logout: vi.fn(),
  }),
}))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))
vi.mock('@/lib/api/auth-bridge', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  mfaVerify: mocks.mfaVerify,
  mfaComplete: mocks.mfaComplete,
  mfaEnroll: mocks.mfaEnroll,
  mfaVerifyEnrollment: mocks.mfaVerifyEnrollment,
}))
vi.mock('@/lib/api/legal', () => ({ acceptTerms: mocks.acceptTerms, getLegalVersions: vi.fn() }))
vi.mock('@/services/logger.service', () => ({ Logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { useAcceptTerms } from '../hooks/use-accept-terms'
import { useAuthCallback } from '../hooks/use-auth-callback'
import { useLoginFlow } from '../hooks/use-login-flow'
import { useMfaSetup } from '../hooks/use-mfa-setup'
import { useMfaVerify } from '../hooks/use-mfa-verify'

const CODE = 'c'.repeat(43)
const VERIFIER = 'v'.repeat(43)

/** Valid id, an id the writer rejects (it falls back to plain /live), and a hostile parameter beside a valid id. */
const CASES: Array<{ name: string; pathname: string; search: string; expected: string }> = [
  { name: 'a valid id', pathname: '/live', search: '?session=abcd', expected: '/live?session=abcd' },
  { name: 'an 8 character id', pathname: '/live', search: '?session=abcdef01', expected: '/live?session=abcdef01' },
  { name: 'a valid id with a hostile parameter', pathname: '/live', search: '?session=abcd&code=xyz', expected: '/live?session=abcd' },
  { name: 'an uppercase id', pathname: '/live', search: '?session=ABCD', expected: '/live' },
  { name: 'a 3 character id', pathname: '/live', search: '?session=abc', expected: '/live' },
  { name: 'a 9 character id', pathname: '/live', search: '?session=abcdef012', expected: '/live' },
  { name: 'a duplicate session', pathname: '/live', search: '?session=abcd&session=abce', expected: '/live' },
]

/** What `ProtectedRoute` writes (the router location has no /hq), read back as the screens read it. */
function redirectParam(pathname: string, search: string): string {
  const back = sessionReturnPath(pathname, search) ?? scrubKbPath(pathname)
  return new URLSearchParams(`redirect=${encodeURIComponent(back)}`).get('redirect') ?? ''
}

describe('the Live session deep link through the auth screens (ALY-275 AC-12)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearMfaTicket()
    mocks.login.mockResolvedValue({})
    mocks.loginWithSocialTokens.mockResolvedValue(undefined)
    mocks.post.mockResolvedValue({ data: { data: { accessToken: 'web-access', refreshToken: 'web-refresh' } } })
    mocks.mfaVerify.mockResolvedValue(undefined)
    mocks.mfaComplete.mockResolvedValue({ accessToken: 'app-access', refreshToken: 'app-refresh' })
    mocks.mfaEnroll.mockResolvedValue({ factorId: 'factor-1', uri: 'otpauth://totp/Allye?secret=S', secret: 'S' })
    mocks.mfaVerifyEnrollment.mockResolvedValue(undefined)
    mocks.acceptTerms.mockResolvedValue({ termsAcceptanceRequired: false })
    mocks.refreshProfile.mockResolvedValue(undefined)
    window.history.replaceState({}, '', '/hq/auth/callback')
  })
  afterEach(() => window.history.replaceState(null, '', '/'))

  describe.each(CASES)('$name', ({ pathname, search, expected }) => {
    const redirect = redirectParam(pathname, search)

    it('login ends on the same URL', async () => {
      const { result } = renderHook(() => useLoginFlow({ redirect }))
      await act(() => result.current.submit('a@b.co', 'secret123'))
      expect(mocks.navigate).toHaveBeenCalledWith(expected, { replace: true })
    })

    it('login hands the same URL to the MFA hop', async () => {
      mocks.login.mockResolvedValue({ mfaRequired: true, mfaEnrolled: true })
      const { result } = renderHook(() => useLoginFlow({ redirect }))
      await act(() => result.current.submit('a@b.co', 'secret123'))
      expect(mocks.navigate).toHaveBeenCalledWith(`/mfa/verify?redirect=${encodeURIComponent(expected)}`, { replace: true })
    })

    it('social callback ends on the same URL', async () => {
      storeVerifier(VERIFIER, redirect)
      window.history.replaceState({}, '', `/hq/auth/callback?code=${CODE}`)
      const { result } = renderHook(() => useAuthCallback())
      await waitFor(() => expect(result.current.status).toBe('success'))
      expect(mocks.navigate).toHaveBeenCalledWith(expected, { replace: true })
    })

    it('mfa/verify ends on the same URL', async () => {
      setMfaTicket('ticket-1', 'login_mfa')
      const { result } = renderHook(() => useMfaVerify({ redirect }))
      await waitFor(() => expect(result.current.status).toBe('ready'))
      await act(async () => {
        await result.current.verify('123456')
      })
      expect(mocks.navigate).toHaveBeenCalledWith(expected)
    })

    it('mfa/setup ends on the same URL', async () => {
      setMfaTicket('ticket-1', 'setup')
      const { result } = renderHook(() => useMfaSetup({ redirect }))
      await waitFor(() => expect(result.current.status).toBe('scan'))
      await act(async () => {
        await result.current.verify('123456')
      })
      expect(mocks.navigate).toHaveBeenCalledWith(expected)
    })

    it('accept-terms ends on the same URL', async () => {
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(MemoryRouter, { initialEntries: [`/accept-terms?redirect=${encodeURIComponent(redirect)}`] }, children)
      const legal = { versions: { terms: 't1', privacy: 'p1' }, status: 'ready' as const, refetch: vi.fn().mockResolvedValue(undefined) }
      const { result } = renderHook(() => useAcceptTerms(legal), { wrapper })
      act(() => result.current.setChecked(true))
      await act(() => result.current.submit())
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith(expected, { replace: true }))
    })
  })

  it('never carries ?code= to a reader as part of the return path', () => {
    expect(redirectParam('/live', '?session=abcd&code=xyz')).not.toContain('code')
    expect(redirectParam('/live', '?code=xyz')).toBe('/live')
  })
})
