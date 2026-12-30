// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mockApiError } from '@/test/mocks/api'

const mockApi = {
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}

vi.mock('@/services/api', () => ({ default: mockApi }))

const { apiCatalogService } = await import('@/services/api-catalog.service')

beforeEach(() => {
  vi.clearAllMocks()
})

const mockSpec = { id: 'api-1', name: 'Users API', slug: 'users-api', lifecycle_status: 'active' }

// ---------------------------------------------------------------------------
// apiCatalogService.list
// ---------------------------------------------------------------------------
describe('apiCatalogService.list', () => {
  it('should return specifications and total', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [mockSpec] })

    const result = await apiCatalogService.list()

    expect(mockApi.get).toHaveBeenCalledWith(expect.stringContaining('/api/api-catalog?'))
    expect(result.specifications).toEqual([mockSpec])
    expect(result.total).toBe(1)
  })

  it('should handle nested data format', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: { data: [mockSpec], meta: { total: 5 } } } })

    const result = await apiCatalogService.list()

    expect(result.specifications).toEqual([mockSpec])
    expect(result.total).toBe(5)
  })

  it('should rethrow the original error on failure (no empty page object, no error logging)', async () => {
    const error = mockApiError(500)
    mockApi.get.mockRejectedValueOnce(error)
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(apiCatalogService.list()).rejects.toBe(error)

    // The error object carries request headers (Authorization); it must never be logged.
    expect(consoleSpy).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })

  it('should return the normal empty page when the request succeeds with no items', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [] })

    const result = await apiCatalogService.list()

    expect(result.specifications).toEqual([])
    expect(result.total).toBe(0)
    expect(result.filters).toBeDefined()
  })

  it('should pass filter params', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [] })

    await apiCatalogService.list({ query: 'users', status: ['published', 'deprecated'] })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('query=users')
    expect(url).toContain('status=published')
    expect(url).toContain('status=deprecated')
  })

  // ALY-156 D-09: the catalog list sends the validated `team_id`; Manage keeps the legacy `teamId`.
  const sentParams = () => new URLSearchParams((mockApi.get.mock.calls[0][0] as string).split('?')[1])

  it('should send team_id when the filters carry it', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [] })

    await apiCatalogService.list({ team_id: 'team-a' })

    expect(sentParams().getAll('team_id')).toEqual(['team-a'])
    expect(sentParams().has('teamId')).toBe(false)
  })

  it('should keep the legacy teamId for callers that send it', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [] })

    await apiCatalogService.list({ teamId: 'team-a' })

    expect(sentParams().getAll('teamId')).toEqual(['team-a'])
    expect(sentParams().has('team_id')).toBe(false)
  })

  it('should never send teamId and team_id together (team_id wins)', async () => {
    mockApi.get.mockResolvedValueOnce({ data: [] })

    await apiCatalogService.list({ team_id: 'team-a', teamId: 'team-b' })

    expect(sentParams().getAll('team_id')).toEqual(['team-a'])
    expect(sentParams().has('teamId')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// apiCatalogService.getBySlug
// ---------------------------------------------------------------------------
describe('apiCatalogService.getBySlug', () => {
  it('should return API detail', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: mockSpec } })

    const result = await apiCatalogService.getBySlug('users-api')

    expect(mockApi.get).toHaveBeenCalledWith('/api/api-catalog/users-api')
    expect(result).toEqual(mockSpec)
  })
})

// ---------------------------------------------------------------------------
// apiCatalogService.getOpenApiSpec
// ---------------------------------------------------------------------------
describe('apiCatalogService.getOpenApiSpec', () => {
  it('should return OpenAPI content', async () => {
    const spec = { content: { openapi: '3.0.0', info: { title: 'API' } }, contentType: 'json' }
    mockApi.get.mockResolvedValueOnce({ data: { data: spec } })

    const result = await apiCatalogService.getOpenApiSpec('users-api')

    expect(result).toEqual({ openapi: '3.0.0', info: { title: 'API' } })
  })

  it('should pass versionId query param', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: { openapi: '3.0.0' } } })

    await apiCatalogService.getOpenApiSpec('users-api', 'v-1')

    expect(mockApi.get).toHaveBeenCalledWith('/api/api-catalog/users-api/openapi?versionId=v-1')
  })
})

// ---------------------------------------------------------------------------
// apiCatalogService.getVersions / getEnvironments
// ---------------------------------------------------------------------------
describe('apiCatalogService.getVersions', () => {
  it('should return versions', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [{ id: 'v-1', version: '1.0' }] } })

    const result = await apiCatalogService.getVersions('users-api')

    expect(result).toEqual([{ id: 'v-1', version: '1.0' }])
  })

  it('should rethrow the original error on failure', async () => {
    const error = mockApiError(500)
    mockApi.get.mockRejectedValueOnce(error)
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(apiCatalogService.getVersions('users-api')).rejects.toBe(error)

    expect(consoleSpy).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })

  it('should return [] when the request succeeds with no items', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [] } })

    await expect(apiCatalogService.getVersions('users-api')).resolves.toEqual([])
  })
})

