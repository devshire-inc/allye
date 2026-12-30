/**
 * Comment Service - Client-side API integration
 */

import api from './api'
import type { Comment, CommentStatusFilter } from '@/types/comment'

// Helper to extract data from API response
// API returns: { timestamp, ..., data: { statusCode, message, data: T } }
function extractData<T>(response: { data: unknown }): T | undefined {
  const payload = response.data
  if (!payload) return undefined

  // Direct value
  if (typeof payload !== 'object' || payload === null) {
    return payload as T
  }

  const obj = payload as Record<string, unknown>

  // Check for nested data: { data: { statusCode, message, data: T } }
  if ('data' in obj && typeof obj.data === 'object' && obj.data !== null) {
    const innerData = obj.data as Record<string, unknown>
    // If inner data has another data field, extract it (API wrapper pattern)
    if ('data' in innerData) {
      return innerData.data as T
    }
    return obj.data as T
  }

  return payload as T
}

function extractArray<T>(response: { data: unknown }): T[] {
  const data = extractData<T[]>(response)
  return Array.isArray(data) ? data : []
}

type GetCommentsParams = {
  entity_type: string
  entity_id: string
  limit?: number
  offset?: number
  /** Resolution filter (D-16); the API default is `all`. */
  status?: CommentStatusFilter
}

interface CreateCommentData {
  entity_type: string
  entity_id: string
  content: string
  mentions?: { type: string; id: string; display: string }[]
}

interface UpdateCommentData {
  content: string
  mentions?: { type: string; id: string; display: string }[]
}

class CommentService {
  private buildQuery(params: Record<string, unknown> = {}): string {
    const queryParams = new URLSearchParams()

    Object.entries(params).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '') return
      queryParams.append(key, value.toString())
    })

    const queryString = queryParams.toString()
    return queryString ? `?${queryString}` : ''
  }

  async getComments(params: GetCommentsParams): Promise<Comment[]> {
    const response = await api.get(`/api/comments${this.buildQuery(params)}`)
    return extractArray<Comment>(response)
  }

  async createComment(data: CreateCommentData): Promise<Comment> {
    const response = await api.post('/api/comments', data)
    return extractData<Comment>(response) as Comment
  }

  async updateComment(id: string, data: UpdateCommentData): Promise<Comment> {
    const response = await api.patch(`/api/comments/${id}`, data)
    return extractData<Comment>(response) as Comment
  }

  async deleteComment(id: string): Promise<void> {
    await api.delete(`/api/comments/${id}`)
  }

  /** Marks a comment as resolved (D-16). */
  async resolveComment(id: string): Promise<Comment> {
    const response = await api.post(`/api/comments/${id}/resolve`, {})
    return extractData<Comment>(response) as Comment
  }

  /** Reopens a resolved comment (D-16). */
  async unresolveComment(id: string): Promise<Comment> {
    const response = await api.post(`/api/comments/${id}/unresolve`, {})
    return extractData<Comment>(response) as Comment
  }

  async toggleReaction(id: string, emoji: string): Promise<Comment> {
    const response = await api.post(`/api/comments/${id}/reactions`, { emoji })
    return extractData<Comment>(response) as Comment
  }
}

export const commentService = new CommentService()
