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

const { mfaService } = await import('@/services/mfa.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// mfaService.getStatus
// ---------------------------------------------------------------------------

describe('mfaService.getStatus', () => {
  it('should return MFA status', async () => {
    const status = { enabled: true, enrolledAt: '2025-01-01' }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(status))

    const result = await mfaService.getStatus()

    expect(mockApi.get).toHaveBeenCalledWith('/api/auth/mfa/status')
    expect(result).toEqual(status)
  })
})

// ---------------------------------------------------------------------------
// mfaService.disable
// ---------------------------------------------------------------------------

describe('mfaService.disable', () => {
  it('should delete MFA factor with password', async () => {
    mockApi.delete.mockResolvedValueOnce({})

    await mfaService.disable('password123')

    expect(mockApi.delete).toHaveBeenCalledWith('/api/auth/mfa/factor', { data: { password: 'password123' } })
  })

  it('sends no password after a confirmation with a passkey', async () => {
    mockApi.delete.mockResolvedValueOnce({})

    await mfaService.disable()

    expect(mockApi.delete).toHaveBeenCalledWith('/api/auth/mfa/factor', { data: {} })
  })
})

// ---------------------------------------------------------------------------
// mfaService.adminReset
// ---------------------------------------------------------------------------

describe('mfaService.adminReset', () => {
  it('should post userId for admin reset', async () => {
    mockApi.post.mockResolvedValueOnce(mockApiResponse({}))

    await mfaService.adminReset('user-123')

    expect(mockApi.post).toHaveBeenCalledWith('/api/auth/mfa/admin-reset', { userId: 'user-123' })
  })
})


// ---------------------------------------------------------------------------
// The ticket flow moved to the auth bridge (ALY-228): no Supabase token is sent from this service
// ---------------------------------------------------------------------------

describe('mfaService surface', () => {
  it('has no Supabase-token methods', () => {
    expect(Object.keys(mfaService).sort()).toEqual(['adminReset', 'disable', 'getStatus'])
  })
})
