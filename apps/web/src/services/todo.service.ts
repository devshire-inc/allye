/**
 * Todo Service - Todo Items API Integration
 * Allye Architecture: Service for communication with backend
 */

import api from './api'

export interface TodoItem {
  id: string
  user_id: string
  title: string
  content: string
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  priority: 'low' | 'medium' | 'high' | 'urgent'
  category?: string
  tags: string[]
  due_date?: string
  completed_at?: string
  created_at: string
  updated_at: string
  /** Todos v2 fields (optional: absent on responses of older API builds). */
  scheduled_for?: string | null
  closed_at?: string | null
  position?: number | null
  checklist_total?: number
  checklist_done?: number
  spec?: TodoSpecLink | null
  /** Only on GET /todo-items/:id. */
  checklist?: TodoChecklistItem[]
}

export type TodoSpecLink =
  | { state: 'ok'; id: string; key: string; title: string; status: string; project_key: string }
  | { state: 'unavailable' }

export interface TodoChecklistItem {
  id: string
  text: string
  done: boolean
  done_at: string | null
  position: number
}

export type TodoBucket = 'today' | 'upcoming' | 'someday' | 'logbook'

export interface TodoViewCounts {
  today: { total: number; overdue: number; now: number; later: number; closed_today: number | null }
  upcoming: number
  someday: number
  logbook: number
  version: string
}

export interface TodoViewPage {
  items: TodoItem[]
  next_cursor: string | null
}

export interface TodoViewParams {
  today: string
  limit?: number
  cursor?: string
  sort?: 'manual' | 'date' | 'priority' | 'created' | 'title' | 'closed_at'
  q?: string
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  tag?: string
  category?: string
  spec?: string
}

export interface TodoMoveDto {
  beforeId?: string
  afterId?: string
}

export interface TodoMoveResult {
  todo: TodoItem
  renumbered: boolean
}

export interface ChecklistMoveResult {
  item: TodoChecklistItem
  order: string[]
  renumbered: boolean
}

/** A rejected request; `retryAfter` (seconds) is set on a 429 with a numeric Retry-After header. */
export interface TodoRequestError {
  retryAfter?: number
}

async function guarded<T>(request: Promise<T>): Promise<T> {
  try {
    return await request
  } catch (error) {
    const res = (error as { response?: { status?: number; headers?: Record<string, unknown> } } | null)?.response
    const seconds = Number(res?.headers?.['retry-after'])
    if (res?.status === 429 && Number.isFinite(seconds) && seconds > 0 && typeof error === 'object') {
      ;(error as TodoRequestError).retryAfter = seconds
    }
    throw error
  }
}

function query(params: object): string {
  const q = new URLSearchParams()
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') q.append(k, String(v))
  })
  return q.toString()
}

export interface CreateTodoItemDto {
  title: string
  content: string
  status?: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  category?: string
  tags?: string[]
  dueDate?: string
  /** YYYY-MM-DD; null clears (update only). */
  scheduledFor?: string | null
  /** Spec key such as ALY-57; null unlinks (update only). */
  specKey?: string | null
}

export interface UpdateTodoItemDto {
  title?: string
  content?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'cancelled'
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  category?: string
  tags?: string[]
  dueDate?: string
  /** YYYY-MM-DD; null clears (update only). */
  scheduledFor?: string | null
  /** Spec key such as ALY-57; null unlinks (update only). */
  specKey?: string | null
}

export interface TodoFilterDto {
  status?: 'pending' | 'in_progress' | 'completed' | 'cancelled' | string[]
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  category?: string
  tags?: string[]
  dueDateFrom?: string
  dueDateTo?: string
  search?: string
  completed?: 'true' | 'false'
  overdue?: 'true' | 'false'
  limit?: number
  offset?: number
  order?: 'position'
  spec?: string
}

/** Shape returned by GET /api/todo-items/stats (allye-api TodoItemsRepository.getStats). */
export interface TodoStats {
  total: number
  pending: number
  inProgress: number
  completed: number
  cancelled: number
  overdue: number
  completionRate: number
}

