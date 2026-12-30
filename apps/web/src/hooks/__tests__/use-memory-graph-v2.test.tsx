import type { ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor, act } from '@testing-library/react'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { FullGraphV2Response, GraphNodeV2 } from '@/types/memory-graph-v2.types'

const graphService = vi.hoisted(() => ({ getFullGraph: vi.fn(), getMemoryContent: vi.fn() }))
vi.mock('@/services/memory-graph-v2.service', () => ({ memoryGraphV2Service: graphService }))

const { useMemoryGraphV2, useMemoryContentV2 } = await import('@/hooks/use-memory-graph-v2')

// ALY-156 AC-09: the graph v2 is keyed by the selected team (the API already scopes it by X-Team-Id), waits while
// the team is pending (D-16) and keeps today's key while the store is unset.

const node = (id: string): GraphNodeV2 => ({ id, title: id, sector: 'knowledge', scope: 'team', importance: 1, accessCount: 0, pinned: false, createdAt: '', neighborCount: 0 })
const graphOf = (team: string | null): FullGraphV2Response => ({
  nodes: [node(`m-${team ?? 'none'}`)],
  edges: [],
  stats: { totalNodes: 1, totalEdges: 0 },
})

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const keys = () => client.getQueryCache().findAll({ queryKey: queryKeys.memoriesV2.graph() }).map((q) => q.queryKey)
  return { client, wrapper, keys }
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))
const ids = (data: FullGraphV2Response | undefined) => data?.nodes.map((n) => n.id)

beforeEach(() => {
  vi.clearAllMocks()
  // The X-Team-Id header follows the selected team: each call answers with that team's graph.
  graphService.getFullGraph.mockImplementation(async () => graphOf(teamScopeStore.getState().teamId))
  graphService.getMemoryContent.mockResolvedValue({ content: 'x' })
})

describe('useMemoryGraphV2 team scope (ALY-156 AC-09)', () => {
  it("keeps today's exact key while the store is unset", async () => {
    const { wrapper, keys } = setup()
    const { result } = renderHook(() => useMemoryGraphV2(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(keys()).toStrictEqual([['memories-v2', 'graph']])
    expect(graphService.getFullGraph).toHaveBeenCalledTimes(1)
  })

  it('keys the graph by the ready team, never under the unscoped key', async () => {
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper, keys } = setup()
    const { result } = renderHook(() => useMemoryGraphV2(), { wrapper })
    await waitFor(() => expect(ids(result.current.data)).toEqual(['m-team-a']))
    expect(keys()).toStrictEqual([['memories-v2', 'graph', 'team-a']])
    expect(client.getQueryData(queryKeys.memoriesV2.graph())).toBeUndefined()
  })

  it('sends nothing while the team is pending, then requests the ready team', async () => {
    teamScopeStore.setPending()
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useMemoryGraphV2(), { wrapper })
    await settle()
    expect(graphService.getFullGraph).not.toHaveBeenCalled()
    expect(result.current.isPending).toBe(true)
    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(ids(result.current.data)).toEqual(['m-team-a']))
    expect(graphService.getFullGraph).toHaveBeenCalledTimes(1)
    expect(ids(client.getQueryData(queryKeys.memoriesV2.graph('team-a')))).toEqual(['m-team-a'])
    expect(client.getQueryData(queryKeys.memoriesV2.graph())).toBeUndefined()
  })

  it("refetches under team B's key on a switch and keeps A's graph in A's key", async () => {
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useMemoryGraphV2(), { wrapper })
    await waitFor(() => expect(ids(result.current.data)).toEqual(['m-team-a']))
    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(ids(result.current.data)).toEqual(['m-team-b']))
    expect(graphService.getFullGraph).toHaveBeenCalledTimes(2)
    expect(ids(client.getQueryData(queryKeys.memoriesV2.graph('team-a')))).toEqual(['m-team-a'])
    expect(ids(client.getQueryData(queryKeys.memoriesV2.graph('team-b')))).toEqual(['m-team-b'])
  })

  it('the prefix invalidations memoriesV2.all and memoriesV2.graph() still refetch the team graph', async () => {
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useMemoryGraphV2(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.memoriesV2.all }))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.memoriesV2.graph() }))
    expect(graphService.getFullGraph).toHaveBeenCalledTimes(3)
  })

  it('the memory content stays keyed by the memory id alone', async () => {
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useMemoryContentV2('m1'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(client.getQueryData(['memories-v2', 'content', 'm1'])).toEqual({ content: 'x' })
  })
})
