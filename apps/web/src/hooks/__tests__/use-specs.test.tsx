import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { renderHook, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { SpecFilterDto } from '@/types/projects.types'

const mockSpecService = { list: vi.fn(), get: vi.fn(), create: vi.fn(), update: vi.fn(), transition: vi.fn() }
vi.mock('@/services/spec.service', () => ({ specService: mockSpecService }))

const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() }
vi.mock('sonner', () => ({ toast }))

const { useSpecs, useSpecTransition, useCreateSpec, useUpdateSpec, optimisticSpecTarget } = await import('@/hooks/use-specs')

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { queryClient, invalidate, wrapper }
}

beforeEach(() => vi.clearAllMocks())

describe('use-specs', () => {
  it('saving content updates the side panel coverage at once (optimistic) and refetches coverage + anchors', async () => {
    const { wrapper, queryClient, invalidate } = setup()
    queryClient.setQueryData(queryKeys.specs.coverage('ALY-8'), {
      covered: [{ anchor: 'AC-01', text: 'old', task_keys: ['ALY-8.1'] }],
      uncovered: [],
      tasks_without_refs: [],
      deprecated_refs: [],
    })
    mockSpecService.update.mockResolvedValueOnce({ id: 's8', key: 'ALY-8', content: 'x', current_version: 2 })
    const { result } = renderHook(() => useUpdateSpec(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({
        idOrKey: 'ALY-8',
        dto: { base_version: 1, content: '## Acceptance criteria\n\n- [AC-01] new text\n- [AC-02] added\n' },
      })
    })
    const coverage = queryClient.getQueryData<{ covered: { anchor: string; text: string }[]; uncovered: { anchor: string }[] }>(
      queryKeys.specs.coverage('ALY-8'),
    )
    expect(coverage?.covered).toEqual([{ anchor: 'AC-01', text: 'new text', task_keys: ['ALY-8.1'] }])
    expect(coverage?.uncovered.map((u) => u.anchor)).toEqual(['AC-02'])
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.specs.coverage('ALY-8') })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.specs.anchors('ALY-8') })
  })

  it('useSpecs passes toggles to the service', async () => {
    mockSpecService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const filters = { project_id: 'ALY', include_done: true, include_cancelled: false }
    const { result } = renderHook(() => useSpecs(filters), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockSpecService.list).toHaveBeenCalledWith(filters)
  })

  it('optimistic targets', () => {
    expect(optimisticSpecTarget('draft', 'submit')).toBe('in_review')
    expect(optimisticSpecTarget('in_review', 'back-to-draft')).toBe('draft')
    expect(optimisticSpecTarget('in_review', 'approve')).toBeNull()
    expect(optimisticSpecTarget('cancelled', 'reopen')).toBe('draft')
    expect(optimisticSpecTarget('done', 'reopen')).toBe('in_progress')
  })

  it('transition moves the card optimistically and invalidates the cascade', async () => {
    const { wrapper, queryClient, invalidate } = setup()
    const key = queryKeys.specs.list({ project_id: 'ALY' })
    queryClient.setQueryData(key, [{ id: 's1', key: 'ALY-1', status: 'draft' }])
    let resolve: (v: unknown) => void = () => {}
    mockSpecService.transition.mockReturnValueOnce(new Promise((r) => (resolve = r)))
    const { result } = renderHook(() => useSpecTransition(), { wrapper })
    act(() => {
      result.current.mutate({ idOrKey: 'ALY-1', action: 'submit', from: 'draft' })
    })
    await waitFor(() => expect(queryClient.getQueryData<{ status: string }[]>(key)?.[0].status).toBe('in_review'))
    await act(async () => {
      resolve({
        spec: { key: 'ALY-1' },
        transition: { action: 'submit', from: 'draft', to: 'in_review' },
        warnings: { uncovered_acs: ['AC-02'] },
      })
    })
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['specs'] }))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['epics'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['projects'] })
    expect(toast.info).toHaveBeenCalledWith('Uncovered acceptance criteria: AC-02')
  })

  it('rolls back on error and shows the API message', async () => {
    const { wrapper, queryClient } = setup()
    const key = queryKeys.specs.list({ project_id: 'ALY' })
    queryClient.setQueryData(key, [{ id: 's1', key: 'ALY-1', status: 'draft' }])
    const { AxiosError } = await import('axios')
    const err = new AxiosError('fail')
    err.response = {
      status: 422,
      data: { error: { message: { code: 'SPEC_HAS_OPEN_ITEMS', message: 'spec has open items: Q-01' } } },
    } as never
    mockSpecService.transition.mockRejectedValueOnce(err)
    const { result } = renderHook(() => useSpecTransition(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ idOrKey: 'ALY-1', action: 'submit', from: 'draft' }).catch(() => undefined)
    })
    expect(queryClient.getQueryData<{ status: string }[]>(key)?.[0].status).toBe('draft')
    // Known codes show friendly copy, never the raw backend string.
    expect(toast.error).toHaveBeenCalledWith('Resolve the open items before sending this spec for review.', expect.anything())
  })

  it('create toasts the new key', async () => {
    mockSpecService.create.mockResolvedValueOnce({ key: 'ALY-9' })
    const { wrapper } = setup()
    const { result } = renderHook(() => useCreateSpec(), { wrapper })
    await act(() => result.current.mutateAsync({ project_id: 'ALY', title: 'x' }))
    expect(toast.success).toHaveBeenCalledWith('Spec ALY-9 created')
  })
})

