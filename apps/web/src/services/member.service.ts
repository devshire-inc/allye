/**
 * Member Service - Lightweight member search for assignee pickers
 * Uses GET /api/members instead of the admin-only GET /api/users
 */

import api from './api'

export interface MemberSummary {
  id: string
  name: string
  email: string
  avatar_url?: string
}

export interface SearchMembersParams {
  query?: string
  teamId?: string | null
  limit?: number
}

export const memberService = {
  /**
   * Search members by query (lightweight endpoint)
   */
  async searchMembers({
    query = '',
    teamId,
    limit = 100,
  }: SearchMembersParams = {}): Promise<MemberSummary[]> {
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
    const response = await api.get(`/api/members${queryString ? `?${queryString}` : ''}`)
    // API has ResponseEnvelopeInterceptor: { data: { statusCode, data: [...], pagination } }
    const envelope = response.data.data ?? response.data
    const members = Array.isArray(envelope) ? envelope : (envelope.data ?? [])

    return members.map((member: MemberSummary) => ({
      id: member.id,
      name: member.name ?? member.email ?? 'Unknown member',
      email: member.email ?? '',
      avatar_url: member.avatar_url,
    }))
  },
}
