import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { queryKeys } from '@/lib/query-keys'

vi.mock('@/services/memory.service', () => ({
  memoryService: {
    list: vi.fn().mockResolvedValue([]),
    getById: vi.fn().mockResolvedValue({ id: '1', title: 'Memory' }),
    create: vi.fn().mockResolvedValue({ id: '1', title: 'New Memory' }),
    update: vi.fn().mockResolvedValue({ id: '1', title: 'Updated Memory' }),
    delete: vi.fn().mockResolvedValue(undefined),
    listPage: vi.fn().mockResolvedValue({ rows: [], total: 0 }),
    getTags: vi.fn().mockResolvedValue(['tag1', 'tag2']),
  },
}))

import { memoryService } from '@/services/memory.service'
import {
  useMemories,
  useCreateMemory,
  useUpdateMemory,
  useDeleteMemory,
  useMemoryTags,
  useMemoriesReader,
  useMemoryReaderDetail,
  useMemoryReaderTags,
} from '@/hooks/use-memories'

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

describe('use-memories', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useMemories', () => {
    it('fetches memories list', async () => {
      const mockList = [{ id: '1', title: 'Mem 1' }]
      vi.mocked(memoryService.list).mockResolvedValueOnce(mockList as unknown as Awaited<ReturnType<typeof memoryService.list>>)

      const { result } = renderHook(() => useMemories(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(memoryService.list).toHaveBeenCalledWith({})
      expect(result.current.data).toEqual(mockList)
    })

    it('passes filters to service', async () => {
      vi.mocked(memoryService.list).mockResolvedValueOnce([])

      const filters = { search: 'long' }
      renderHook(() => useMemories(filters), { wrapper: createWrapper() })

      await waitFor(() => expect(memoryService.list).toHaveBeenCalledWith(filters))
    })
  })

  describe('useCreateMemory', () => {
    it('creates a memory and calls the service', async () => {
      const created = { id: '2', title: 'Created' }
      vi.mocked(memoryService.create).mockResolvedValueOnce(created as unknown as Awaited<ReturnType<typeof memoryService.create>>)

      const { result } = renderHook(() => useCreateMemory(), { wrapper: createWrapper() })

      let response: unknown
      await act(async () => {
        response = await result.current.mutateAsync({ title: 'Created', content: 'Test' })
      })

      expect(memoryService.create).toHaveBeenCalledWith({ title: 'Created', content: 'Test' })
      expect(response).toEqual(created)
    })
  })

  describe('useUpdateMemory', () => {
    it('updates a memory and calls the service', async () => {
      const updated = { id: '1', title: 'Updated' }
      vi.mocked(memoryService.update).mockResolvedValueOnce(updated as unknown as Awaited<ReturnType<typeof memoryService.update>>)

      const { result } = renderHook(() => useUpdateMemory(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({ id: '1', data: { title: 'Updated' } })
      })

      expect(memoryService.update).toHaveBeenCalledWith('1', { title: 'Updated' })
    })

    describe('current importance resolution (v1 callers without current)', () => {
      function setup() {
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
        const wrapper = ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        )
        const hook = renderHook(() => useUpdateMemory(), { wrapper })
        return { queryClient, hook }
      }
      const run = async (hook: ReturnType<typeof setup>['hook'], vars: Parameters<typeof hook.result.current.mutateAsync>[0]) => {
        await act(async () => {
          await hook.result.current.mutateAsync(vars)
        })
      }

      it('resolves current from the detail cache', async () => {
        const { queryClient, hook } = setup()
        queryClient.setQueryData(queryKeys.memories.detail('1'), { id: '1', importance: 'low' })
        await run(hook, { id: '1', data: { importance: 'high' } })
        expect(memoryService.update).toHaveBeenCalledWith('1', { importance: 'high' }, undefined, 'low')
      })

      it('resolves current from a list cache (before the optimistic patch)', async () => {
        const { queryClient, hook } = setup()
        queryClient.setQueryData(queryKeys.memories.list({}), [
          { id: '2', importance: 'high' },
          { id: '1', importance: 'critical' },
        ])
        await run(hook, { id: '1', data: { importance: 'medium' } })
        expect(memoryService.update).toHaveBeenCalledWith('1', { importance: 'medium' }, undefined, 'critical')
      })

      it('sends no current on a cache miss', async () => {
        const { hook } = setup()
        await run(hook, { id: '1', data: { importance: 'high' } })
        expect(memoryService.update).toHaveBeenCalledWith('1', { importance: 'high' })
      })

      it('lets an explicit current win over the caches', async () => {
        const { queryClient, hook } = setup()
        queryClient.setQueryData(queryKeys.memories.detail('1'), { id: '1', importance: 'low' })
        await run(hook, { id: '1', data: { importance: 'high' }, current: 'medium' })
        expect(memoryService.update).toHaveBeenCalledWith('1', { importance: 'high' }, undefined, 'medium')
      })

      it('passes current equal to the new importance so the service sends nothing', async () => {
        const { queryClient, hook } = setup()
        queryClient.setQueryData(queryKeys.memories.detail('1'), { id: '1', importance: 'high' })
        await run(hook, { id: '1', data: { importance: 'high' } })
        expect(memoryService.update).toHaveBeenCalledWith('1', { importance: 'high' }, undefined, 'high')
      })
    })

    it('forwards current importance to the service', async () => {
      const { result } = renderHook(() => useUpdateMemory(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync({
          id: '1',
          data: { importance: 'high' },
          current: 'low',
        })
      })

      expect(memoryService.update).toHaveBeenCalledWith('1', { importance: 'high' }, undefined, 'low')
    })

    // ALY-135.3 (AC-03, D-04): an optional ifMatch, additive; v1 callers never pass it.
    describe('ifMatch (ALY-135.3)', () => {
      const ISO = '2026-10-19T12:34:56.789Z'

      it('passes ifMatch to the service as the If-Match value, with the current importance', async () => {
        const { result } = renderHook(() => useUpdateMemory(), { wrapper: createWrapper() })
        await act(async () => {
          await result.current.mutateAsync({ id: '1', data: { content: 'x' }, current: 'high', ifMatch: ISO })
        })
        expect(vi.mocked(memoryService.update).mock.calls).toEqual([['1', { content: 'x' }, ISO, 'high']])
      })

      it('passes ifMatch without a current importance when none is known', async () => {
        const { result } = renderHook(() => useUpdateMemory(), { wrapper: createWrapper() })
        await act(async () => {
          await result.current.mutateAsync({ id: '1', data: { content: 'x' }, ifMatch: ISO })
        })
        expect(vi.mocked(memoryService.update).mock.calls).toEqual([['1', { content: 'x' }, ISO]])
      })

      it('v1 callers without ifMatch call the service exactly as before', async () => {
        const { result } = renderHook(() => useUpdateMemory(), { wrapper: createWrapper() })
        await act(async () => {
          await result.current.mutateAsync({ id: '1', data: { title: 'Updated' } })
          await result.current.mutateAsync({ id: '1', data: { importance: 'high' }, current: 'low' })
        })
        expect(vi.mocked(memoryService.update).mock.calls).toEqual([
          ['1', { title: 'Updated' }],
          ['1', { importance: 'high' }, undefined, 'low'],
        ])
      })
    })
  })

  describe('useDeleteMemory', () => {
    it('deletes a memory', async () => {
      vi.mocked(memoryService.delete).mockResolvedValueOnce(undefined)

      const { result } = renderHook(() => useDeleteMemory(), { wrapper: createWrapper() })

      await act(async () => {
        await result.current.mutateAsync('1')
      })

      expect(memoryService.delete).toHaveBeenCalledWith('1')
    })
  })

  describe('useMemoryTags', () => {
    it('fetches memory tags', async () => {
      const tags = ['tag1', 'tag2']
      vi.mocked(memoryService.getTags).mockResolvedValueOnce(tags)

      const { result } = renderHook(() => useMemoryTags(), { wrapper: createWrapper() })

      await waitFor(() => expect(result.current.isLoading).toBe(false))

      expect(memoryService.getTags).toHaveBeenCalled()
      expect(result.current.data).toEqual(tags)
    })
  })
})