// ALY-156: lists take the active team unless addressed, explicit or allTeams (D-03, D-16, D-04).
describe('useSpecs team scope', () => {
  // Implementations survive vi.clearAllMocks: start each case from a clean list mock.
  beforeEach(() => {
    mockSpecService.list.mockReset()
  })

  const listQueries = (queryClient: QueryClient) => queryClient.getQueryCache().findAll({ queryKey: queryKeys.specs.lists() })
  const listKeys = (queryClient: QueryClient) => listQueries(queryClient).map((q) => q.queryKey)
  const wait = () => new Promise((r) => setTimeout(r, 20))

  it('sends and keys team A when the team is ready (AC-01)', async () => {
    teamScopeStore.setReady('team-a', true)
    mockSpecService.list.mockResolvedValueOnce([{ id: 's1' }])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useSpecs({ status: 'in_review', owner_id: 'me' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockSpecService.list).toHaveBeenCalledWith({ status: 'in_review', owner_id: 'me', team_id: 'team-a' })
    expect(listKeys(queryClient)).toStrictEqual([
      queryKeys.specs.list({ status: 'in_review', owner_id: 'me', team_id: 'team-a' }),
    ])
  })

  it.each<[string, SpecFilterDto]>([
    ['project_id', { project_id: 'p1', include_done: true }],
    ['epic_id', { epic_id: 'e1' }],
    ['an empty project_id', { project_id: '' }],
  ])('never adds the team to a list addressed by %s', async (_label, filters) => {
    teamScopeStore.setReady('team-a', true)
    mockSpecService.list.mockResolvedValueOnce([])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useSpecs(filters), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockSpecService.list.mock.calls[0][0]).toStrictEqual(filters)
    expect(listKeys(queryClient)).toStrictEqual([queryKeys.specs.list(filters as Record<string, unknown>)])
  })

  it('keeps an explicit team_id', async () => {
    teamScopeStore.setReady('team-a', true)
    mockSpecService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useSpecs({ team_id: 'team-b', q: 'auth' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockSpecService.list.mock.calls[0][0]).toStrictEqual({ team_id: 'team-b', q: 'auth' })
  })

  it('sends no team with allTeams', async () => {
    teamScopeStore.setReady('team-a', true)
    mockSpecService.list.mockResolvedValueOnce([])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useSpecs({ status: 'in_review' }, { allTeams: true }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockSpecService.list.mock.calls[0][0]).toStrictEqual({ status: 'in_review' })
    expect(listKeys(queryClient)).toStrictEqual([queryKeys.specs.list({ status: 'in_review' })])
  })

  it('sends no request while the team is pending, then requests the ready team (AC-17, D-16)', async () => {
    teamScopeStore.setPending()
    mockSpecService.list.mockResolvedValueOnce([{ id: 's1' }])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useSpecs({ status: 'in_review' }), { wrapper })
    await wait()
    expect(mockSpecService.list).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe('idle')
    expect(listQueries(queryClient).every((q) => q.state.data === undefined)).toBe(true)
    expect(listKeys(queryClient).some((k) => 'team_id' in (k[2] as object))).toBe(false)

    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 's1' }]))
    expect(mockSpecService.list).toHaveBeenCalledTimes(1)
    expect(mockSpecService.list).toHaveBeenCalledWith({ status: 'in_review', team_id: 'team-a' })
  })

  it.each<[string, SpecFilterDto, { allTeams?: boolean }]>([
    ['an addressed list', { project_id: 'p1' }, {}],
    ['an explicit team', { team_id: 'team-b' }, {}],
    ['an allTeams list', { status: 'in_review' }, { allTeams: true }],
  ])('does not hold back %s while the team is pending', async (_label, filters, options) => {
    teamScopeStore.setPending()
    mockSpecService.list.mockResolvedValueOnce([])
    const { wrapper } = setup()
    const { result } = renderHook(() => useSpecs(filters, options), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockSpecService.list.mock.calls[0][0]).toStrictEqual(filters)
  })

  it('with the team unset sends exactly today\'s params and key (AC-17)', async () => {
    mockSpecService.list.mockResolvedValueOnce([])
    const { wrapper, queryClient } = setup()
    const { result } = renderHook(() => useSpecs({ status: 'in_review', owner_id: 'me' }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockSpecService.list.mock.calls[0][0]).toStrictEqual({ status: 'in_review', owner_id: 'me' })
    expect(listKeys(queryClient)).toStrictEqual([['specs', 'list', { status: 'in_review', owner_id: 'me' }]])
  })

  it('a single-team user sees the same rows, requested with the only team (AC-12)', async () => {
    teamScopeStore.setReady('only-team', true)
    const rows = [{ id: 's1', key: 'ALY-1' }]
    mockSpecService.list.mockResolvedValueOnce(rows)
    const { wrapper } = setup()
    const { result } = renderHook(() => useSpecs({ status: 'in_review' }), { wrapper })
    await waitFor(() => expect(result.current.data).toEqual(rows))
    expect(mockSpecService.list).toHaveBeenCalledWith({ status: 'in_review', team_id: 'only-team' })
  })

  it('keepPrevious never shows team A rows while team B loads (AC-13, BR-04)', async () => {
    teamScopeStore.setReady('team-a', true)
    const rowsA = [{ id: 'a1' }]
    mockSpecService.list.mockResolvedValueOnce(rowsA)
    const { wrapper } = setup()
    const seen: unknown[] = []
    const { result } = renderHook(
      () => {
        const query = useSpecs({ status: 'in_review' }, { keepPrevious: true })
        seen.push(query.data)
        return query
      },
      { wrapper },
    )
    await waitFor(() => expect(result.current.data).toEqual(rowsA))
    let resolveB: (v: unknown) => void = () => {}
    mockSpecService.list.mockReturnValueOnce(new Promise((r) => (resolveB = r)))
    const switchedAt = seen.length
    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(mockSpecService.list).toHaveBeenLastCalledWith({ status: 'in_review', team_id: 'team-b' }))
    expect(result.current.data).toBeUndefined()
    await act(async () => resolveB([{ id: 'b1' }]))
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'b1' }]))
    expect(seen.slice(switchedAt)).not.toContainEqual(rowsA)
  })

  it('keepPrevious still keeps the previous rows within the same team', async () => {
    teamScopeStore.setReady('team-a', true)
    const rows = [{ id: 'a1' }]
    mockSpecService.list.mockResolvedValueOnce(rows)
    const { wrapper } = setup()
    const { result, rerender } = renderHook(({ filters }) => useSpecs(filters, { keepPrevious: true }), {
      wrapper,
      initialProps: { filters: { status: 'in_review', sort: 'key' } as SpecFilterDto },
    })
    await waitFor(() => expect(result.current.data).toEqual(rows))
    mockSpecService.list.mockReturnValueOnce(new Promise(() => {}))
    rerender({ filters: { status: 'in_review', sort: '-key' } })
    expect(result.current.data).toEqual(rows)
    expect(result.current.isPlaceholderData).toBe(true)
    await waitFor(() =>
      expect(mockSpecService.list).toHaveBeenLastCalledWith({ status: 'in_review', sort: '-key', team_id: 'team-a' }),
    )
  })

  it.each<[string, SpecFilterDto, { allTeams?: boolean }]>([
    ['an addressed list', { project_id: 'p1' }, {}],
    ['an allTeams list', { status: 'in_review' }, { allTeams: true }],
  ])('keepPrevious still works for %s on a filter change with a ready team', async (_label, base, options) => {
    teamScopeStore.setReady('team-a', true)
    const rows = [{ id: 'x1' }]
    mockSpecService.list.mockResolvedValueOnce(rows)
    const { wrapper } = setup()
    const { result, rerender } = renderHook(
      ({ filters }) => useSpecs(filters, { keepPrevious: true, ...options }),
      { wrapper, initialProps: { filters: { ...base, sort: 'key' } as SpecFilterDto } },
    )
    await waitFor(() => expect(result.current.data).toEqual(rows))
    mockSpecService.list.mockReturnValueOnce(new Promise(() => {}))
    rerender({ filters: { ...base, sort: '-key' } })
    expect(result.current.data).toEqual(rows)
    expect(result.current.isPlaceholderData).toBe(true)
  })
})
