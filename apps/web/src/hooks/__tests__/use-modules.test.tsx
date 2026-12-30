import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/modules.service', () => ({
  modulesService: {
    getAvailableModules: vi.fn().mockResolvedValue([]),
  },
}))

import { modulesService } from '@/services/modules.service'
import { useAvailableModules } from '@/hooks/use-modules'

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

describe('use-modules', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useAvailableModules', () => {
    it('fetches available modules', async () => {
      const mockModules = [
        { id: '1', name: 'projects' },
        { id: '2', name: 'skills' },
      ]
      vi.mocked(modulesService.getAvailableModules).mockResolvedValueOnce(mockModules as unknown as Awaited<ReturnType<typeof modulesService.getAvailableModules>>)

      const { result } = renderHook(() => useAvailableModules(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(modulesService.getAvailableModules).toHaveBeenCalled()
      expect(result.current.modules).toEqual(mockModules)
    })

    it('returns empty array as default', async () => {
      vi.mocked(modulesService.getAvailableModules).mockResolvedValueOnce([])

      const { result } = renderHook(() => useAvailableModules(), { wrapper: createWrapper() })

      expect(result.current.modules).toEqual([])
    })

    it('returns error message when query fails', async () => {
      vi.mocked(modulesService.getAvailableModules).mockRejectedValueOnce(new Error('Network error'))

      const { result } = renderHook(() => useAvailableModules(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(result.current.error).toBe('Network error')
    })
  })
})
