import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

// Mock only the HTTP layer so the real services (and their rethrow) run under the hooks.
const mockApi = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}))
vi.mock('@/services/api', () => ({ default: mockApi }))

const { useSearchMembers, useTeamMembers, useUser } = await import('@/hooks/use-users')

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
}

function setup() {
  const queryClient = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { wrapper }
}

describe('member/user hooks expose the service rejection as the error', () => {
  let failure: Error

  beforeEach(() => {
    vi.clearAllMocks()
    failure = new Error('network down')
    mockApi.get.mockRejectedValue(failure)
  })

  it('useSearchMembers exposes the message and keeps users as []', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useSearchMembers({}), { wrapper })
    await waitFor(() => expect(result.current.error).toBe('network down'))
    expect(result.current.users).toEqual([])
    expect(result.current.isLoading).toBe(false)
  })

  it('useTeamMembers exposes the message and keeps members as []', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useTeamMembers('team-1'), { wrapper })
    await waitFor(() => expect(result.current.error).toBe('network down'))
    expect(result.current.members).toEqual([])
  })

  it('useUser exposes the message and no user', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useUser('u1'), { wrapper })
    await waitFor(() => expect(result.current.error).toBe('network down'))
    expect(result.current.user).toBeUndefined()
  })
})
