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

const { memoryService } = await import('@/services/memory.service')

beforeEach(() => {
  vi.clearAllMocks()
})

const rawMemory = {
  id: 'mem-1',
  title: 'Architecture Decision',
  content: 'Use clean architecture',
  tags: ['arch'],
  importance: 'high',
  status: 'active',
  access_count: 5,
  last_accessed: '2025-01-01',
  created_at: '2025-01-01',
  updated_at: '2025-01-02',
}

// ---------------------------------------------------------------------------
// memoryService.list
// ---------------------------------------------------------------------------
describe('memoryService.list', () => {
  it('should return transformed memories', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([rawMemory]))

    const result = await memoryService.list()

    expect(mockApi.get).toHaveBeenCalledWith('/api/memories')
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('mem-1')
    expect(result[0].accessCount).toBe(5)
    expect(result[0].createdAt).toBe('2025-01-01')
  })

  it('should build query string from filters', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await memoryService.list({
      search: 'arch',
      importance: ['high', 'critical'],
      status: ['active'],
      tags: ['design'],
    })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('search=arch')
    expect(url).toContain('importance=high')
    expect(url).toContain('importance=critical')
    expect(url).toContain('status=active')
    expect(url).toContain('tags=design')
  })

  it('should rethrow the original error on failure (no [] and no logging of the error)', async () => {
    const error = mockApiError(500)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockApi.get.mockRejectedValueOnce(error)

    await expect(memoryService.list()).rejects.toBe(error)
    // The error object can carry the Authorization header; it must never be logged.
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('should return [] on a successful empty response', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await expect(memoryService.list()).resolves.toEqual([])
  })

  it('should derive importance from priority_score when importance is missing', async () => {
    const rawWithScore = { ...rawMemory, importance: undefined, priority_score: 0.95 }
    mockApi.get.mockResolvedValueOnce(mockApiResponse([rawWithScore]))

    const result = await memoryService.list()

    expect(result[0].importance).toBe('critical')
  })
})

// ---------------------------------------------------------------------------
// memoryService.getById
// ---------------------------------------------------------------------------
describe('memoryService.getById', () => {
  it('should return a single transformed memory', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(rawMemory))

    const result = await memoryService.getById('mem-1')

    expect(mockApi.get).toHaveBeenCalledWith('/api/memories/mem-1?content=true')
    expect(result.id).toBe('mem-1')
    expect(result.title).toBe('Architecture Decision')
  })
})

// ---------------------------------------------------------------------------
// memoryService.create
// ---------------------------------------------------------------------------
// HML probe evidence (ALY-116.1, statuses only):
//   POST  /api/memories/save without importance -> 201; with importance -> 400 "property importance should not exist"
//   PATCH /api/memories/:id priority_score 0.7 -> 200 and persisted; importance -> 400; status -> 400
describe('memoryService.create', () => {
  it('should create and return a transformed memory', async () => {
    const createData = { title: 'New Memory', content: 'Content', tags: [] }
    mockApi.post.mockResolvedValueOnce(mockApiResponse({ ...rawMemory, id: 'mem-2' }))

    const result = await memoryService.create(createData)

    expect(mockApi.post).toHaveBeenCalledWith('/api/memories/save', createData)
    expect(result.id).toBe('mem-2')
  })

  it('posts only title, content and tags, never importance', async () => {
    mockApi.post.mockResolvedValueOnce(mockApiResponse({ ...rawMemory, id: 'mem-2' }))

    await memoryService.create({ title: 'T', content: 'C', tags: ['a'], importance: 'high' })

    const body = mockApi.post.mock.calls[0][1] as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['content', 'tags', 'title'])
  })

  it('includes sector only when set', async () => {
    mockApi.post.mockResolvedValue(mockApiResponse({ ...rawMemory, id: 'mem-2' }))

    await memoryService.create({ title: 'T', content: 'C', tags: [], sector: 'semantic' })

    const body = mockApi.post.mock.calls[0][1] as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['content', 'sector', 'tags', 'title'])
  })
})

