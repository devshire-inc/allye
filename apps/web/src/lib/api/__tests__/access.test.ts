// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }))
vi.mock('@/services/api', () => ({
  api: { post: mocks.post, get: mocks.get },
  default: { post: mocks.post, get: mocks.get },
}))

import { completeSocial, getInviteCodes, inspectAccessLink, redeemAccess, redeemInviteCode, startOAuthWithLink } from '../access'

beforeEach(() => vi.clearAllMocks())

describe('inspectAccessLink', () => {
  it('posts the link token and unwraps data', async () => {
    mocks.post.mockResolvedValue({ data: { data: { email: 'a@b.co', termsVersion: 't', privacyVersion: 'p' } } })
    await expect(inspectAccessLink('lt')).resolves.toEqual({ email: 'a@b.co', termsVersion: 't', privacyVersion: 'p' })
    expect(mocks.post).toHaveBeenCalledWith('/api/access/link/inspect', { linkToken: 'lt' })
  })
})

describe('redeemAccess', () => {
  it('posts the full body and returns {created,email}', async () => {
    mocks.post.mockResolvedValue({ data: { data: { created: true, email: 'a@b.co' } } })
    const input = { linkToken: 'lt', name: 'Ann', password: 'pw', acceptedTerms: true as const, termsVersion: 't', privacyVersion: 'p' }
    await expect(redeemAccess(input)).resolves.toEqual({ created: true, email: 'a@b.co' })
    expect(mocks.post).toHaveBeenCalledWith('/api/access/redeem', input)
  })
})

describe('startOAuthWithLink', () => {
  it('sends challenge, target and redirect in the query and the token in the body, with credentials', async () => {
    mocks.post.mockResolvedValue({ data: { data: { authorizationUrl: 'https://idp.example/x' } } })
    const result = await startOAuthWithLink('google', 'lt', { code_challenge: 'c'.repeat(43), target: 'web', redirect: '/auth/callback' })
    expect(result).toEqual({ authorizationUrl: 'https://idp.example/x' })
    expect(mocks.post).toHaveBeenCalledWith(
      '/api/auth/oauth/google/start-with-link',
      { linkToken: 'lt' },
      { params: { code_challenge: 'c'.repeat(43), target: 'web', redirect: '/auth/callback' }, withCredentials: true },
    )
  })

  it('omits an undefined redirect', async () => {
    mocks.post.mockResolvedValue({ data: { data: { authorizationUrl: 'u' } } })
    await startOAuthWithLink('github', 'lt', { code_challenge: 'c', target: 'desktop' })
    expect(mocks.post.mock.calls[0]?.[2]).toEqual({ params: { code_challenge: 'c', target: 'desktop' }, withCredentials: true })
  })
})

describe('completeSocial', () => {
  const base = { intent: 'i', acceptedTerms: true as const, termsVersion: 't', privacyVersion: 'p' }
  it('returns the code', async () => {
    mocks.post.mockResolvedValue({ data: { data: { code: 'one-time' } } })
    await expect(completeSocial({ ...base, name: 'Ann' })).resolves.toEqual({ code: 'one-time' })
    expect(mocks.post).toHaveBeenCalledWith('/api/access/social/complete', { ...base, name: 'Ann' })
  })
  it('returns the queued outcome', async () => {
    mocks.post.mockResolvedValue({ data: { data: { outcome: 'queued', message: 'm' } } })
    await expect(completeSocial(base)).resolves.toEqual({ outcome: 'queued', message: 'm' })
    expect(mocks.post).toHaveBeenCalledWith('/api/access/social/complete', base)
  })
})

describe('invite codes', () => {
  it('lists the codes', async () => {
    const body = { max: 3, codes: [{ code: 'AAAA', status: 'available', usedAt: null }] }
    mocks.get.mockResolvedValue({ data: { data: body } })
    await expect(getInviteCodes()).resolves.toEqual(body)
    expect(mocks.get).toHaveBeenCalledWith('/api/access/invite-codes')
  })
  it('redeems with a flat {message} body', async () => {
    mocks.post.mockResolvedValue({ status: 202, data: { message: 'Check your email' } })
    await expect(redeemInviteCode({ code: 'AAAA', email: 'a@b.co' })).resolves.toEqual({ message: 'Check your email' })
    expect(mocks.post).toHaveBeenCalledWith('/api/access/invite-code/redeem', { code: 'AAAA', email: 'a@b.co' })
  })
})
