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

const { useApiCatalog, useApiVersions, useApiEnvironments } = await import('@/hooks/use-api-catalog')

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { wrapper }
}

describe('api-catalog query hooks expose the service rejection as the query error', () => {
  let failure: Error

  beforeEach(() => {
    vi.clearAllMocks()
    failure = new Error('network down')
    mockApi.get.mockRejectedValue(failure)
  })

  const cases: Array<[string, () => unknown]> = [
    ['useApiCatalog', () => useApiCatalog({})],
    ['useApiVersions', () => useApiVersions('users-api')],
    ['useApiEnvironments', () => useApiEnvironments('users-api')],
  ]

  it.each(cases)('%s', async (_name, useHook) => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useHook() as { isError: boolean; error: unknown; data: unknown }, { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBe(failure)
    expect(result.current.data).toBeUndefined()
  })
})
