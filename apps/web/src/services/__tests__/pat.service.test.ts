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

const { patService } = await import('@/services/pat.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// patService.list
// ---------------------------------------------------------------------------

describe('patService.list', () => {
  it('should return list of PATs', async () => {
    const pats = [
      { id: '1', name: 'Token 1', last_used_at: null },
      { id: '2', name: 'Token 2', last_used_at: '2025-01-01' },
    ]
    mockApi.get.mockResolvedValueOnce(mockApiResponse(pats))

    const result = await patService.list()

    expect(mockApi.get).toHaveBeenCalledWith('/api/auth/pat')
    expect(result).toEqual(pats)
  })

  it('should propagate errors', async () => {
    mockApi.get.mockRejectedValueOnce(mockApiError(401))

    await expect(patService.list()).rejects.toThrow()
  })
})

// ---------------------------------------------------------------------------
// patService.create
// ---------------------------------------------------------------------------

describe('patService.create', () => {
  it('should create a PAT and return the result from envelope', async () => {
    const createResult = { id: '1', name: 'My Token', token: 'pat_xxx' }
    mockApi.post.mockResolvedValueOnce(mockApiResponse(createResult))

    const result = await patService.create({ name: 'My Token', expiresAt: '2026-12-31T00:00:00.000Z' })

    expect(mockApi.post).toHaveBeenCalledWith('/api/auth/pat', { name: 'My Token', expiresAt: '2026-12-31T00:00:00.000Z' })
    expect(result).toEqual(createResult)
  })

  it('should handle flat response (no nested data)', async () => {
    const createResult = { id: '1', name: 'Token', token: 'pat_xxx' }
    mockApi.post.mockResolvedValueOnce({ data: createResult })

    const result = await patService.create({ name: 'Token' })

    expect(result).toEqual(createResult)
  })
})

// ---------------------------------------------------------------------------
// patService.revoke
// ---------------------------------------------------------------------------

describe('patService.revoke', () => {
  it('should delete a PAT by id', async () => {
    mockApi.delete.mockResolvedValueOnce({})

    await patService.revoke('pat-1')

    expect(mockApi.delete).toHaveBeenCalledWith('/api/auth/pat/pat-1')
  })

  it('should propagate errors', async () => {
    mockApi.delete.mockRejectedValueOnce(mockApiError(404))

    await expect(patService.revoke('unknown')).rejects.toThrow()
  })
})
