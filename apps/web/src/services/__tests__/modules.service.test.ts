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

const { modulesService } = await import('@/services/modules.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// modulesService.getAvailableModules
// ---------------------------------------------------------------------------

describe('modulesService.getAvailableModules', () => {
  it('should return modules from nested envelope', async () => {
    const modules = [
      { id: '1', name: 'projects', description: 'Projects module', allowed_actions: ['select', 'insert'] },
      { id: '2', name: 'skills', description: 'Skills module' },
    ]
    mockApi.get.mockResolvedValueOnce(mockApiResponse({ message: 'ok', modules }))

    const result = await modulesService.getAvailableModules()

    expect(mockApi.get).toHaveBeenCalledWith('/api/access-groups/available/modules')
    expect(result).toEqual(modules)
  })

  it('should handle flat response (no nested data)', async () => {
    const modules = [{ id: '1', name: 'analytics', description: 'Analytics' }]
    mockApi.get.mockResolvedValueOnce({
      data: { message: 'ok', modules },
    })

    const result = await modulesService.getAvailableModules()

    expect(result).toEqual(modules)
  })

  it('should return empty array when modules is missing', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse({ message: 'ok' }))

    const result = await modulesService.getAvailableModules()

    expect(result).toEqual([])
  })

  it('should throw on API error', async () => {
    mockApi.get.mockRejectedValueOnce(mockApiError(500, 'Internal Server Error'))

    await expect(modulesService.getAvailableModules()).rejects.toThrow()
  })
})