describe('apiCatalogService.getEnvironments', () => {
  it('should return environments', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [{ id: 'env-1', name: 'prod' }] } })

    const result = await apiCatalogService.getEnvironments('users-api')

    expect(result).toEqual([{ id: 'env-1', name: 'prod' }])
  })

  it('should rethrow the original error on failure', async () => {
    const error = mockApiError(500)
    mockApi.get.mockRejectedValueOnce(error)
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(apiCatalogService.getEnvironments('users-api')).rejects.toBe(error)

    expect(consoleSpy).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })

  it('should return [] when the request succeeds with no items', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: [] } })

    await expect(apiCatalogService.getEnvironments('users-api')).resolves.toEqual([])
  })
})

// ---------------------------------------------------------------------------
// apiCatalogService.update / delete
// ---------------------------------------------------------------------------
describe('apiCatalogService.update', () => {
  it('should update an API spec', async () => {
    mockApi.patch.mockResolvedValueOnce({ data: { data: { ...mockSpec, title: 'Updated' } } })

    const result = await apiCatalogService.update('api-1', { title: 'Updated' })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/api-catalog/api-1', { title: 'Updated' })
    expect(result.title).toBe('Updated')
  })
})

describe('apiCatalogService.delete', () => {
  it('should delete an API spec', async () => {
    mockApi.delete.mockResolvedValueOnce({})
    await apiCatalogService.delete('api-1')
    expect(mockApi.delete).toHaveBeenCalledWith('/api/api-catalog/api-1')
  })
})

// ---------------------------------------------------------------------------
// apiCatalogService.bulkDelete / bulkUpdateStatus
// ---------------------------------------------------------------------------
describe('apiCatalogService.bulkDelete', () => {
  it('should delete multiple and return counts', async () => {
    mockApi.delete
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(mockApiError(500))

    const result = await apiCatalogService.bulkDelete(['api-1', 'api-2'])

    expect(result).toEqual({ success: 1, failed: 1 })
  })
})

describe('apiCatalogService.bulkUpdateStatus', () => {
  it('should update status for multiple specs', async () => {
    mockApi.patch
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})

    const result = await apiCatalogService.bulkUpdateStatus(['api-1', 'api-2'], 'deprecated')

    expect(result).toEqual({ success: 2, failed: 0 })
    expect(mockApi.patch).toHaveBeenCalledWith('/api/api-catalog/api-1', { lifecycle_status: 'deprecated' })
  })
})

// ---------------------------------------------------------------------------
// apiCatalogService.activateVersion
// ---------------------------------------------------------------------------
describe('apiCatalogService.activateVersion', () => {
  it('should activate a version', async () => {
    mockApi.patch.mockResolvedValueOnce({})

    await apiCatalogService.activateVersion('api-1', 'v-1')

    expect(mockApi.patch).toHaveBeenCalledWith('/api/api-catalog/api-1/versions/v-1/activate')
  })
})

// ---------------------------------------------------------------------------
// apiCatalogService.importFromFile / importFromUrl
// ---------------------------------------------------------------------------
describe('apiCatalogService.importFromFile', () => {
  it('should import from file', async () => {
    const formData = new FormData()
    mockApi.post.mockResolvedValueOnce({ data: { data: { id: 'api-2', status: 'imported' } } })

    const result = await apiCatalogService.importFromFile(formData)

    expect(mockApi.post).toHaveBeenCalledWith('/api/api-catalog/import/file', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    expect(result).toEqual({ id: 'api-2', status: 'imported' })
  })
})

describe('apiCatalogService.importFromUrl', () => {
  it('should import from URL', async () => {
    mockApi.post.mockResolvedValueOnce({ data: { data: { id: 'api-3' } } })

    const result = await apiCatalogService.importFromUrl({ url: 'https://api.example.com/spec.json' })

    expect(result).toEqual({ id: 'api-3' })
  })
})

// ---------------------------------------------------------------------------
// apiCatalogService.downloadSpec
// ---------------------------------------------------------------------------
describe('apiCatalogService.downloadSpec', () => {
  it('should download a spec', async () => {
    mockApi.get.mockResolvedValueOnce({ data: { data: { content: { openapi: '3.0.0' } } } })

    const result = await apiCatalogService.downloadSpec('users-api')

    expect(result).toEqual({ openapi: '3.0.0' })
  })
})
