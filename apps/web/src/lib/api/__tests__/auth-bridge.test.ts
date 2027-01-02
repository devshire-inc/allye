import { AxiosError } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), delete: vi.fn() }))
vi.mock('@/services/api', () => ({
  api: { post: mocks.post, get: mocks.get, delete: mocks.delete },
  default: { post: mocks.post, get: mocks.get, delete: mocks.delete },
}))

import {
  acceptInviteWithPass,
  getAuthBridgeCode,
  joinInvite,
  mfaComplete,
  mfaEnroll,
  mfaFactors,
  mfaSetupSession,
  mfaSudoStart,
  mfaSudoVerify,
  mfaUnenroll,
  mfaVerify,
  mfaVerifyEnrollment,
  oauthExchange,
  oauthStartUrl,
  previewInvite,
  redeemLink,
} from '../auth-bridge'

function failure(data: unknown): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', undefined, undefined, {
    status: 400,
    statusText: '',
    data,
    headers: {},
    config: { headers: {} } as never,
  })
}

describe('auth-bridge links', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.post.mockResolvedValue({ data: { message: 'done' } })
  })

  it('posts {linkToken} to the type endpoint and returns the message', async () => {
    await expect(redeemLink('verify-email', { linkToken: 'lt' })).resolves.toEqual({ message: 'done' })
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/verify-email', { linkToken: 'lt' })
  })

  it('sends the password as password to accept-invite and as newPassword to reset-password', async () => {
    await redeemLink('accept-invite', { linkToken: 'lt', password: 'pw' })
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/accept-invite', { linkToken: 'lt', password: 'pw' })
    await redeemLink('reset-password', { linkToken: 'lt', password: 'pw' })
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/reset-password', { linkToken: 'lt', newPassword: 'pw' })
  })

  it('passes the terms fields through as-is', async () => {
    const terms = { acceptedTerms: true, termsVersion: 't1', privacyVersion: 'p1' }
    await redeemLink('accept-invite', { linkToken: 'lt', password: 'pw', ...terms })
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/accept-invite', { linkToken: 'lt', password: 'pw', ...terms })
  })

  it('discards any session in the response', async () => {
    mocks.post.mockResolvedValue({ data: { accessToken: 'a', refreshToken: 'r' } })
    await expect(redeemLink('verify-email', { linkToken: 'lt' })).resolves.toEqual({ message: '' })
  })
})

describe('invite of a person with an account (ALY-332 D-04)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.post.mockResolvedValue({ data: { data: { message: 'done' } } })
  })

  it('previews the organization and the step with the token in the body', async () => {
    mocks.post.mockResolvedValue({ data: { data: { organizationName: 'Acme', step: 'sign_in' } } })
    await expect(previewInvite('lt')).resolves.toEqual({ organizationName: 'Acme', step: 'sign_in' })
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/accept-invite/preview', { linkToken: 'lt' })
  })

  it.each([{ organizationName: 'Acme', step: 'other' }, { step: 'password' }, '<html>', null])('refuses a preview answer of %j', async (data) => {
    mocks.post.mockResolvedValue({ data })
    await expect(previewInvite('lt')).rejects.toThrow()
  })

  it('joins as the signed-in person with only the link token', async () => {
    await joinInvite('lt')
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/accept-invite/join', { linkToken: 'lt' })
  })

  it('accepts with the pass, and a 401 of it never touches a session', async () => {
    await acceptInviteWithPass('lt', 'jp')
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/accept-invite', { linkToken: 'lt', joinPass: 'jp' }, { skipAuthRecovery: true })
  })
})

describe('getAuthBridgeCode', () => {
  it('reads the top-level code', () => {
    expect(getAuthBridgeCode(failure({ statusCode: 410, code: 'LINK_EXPIRED', message: 'x' }))).toBe('LINK_EXPIRED')
  })

  it('reads error.message.code', () => {
    expect(getAuthBridgeCode(failure({ error: { statusCode: 429, message: { code: 'MFA_LOCKED' } } }))).toBe('MFA_LOCKED')
  })

  it('ignores codes outside the bridge union and non-error values', () => {
    expect(getAuthBridgeCode(failure({ code: 'SPEC_EMPTY_CONTENT' }))).toBeUndefined()
    expect(getAuthBridgeCode(failure(null))).toBeUndefined()
    expect(getAuthBridgeCode(new Error('x'))).toBeUndefined()
    expect(getAuthBridgeCode(undefined)).toBeUndefined()
  })
})

