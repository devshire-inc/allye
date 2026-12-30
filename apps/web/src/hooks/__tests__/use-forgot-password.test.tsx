import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('@/services/api', () => ({
  default: {
    post: vi.fn(),
  },
}))

import api from '@/services/api'
import { useForgotPassword } from '@/hooks/use-forgot-password'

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

describe('use-forgot-password', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('has correct initial state', () => {
    const { result } = renderHook(() => useForgotPassword(), { wrapper: createWrapper() })

    expect(result.current.isLoading).toBe(false)
    expect(result.current.error).toBeNull()
    expect(result.current.success).toBe(false)
  })

  it('calls api.post with correct URL and data', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { message: 'Email sent' } })

    const { result } = renderHook(() => useForgotPassword(), { wrapper: createWrapper() })

    await act(async () => {
      await result.current.forgotPassword({ email: 'test@example.com' })
    })

    expect(api.post).toHaveBeenCalledWith('/api/auth/forgot-password', {
      email: 'test@example.com',
    })
  })

  it('sets success to true after successful call', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { message: 'Email sent' } })

    const { result } = renderHook(() => useForgotPassword(), { wrapper: createWrapper() })

    await act(async () => {
      await result.current.forgotPassword({ email: 'test@example.com' })
    })

    expect(result.current.success).toBe(true)
  })

  it('resetState resets success and mutation', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { message: 'Email sent' } })

    const { result } = renderHook(() => useForgotPassword(), { wrapper: createWrapper() })

    await act(async () => {
      await result.current.forgotPassword({ email: 'test@example.com' })
    })

    expect(result.current.success).toBe(true)

    act(() => {
      result.current.resetState()
    })

    expect(result.current.success).toBe(false)
  })

  it('returns error message on failure', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error('Network error'))

    const { result } = renderHook(() => useForgotPassword(), { wrapper: createWrapper() })

    await act(async () => {
      try {
        await result.current.forgotPassword({ email: 'test@example.com' })
      } catch {
        // expected
      }
    })

    await waitFor(() => expect(result.current.error).toBe('Network error'))
  })
})
