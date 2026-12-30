import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/user.service', () => ({
  userService: {
    getUser: vi.fn().mockResolvedValue({ id: '1', name: 'User' }),
  },
}))

vi.mock('@/services/member.service', () => ({
  memberService: {
    searchMembers: vi.fn().mockResolvedValue([]),
  },
}))

import { userService } from '@/services/user.service'
import { memberService } from '@/services/member.service'
import { useSearchMembers, useUser, useTeamMembers } from '@/hooks/use-users'

type Resolved<T extends (...args: never[]) => unknown> = Awaited<ReturnType<T>>

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

describe('use-users', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useSearchMembers', () => {
    it('searches members with empty params by default', async () => {
      const members = [{ id: '1', name: 'Member 1' }]
      vi.mocked(memberService.searchMembers).mockResolvedValueOnce(members as unknown as Resolved<typeof memberService.searchMembers>)

      const { result } = renderHook(() => useSearchMembers(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(memberService.searchMembers).toHaveBeenCalledWith({})
      expect(result.current.users).toEqual(members)
    })

    it('passes params to service', async () => {
      vi.mocked(memberService.searchMembers).mockResolvedValueOnce([])

      const params = { query: 'john' } as Parameters<typeof useSearchMembers>[0]
      renderHook(() => useSearchMembers(params), { wrapper: createWrapper() })

      await waitFor(() => expect(memberService.searchMembers).toHaveBeenCalledWith(params))
    })

    it('returns error as null when no errors', async () => {
      const { result } = renderHook(() => useSearchMembers(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(result.current.error).toBeNull()
    })
  })

  describe('useUser', () => {
    it('fetches a single user by id', async () => {
      const mockUser = { id: '1', name: 'User' }
      vi.mocked(userService.getUser).mockResolvedValueOnce(mockUser as unknown as Resolved<typeof userService.getUser>)

      const { result } = renderHook(() => useUser('1'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(userService.getUser).toHaveBeenCalledWith('1')
      expect(result.current.user).toEqual(mockUser)
    })

    it('does not fetch when id is empty', async () => {
      renderHook(() => useUser(''), { wrapper: createWrapper() })

      await new Promise((r) => setTimeout(r, 50))
      expect(userService.getUser).not.toHaveBeenCalled()
    })
  })

  describe('useTeamMembers', () => {
    it('fetches team members by teamId', async () => {
      const members = [{ id: '1', name: 'Member' }]
      vi.mocked(memberService.searchMembers).mockResolvedValueOnce(members as unknown as Resolved<typeof memberService.searchMembers>)

      const { result } = renderHook(() => useTeamMembers('team1'), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(memberService.searchMembers).toHaveBeenCalledWith({ teamId: 'team1', limit: 100 })
      expect(result.current.members).toEqual(members)
    })

    it('does not fetch when teamId is empty', async () => {
      renderHook(() => useTeamMembers(''), { wrapper: createWrapper() })

      await new Promise((r) => setTimeout(r, 50))
      expect(memberService.searchMembers).not.toHaveBeenCalled()
    })
  })
})
