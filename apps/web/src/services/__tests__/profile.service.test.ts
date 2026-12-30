// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockApiResponse, mockApiError } from '@/test/mocks/api'

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

const { profileService } = await import('@/services/profile.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// profileService.getProfile
// ---------------------------------------------------------------------------

describe('profileService.getProfile', () => {
  it('should return profile from envelope response', async () => {
    const profile = { id: '1', name: 'Alice', email: 'alice@example.com' }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(profile))

    const result = await profileService.getProfile()

    expect(mockApi.get).toHaveBeenCalledWith('/api/auth/profile')
    expect(result).toEqual(profile)
  })

  it('should fallback to response.data when no envelope', async () => {
    const profile = { id: '1', name: 'Bob' }
    mockApi.get.mockResolvedValueOnce({ data: profile })

    const result = await profileService.getProfile()

    expect(result).toEqual(profile)
  })
})

// ---------------------------------------------------------------------------
// profileService.updateProfile
// ---------------------------------------------------------------------------

describe('profileService.updateProfile', () => {
  it('should patch profile without language', async () => {
    const updated = { message: 'ok', user: { id: '1', name: 'Updated' } }
    mockApi.patch.mockResolvedValueOnce(mockApiResponse(updated))

    const result = await profileService.updateProfile({ name: 'Updated' })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/auth/profile', { name: 'Updated' })
    expect(result).toEqual(updated)
  })

  it('should update language separately when provided', async () => {
    const updated = { message: 'ok', user: { id: '1' } }
    mockApi.patch.mockResolvedValueOnce(mockApiResponse(updated))
    // Language update (second call)
    mockApi.patch.mockResolvedValueOnce(mockApiResponse({ message: 'ok' }))

    await profileService.updateProfile({ name: 'Test', language: 'pt-BR' })

    // First call: profile without language
    expect(mockApi.patch).toHaveBeenCalledWith('/api/auth/profile', { name: 'Test' })
    // Second call: language separately
    expect(mockApi.patch).toHaveBeenCalledWith('/api/auth/language', { language: 'pt-BR' })
  })

  it('should not fail main operation if language update fails', async () => {
    const updated = { message: 'ok', user: { id: '1' } }
    mockApi.patch
      .mockResolvedValueOnce(mockApiResponse(updated))
      .mockRejectedValueOnce(new Error('Language update failed'))

    const result = await profileService.updateProfile({ name: 'Test', language: 'en-US' })

    expect(result).toEqual(updated)
  })
})

// ---------------------------------------------------------------------------
// profileService.changePassword
// ---------------------------------------------------------------------------

describe('profileService.changePassword', () => {
  it('should post password change data', async () => {
    const response = { message: 'Password changed successfully' }
    mockApi.post.mockResolvedValueOnce(mockApiResponse(response))

    const result = await profileService.changePassword({
      currentPassword: 'old',
      newPassword: 'new',
    })

    expect(mockApi.post).toHaveBeenCalledWith('/api/auth/change-password', {
      currentPassword: 'old',
      newPassword: 'new',
    })
    expect(result).toEqual(response)
  })
})

// ---------------------------------------------------------------------------
// profileService.updateLanguage
// ---------------------------------------------------------------------------

describe('profileService.updateLanguage', () => {
  it('should patch language', async () => {
    const response = { message: 'ok', user: { language: 'pt-BR' } }
    mockApi.patch.mockResolvedValueOnce(mockApiResponse(response))

    const result = await profileService.updateLanguage({ language: 'pt-BR' })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/auth/language', { language: 'pt-BR' })
    expect(result).toEqual(response)
  })
})
