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

const { todoService } = await import('@/services/todo.service')

beforeEach(() => {
  vi.clearAllMocks()
})

const mockTodo = {
  id: 'todo-1',
  user_id: 'u-1',
  title: 'Write tests',
  content: 'Unit tests for services',
  status: 'pending',
  priority: 'high',
  tags: ['dev'],
  created_at: '2025-01-01',
  updated_at: '2025-01-02',
}

// ---------------------------------------------------------------------------
// todoService.getTodos
// ---------------------------------------------------------------------------
describe('todoService.getTodos', () => {
  it('should return todos from API response', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([mockTodo]))

    const result = await todoService.getTodos()

    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items?')
    expect(result).toEqual([mockTodo])
  })

  it('should build query params from filters', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await todoService.getTodos({ status: 'pending', priority: 'high', limit: 10 })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('status=pending')
    expect(url).toContain('priority=high')
    expect(url).toContain('limit=10')
  })

  it('should handle array filter values', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await todoService.getTodos({ status: ['pending', 'in_progress'] })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('status=pending')
    expect(url).toContain('status=in_progress')
  })

  it('should rethrow the original error on failure (no [] fallback, no error logging)', async () => {
    const error = mockApiError(500)
    mockApi.get.mockRejectedValueOnce(error)
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(todoService.getTodos()).rejects.toBe(error)

    // The error object carries request headers (Authorization); it must never be logged.
    expect(consoleSpy).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })

  it('should return [] when the request succeeds with no items', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await expect(todoService.getTodos()).resolves.toEqual([])
  })
})

// ---------------------------------------------------------------------------
// todoService.getTodo
// ---------------------------------------------------------------------------
describe('todoService.getTodo', () => {
  it('should return a single todo', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(mockTodo))

    const result = await todoService.getTodo('todo-1')

    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items/todo-1')
    expect(result).toEqual(mockTodo)
  })
})

// ---------------------------------------------------------------------------
// todoService.createTodo
// ---------------------------------------------------------------------------
describe('todoService.createTodo', () => {
  it('should create a todo', async () => {
    const createData = { title: 'New Todo', content: 'Do stuff' }
    mockApi.post.mockResolvedValueOnce(mockApiResponse({ ...mockTodo, ...createData }))

    const result = await todoService.createTodo(createData)

    expect(mockApi.post).toHaveBeenCalledWith('/api/todo-items', createData)
    expect(result.title).toBe('New Todo')
  })
})

// ---------------------------------------------------------------------------
// todoService.updateTodo
// ---------------------------------------------------------------------------
describe('todoService.updateTodo', () => {
  it('should update a todo', async () => {
    mockApi.patch.mockResolvedValueOnce(mockApiResponse({ ...mockTodo, title: 'Updated' }))

    const result = await todoService.updateTodo('todo-1', { title: 'Updated' })

    expect(mockApi.patch).toHaveBeenCalledWith('/api/todo-items/todo-1', { title: 'Updated' })
    expect(result.title).toBe('Updated')
  })
})

// ---------------------------------------------------------------------------
// todoService.updateTodoStatus
// ---------------------------------------------------------------------------
describe('todoService.updateTodoStatus', () => {
  it('should update todo status', async () => {
    mockApi.patch.mockResolvedValueOnce(mockApiResponse({ ...mockTodo, status: 'completed' }))

    const result = await todoService.updateTodoStatus('todo-1', 'completed')

    expect(mockApi.patch).toHaveBeenCalledWith('/api/todo-items/todo-1', { status: 'completed' })
    expect(result.status).toBe('completed')
  })
})

// ---------------------------------------------------------------------------
// todoService.updateTodoPriority
// ---------------------------------------------------------------------------
describe('todoService.updateTodoPriority', () => {
  it('should update todo priority', async () => {
    mockApi.patch.mockResolvedValueOnce(mockApiResponse({ ...mockTodo, priority: 'low' }))

    const result = await todoService.updateTodoPriority('todo-1', 'low')

    expect(mockApi.patch).toHaveBeenCalledWith('/api/todo-items/todo-1', { priority: 'low' })
    expect(result.priority).toBe('low')
  })
})

// ---------------------------------------------------------------------------
// todoService.deleteTodo
// ---------------------------------------------------------------------------
describe('todoService.deleteTodo', () => {
  it('should delete a todo', async () => {
    mockApi.delete.mockResolvedValueOnce({})

    await todoService.deleteTodo('todo-1')

    expect(mockApi.delete).toHaveBeenCalledWith('/api/todo-items/todo-1')
  })
})

