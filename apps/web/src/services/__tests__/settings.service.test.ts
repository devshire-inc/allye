import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockApiResponse } from '@/test/mocks/api'

// Mock the api module
const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

// Import after mock
const { settingsService } = await import('@/services/settings.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// settingsService.get
// ---------------------------------------------------------------------------

describe('settingsService.get', () => {
  it('should return settings from envelope response', async () => {
    const settings = { theme: 'dark' }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(settings))

    const result = await settingsService.get()

    expect(mockApi.get).toHaveBeenCalledWith('/api/user-settings')
    expect(result).toEqual(settings)
  })

  it('should fall back to response.data when no envelope', async () => {
    const settings = { theme: 'light' }
    mockApi.get.mockResolvedValueOnce({ data: settings })

    const result = await settingsService.get()

    expect(result).toEqual(settings)
  })
})

// ---------------------------------------------------------------------------
// settingsService.update
// ---------------------------------------------------------------------------

describe('settingsService.update', () => {
  it('should patch settings and return result', async () => {
    const updated = { theme: 'dark' }
    mockApi.patch.mockResolvedValueOnce(mockApiResponse(updated))

    const result = await settingsService.update({ theme: 'dark' })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/user-settings', { theme: 'dark' })
    expect(result).toEqual(updated)
  })

  it('should propagate errors', async () => {
    mockApi.patch.mockRejectedValueOnce(new Error('Network error'))

    await expect(settingsService.update({ theme: 'dark' })).rejects.toThrow('Network error')
  })
})