describe('reader hooks (ALY-127.1)', () => {
  const rows = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `m${from + i}` })) as unknown as Awaited<ReturnType<typeof memoryService.listPage>>['rows']

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.setItem('allye_current_team_id', 'team-a')
  })

  afterEach(() => {
    vi.mocked(memoryService.listPage).mockReset().mockResolvedValue({ rows: [], total: 0 })
    vi.mocked(memoryService.getById).mockReset().mockResolvedValue({ id: '1', title: 'Memory' } as Awaited<ReturnType<typeof memoryService.getById>>)
  })

  it('pages by rows loaded, stops at the header total and dedupes by id when rows shift down', async () => {
    vi.mocked(memoryService.listPage)
      .mockResolvedValueOnce({ rows: rows(0, 50), total: 60 })
      .mockResolvedValueOnce({ rows: rows(49, 11), total: 60 }) // m49 repeated: an insert/edit shifted rows down between pages (a deletion would instead SKIP a row; the next invalidation or refetch heals it)

    const { result } = renderHook(() => useMemoriesReader({ query: 'x' }), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.data?.rows).toHaveLength(50))
    expect(memoryService.listPage).toHaveBeenLastCalledWith({ query: 'x', sort: 'updatedAt', order: 'desc', includeTeam: true, limit: 50, offset: 0 })
    expect(result.current.data?.total).toBe(60)
    expect(result.current.hasNextPage).toBe(true)

    await act(async () => { await result.current.fetchNextPage() })
    expect(memoryService.listPage).toHaveBeenLastCalledWith({ query: 'x', sort: 'updatedAt', order: 'desc', includeTeam: true, limit: 50, offset: 50 })
    await waitFor(() => expect(result.current.data?.rows).toHaveLength(60))
    expect(new Set(result.current.data?.rows.map((r) => r.id)).size).toBe(60)
    expect(result.current.hasNextPage).toBe(false)
  })

  it('defaults sort/order and keeps the key equal to the request', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    vi.mocked(memoryService.listPage).mockResolvedValueOnce({ rows: rows(0, 1), total: 1 })
    const { result } = renderHook(() => useMemoriesReader(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(memoryService.listPage).toHaveBeenCalledWith({ sort: 'updatedAt', order: 'desc', includeTeam: true, limit: 50, offset: 0 })
    expect(queryClient.getQueryData(queryKeys.memories.reader('team-a', { sort: 'updatedAt', order: 'desc' }))).toBeDefined()
  })

  it('stops paging once 10000 rows are loaded (API offset cap)', async () => {
    vi.mocked(memoryService.listPage).mockImplementation(async ({ offset = 0 }) => ({ rows: rows(offset, 50), total: 20000 }))
    const { result } = renderHook(() => useMemoriesReader({ query: 'deep' }), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.hasNextPage).toBe(true))
    for (let i = 0; i < 199; i++) {
      await act(async () => { await result.current.fetchNextPage() })
    }
    await waitFor(() => expect(result.current.data?.rows).toHaveLength(10000))
    expect(result.current.hasNextPage).toBe(false)
    expect(memoryService.listPage).not.toHaveBeenCalledWith(expect.objectContaining({ offset: 10000 }))
  }, 30000)

  it('uses staleTime 30000 and refetchOnWindowFocus true', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useMemoriesReader(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const options = queryClient.getQueryCache().getAll()[0].observers[0].options
    expect(options.staleTime).toBe(30000)
    expect(options.refetchOnWindowFocus).toBe(true)
  })

  it('does not retry the detail on 404/403 but retries other failures', async () => {
    const err = (status: number) => Object.assign(new Error('x'), { response: { status } })
    const queryClient = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    vi.mocked(memoryService.getById).mockRejectedValue(err(404))
    const { result } = renderHook(() => useMemoryReaderDetail('gone'), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 500 })
    expect(memoryService.getById).toHaveBeenCalledTimes(1)
    const retry = queryClient.getQueryCache().getAll()[0].observers[0].options.retry as (c: number, e: unknown) => boolean
    expect(retry(0, err(403))).toBe(false)
    expect(retry(0, err(500))).toBe(true)
    expect(retry(3, err(500))).toBe(false)
  })

  it('falls back to page size when the total is absent', async () => {
    vi.mocked(memoryService.listPage).mockResolvedValueOnce({ rows: rows(0, 50) })
    const { result } = renderHook(() => useMemoriesReader(), { wrapper: createWrapper() })
    await waitFor(() => expect(result.current.data?.rows).toHaveLength(50))
    expect(result.current.data?.total).toBeUndefined()
    expect(result.current.hasNextPage).toBe(true)
  })

  it('keys the reader queries by team id', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(
      () => ({ l: useMemoriesReader(), d: useMemoryReaderDetail('m1'), t: useMemoryReaderTags() }),
      { wrapper },
    )
    await waitFor(() => expect(result.current.d.isSuccess && result.current.t.isSuccess && result.current.l.isSuccess).toBe(true))
    expect(queryClient.getQueryData(queryKeys.memories.readerDetail('team-a', 'm1'))).toBeDefined()
    expect(queryClient.getQueryData(queryKeys.memories.readerTags('team-a'))).toEqual(['tag1', 'tag2'])
    expect(queryClient.getQueryData(queryKeys.memories.readerDetail('team-b', 'm1'))).toBeUndefined()
    expect(memoryService.getById).toHaveBeenCalledWith('m1')
  })

  it('does not fetch the detail without an id', () => {
    renderHook(() => useMemoryReaderDetail(undefined), { wrapper: createWrapper() })
    expect(memoryService.getById).not.toHaveBeenCalled()
  })
})
