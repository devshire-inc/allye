/**
 * Activity Event Service - Client-side API integration
 */

import api from './api'
import type { ActivityEvent, RecentTeamActivity } from '@/types/activity-event'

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

type GetActivityEventsParams = {
  entity_type: string
  entity_id: string
  filter?: string
  limit?: number
  offset?: number
}

class ActivityEventService {
  private buildQuery(params: Record<string, unknown> = {}): string {
    const queryParams = new URLSearchParams()

    Object.entries(params).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '') return
      queryParams.append(key, value.toString())
    })

    const queryString = queryParams.toString()
    return queryString ? `?${queryString}` : ''
  }

  async getActivityEvents(params: GetActivityEventsParams): Promise<ActivityEvent[]> {
    const response = await api.get(`/api/activity-events${this.buildQuery(params)}`)
    return extractArray<ActivityEvent>(response)
  }

  async getRecentTeamActivity(teamId: string, limit = 8): Promise<RecentTeamActivity[]> {
    const response = await api.get(
      `/api/activity-events/recent?team_id=${teamId}&limit=${limit}`,
    )
    return extractArray<RecentTeamActivity>(response)
  }
}

export const activityEventService = new ActivityEventService()