describe('auth-bridge MFA', () => {
  const T = 'ticket-1'
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('enroll posts the ticket and unwraps the factor', async () => {
    mocks.post.mockResolvedValue({ data: { data: { factorId: 'f1', secret: 's', uri: 'u', qrCode: 'q' } } })
    await expect(mfaEnroll(T)).resolves.toEqual({ factorId: 'f1', secret: 's', uri: 'u', qrCode: 'q' })
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/mfa/enroll', { mfaTicket: T })
  })

  it('verify-enrollment and verify post ticket, code and optional factor', async () => {
    mocks.post.mockResolvedValue({ data: { data: { verified: true } } })
    await mfaVerifyEnrollment(T, 'f1', '123456')
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/mfa/verify-enrollment', { mfaTicket: T, factorId: 'f1', code: '123456' })
    await mfaVerify(T, '123456')
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/mfa/verify', { mfaTicket: T, code: '123456' })
    await mfaVerify(T, '123456', 'f2')
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/mfa/verify', { mfaTicket: T, code: '123456', factorId: 'f2' })
  })

  it('factors is a GET with the x-mfa-ticket header', async () => {
    mocks.get.mockResolvedValue({ data: { data: { factors: [{ id: 'f1', type: 'totp', status: 'verified', friendlyName: 'Allye' }] } } })
    await expect(mfaFactors(T)).resolves.toEqual([{ id: 'f1', type: 'totp', status: 'verified', friendlyName: 'Allye' }])
    expect(mocks.get).toHaveBeenCalledWith('/api/auth/mfa/factors', { headers: { 'x-mfa-ticket': T } })
  })

  it('unenroll is a DELETE with the ticket in the header', async () => {
    mocks.delete.mockResolvedValue({ data: { data: { success: true } } })
    await mfaUnenroll(T, 'f1')
    expect(mocks.delete).toHaveBeenCalledWith('/api/auth/mfa/factors/f1', { headers: { 'x-mfa-ticket': T } })
  })

  it('complete returns the login payload; sudo-verify returns the new tokens', async () => {
    mocks.post.mockResolvedValue({ data: { data: { accessToken: 'a', refreshToken: 'r' } } })
    await expect(mfaComplete(T)).resolves.toEqual({ accessToken: 'a', refreshToken: 'r' })
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/mfa/complete', { mfaTicket: T }, { withCredentials: true })
    await expect(mfaSudoVerify(T)).resolves.toEqual({ accessToken: 'a', refreshToken: 'r' })
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/mfa/sudo-verify', { mfaTicket: T })
  })

  it('complete sends the invite link token with the ticket and returns the pass (ALY-332)', async () => {
    mocks.post.mockResolvedValue({ data: { data: { joinPass: 'jp' } } })
    await expect(mfaComplete(T, 'lt')).resolves.toEqual({ joinPass: 'jp' })
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/mfa/complete', { mfaTicket: T, inviteLinkToken: 'lt' }, { withCredentials: true })
  })

  it('sudo-start and setup-session return only the ticket', async () => {
    mocks.post.mockResolvedValue({ data: { data: { mfaTicket: 'tk', supabaseAccessToken: 'LEGACY', supabaseRefreshToken: 'LEGACY' } } })
    await expect(mfaSudoStart()).resolves.toBe('tk')
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/mfa/sudo-start')
    await expect(mfaSetupSession('pw')).resolves.toBe('tk')
    expect(mocks.post).toHaveBeenLastCalledWith('/api/auth/mfa/setup-session', { password: 'pw' })
  })

  it('accepts an unwrapped body too', async () => {
    mocks.post.mockResolvedValue({ data: { mfaTicket: 'tk2' } })
    await expect(mfaSudoStart()).resolves.toBe('tk2')
  })
})

describe('OAuth', () => {
  beforeEach(() => mocks.post.mockReset())

  it('builds the start URL with provider, target, challenge and redirect', () => {
    const url = new URL(
      oauthStartUrl({ provider: 'google', target: 'web', codeChallenge: 'c'.repeat(43), redirect: '/hq/auth/callback' }),
      'http://localhost',
    )
    expect(url.pathname).toBe('/api/auth/oauth/google/start')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      target: 'web',
      code_challenge: 'c'.repeat(43),
      redirect: '/hq/auth/callback',
    })
  })

  it('omits redirect for desktop', () => {
    const url = new URL(oauthStartUrl({ provider: 'github', target: 'desktop', codeChallenge: 'c'.repeat(43) }), 'http://localhost')
    expect(url.searchParams.has('redirect')).toBe(false)
    expect(url.searchParams.get('target')).toBe('desktop')
  })

  it('posts code and codeVerifier and returns the login payload', async () => {
    mocks.post.mockResolvedValue({ data: { data: { mfaRequired: true, mfaTicket: 't', mfaEnrolled: true } } })
    const payload = await oauthExchange({ code: 'k', codeVerifier: 'v' })
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/oauth/exchange', { code: 'k', codeVerifier: 'v' })
    expect(payload).toEqual({ mfaRequired: true, mfaTicket: 't', mfaEnrolled: true })
  })

  it('sends the invite link token only when there is one (ALY-332)', async () => {
    mocks.post.mockResolvedValue({ data: { data: { joinPass: 'jp' } } })
    await expect(oauthExchange({ code: 'k', codeVerifier: 'v', inviteLinkToken: 'lt' })).resolves.toEqual({ joinPass: 'jp' })
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/oauth/exchange', { code: 'k', codeVerifier: 'v', inviteLinkToken: 'lt' })
  })
})
