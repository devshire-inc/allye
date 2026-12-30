import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ post: vi.fn() }))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))

import {
  codeChallengeOf,
  completeOAuthLogin,
  createPkcePair,
  prepareWebSocialLogin,
  storeVerifier,
  takeReturnPath,
  takeVerifier,
} from '../oauth-pkce'

import { getMfaTicket } from '../mfa-ticket-store'
import { nextSession, sessionNumber } from '../session-takeover'

describe('PKCE pair', () => {
  it('matches the RFC 7636 appendix B S256 vector', async () => {
    expect(await codeChallengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  it('creates a base64url verifier of 43+ chars and its S256 challenge, different each time', async () => {
    const a = await createPkcePair()
    const b = await createPkcePair()
    expect(a.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/)
    expect(a.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(a.codeChallenge).toBe(await codeChallengeOf(a.codeVerifier))
    expect(a.codeVerifier).not.toBe(b.codeVerifier)
  })
})

describe('verifier storage', () => {
  beforeEach(() => sessionStorage.clear())

  it('keeps the verifier in sessionStorage only until taken, and take removes it', () => {
    storeVerifier('v'.repeat(43), '/projects?tab=1')
    expect(sessionStorage.getItem('allye_oauth_verifier')).toBe('v'.repeat(43))
    expect(takeVerifier()).toBe('v'.repeat(43))
    expect(takeVerifier()).toBeNull()
    expect(sessionStorage.getItem('allye_oauth_verifier')).toBeNull()
    expect(takeReturnPath()).toBe('/projects?tab=1')
    expect(takeReturnPath()).toBeNull()
    expect(sessionStorage.getItem('allye_oauth_return')).toBeNull()
  })

  it('returns null when nothing is stored', () => {
    expect(takeVerifier()).toBeNull()
    expect(takeReturnPath()).toBeNull()
  })
})

describe('prepareWebSocialLogin', () => {
  beforeEach(() => sessionStorage.clear())

  it('stores the verifier and return path and returns the API start URL with the S256 challenge', async () => {
    const url = await prepareWebSocialLogin('github', '/oauth/consent?interaction_uid=abc')
    const parsed = new URL(url, 'http://localhost')
    expect(parsed.pathname).toBe('/api/auth/oauth/github/start')
    expect(parsed.searchParams.get('target')).toBe('web')
    expect(parsed.searchParams.get('redirect')).toBe('/hq/auth/callback')
    const verifier = takeVerifier()!
    expect(parsed.searchParams.get('code_challenge')).toBe(await codeChallengeOf(verifier))
    expect(verifier).not.toContain(parsed.searchParams.get('code_challenge')!)
    expect(takeReturnPath()).toBe('/oauth/consent?interaction_uid=abc')
  })
})

describe('completeOAuthLogin when a newer sign-in was accepted during the exchange (ALY-316)', () => {
  it.each([
    ['a session', { accessToken: 'late', refreshToken: 'late-r' }],
    ['a verification step', { mfaRequired: true, mfaEnrolled: true, mfaTicket: 'late' }],
  ])('drops %s', async (_case, payload) => {
    const session = sessionNumber()
    const start = vi.fn().mockResolvedValue(undefined)
    nextSession()
    await expect(completeOAuthLogin(payload as never, session, '/', start)).rejects.toThrow()
    expect(start).not.toHaveBeenCalled()
    expect(getMfaTicket()).toBeNull()
  })

  it('starts the session when none was', async () => {
    const start = vi.fn().mockResolvedValue(undefined)
    await completeOAuthLogin({ accessToken: 'a', refreshToken: 'r' } as never, sessionNumber(), '/projects', start)
    expect(start).toHaveBeenCalledWith('a', 'r', '/projects')
  })
})

describe('completeOAuthLogin with a pass to join (ALY-332 AC-18)', () => {
  it('hands the pass over and starts no session', async () => {
    const start = vi.fn()
    const hold = vi.fn()
    await expect(completeOAuthLogin({ joinPass: 'jp' }, sessionNumber(), '/accept-invite', start, hold)).resolves.toBeNull()
    expect(hold).toHaveBeenCalledWith('jp')
    expect(start).not.toHaveBeenCalled()
  })

  it('drops a pass that a newer sign-in overtook', async () => {
    const session = sessionNumber()
    const hold = vi.fn()
    nextSession()
    await expect(completeOAuthLogin({ joinPass: 'jp' }, session, '/accept-invite', vi.fn(), hold)).rejects.toThrow()
    expect(hold).not.toHaveBeenCalled()
  })
})
