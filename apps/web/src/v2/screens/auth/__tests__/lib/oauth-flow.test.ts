import { beforeEach, describe, expect, it, vi } from 'vitest'

// The shared web OAuth pieces as the auth screens use them.
const mocks = vi.hoisted(() => ({ post: vi.fn() }))
vi.mock('@/services/api', () => ({ api: { post: mocks.post }, default: { post: mocks.post } }))

import { oauthExchange, oauthStartUrl } from '@/lib/api/auth-bridge'
import {
  codeChallengeOf,
  createPkcePair,
  prepareWebSocialLogin,
  storeVerifier,
  takeReturnPath,
  takeVerifier,
} from '@/lib/oauth-pkce'

describe('web OAuth PKCE pieces', () => {
  beforeEach(() => {
    sessionStorage.clear()
    mocks.post.mockReset()
  })

  it('matches the RFC 7636 appendix B S256 vector', async () => {
    expect(await codeChallengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  it('creates a base64url verifier of 43+ chars and its S256 challenge, different each time', async () => {
    const a = await createPkcePair()
    const b = await createPkcePair()
    expect(a.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/)
    expect(a.codeChallenge).toBe(await codeChallengeOf(a.codeVerifier))
    expect(a.codeVerifier).not.toBe(b.codeVerifier)
  })

  it('keeps the verifier in sessionStorage only until taken, and take removes it', () => {
    storeVerifier('v'.repeat(43), '/projects')
    expect(takeVerifier()).toBe('v'.repeat(43))
    expect(takeVerifier()).toBeNull()
    expect(takeReturnPath()).toBe('/projects')
    expect(takeReturnPath()).toBeNull()
  })

  it('stores the verifier and return path and returns the API start URL with the S256 challenge', async () => {
    const url = new URL(await prepareWebSocialLogin('google', '/x'), 'http://localhost')
    expect(url.pathname).toBe('/api/auth/oauth/google/start')
    expect(url.searchParams.get('code_challenge')).toBe(await codeChallengeOf(takeVerifier()!))
    expect(takeReturnPath()).toBe('/x')
  })

  it('builds the start URL with provider, target, challenge and redirect', () => {
    const url = new URL(oauthStartUrl({ provider: 'github', target: 'web', codeChallenge: 'c'.repeat(43), redirect: '/hq/auth/callback' }), 'http://localhost')
    expect(url.pathname).toBe('/api/auth/oauth/github/start')
    expect(url.searchParams.get('redirect')).toBe('/hq/auth/callback')
    expect(url.searchParams.get('target')).toBe('web')
  })

  it('posts code and codeVerifier and returns the login payload', async () => {
    mocks.post.mockResolvedValue({ data: { data: { accessToken: 'a', refreshToken: 'r' } } })
    expect(await oauthExchange({ code: 'k', codeVerifier: 'v' })).toEqual({ accessToken: 'a', refreshToken: 'r' })
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/oauth/exchange', { code: 'k', codeVerifier: 'v' })
  })
})
