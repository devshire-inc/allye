import axios, { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockAccessToken } from '@/test/mocks/factories'
import { keepOrganization } from '../keep-organization'

// ALY-331 D-11: a new sign-in lands in A while the open session of the same person is in B.

const token = (organization: string | undefined, person = 'u1') => createMockAccessToken(person, 'x', organization)
const open = token('org-b')
const landed = { accessToken: token('org-a'), refreshToken: 'landed-r' }

/** A refusal as the API's exception filter writes it. */
function refusal(status: number, code: string): AxiosError {
  const config = { headers: new AxiosHeaders({ Authorization: 'Bearer secret' }), data: 'secret' } as InternalAxiosRequestConfig
  return new AxiosError('refused', 'ERR_BAD_REQUEST', config, undefined, { status, statusText: '', headers: {}, config, data: { error: { statusCode: status, message: { code, message: 'x' } } } })
}

const post = vi.spyOn(axios, 'post')
const fetching = vi.fn(async () => new Response('{}'))

beforeEach(() => {
  post.mockReset()
  fetching.mockClear()
  vi.stubGlobal('fetch', fetching)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('keepOrganization', () => {
  it('switches the new tokens to the open organization, with the new tokens themselves', async () => {
    const kept = { accessToken: token('org-b'), refreshToken: 'kept-r' }
    post.mockResolvedValue({ data: { data: kept } })
    await expect(keepOrganization(open, landed)).resolves.toEqual(kept)
    expect(post).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/auth\/switch-organization$/),
      { organizationId: 'org-b', refreshToken: 'landed-r' },
      expect.objectContaining({ headers: { Authorization: `Bearer ${landed.accessToken}` } }),
    )
  })

  it.each([
    ['no session is open', null],
    ['the open session is in the same organization', token('org-a')],
    ['the open session is of another person', token('org-b', 'u2')],
    ['the open token names no organization', token(undefined)],
  ])('asks nothing when %s', async (_case, stored) => {
    await expect(keepOrganization(stored, landed)).resolves.toBe(landed)
    expect(post).not.toHaveBeenCalled()
  })

  it('gives the tokens back as they landed when the open organization is no longer available', async () => {
    post.mockRejectedValue(refusal(404, 'ORGANIZATION_NOT_AVAILABLE'))
    await expect(keepOrganization(open, landed)).resolves.toBe(landed)
    expect(fetching).not.toHaveBeenCalled()
  })

  it.each([
    ['a two-step refusal', refusal(403, 'SUDO_REQUIRED')],
    ['too many switches', refusal(429, 'TOO_MANY_REQUESTS')],
    ['a server failure', refusal(503, 'MFA_CHECK_UNAVAILABLE')],
    ['a 404 of something else', refusal(404, 'NOT_FOUND')],
    ['no answer', new AxiosError('Network Error', 'ERR_NETWORK')],
  ])('ends the new sign-in on the server and rejects after %s, with no token in the error', async (_case, failure) => {
    post.mockRejectedValue(failure)
    await expect(keepOrganization(open, landed)).rejects.toBe(failure)
    expect(fetching).toHaveBeenCalledTimes(1)
    expect(fetching).toHaveBeenCalledWith(expect.stringMatching(/\/api\/auth\/logout$/), expect.objectContaining({ body: JSON.stringify({ token: 'landed-r' }) }))
    expect(JSON.stringify(failure.config ?? {})).not.toContain('secret')
  })
})
