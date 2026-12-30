import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useMemoryStats } from '../use-memory-stats'
import { memoryService } from '@/services/memory.service'
import { act } from 'react'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'

vi.mock('@/services/memory.service', () => ({
  memoryService: {
    getStats: vi.fn().mockResolvedValue({ total: 100, active: 80, archived: 20, relationsTotal: 50, avgRelationsPerMemory: 2.5, orphans: 5 }),
  },
}))

function createWrapper() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  )
}

describe('useMemoryStats', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('fetches stats', async () => {
    const { result } = renderHook(() => useMemoryStats(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(memoryService.getStats).toHaveBeenCalled()
    expect(result.current.data?.total).toBe(100)
  })
})

// ALY-156 AC-09: the stats are keyed by the selected team (the API already scopes them by X-Team-Id), wait while the
// team is pending (D-16) and keep today's key while the store is unset.
describe('useMemoryStats team scope (ALY-156 AC-09)', () => {
  beforeEach(() => { vi.clearAllMocks() })

  function setupScoped() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    return { client, wrapper }
  }

  it("keeps today's exact key while the store is unset", async () => {
    const { client, wrapper } = setupScoped()
    const { result } = renderHook(() => useMemoryStats(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(client.getQueryCache().findAll({ queryKey: queryKeys.memories.stats() }).map((q) => q.queryKey)).toStrictEqual([['memories', 'stats']])
  })

  it("keys the stats by the ready team and refetches under team B's key on a switch", async () => {
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setupScoped()
    const { result } = renderHook(() => useMemoryStats(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(client.getQueryData(queryKeys.memories.stats('team-a'))).toBeDefined()
    expect(client.getQueryData(queryKeys.memories.stats())).toBeUndefined()

    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(client.getQueryData(queryKeys.memories.stats('team-b'))).toBeDefined())
    expect(memoryService.getStats).toHaveBeenCalledTimes(2)
  })

  it('sends nothing while the team is pending, then requests the ready team', async () => {
    teamScopeStore.setPending()
    const { client, wrapper } = setupScoped()
    const { result } = renderHook(() => useMemoryStats(), { wrapper })
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
    expect(memoryService.getStats).not.toHaveBeenCalled()
    expect(result.current.isPending).toBe(true)
    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(memoryService.getStats).toHaveBeenCalledTimes(1)
    expect(client.getQueryData(queryKeys.memories.stats('team-a'))).toBeDefined()
  })

  it('the prefix invalidation memories.stats() still refetches the team stats', async () => {
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setupScoped()
    const { result } = renderHook(() => useMemoryStats(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.memories.stats() }))
    expect(memoryService.getStats).toHaveBeenCalledTimes(2)
  })
})
