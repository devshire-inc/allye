/**
 * Users Hook - TanStack Query implementation
 * Manages member search and team members
 */

import { useQuery } from '@tanstack/react-query'
import { userService, type UserSummary, type SearchUsersParams } from '@/services/user.service'
import { memberService, type MemberSummary, type SearchMembersParams } from '@/services/member.service'

export type { UserSummary, SearchUsersParams, MemberSummary, SearchMembersParams }

/**
 * Hook for searching members (lightweight endpoint)
 */
export function useSearchMembers(params: SearchMembersParams = {}) {
  const {
    data: users = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['members', 'search', params],
    queryFn: () => memberService.searchMembers(params),
    // Always enabled - empty params will fetch all tenant members
  })

  return {
    users,
    isLoading,
    error: error?.message ?? null,
    refetch,
  }
}

/**
 * @deprecated Use useSearchMembers instead
 */
export const useSearchUsers = useSearchMembers

/**
 * Hook for fetching a single user
 */
export function useUser(id: string) {
  const {
    data: user,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['users', 'detail', id],
    queryFn: () => userService.getUser(id),
    enabled: !!id,
  })

  return {
    user,
    isLoading,
    error: error?.message ?? null,
    refetch,
  }
}

/**
 * Hook for fetching team members (lightweight endpoint)
 */
export function useTeamMembers(teamId: string) {
  const {
    data: members = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['members', 'team', teamId],
    queryFn: () => memberService.searchMembers({ teamId, limit: 100 }),
    enabled: !!teamId,
  })

  return {
    members,
    isLoading,
    error: error?.message ?? null,
    refetch,
  }
}