// ---------------------------------------------------------------------------
// todoService.getStats
// ---------------------------------------------------------------------------
describe('todoService.getStats', () => {
  it('should return todo stats', async () => {
    const stats = { total: 10, pending: 5, inProgress: 2, completed: 3, cancelled: 0, overdue: 1, completionRate: 30 }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(stats))

    const result = await todoService.getStats()

    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items/stats')
    expect(result).toEqual(stats)
  })

  it('should return default stats on error', async () => {
    mockApi.get.mockRejectedValueOnce(mockApiError(500))

    const result = await todoService.getStats()

    expect(result.total).toBe(0)
    expect(result.pending).toBe(0)
    expect(result.completionRate).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// todoService.getCategories / getTags
// ---------------------------------------------------------------------------
describe('todoService.getCategories', () => {
  it('should return categories', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(['work', 'personal']))

    const result = await todoService.getCategories()

    expect(result).toEqual(['work', 'personal'])
  })
})

describe('todoService.getTags', () => {
  it('should return tags', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse(['urgent', 'dev']))

    const result = await todoService.getTags()

    expect(result).toEqual(['urgent', 'dev'])
  })
})

// ---------------------------------------------------------------------------
// todoService.getOverdueTodos / getUpcomingTodos / searchTodos
// ---------------------------------------------------------------------------
describe('todoService.getOverdueTodos', () => {
  it('should return overdue todos', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([mockTodo]))

    const result = await todoService.getOverdueTodos()

    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items/overdue')
    expect(result).toEqual([mockTodo])
  })
})

describe('todoService.getUpcomingTodos', () => {
  it('should pass days param', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await todoService.getUpcomingTodos(14)

    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items/upcoming?days=14')
  })
})

describe('todoService.searchTodos', () => {
  it('should encode search query', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))

    await todoService.searchTodos('hello world')

    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items/search?q=hello%20world')
  })
})

// ---------------------------------------------------------------------------
// Todos v2 (ALY-148.1): additive methods
// ---------------------------------------------------------------------------
const TODAY = '2026-10-18'

describe('todoService v2 views', () => {
  it('getCounts sends today and utc_offset (minutes east) and returns the counts', async () => {
    const counts = { today: { total: 7, overdue: 2, now: 1, later: 4, closed_today: 3 }, upcoming: 12, someday: 5, logbook: 240, version: '264:x' }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(counts))

    const result = await todoService.getCounts(TODAY, -180)

    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items/views?today=2026-10-18&utc_offset=-180')
    expect(result).toEqual(counts)
  })

  it('getCounts omits utc_offset when not given', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse({}))
    await todoService.getCounts(TODAY)
    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items/views?today=2026-10-18')
  })

  it('getView builds the query from the filters and skips empty values', async () => {
    const page = { items: [mockTodo], next_cursor: 'abc' }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(page))

    const result = await todoService.getView('today', {
      today: TODAY, limit: 200, cursor: 'c', sort: 'priority', q: 'hi there', priority: 'high', tag: 'work', category: 'docs', spec: 'ALY-145',
    })

    const url = mockApi.get.mock.calls[0][0] as string
    expect(url.startsWith('/api/todo-items/views/today?')).toBe(true)
    const params = new URLSearchParams(url.split('?')[1])
    expect(Object.fromEntries(params)).toEqual({
      today: TODAY, limit: '200', cursor: 'c', sort: 'priority', q: 'hi there', priority: 'high', tag: 'work', category: 'docs', spec: 'ALY-145',
    })
    expect(result).toEqual(page)
  })

  it('getView sends only today when no other filter is set', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse({ items: [], next_cursor: null }))
    await todoService.getView('logbook', { today: TODAY, q: '' })
    expect(mockApi.get).toHaveBeenCalledWith('/api/todo-items/views/logbook?today=2026-10-18')
  })
})

