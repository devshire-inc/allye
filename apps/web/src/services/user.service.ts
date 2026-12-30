/**
 * User Service - User search and management
 * Allye Architecture: Service for user-related operations
 */

import { isAxiosError } from 'axios'
import api from './api'

export interface UserSummary {
  id: string
  name: string
  email: string
  avatar_url?: string
}

export interface SearchUsersParams {
  query?: string
  teamId?: string | null
  limit?: number
}

export const userService = {
  /**
   * Search users by query
   */
  async searchUsers({
    query = '',
    teamId,
    limit = 20,
  }: SearchUsersParams = {}): Promise<UserSummary[]> {
    const params = new URLSearchParams()

    if (query) {
      params.append('query', query)
    }
    if (teamId) {
      params.append('teamId', teamId)
    }
    if (limit) {
      params.append('limit', limit.toString())
    }

    const queryString = params.toString()
    const response = await api.get<{ data: UserSummary[] }>(`/api/users${queryString ? `?${queryString}` : ''}`)
    const users = response.data.data ?? (response.data as unknown as UserSummary[]) ?? []

    return users.map((user: UserSummary) => ({
      id: user.id,
      name: user.name ?? user.email ?? 'Unknown user',
      email: user.email ?? '',
      avatar_url: user.avatar_url,
    }))
  },

  /**
   * Get user by ID
   */
  async getUser(id: string): Promise<UserSummary | null> {
    try {
      const response = await api.get<{ data: UserSummary }>(`/api/users/${id}`)
      return response.data.data ?? response.data as unknown as UserSummary
    } catch (error) {
      // Only a missing user is "no result"; every other failure must reach the caller.
      if (isAxiosError(error) && error.response?.status === 404) return null
      throw error
    }
  },
}
