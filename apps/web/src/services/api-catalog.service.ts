/**
 * API Catalog Service - API Catalog Integration
 * Allye Architecture: Service for communication with backend
 */

import api from './api'
import type {
  TApiCatalogListItem,
  TApiCatalogFilter,
  TApiCatalogData,
  TApiCatalogDetail,
  TApiCatalogUpdate,
  TApiVersion,
  TApiEnvironment,
  TImportResult,
  TImportFromUrlRequest,
  ApiLifecycleStatus,
} from '@/types/api-catalog.types'
import { DEFAULT_API_CATALOG_FILTERS } from '@/types/api-catalog.types'

// ==================== Helpers ====================

function buildQueryString(filters: TApiCatalogFilter): string {
  const params = new URLSearchParams()
  if (filters.query) params.append('query', filters.query)
  if (filters.status?.length) {
    filters.status.forEach((s) => params.append('status', s))
  }
  if (filters.tags?.length) {
    params.append('tags', filters.tags.join(','))
  }
  // Never both: `team_id` (the list screens, ALY-156 D-09) wins over the legacy `teamId`.
  if (filters.team_id) params.append('team_id', filters.team_id)
  else if (filters.teamId) params.append('teamId', filters.teamId)
  if (filters.sortField) params.append('sortField', filters.sortField)
  if (filters.sortDirection) params.append('sortDirection', filters.sortDirection)
  params.append('limit', String(filters.limit))
  params.append('offset', String(filters.offset))
  return params.toString()
}

function extractList(data: unknown): TApiCatalogListItem[] {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    // Handle { data: [...] }
    if (Array.isArray(obj.data)) return obj.data
    // Handle { data: { data: [...] } }
    if (obj.data && typeof obj.data === 'object' && Array.isArray((obj.data as Record<string, unknown>).data)) {
      return (obj.data as Record<string, unknown>).data as TApiCatalogListItem[]
    }
  }
  return []
}

function extractTotal(data: unknown): number {
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>
    if (obj.data && typeof obj.data === 'object') {
      const inner = obj.data as Record<string, unknown>
      if (inner.meta && typeof inner.meta === 'object') {
        const meta = inner.meta as Record<string, unknown>
        if (typeof meta.total === 'number') return meta.total
      }
    }
    if (typeof obj.total === 'number') return obj.total
  }
  return 0
}

function unwrapData<T>(data: unknown): T {
  if (data && typeof data === 'object' && 'data' in (data as Record<string, unknown>)) {
    return (data as Record<string, unknown>).data as T
  }
  return data as T
}

function extractArray<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object' && 'data' in (data as Record<string, unknown>)) {
    const inner = (data as Record<string, unknown>).data
    if (Array.isArray(inner)) return inner
  }
  return []
}

// ==================== Service ====================

export const apiCatalogService = {
  // ==================== Queries ====================

  async list(filters: Partial<TApiCatalogFilter> = {}): Promise<TApiCatalogData> {
    const merged: TApiCatalogFilter = { ...DEFAULT_API_CATALOG_FILTERS, ...filters }
    const qs = buildQueryString(merged)
    // Request failures propagate unchanged; an empty page is only for a successful empty result.
    const response = await api.get<unknown>(`/api/api-catalog?${qs}`)
    const specifications = extractList(response.data)
    const total = extractTotal(response.data) || specifications.length
    return { specifications, total, filters: merged }
  },

  async getBySlug(slug: string): Promise<TApiCatalogDetail> {
    const response = await api.get<unknown>(`/api/api-catalog/${slug}`)
    return unwrapData<TApiCatalogDetail>(response.data)
  },

  async getOpenApiSpec(slugOrId: string, versionId?: string): Promise<Record<string, unknown>> {
    const qs = versionId ? `?versionId=${versionId}` : ''
    const response = await api.get<unknown>(`/api/api-catalog/${slugOrId}/openapi${qs}`)
    const unwrapped = unwrapData<Record<string, unknown>>(response.data)
    // The endpoint returns { content: {...}, contentType, version, openapiVersion }
    if (unwrapped && typeof unwrapped === 'object' && 'content' in unwrapped && typeof unwrapped.content === 'object') {
      return unwrapped.content as Record<string, unknown>
    }
    return unwrapped
  },

  async getVersions(slugOrId: string): Promise<TApiVersion[]> {
    const response = await api.get<unknown>(`/api/api-catalog/${slugOrId}/versions`)
    return extractArray<TApiVersion>(response.data)
  },

  async getEnvironments(slugOrId: string): Promise<TApiEnvironment[]> {
    const response = await api.get<unknown>(`/api/api-catalog/${slugOrId}/environments`)
    return extractArray<TApiEnvironment>(response.data)
  },

  // ==================== Mutations ====================

  async update(id: string, data: TApiCatalogUpdate): Promise<TApiCatalogDetail> {
    const response = await api.patch<unknown>(`/api/api-catalog/${id}`, data)
    return unwrapData<TApiCatalogDetail>(response.data)
  },

  async delete(id: string): Promise<void> {
    await api.delete(`/api/api-catalog/${id}`)
  },

  async bulkDelete(ids: string[]): Promise<{ success: number; failed: number }> {
    let success = 0
    let failed = 0
    for (const id of ids) {
      try {
        await api.delete(`/api/api-catalog/${id}`)
        success++
      } catch {
        failed++
      }
    }
    return { success, failed }
  },

  async bulkUpdateStatus(ids: string[], status: ApiLifecycleStatus): Promise<{ success: number; failed: number }> {
    let success = 0
    let failed = 0
    for (const id of ids) {
      try {
        await api.patch(`/api/api-catalog/${id}`, { lifecycle_status: status })
        success++
      } catch {
        failed++
      }
    }
    return { success, failed }
  },

  async activateVersion(specId: string, versionId: string): Promise<void> {
    await api.patch(`/api/api-catalog/${specId}/versions/${versionId}/activate`)
  },

  // ==================== Import ====================

  async importFromFile(formData: FormData): Promise<TImportResult> {
    const response = await api.post<unknown>('/api/api-catalog/import/file', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
    return unwrapData<TImportResult>(response.data)
  },

  async importFromUrl(data: TImportFromUrlRequest): Promise<TImportResult> {
    const response = await api.post<unknown>('/api/api-catalog/import/url', data)
    return unwrapData<TImportResult>(response.data)
  },

  // ==================== Download ====================

  async downloadSpec(slugOrId: string): Promise<Record<string, unknown>> {
    const response = await api.get<unknown>(`/api/api-catalog/${slugOrId}/openapi`)
    const unwrapped = unwrapData<Record<string, unknown>>(response.data)
    if (unwrapped && typeof unwrapped === 'object' && 'content' in unwrapped && typeof unwrapped.content === 'object') {
      return unwrapped.content as Record<string, unknown>
    }
    return unwrapped
  },
}
