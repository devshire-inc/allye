import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/pat.service', () => ({
  patService: {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({}),
    revoke: vi.fn().mockResolvedValue(undefined),
  },
}))

import { patService } from '@/services/pat.service'
import { usePats, useCreatePat, useRevokePat } from '@/hooks/use-pats'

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

describe('use-pats', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('usePats', () => {
    it('fetches PATs list', async () => {
      const mockPats = [
        { id: '1', name: 'Token 1', revoked: false },
        { id: '2', name: 'Token 2', revoked: false },
      ]
      vi.mocked(patService.list).mockResolvedValueOnce(mockPats as unknown as Awaited<ReturnType<typeof patService.list>>)

      const { result } = renderHook(() => usePats(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(patService.list).toHaveBeenCalled()
      expect(result.current.data).toEqual(mockPats)
    })
  })

  describe('useCreatePat', () => {
    it('creates a PAT and calls the service', async () => {
      const created = { id: '3', name: 'New Token', token: 'abc123' }
      vi.mocked(patService.create).mockResolvedValueOnce(created as unknown as Awaited<ReturnType<typeof patService.create>>)

      const { result } = renderHook(() => useCreatePat(), { wrapper: createWrapper() })

      let response: unknown
      await act(async () => {
        response = await result.current.mutateAsync({ name: 'New Token', expiresAt: '2030-01-01T00:00:00Z' })
      })

      expect(patService.create).toHaveBeenCalledWith({ name: 'New Token', expiresAt: '2030-01-01T00:00:00Z' })
      expect(response).toEqual(created)
    })
  })

  describe('useRevokePat', () => {
    it('revokes a PAT and calls the service', async () => {
      vi.mocked(patService.revoke).mockResolvedValueOnce(undefined)

      const { result } = renderHook(() => useRevokePat(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync('1')
      })

      expect(patService.revoke).toHaveBeenCalledWith('1')
    })
  })
})