export const todoService = {
  /**
   * Get all todo items with filters
   */
  async getTodos(filters: TodoFilterDto = {}): Promise<TodoItem[]> {
    const queryParams = new URLSearchParams()

    Object.entries(filters).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        if (Array.isArray(value)) {
          value.forEach(v => queryParams.append(key, v))
        } else {
          queryParams.append(key, value.toString())
        }
      }
    })

    const url = `/api/todo-items?${queryParams.toString()}`

    // Request failures propagate unchanged so callers (TanStack Query) see the error.
    const response = await api.get<{ data: TodoItem[] }>(url)
    const todosData = response.data.data ?? response.data
    return Array.isArray(todosData) ? todosData : []
  },

  /**
   * Get a single todo item by ID
   */
  async getTodo(id: string): Promise<TodoItem> {
    const response = await api.get<{ data: TodoItem }>(`/api/todo-items/${id}`)
    return response.data.data ?? response.data as unknown as TodoItem
  },

  /**
   * Create a new todo item
   */
  async createTodo(todoData: CreateTodoItemDto): Promise<TodoItem> {
    const response = await api.post<{ data: TodoItem }>('/api/todo-items', todoData)
    return response.data.data ?? response.data as unknown as TodoItem
  },

  /**
   * Update a todo item
   */
  async updateTodo(id: string, todoData: UpdateTodoItemDto): Promise<TodoItem> {
    const response = await api.patch<{ data: TodoItem }>(`/api/todo-items/${id}`, todoData)
    return response.data.data ?? response.data as unknown as TodoItem
  },

  /**
   * Update todo item status
   */
  async updateTodoStatus(id: string, status: 'pending' | 'in_progress' | 'completed' | 'cancelled'): Promise<TodoItem> {
    const response = await api.patch<{ data: TodoItem }>(`/api/todo-items/${id}`, { status })
    return response.data.data ?? response.data as unknown as TodoItem
  },

  /**
   * Update todo item priority
   */
  async updateTodoPriority(id: string, priority: 'low' | 'medium' | 'high' | 'urgent'): Promise<TodoItem> {
    const response = await api.patch<{ data: TodoItem }>(`/api/todo-items/${id}`, { priority })
    return response.data.data ?? response.data as unknown as TodoItem
  },

  /**
   * Delete a todo item
   */
  async deleteTodo(id: string): Promise<void> {
    await api.delete(`/api/todo-items/${id}`)
  },

  /**
   * Get todo statistics
   */
  async getStats(): Promise<TodoStats> {
    try {
      const response = await api.get<{ data: TodoStats }>('/api/todo-items/stats')
      return response.data.data ?? response.data as unknown as TodoStats
    } catch {
      return {
        total: 0,
        pending: 0,
        inProgress: 0,
        completed: 0,
        cancelled: 0,
        overdue: 0,
        completionRate: 0,
      }
    }
  },

  /**
   * Get available categories
   */
  async getCategories(): Promise<string[]> {
    const response = await api.get<{ data: string[] }>('/api/todo-items/categories')
    return response.data.data ?? response.data as unknown as string[]
  },

  /**
   * Get available tags
   */
  async getTags(): Promise<string[]> {
    const response = await api.get<{ data: string[] }>('/api/todo-items/tags')
    return response.data.data ?? response.data as unknown as string[]
  },

  /**
   * Get overdue todo items
   */
  async getOverdueTodos(): Promise<TodoItem[]> {
    const response = await api.get<{ data: TodoItem[] }>('/api/todo-items/overdue')
    return response.data.data ?? (response.data as unknown as TodoItem[]) ?? []
  },

  /**
   * Get upcoming todo items
   */
  async getUpcomingTodos(days: number = 7): Promise<TodoItem[]> {
    const response = await api.get<{ data: TodoItem[] }>(`/api/todo-items/upcoming?days=${days}`)
    return response.data.data ?? (response.data as unknown as TodoItem[]) ?? []
  },

  /**
   * Search todo items
   */
  async searchTodos(query: string): Promise<TodoItem[]> {
    const response = await api.get<{ data: TodoItem[] }>(`/api/todo-items/search?q=${encodeURIComponent(query)}`)
    return response.data.data ?? (response.data as unknown as TodoItem[]) ?? []
  },
  /** Todos v2: counts of the four views (utcOffset = minutes EAST of UTC). */
  async getCounts(today: string, utcOffset?: number): Promise<TodoViewCounts> {
    const response = await guarded(api.get<{ data: TodoViewCounts }>(`/api/todo-items/views?${query({ today, utc_offset: utcOffset })}`))
    return response.data.data ?? (response.data as unknown as TodoViewCounts)
  },

  /** Todos v2: one keyset page of a view. */
  async getView(bucket: TodoBucket, params: TodoViewParams): Promise<TodoViewPage> {
    const response = await guarded(api.get<{ data: TodoViewPage }>(`/api/todo-items/views/${bucket}?${query(params)}`))
    return response.data.data ?? (response.data as unknown as TodoViewPage)
  },

  async moveTodo(id: string, dto: TodoMoveDto): Promise<TodoMoveResult> {
    const response = await guarded(api.post<{ data: TodoMoveResult }>(`/api/todo-items/${id}/move`, dto))
    return response.data.data ?? (response.data as unknown as TodoMoveResult)
  },

  async addChecklistItem(todoId: string, text: string): Promise<TodoChecklistItem> {
    const response = await guarded(api.post<{ data: TodoChecklistItem }>(`/api/todo-items/${todoId}/checklist`, { text }))
    return response.data.data ?? (response.data as unknown as TodoChecklistItem)
  },

  async updateChecklistItem(todoId: string, itemId: string, dto: { text?: string; done?: boolean }): Promise<TodoChecklistItem> {
    const response = await guarded(api.patch<{ data: TodoChecklistItem }>(`/api/todo-items/${todoId}/checklist/${itemId}`, dto))
    return response.data.data ?? (response.data as unknown as TodoChecklistItem)
  },

  async deleteChecklistItem(todoId: string, itemId: string): Promise<void> {
    await guarded(api.delete(`/api/todo-items/${todoId}/checklist/${itemId}`))
  },

  async moveChecklistItem(todoId: string, itemId: string, dto: TodoMoveDto): Promise<ChecklistMoveResult> {
    const response = await guarded(api.post<{ data: ChecklistMoveResult }>(`/api/todo-items/${todoId}/checklist/${itemId}/move`, dto))
    return response.data.data ?? (response.data as unknown as ChecklistMoveResult)
  },
}
