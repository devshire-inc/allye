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

vi.mock('@/lib/sse-service', () => ({
  sseService: { on: vi.fn(), off: vi.fn() },
}))

const { useComments } = await import('@/hooks/use-comments')
const { useActivityEvents } = await import('@/hooks/use-activity-events')

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { wrapper }
}

describe('list hooks expose the service rejection as the query error', () => {
  let failure: Error

  beforeEach(() => {
    vi.clearAllMocks()
    failure = new Error('network down')
    mockApi.get.mockRejectedValue(failure)
  })

  it('useComments', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useComments('task', 'e1'), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBe(failure)
    expect(result.current.data).toBeUndefined()
  })

  it('useActivityEvents', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useActivityEvents('task', 'e1', 'changes'), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBe(failure)
    expect(result.current.data).toBeUndefined()
  })

})
