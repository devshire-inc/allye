import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { createTestQueryClient } from '@/test/query-client'
import type { RelationsData } from '@/types/graph.types'

const mockGetRelations = vi.fn()

vi.mock('@/services/memory-graph.service', () => ({
  memoryGraphService: {
    getGraph: vi.fn(),
    getRelations: (...args: unknown[]) => mockGetRelations(...args),
  },
}))

const mockRelationsData: RelationsData = {
  memoryId: 'mem-1',
  outgoing: [
    {
      relationId: 'rel-1',
      relationType: 'extends',
      strength: 0.9,
      invalidatedAt: null,
      peer: { id: 'peer-1', title: 'JWT Validation', invalidatedAt: null },
    },
  ],
  incoming: [
    {
      relationId: 'rel-2',
      relationType: 'caused_by',
      strength: 0.75,
      invalidatedAt: null,
      peer: { id: 'peer-2', title: 'Auth Config', invalidatedAt: null },
    },
  ],
}

function createWrapper() {
  const queryClient = createTestQueryClient()
  return {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useMemoryRelations', () => {
  it('should not fetch when memoryId is undefined', async () => {
    const { wrapper } = createWrapper()
    const { useMemoryRelations } = await import('@/hooks/use-memory-relations')

    renderHook(() => useMemoryRelations(undefined), { wrapper })

    await new Promise((r) => setTimeout(r, 50))
    expect(mockGetRelations).not.toHaveBeenCalled()
  })

  it('should fetch relations when memoryId is provided', async () => {
    mockGetRelations.mockResolvedValueOnce(mockRelationsData)
    const { wrapper } = createWrapper()
    const { useMemoryRelations } = await import('@/hooks/use-memory-relations')

    const { result } = renderHook(() => useMemoryRelations('mem-1'), { wrapper })

    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(mockGetRelations).toHaveBeenCalledWith('mem-1')
    expect(result.current.outgoing).toHaveLength(1)
    expect(result.current.incoming).toHaveLength(1)
  })

  it('should expose allRelations as flat array of outgoing + incoming', async () => {
    mockGetRelations.mockResolvedValueOnce(mockRelationsData)
    const { wrapper } = createWrapper()
    const { useMemoryRelations } = await import('@/hooks/use-memory-relations')

    const { result } = renderHook(() => useMemoryRelations('mem-1'), { wrapper })

    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.allRelations).toHaveLength(2)
  })

  it('should return empty arrays when no data', async () => {
    const { wrapper } = createWrapper()
    const { useMemoryRelations } = await import('@/hooks/use-memory-relations')

    const { result } = renderHook(() => useMemoryRelations(undefined), { wrapper })

    expect(result.current.outgoing).toEqual([])
    expect(result.current.incoming).toEqual([])
    expect(result.current.allRelations).toEqual([])
  })

  it('should use correct query key with memoryId', async () => {
    mockGetRelations.mockResolvedValueOnce(mockRelationsData)
    const { wrapper } = createWrapper()
    const { useMemoryRelations } = await import('@/hooks/use-memory-relations')

    renderHook(() => useMemoryRelations('mem-1'), { wrapper })

    await waitFor(() => expect(mockGetRelations).toHaveBeenCalledWith('mem-1'))
  })
})