// ---------------------------------------------------------------------------
// memoryService.update
// ---------------------------------------------------------------------------
describe('memoryService.update', () => {
  it('should update and return a transformed memory', async () => {
    const updateData = { title: 'Updated Title' }
    mockApi.patch.mockResolvedValueOnce(mockApiResponse({ ...rawMemory, title: 'Updated Title' }))

    const result = await memoryService.update('mem-1', updateData)

    expect(mockApi.patch).toHaveBeenCalledWith(
      '/api/memories/mem-1',
      updateData,
      { headers: {} },
    )
    expect(result.title).toBe('Updated Title')
  })

  it('should send If-Match header when ifMatch is provided', async () => {
    const updateData = { title: 'Updated Title' }
    mockApi.patch.mockResolvedValueOnce(mockApiResponse({ ...rawMemory, title: 'Updated Title' }))

    await memoryService.update('mem-1', updateData, '2025-01-02T00:00:00.000Z')

    expect(mockApi.patch).toHaveBeenCalledWith(
      '/api/memories/mem-1',
      updateData,
      { headers: { 'If-Match': '2025-01-02T00:00:00.000Z' } },
    )
  })

  const patchBody = () => mockApi.patch.mock.calls[0][1] as Record<string, unknown>

  it('never posts importance or status, and sends no priority_score without current', async () => {
    mockApi.patch.mockResolvedValueOnce(mockApiResponse(rawMemory))

    await memoryService.update('mem-1', { title: 'X', importance: 'high', status: 'archived' })

    expect(Object.keys(patchBody())).toEqual(['title'])
  })

  it('maps a changed importance to priority_score', async () => {
    const map = { critical: 0.9, high: 0.7, medium: 0.5, low: 0.3 } as const
    for (const [importance, score] of Object.entries(map)) {
      mockApi.patch.mockClear()
      mockApi.patch.mockResolvedValueOnce(mockApiResponse(rawMemory))
      const current = importance === 'low' ? 'critical' : 'low'
      await memoryService.update(
        'mem-1',
        { importance: importance as keyof typeof map },
        undefined,
        current,
      )
      expect(patchBody()).toEqual({ priority_score: score })
    }
  })

  it('sends no priority_score when importance equals current (stored 0.62 untouched)', async () => {
    mockApi.patch.mockResolvedValueOnce(mockApiResponse(rawMemory))

    await memoryService.update('mem-1', { title: 'X', importance: 'medium' }, undefined, 'medium')

    expect(patchBody()).toEqual({ title: 'X' })
  })

  it('sends content-only updates unchanged and sector only when given', async () => {
    mockApi.patch.mockResolvedValue(mockApiResponse(rawMemory))

    await memoryService.update('mem-1', { content: 'C' })
    expect(patchBody()).toEqual({ content: 'C' })

    mockApi.patch.mockClear()
    await memoryService.update('mem-1', { tags: ['a'], sector: 'episodic' })
    expect(patchBody()).toEqual({ tags: ['a'], sector: 'episodic' })
  })

  it('should throw ConflictError on 409 response', async () => {
    const updateData = { title: 'Updated Title' }
    mockApi.patch.mockRejectedValueOnce({
      response: {
        status: 409,
        data: { current_updated_at: '2025-01-03T00:00:00.000Z' },
      },
    })

    await expect(
      memoryService.update('mem-1', updateData, '2025-01-01T00:00:00.000Z'),
    ).rejects.toThrow('Conflict')
  })

  // ALY-135.3: the API's GlobalExceptionsFilter wraps the ConflictException body as `error.message`.
  describe('409 current_updated_at (ALY-135.3)', () => {
    const rejectWith = (data: unknown) =>
      mockApi.patch.mockRejectedValueOnce({ response: { status: 409, data } })
    const conflictOf = async () => {
      try {
        await memoryService.update('mem-1', { content: 'C' }, '2025-01-01T00:00:00.000Z')
      } catch (error) {
        return error as { name?: string; memoryId?: string; remoteUpdatedAt?: string }
      }
      throw new Error('update did not reject')
    }

    it('reads it from the API envelope (error.message.current_updated_at)', async () => {
      rejectWith({
        timestamp: '2025-01-03T00:00:01.000Z',
        path: '/api/memories/mem-1',
        error: {
          statusCode: 409,
          message: {
            error: 'Conflict',
            message: 'Remote memory is newer than If-Match value. Pull first.',
            current_updated_at: '2025-01-03T00:00:00.000Z',
          },
        },
      })
      expect(await conflictOf()).toMatchObject({
        name: 'ConflictError',
        memoryId: 'mem-1',
        remoteUpdatedAt: '2025-01-03T00:00:00.000Z',
      })
    })

    it('keeps reading the legacy shapes (error.current_updated_at, then the top level)', async () => {
      rejectWith({ error: { current_updated_at: '2025-01-04T00:00:00.000Z' } })
      expect((await conflictOf()).remoteUpdatedAt).toBe('2025-01-04T00:00:00.000Z')
      rejectWith({ current_updated_at: '2025-01-05T00:00:00.000Z' })
      expect((await conflictOf()).remoteUpdatedAt).toBe('2025-01-05T00:00:00.000Z')
    })

    it('leaves it undefined when the 409 carries none (a plain message)', async () => {
      rejectWith({ error: { statusCode: 409, message: 'Conflict' } })
      expect(await conflictOf()).toMatchObject({ name: 'ConflictError', remoteUpdatedAt: undefined })
    })
  })
})

