// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/services/api', () => ({
  api: { get: mocks.get, post: mocks.post },
  default: { get: mocks.get, post: mocks.post },
}))

import { acceptTerms, getLegalVersions } from '@/lib/api/legal'

beforeEach(() => vi.resetAllMocks())

describe('getLegalVersions', () => {
  it('reads the versions from the data envelope', async () => {
    mocks.get.mockResolvedValue({ data: { data: { terms: 't1', privacy: 'p1' } } })
    await expect(getLegalVersions()).resolves.toEqual({ terms: 't1', privacy: 'p1' })
    expect(mocks.get).toHaveBeenCalledWith('/api/legal/versions')
  })
  it('accepts an unwrapped body', async () => {
    mocks.get.mockResolvedValue({ data: { terms: 't1', privacy: 'p1' } })
    await expect(getLegalVersions()).resolves.toEqual({ terms: 't1', privacy: 'p1' })
  })
  it.each([
    [{ data: { terms: 't1' } }],
    [{ data: { terms: '', privacy: 'p' } }],
    [{ data: { terms: 1, privacy: 'p' } }],
    [{}],
  ])('throws on an invalid body %#', async (body) => {
    mocks.get.mockResolvedValue({ data: body })
    await expect(getLegalVersions()).rejects.toThrow()
  })
})

describe('acceptTerms', () => {
  it('posts the versions and returns the flag', async () => {
    mocks.post.mockResolvedValue({ data: { data: { termsAcceptanceRequired: false } } })
    await expect(acceptTerms({ terms: 't1', privacy: 'p1' })).resolves.toEqual({ termsAcceptanceRequired: false })
    expect(mocks.post).toHaveBeenCalledWith('/api/auth/terms/accept', { termsVersion: 't1', privacyVersion: 'p1' })
  })
})
