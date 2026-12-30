/**
 * Test-optimised QueryClient factory.
 *
 * Creates a QueryClient with settings ideal for testing:
 * - `retry: false` — don't retry failed queries (tests should fail fast)
 * - `gcTime: 0` — garbage-collect immediately (no stale cache between tests)
 * - `staleTime: 0` — data is always stale (triggers refetch on mount)
 * - Error logging suppressed (tests intentionally trigger errors)
 *
 * Usage:
 *
 * ```ts
 * import { createTestQueryClient } from '@/test/query-client'
 *
 * const queryClient = createTestQueryClient()
 * // ... use with QueryClientProvider in render
 * ```
 *
 * In most cases, you should use `renderWithProviders()` instead, which
 * creates a fresh QueryClient per render automatically.
 */

import { QueryClient } from '@tanstack/react-query'

export function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
        staleTime: 0,
      },
      mutations: {
        retry: false,
      },
    },
  })
}