// ---------------------------------------------------------------------------
// memoryService.delete
// ---------------------------------------------------------------------------
describe('memoryService.delete', () => {
  it('should delete a memory', async () => {
    mockApi.delete.mockResolvedValueOnce({})

    await memoryService.delete('mem-1')

    expect(mockApi.delete).toHaveBeenCalledWith('/api/memories/mem-1')
  })
})

// ---------------------------------------------------------------------------
// memoryService.getTags
// ---------------------------------------------------------------------------
describe('memoryService.getTags', () => {
  it('should return tags array', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(['arch', 'design', 'frontend']))

    const result = await memoryService.getTags()

    expect(mockApi.get).toHaveBeenCalledWith('/api/memories/tags')
    expect(result).toEqual(['arch', 'design', 'frontend'])
  })

  it('should rethrow the original error on failure (no [] and no logging of the error)', async () => {
    const error = mockApiError(500)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    mockApi.get.mockRejectedValueOnce(error)

    await expect(memoryService.getTags()).rejects.toBe(error)
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('should return [] on a successful empty response', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await expect(memoryService.getTags()).resolves.toEqual([])
  })
})

// ---------------------------------------------------------------------------
// memoryService.listPage + reader fields (ALY-127.1)
// ---------------------------------------------------------------------------
describe('memoryService.listPage', () => {
  it('requests the reader contract and reads X-Total-Count', async () => {
    mockApi.get.mockResolvedValueOnce({ ...mockApiResponse([rawMemory]), headers: { 'x-total-count': '123' } })

    const page = await memoryService.listPage({
      sort: 'updatedAt', order: 'desc', limit: 50, offset: 100, query: 'a b',
      sectors: ['semantic', 'episodic'], tags: ['x', 'y'], importance: 'high', scope: 'team',
    })

    const url = new URL(mockApi.get.mock.calls[0][0] as string, 'http://x')
    expect(url.pathname).toBe('/api/memories')
    expect(url.searchParams.get('include_team')).toBe('true')
    expect(url.searchParams.get('sort')).toBe('updatedAt')
    expect(url.searchParams.get('order')).toBe('desc')
    expect(url.searchParams.get('limit')).toBe('50')
    expect(url.searchParams.get('offset')).toBe('100')
    expect(url.searchParams.get('query')).toBe('a b')
    expect(url.searchParams.get('sectors')).toBe('semantic,episodic')
    expect(url.searchParams.getAll('tags')).toEqual(['x', 'y'])
    expect(url.searchParams.get('importance')).toBe('high')
    expect(url.searchParams.get('scope')).toBe('team')
    expect(page.total).toBe(123)
    expect(page.rows[0].id).toBe('mem-1')
  })

  it('leaves total undefined when the header is absent', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([rawMemory]))
    expect((await memoryService.listPage()).total).toBeUndefined()
  })

  it('reads the total through an AxiosHeaders-like getter', async () => {
    mockApi.get.mockResolvedValueOnce({
      ...mockApiResponse([]),
      headers: { get: (n: string) => (n === 'x-total-count' ? '7' : undefined) },
    })
    expect((await memoryService.listPage()).total).toBe(7)
  })

  it('maps reader fields on list and detail, and omits them when absent', async () => {
    const raw = { ...rawMemory, sector: 'semantic', scope: 'team', pinned: true, priority_score: 0.7, owned: false, team_id: 't1' }
    mockApi.get.mockResolvedValueOnce(mockApiResponse([raw]))
    const [row] = (await memoryService.listPage()).rows
    expect(row).toMatchObject({ sector: 'semantic', scope: 'team', pinned: true, priorityScore: 0.7, owned: false, teamId: 't1' })

    mockApi.get.mockResolvedValueOnce(mockApiResponse({ ...raw, priorityScore: 0.9, teamId: 't2' }))
    expect(await memoryService.getById('mem-1')).toMatchObject({ owned: false, priorityScore: 0.9, teamId: 't2' })

    mockApi.get.mockResolvedValueOnce(mockApiResponse([rawMemory]))
    const [plain] = (await memoryService.listPage()).rows
    expect('owned' in plain).toBe(false)
  })
})
