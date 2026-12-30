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

const { commentService } = await import('@/services/comment.service')

beforeEach(() => {
  vi.clearAllMocks()
})

// Helper: comment.service uses extractData which peels triple-nested
// { data: { data: { data: T } } }
function tripleWrap<T>(data: T) {
  return { data: { data: { data } } }
}

function tripleWrapArray<T>(data: T[]) {
  return tripleWrap(data)
}

// ---------------------------------------------------------------------------
// commentService.getComments
// ---------------------------------------------------------------------------
describe('commentService.getComments', () => {
  const mockComments = [
    { id: 'c1', content: 'First comment', entity_type: 'task', entity_id: 'wi-1' },
    { id: 'c2', content: 'Second comment', entity_type: 'task', entity_id: 'wi-1' },
  ]

  it('should return comments for an entity', async () => {
    mockApi.get.mockResolvedValueOnce(tripleWrapArray(mockComments))

    const result = await commentService.getComments({
      entity_type: 'task',
      entity_id: 'wi-1',
    })

    expect(mockApi.get).toHaveBeenCalledWith(
      '/api/comments?entity_type=task&entity_id=wi-1',
    )
    expect(result).toEqual(mockComments)
  })

  it('should pass limit and offset params', async () => {
    mockApi.get.mockResolvedValueOnce(tripleWrapArray([]))

    await commentService.getComments({
      entity_type: 'task',
      entity_id: 'wi-1',
      limit: 10,
      offset: 5,
    })

    expect(mockApi.get).toHaveBeenCalledWith(
      '/api/comments?entity_type=task&entity_id=wi-1&limit=10&offset=5',
    )
  })

  it('should return empty array when the response has no items', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    const result = await commentService.getComments({
      entity_type: 'task',
      entity_id: 'wi-1',
    })

    expect(result).toEqual([])
  })

  it('should rethrow the original error on failure', async () => {
    const error = mockApiError(500)
    mockApi.get.mockRejectedValueOnce(error)

    await expect(
      commentService.getComments({ entity_type: 'task', entity_id: 'wi-1' }),
    ).rejects.toBe(error)
  })
})

// ---------------------------------------------------------------------------
// commentService.createComment
// ---------------------------------------------------------------------------
describe('commentService.createComment', () => {
  it('should create a comment and return extracted data', async () => {
    const newComment = { id: 'c3', content: 'New comment' }
    mockApi.post.mockResolvedValueOnce(tripleWrap(newComment))

    const result = await commentService.createComment({
      entity_type: 'task',
      entity_id: 'wi-1',
      content: 'New comment',
    })

    expect(mockApi.post).toHaveBeenCalledWith('/api/comments', {
      entity_type: 'task',
      entity_id: 'wi-1',
      content: 'New comment',
    })
    expect(result).toEqual(newComment)
  })
})

// ---------------------------------------------------------------------------
// commentService.updateComment
// ---------------------------------------------------------------------------
describe('commentService.updateComment', () => {
  it('should update a comment', async () => {
    const updated = { id: 'c1', content: 'Updated content' }
    mockApi.patch.mockResolvedValueOnce(tripleWrap(updated))

    const result = await commentService.updateComment('c1', { content: 'Updated content' })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/comments/c1', { content: 'Updated content' })
    expect(result).toEqual(updated)
  })
})

// ---------------------------------------------------------------------------
// commentService.deleteComment
// ---------------------------------------------------------------------------
describe('commentService.deleteComment', () => {
  it('should delete a comment', async () => {
    mockApi.delete.mockResolvedValueOnce({})

    await commentService.deleteComment('c1')

    expect(mockApi.delete).toHaveBeenCalledWith('/api/comments/c1')
  })
})

// ---------------------------------------------------------------------------
// commentService.toggleReaction
// ---------------------------------------------------------------------------
describe('commentService.toggleReaction', () => {
  it('should toggle a reaction on a comment', async () => {
    const reacted = { id: 'c1', content: 'Hello', reactions: [{ emoji: '👍' }] }
    mockApi.post.mockResolvedValueOnce(tripleWrap(reacted))

    const result = await commentService.toggleReaction('c1', '👍')

    expect(mockApi.post).toHaveBeenCalledWith('/api/comments/c1/reactions', { emoji: '👍' })
    expect(result).toEqual(reacted)
  })
})

// ---------------------------------------------------------------------------
// Resolution (D-16)
// ---------------------------------------------------------------------------
describe('commentService resolution', () => {
  it('resolves and unresolves a comment', async () => {
    mockApi.post.mockResolvedValueOnce(tripleWrap({ id: 'c1', resolved_at: '2026-10-01T00:00:00Z' }))
    const resolved = await commentService.resolveComment('c1')
    expect(mockApi.post).toHaveBeenCalledWith('/api/comments/c1/resolve', {})
    expect(resolved.resolved_at).toBe('2026-10-01T00:00:00Z')

    mockApi.post.mockResolvedValueOnce(tripleWrap({ id: 'c1', resolved_at: null }))
    await commentService.unresolveComment('c1')
    expect(mockApi.post).toHaveBeenLastCalledWith('/api/comments/c1/unresolve', {})
  })

  it('passes the status filter', async () => {
    mockApi.get.mockResolvedValueOnce(tripleWrap([]))
    await commentService.getComments({ entity_type: 'spec', entity_id: 's1', status: 'open' })
    expect(mockApi.get).toHaveBeenCalledWith('/api/comments?entity_type=spec&entity_id=s1&status=open')
  })
})
