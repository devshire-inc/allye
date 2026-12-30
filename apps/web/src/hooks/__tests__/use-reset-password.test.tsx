import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/api', () => ({
  api: {
    post: vi.fn().mockResolvedValue({ data: { message: 'Password reset successful' } }),
  },
  default: {
    post: vi.fn().mockResolvedValue({ data: { message: 'Password reset successful' } }),
  },
}))

import { api } from '@/services/api'
import { useResetPassword } from '@/hooks/use-reset-password'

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

describe('use-reset-password', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('starts with default state', () => {
    const { result } = renderHook(() => useResetPassword(), { wrapper: createWrapper() })

    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(result.current.success).toBe(false)
  })

  it('resets password successfully', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { message: 'Password reset successful' } })

    const { result } = renderHook(() => useResetPassword(), { wrapper: createWrapper() })

    await act(async () => {
      await result.current.resetPassword({ credential: 'valid-token', password: 'newpass123' })
    })

    expect(api.post).toHaveBeenCalledWith('/api/auth/reset-password', {
      linkToken: 'valid-token',
      newPassword: 'newpass123',
    })
    expect(result.current.success).toBe(true)
    expect(result.current.error).toBeNull()
  })

  it('handles error from API', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error('Invalid token'))

    const { result } = renderHook(() => useResetPassword(), { wrapper: createWrapper() })

    await act(async () => {
      result.current.resetPassword({ credential: 'bad-token', password: 'newpass123' }).catch(() => {})
    })

    // Wait for React Query to process the error
    await vi.waitFor(() => {
      expect(result.current.error).toBe('Invalid token')
    })
    expect(result.current.success).toBe(false)
  })

  it('resetState clears success and error', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { message: 'ok' } })

    const { result } = renderHook(() => useResetPassword(), { wrapper: createWrapper() })

    await act(async () => {
      await result.current.resetPassword({ credential: 't', password: 'p' })
    })

    expect(result.current.success).toBe(true)

    act(() => {
      result.current.resetState()
    })

    expect(result.current.success).toBe(false)
  })
})
