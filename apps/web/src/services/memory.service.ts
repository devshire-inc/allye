/**
 * Memory Service - Memories API Integration
 * Allye Architecture: Service for communication with backend
 */

import api from './api'
import type {
  TMemory,
  TMemoryImportance,
  TMemoryFilter,
  TCreateMemoryDto,
  TUpdateMemoryDto,
  TMemoryAggregateStats,
  TMemoryPage,
  TMemoryPageParams,
  TMemoryScope,
} from '@/types/memory.types'

export class ConflictError extends Error {
  constructor(
    public readonly memoryId: string,
    public readonly remoteUpdatedAt?: string,
  ) {
    super(
      `Conflict: memory ${memoryId} was modified remotely. Pull the latest version before saving.`,
    )
    this.name = 'ConflictError'
  }
}

// --- API → Frontend transformation ---

// Inverse of scoreToImportance: the canonical score sent when importance changes.
const IMPORTANCE_TO_SCORE: Record<TMemoryImportance, number> = {
  critical: 0.9,
  high: 0.7,
  medium: 0.5,
  low: 0.3,
}

function scoreToImportance(score: number | null | undefined): TMemoryImportance {
  if (score == null) return 'medium'
  if (score >= 0.9) return 'critical'
  if (score >= 0.7) return 'high'
  if (score >= 0.5) return 'medium'
  return 'low'
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function transformMemory(raw: any): TMemory {
  return {
    id: raw.id,
    title: raw.title || '',
    content: raw.content || '',
    tags: raw.tags || [],
    importance: raw.importance || scoreToImportance(raw.priority_score),
    status: raw.status || 'active',
    accessCount: raw.accessCount ?? raw.access_count ?? 0,
    lastAccessed: raw.lastAccessed || raw.last_accessed || undefined,
    createdAt: raw.createdAt || raw.created_at,
    updatedAt: raw.updatedAt || raw.updated_at,
    ...readerFields(raw),
  }
}

function readerFields(raw: any): Partial<TMemory> {
  const out: Partial<TMemory> = {}
  if (typeof raw.sector === 'string') out.sector = raw.sector
  if (raw.scope === 'personal' || raw.scope === 'team') out.scope = raw.scope as TMemoryScope
  if (typeof raw.pinned === 'boolean') out.pinned = raw.pinned
  const score = raw.priorityScore ?? raw.priority_score
  if (typeof score === 'number') out.priorityScore = score
  if (typeof raw.owned === 'boolean') out.owned = raw.owned
  const teamId = raw.teamId ?? raw.team_id
  if (typeof teamId === 'string') out.teamId = teamId
  return out
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// Raw memory payload as returned by the API (snake_case or camelCase, plus save metadata)
type RawMemoryResponse = {
  id?: string
  memoryId?: string
  action?: string
  existingTitle?: string
  similarity?: number | string | null
  createdAt?: string
  created_at?: string
  updatedAt?: string
  updated_at?: string
  [key: string]: unknown
}

type ConflictErrorShape = {
  response?: {
    status?: number
    data?: {
      error?: { current_updated_at?: string; message?: unknown }
      current_updated_at?: string
    }
  }
}

/**
 * The `current_updated_at` of a 409. The API's exception filter wraps the ConflictException body as
 * `error.message` ({ error: { statusCode, message: { error, message, current_updated_at } } }); the older
 * `error.current_updated_at` and top-level locations are still read after it (ALY-135.3).
 */
function conflictUpdatedAt(data: NonNullable<ConflictErrorShape['response']>['data']): string | undefined {
  const message = data?.error?.message
  const wrapped =
    typeof message === 'object' && message !== null
      ? (message as { current_updated_at?: unknown }).current_updated_at
      : undefined
  if (typeof wrapped === 'string' && wrapped) return wrapped
  // Unchanged legacy lookup: `error` when present, else the top level.
  const legacy = data?.error ?? data
  return legacy?.current_updated_at
}

// --- Query string builder ---

function buildQueryString(filters: TMemoryFilter): string {
  const params = new URLSearchParams()
  if (filters.search) params.append('search', filters.search)
  if (filters.importance?.length) {
    filters.importance.forEach((v) => params.append('importance', v))
  }
  if (filters.status?.length) {
    filters.status.forEach((v) => params.append('status', v))
  }
  if (filters.tags?.length) {
    filters.tags.forEach((v) => params.append('tags', v))
  }
  if (filters.content) params.append('content', filters.content)
  if (filters.sort) params.append('sort', filters.sort)
  if (filters.orphans) params.append('orphans', 'true')
  if (typeof filters.limit === 'number') {
    params.append('limit', String(filters.limit))
  }
  if (filters.includeRelations) params.append('include_relations', 'true')
  return params.toString()
}

function buildPageQuery(p: TMemoryPageParams): string {
  const params = new URLSearchParams()
  if (p.includeTeam !== false) params.set('include_team', 'true')
  if (p.sort) params.set('sort', p.sort)
  if (p.order) params.set('order', p.order)
  if (typeof p.limit === 'number') params.set('limit', String(p.limit))
  if (typeof p.offset === 'number') params.set('offset', String(p.offset))
  if (p.query) params.set('query', p.query)
  if (p.sectors?.length) params.set('sectors', p.sectors.join(','))
  p.tags?.forEach((t) => params.append('tags', t))
  if (p.importance) params.set('importance', p.importance)
  if (p.scope) params.set('scope', p.scope)
  return params.toString()
}

function readTotal(headers: unknown): number | undefined {
  const bag = headers as ({ get?: (n: string) => unknown } & Record<string, unknown>) | undefined
  if (!bag) return undefined
  const value = typeof bag.get === 'function' ? bag.get('x-total-count') : undefined
  const raw = value ?? bag['x-total-count'] ?? bag['X-Total-Count']
  if (raw == null || raw === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export const memoryService = {
  async listPage(params: TMemoryPageParams = {}): Promise<TMemoryPage> {
    const response = await api.get<{ data: RawMemoryResponse[] }>(`/api/memories?${buildPageQuery(params)}`)
    const data = response.data.data ?? response.data
    return {
      rows: Array.isArray(data) ? data.map(transformMemory) : [],
      total: readTotal(response.headers),
    }
  },

  async list(filters: TMemoryFilter = {}): Promise<TMemory[]> {
    const qs = buildQueryString(filters)
    const url = `/api/memories${qs ? `?${qs}` : ''}`
    // Failures propagate unchanged so the query layer exposes them as an error state.
    const response = await api.get<{ data: RawMemoryResponse[] }>(url)
    const data = response.data.data ?? response.data
    return Array.isArray(data) ? data.map(transformMemory) : []
  },

  async getById(id: string): Promise<TMemory> {
    const response = await api.get<{ data: RawMemoryResponse }>(`/api/memories/${id}?content=true`)
    const raw: RawMemoryResponse = response.data.data ?? response.data
    return transformMemory(raw)
  },

  async create(data: TCreateMemoryDto): Promise<TMemory> {
    // The API rejects unknown properties: send only title, content, tags (and sector when set).
    const body: Record<string, unknown> = { title: data.title, content: data.content, tags: data.tags }
    if (data.sector) body.sector = data.sector
    const response = await api.post<{ data: RawMemoryResponse }>('/api/memories/save', body)
    const raw: RawMemoryResponse = response.data.data ?? response.data
    // save response: { action, memoryId, title, tags, createdAt, updatedAt, links, reason }
    if (raw.action === 'rejected') {
      throw new Error(
        `Memory rejected as duplicate of "${raw.existingTitle}" (similarity ${Number(raw.similarity ?? 0).toFixed(2)})`,
      )
    }
    return transformMemory({
      ...raw,
      id: raw.memoryId ?? raw.id,
      created_at: raw.createdAt ?? raw.created_at,
      updated_at: raw.updatedAt ?? raw.updated_at,
    })
  },

  async update(
    id: string,
    data: TUpdateMemoryDto,
    ifMatch?: string,
    current?: TMemoryImportance,
  ): Promise<TMemory> {
    const headers: Record<string, string> = {}
    if (ifMatch) headers['If-Match'] = ifMatch
    // The API accepts title, content, tags, priority_score and sector only (never importance or
    // status). priority_score is sent only when importance is known to differ from `current`, so a
    // stored score such as 0.62 is never rewritten by a save that does not change importance.
    const body: Record<string, unknown> = {}
    if (data.title !== undefined) body.title = data.title
    if (data.content !== undefined) body.content = data.content
    if (data.tags !== undefined) body.tags = data.tags
    if (data.sector !== undefined) body.sector = data.sector
    if (data.importance !== undefined && current !== undefined && data.importance !== current) {
      body.priority_score = IMPORTANCE_TO_SCORE[data.importance]
    }
    try {
      const response = await api.patch<{ data: RawMemoryResponse }>(`/api/memories/${id}`, body, {
        headers,
      })
      const raw: RawMemoryResponse = response.data.data ?? response.data
      return transformMemory(raw)
    } catch (err: unknown) {
      const conflict = err as ConflictErrorShape | null | undefined
      if (conflict?.response?.status === 409) {
        throw new ConflictError(id, conflictUpdatedAt(conflict.response.data))
      }
      throw err
    }
  },

  async delete(id: string): Promise<void> {
    await api.delete(`/api/memories/${id}`)
  },

  async getTags(): Promise<string[]> {
    const response = await api.get<{ data: string[] }>('/api/memories/tags')
    return response.data.data ?? (response.data as unknown as string[])
  },

  async getStats(): Promise<TMemoryAggregateStats> {
    const response = await api.get<{ data: TMemoryAggregateStats }>(
      '/api/memories/stats'
    )
    return (response.data.data ??
      (response.data as unknown as TMemoryAggregateStats))
  },
}