describe('todoService v2 writes', () => {
  it('createTodo and updateTodo forward scheduledFor and specKey', async () => {
    mockApi.post.mockResolvedValueOnce(mockApiResponse(mockTodo))
    mockApi.patch.mockResolvedValueOnce(mockApiResponse(mockTodo))

    await todoService.createTodo({ title: 'a', content: '', scheduledFor: '2026-10-19', specKey: 'ALY-57' })
    await todoService.updateTodo('todo-1', { scheduledFor: null, specKey: null })

    expect(mockApi.post).toHaveBeenCalledWith('/api/todo-items', { title: 'a', content: '', scheduledFor: '2026-10-19', specKey: 'ALY-57' })
    expect(mockApi.patch).toHaveBeenCalledWith('/api/todo-items/todo-1', { scheduledFor: null, specKey: null })
  })

  it('getTodos forwards order=position and spec', async () => {
    mockApi.get.mockResolvedValueOnce(mockApiResponse([]))
    await todoService.getTodos({ status: 'pending', order: 'position', spec: 'ALY-1' })
    const url = mockApi.get.mock.calls[0][0] as string
    expect(url).toContain('order=position')
    expect(url).toContain('spec=ALY-1')
  })

  it('getTodo returns the checklist', async () => {
    const todo = { ...mockTodo, checklist: [{ id: 'i1', text: 't', done: false, done_at: null, position: 65536 }] }
    mockApi.get.mockResolvedValueOnce(mockApiResponse(todo))
    const result = await todoService.getTodo('todo-1')
    expect(result.checklist?.[0].text).toBe('t')
  })

  it('moveTodo posts the neighbours and returns { todo, renumbered }', async () => {
    const body = { todo: { ...mockTodo, position: 131072 }, renumbered: true }
    mockApi.post.mockResolvedValueOnce(mockApiResponse(body))

    const result = await todoService.moveTodo('todo-1', { afterId: 'b' })

    expect(mockApi.post).toHaveBeenCalledWith('/api/todo-items/todo-1/move', { afterId: 'b' })
    expect(result).toEqual(body)
  })

  it('checklist add / update / delete / move hit the contract paths', async () => {
    const item = { id: 'i1', text: 'x', done: false, done_at: null, position: 65536 }
    mockApi.post.mockResolvedValueOnce(mockApiResponse(item))
    mockApi.patch.mockResolvedValueOnce(mockApiResponse({ ...item, done: true }))
    mockApi.delete.mockResolvedValueOnce({ status: 204, data: '' })
    mockApi.post.mockResolvedValueOnce(mockApiResponse({ item, order: ['i1'], renumbered: false }))

    expect(await todoService.addChecklistItem('t1', 'x')).toEqual(item)
    expect((await todoService.updateChecklistItem('t1', 'i1', { done: true })).done).toBe(true)
    await todoService.deleteChecklistItem('t1', 'i1')
    const moved = await todoService.moveChecklistItem('t1', 'i1', { beforeId: 'i0' })

    expect(mockApi.post).toHaveBeenNthCalledWith(1, '/api/todo-items/t1/checklist', { text: 'x' })
    expect(mockApi.patch).toHaveBeenCalledWith('/api/todo-items/t1/checklist/i1', { done: true })
    expect(mockApi.delete).toHaveBeenCalledWith('/api/todo-items/t1/checklist/i1')
    expect(mockApi.post).toHaveBeenNthCalledWith(2, '/api/todo-items/t1/checklist/i1/move', { beforeId: 'i0' })
    expect(moved.order).toEqual(['i1'])
  })
})

describe('todoService v2 errors (AC-13)', () => {
  function codedError(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    const error = mockApiError(status)
    error.response!.data = { error: { message: { code, message } } }
    error.response!.headers = headers as never
    return error
  }

  it('rejects with the original error so the coded server message survives for toUserError', async () => {
    const error = codedError(409, 'TODO_CLOSED', 'Reopen the todo before moving it.')
    mockApi.post.mockRejectedValueOnce(error)

    const caught = await todoService.moveTodo('todo-1', { afterId: 'b' }).catch(e => e)

    expect(caught).toBe(error)
    // toUserError reads the code and message from error.response.data.error.message (D-13): they must be intact.
    const body = (caught as { response: { status: number; data: { error: { message: { code: string; message: string } } } } }).response
    expect(body.status).toBe(409)
    expect(body.data.error.message).toEqual({ code: 'TODO_CLOSED', message: 'Reopen the todo before moving it.' })
  })

  it('surfaces Retry-After seconds of a 429 as retryAfter on the rejected error', async () => {
    const error = codedError(429, 'THROTTLED', 'Too many requests', { 'retry-after': '17' })
    mockApi.post.mockRejectedValueOnce(error)

    const caught = await todoService.moveTodo('todo-1', { afterId: 'b' }).catch(e => e)

    expect(caught).toBe(error)
    expect((caught as { retryAfter?: number }).retryAfter).toBe(17)
  })

  it('does not set retryAfter without a numeric header or on other statuses', async () => {
    const e1 = codedError(429, 'X', 'm', { 'retry-after': 'soon' })
    const e2 = codedError(400, 'X', 'm', { 'retry-after': '5' })
    mockApi.get.mockRejectedValueOnce(e1).mockRejectedValueOnce(e2)

    await todoService.getCounts(TODAY).catch(() => {})
    await todoService.getCounts(TODAY).catch(() => {})

    expect((e1 as { retryAfter?: number }).retryAfter).toBeUndefined()
    expect((e2 as { retryAfter?: number }).retryAfter).toBeUndefined()
  })
})
