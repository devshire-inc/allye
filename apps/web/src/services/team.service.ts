/**
 * Team Service - API calls for teams management
 */

import api from './api'
import type {
  TTeam,
  TUser,
  TAccessGroup,
  TCreateUserRequest,
  TUpdateUserRequest,
  TUserFilters,
} from '@/types/teams.types'

interface TeamManagementData {
  users: TUser[]
  teams: TTeam[]
  accessGroups: TAccessGroup[]
}

// Helper to extract array from various API response formats
// API can return: [...], { data: [...] }, { data: { data: [...] } }, { teams: [...] }, etc.
function extractDataArray<T>(payload: unknown, key?: string): T[] {
  if (Array.isArray(payload)) {
    return payload as T[]
  }

  if (typeof payload === 'object' && payload !== null) {
    const obj = payload as Record<string, unknown>

    // Try specific key first (teams, accessGroups, users, etc.)
    if (key && Array.isArray(obj[key])) {
      return obj[key] as T[]
    }

    // Try common patterns
    if (Array.isArray(obj.data)) {
      return obj.data as T[]
    }

    if (typeof obj.data === 'object' && obj.data !== null) {
      const nestedData = obj.data as Record<string, unknown>
      if (Array.isArray(nestedData.data)) {
        return nestedData.data as T[]
      }
      // Try key in nested data
      if (key && Array.isArray(nestedData[key])) {
        return nestedData[key] as T[]
      }
    }
  }

  return []
}

/** Extract access_group_id from nested tenant_users relation and normalize team_members */
function normalizeUser(raw: Record<string, unknown>): TUser {
  let accessGroupId = raw.access_group_id as string | undefined
  if (!accessGroupId) {
    const tenantUsers = raw.tenant_users as Array<{ access_groups?: Array<{ group_id: string }> }> | undefined
    accessGroupId = tenantUsers?.[0]?.access_groups?.[0]?.group_id
  }

  // Derive team_id from first team_members entry for backwards compat
  const teamMembers = raw.team_members as Array<{ team_id: string; role: string; team: { id: string; name: string; prefix?: string } }> | undefined
  const firstMember = teamMembers?.[0]
  const teamId = (raw.team_id as string | undefined) || firstMember?.team_id

  return {
    ...raw,
    access_group_id: accessGroupId,
    team_id: teamId,
    team_members: teamMembers || [],
    lastLoginAt: raw.last_active_at as string | undefined,
  } as unknown as TUser
}

export const teamService = {
  // Get team management data (users, teams, access groups) - makes separate calls
  async getTeamManagementData(filters?: TUserFilters): Promise<TeamManagementData> {
    const [users, teams, accessGroups] = await Promise.all([
      this.listUsers(filters).catch(() => []),
      this.listTeams().catch(() => []),
      this.listAccessGroups().catch(() => []),
    ])
    return { users, teams, accessGroups }
  },

  // List users
  async listUsers(filters?: TUserFilters): Promise<TUser[]> {
    const params = new URLSearchParams()
    params.append('page', '1')
    params.append('limit', '50')
    if (filters?.search) params.append('search', filters.search)
    if (filters?.teamId) params.append('teamId', filters.teamId)
    if (filters?.accessGroupId) params.append('accessGroupId', filters.accessGroupId)
    if (filters?.status) params.append('status', filters.status)

    const queryString = params.toString()
    const url = queryString ? `/api/users?${queryString}` : '/api/users'
    const response = await api.get(url)
    const users = extractDataArray<Record<string, unknown>>(response.data, 'users')
    return users.map(normalizeUser)
  },

  // List teams
  async listTeams(includeDeleted = false): Promise<TTeam[]> {
    const params = includeDeleted ? '?limit=100&include_deleted=true' : '?limit=100'
    const response = await api.get(`/api/teams${params}`)
    return extractDataArray<TTeam>(response.data, 'teams')
  },

  // List teams summary (lightweight, no admin permission required)
  async listTeamsSummary(): Promise<Pick<TTeam, 'id' | 'name' | 'prefix'>[]> {
    const response = await api.get('/api/teams/summary')
    return extractDataArray<Pick<TTeam, 'id' | 'name' | 'prefix'>>(response.data, 'teams')
  },

  // Get team by ID
  async getTeam(id: string): Promise<TTeam> {
    const response = await api.get<{ team: TTeam }>(`/api/teams/${id}`)
    return response.data.team
  },

  // Create team
  async createTeam(data: { name: string; description?: string; prefix?: string }): Promise<TTeam> {
    const response = await api.post<{ team: TTeam }>('/api/teams', data)
    return response.data.team
  },

  // Update team
  async updateTeam(id: string, data: { name?: string; description?: string; prefix?: string }): Promise<TTeam> {
    const response = await api.patch<{ team: TTeam }>(`/api/teams/${id}`, data)
    return response.data.team
  },

  // Delete team
  async deleteTeam(id: string): Promise<void> {
    await api.delete(`/api/teams/${id}`)
  },

  // Users
  async createUser(data: TCreateUserRequest): Promise<TUser> {
    const response = await api.post<{ user: TUser }>('/api/users', data)
    return response.data.user
  },

  async updateUser(id: string, data: TUpdateUserRequest): Promise<TUser> {
    const response = await api.patch<{ user: TUser }>(`/api/users/${id}`, data)
    return response.data.user
  },

  async updateUserStatus(id: string, status: string): Promise<TUser> {
    const response = await api.patch<{ user: TUser }>(`/api/users/${id}/status`, { status })
    return response.data.user
  },

  async updateUserAccessGroup(id: string, accessGroupId: string): Promise<TUser> {
    const response = await api.patch<{ user: TUser }>(`/api/users/${id}/access-group`, { accessGroupId })
    return response.data.user
  },

  async resendInvite(id: string): Promise<void> {
    await api.post(`/api/users/${id}/resend-invite`)
  },

  async deleteUser(id: string): Promise<void> {
    await api.delete(`/api/users/${id}`)
  },

  // Team Members
  async addTeamMember(teamId: string, userId: string, role: string = 'member'): Promise<void> {
    await api.post(`/api/teams/${teamId}/members`, { user_id: userId, role })
  },

  async removeTeamMember(teamId: string, userId: string): Promise<void> {
    await api.delete(`/api/teams/${teamId}/members/${userId}`)
  },

  // Access Groups
  async listAccessGroups(): Promise<TAccessGroup[]> {
    const response = await api.get('/api/access-groups')
    return extractDataArray<TAccessGroup>(response.data, 'accessGroups')
  },

  async createAccessGroup(data: { name: string; description?: string; is_default?: boolean }): Promise<TAccessGroup> {
    const response = await api.post<{ accessGroup: TAccessGroup }>('/api/access-groups', data)
    return response.data.accessGroup
  },

  async updateAccessGroup(
    id: string,
    data: { name?: string; description?: string; is_default?: boolean; permissions?: string[] }
  ): Promise<TAccessGroup> {
    const response = await api.patch<{ accessGroup: TAccessGroup }>(`/api/access-groups/${id}`, data)
    return response.data.accessGroup
  },

  async deleteAccessGroup(id: string): Promise<void> {
    await api.delete(`/api/access-groups/${id}`)
  },
}
