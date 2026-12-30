import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { kbService } from '@/services/kb.service'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import { getKbRailVisible, setKbRailVisible } from '@/lib/kb-local-prefs'
import type { KbTree } from '@/types/kb.types'
import {
  useDeleteKbNode,
  useKbFavourites,
  useKbPrefsScope,
  useKbRecents,
  useKbSpaceList,
  useKbTreeData,
  useMoveKbNode,
  useRecordKbRecent,
} from '../kb-queries'
import { kbCodedError, kbWrapper, makeKbPage, makeKbSpace, makeKbTree, makeKbTreeNode, makeQueryClient } from './harness'

vi.mock('@/contexts/auth.context', () => ({
  useOptionalAuth: () => ({ tenant: { id: 't1' }, user: { id: 'u1' } }),
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), movePage: vi.fn(), deletePage: vi.fn() } }
})

const svc = vi.mocked(kbService)

beforeEach(() => {
  localStorage.clear()
  svc.spaces.mockReset()
  svc.tree.mockReset()
  svc.movePage.mockReset()
  svc.deletePage.mockReset()
})

describe('kb-queries (single owner of KB data hooks)', () => {
  it('useKbSpaceList and useKbTreeData read through kbService under queryKeys.kb', async () => {
    const client = makeQueryClient()
    svc.spaces.mockResolvedValue([makeKbSpace()])
    svc.tree.mockResolvedValue(makeKbTree([makeKbTreeNode('a')]))
    const spaces = renderHook(() => useKbSpaceList(), { wrapper: kbWrapper('/kb', client) })
    const tree = renderHook(() => useKbTreeData('ALY'), { wrapper: kbWrapper('/kb', client) })
    await waitFor(() => expect(spaces.result.current.data).toHaveLength(1))
    await waitFor(() => expect(tree.result.current.data?.nodes).toHaveLength(1))
    expect(client.getQueryData(queryKeys.kb.spaces())).toBeTruthy()
    expect(client.getQueryData(queryKeys.kb.tree('ALY'))).toBeTruthy()
  })

  it("useKbSpaceList(addressedKey) is the selected team's list plus the addressed space of another team (ALY-156 AC-18)", async () => {
    const client = makeQueryClient()
    const own = makeKbSpace()
    const other = makeKbSpace({ id: 'space-bea', key: 'SHO', name: 'Shop', project_key: 'SHO' })
    svc.spaces.mockImplementation(async (query) => (query?.team_id ? [own] : [own, other]))
    teamScopeStore.setReady('team-a', true)
    const spaces = renderHook(() => useKbSpaceList('SHO'), { wrapper: kbWrapper('/kb/SHO', client) })
    await waitFor(() => expect(spaces.result.current.isSuccess).toBe(true))
    expect(spaces.result.current.data?.map((s) => s.key)).toEqual(['ALY', 'SHO'])
    expect(svc.spaces.mock.calls).toEqual([[{ team_id: 'team-a' }], []])
    expect(client.getQueryData(queryKeys.kb.spaces('team-a'))).toEqual([own])
  })

  it('does not fetch a tree without a space key', () => {
    renderHook(() => useKbTreeData(undefined), { wrapper: kbWrapper() })
    expect(svc.tree).not.toHaveBeenCalled()
  })

  it('useKbFavourites toggles by short id and useKbRecents reads the stored list', async () => {
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['klmnopqrst']))
    const fav = renderHook(() => useKbFavourites(), { wrapper: kbWrapper() })
    const recent = renderHook(() => useKbRecents(), { wrapper: kbWrapper() })
    expect(fav.result.current.ids).toEqual([])
    expect(recent.result.current).toEqual(['klmnopqrst'])
    act(() => {
      fav.result.current.toggle('abcdefghij')
    })
    await waitFor(() => expect(fav.result.current.ids).toEqual(['abcdefghij']))
    expect(fav.result.current.isFavourite('abcdefghij')).toBe(true)
  })

  it('useMoveKbNode applies the order optimistically and restores the snapshot on failure without toasting', async () => {
    const client = makeQueryClient()
    const tree: KbTree = makeKbTree([
      makeKbTreeNode('a', { position: 'a0' }),
      makeKbTreeNode('b', { position: 'a1' }),
    ])
    client.setQueryData(queryKeys.kb.tree('ALY'), tree)
    svc.movePage.mockRejectedValue(kbCodedError('stale', 409, 'KB_STALE_REVISION'))
    const { result } = renderHook(() => useMoveKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    let rejected: unknown
    await act(async () => {
      rejected = await result.current.mutateAsync({ page: 'b', parent: null, before: 'a' }).catch((e: unknown) => e)
    })
    expect(rejected).toMatchObject({ code: 'KB_STALE_REVISION' })
    expect(svc.movePage).toHaveBeenCalledWith('b', { parent: null, before: 'a' })
    expect(client.getQueryData<KbTree>(queryKeys.kb.tree('ALY'))?.nodes.map((n) => n.position)).toEqual(['a0', 'a1'])
  })

  it('useMoveKbNode keeps the local result on success and invalidates nothing, deferred or not (ALY-253 AC-15)', async () => {
    const client = makeQueryClient()
    client.setQueryData(queryKeys.kb.tree('ALY'), makeKbTree([makeKbTreeNode('a', { position: 'a0' }), makeKbTreeNode('b', { position: 'a1' })]))
    svc.movePage.mockResolvedValue({ id: 'b', version: 2, revision: 2, updated_at: 'x' } as never)
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const { result } = renderHook(() => useMoveKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await result.current.mutateAsync({ page: 'b', parent: null, before: 'a', deferInvalidate: true })
    })
    expect(svc.movePage).toHaveBeenCalledWith('b', { parent: null, before: 'a' })
    await act(async () => {
      await result.current.mutateAsync({ page: 'b', parent: null, before: 'a' })
    })
    expect(invalidate).not.toHaveBeenCalled()
    expect(client.getQueryData<KbTree>(queryKeys.kb.tree('ALY'))?.nodes.find((n) => n.id === 'b')?.position).toBe('000000')
  })
})

describe('useDeleteKbNode deferInvalidate (bulk Trash invalidates once, ALY-161.5)', () => {
  it('refreshes only the trash when settled (never the tree, ALY-253 AC-16), nothing when the hook defers it', async () => {
    const client = makeQueryClient()
    client.setQueryData(queryKeys.kb.tree('ALY'), makeKbTree([makeKbTreeNode('a'), makeKbTreeNode('b')]))
    svc.deletePage.mockResolvedValue({ id: 'a', deleted_count: 1, delete_batch_id: 'b1' })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const deferred = renderHook(() => useDeleteKbNode('ALY', { deferInvalidate: true }), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await deferred.result.current.mutateAsync('a')
    })
    expect(invalidate).not.toHaveBeenCalled()
    const plain = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await plain.result.current.mutateAsync('b')
    })
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.kb.trash('ALY') })
  })
})

// ALY-118.6 (AC-08, AC-09, BR-02, BR-07, D-05): deleting a page purges its page queries and local ids.
describe('useDeleteKbNode purges deleted pages (QA-024)', () => {
  const RECENT = 'allye:kb:recent:t1:u1'
  const FAV = 'allye:kb:favourites:t1:u1'
  const OTHER_RECENT = 'allye:kb:recent:t1:u2'
  const nodes = () => [
    makeKbTreeNode('a', { has_children: true, position: 'a0' }),
    makeKbTreeNode('a1', { parent_id: 'a', position: 'a0' }),
    makeKbTreeNode('b', { position: 'a1' }),
  ]
  const shortOf = (id: string) => id.padEnd(10, 'x').slice(0, 10)
  const seed = () => {
    const client = makeQueryClient()
    client.setQueryData(queryKeys.kb.tree('ALY'), makeKbTree(nodes()))
    for (const n of nodes()) {
      const page = makeKbPage({ id: n.id, short_id: n.short_id })
      client.setQueryData(queryKeys.kb.page(n.id), page)
      client.setQueryData(queryKeys.kb.page(n.short_id), page)
    }
    localStorage.setItem(RECENT, JSON.stringify([shortOf('b'), shortOf('a1'), shortOf('a')]))
    localStorage.setItem(FAV, JSON.stringify([shortOf('a'), shortOf('b')]))
    localStorage.setItem(OTHER_RECENT, JSON.stringify([shortOf('a'), shortOf('b')]))
    return client
  }
  const ids = (key: string) => JSON.parse(localStorage.getItem(key) ?? '[]') as string[]

  it('removes the page queries (uuid and short id, root and subtree) and the ids of the current scope on success', async () => {
    const client = seed()
    svc.deletePage.mockResolvedValue(undefined as never)
    const { result } = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await result.current.mutateAsync('a')
    })
    for (const id of ['a', 'a1']) {
      expect(client.getQueryData(queryKeys.kb.page(id))).toBeUndefined()
      expect(client.getQueryData(queryKeys.kb.page(shortOf(id)))).toBeUndefined()
    }
    expect(client.getQueryData(queryKeys.kb.page('b'))).toBeDefined()
    expect(client.getQueryData(queryKeys.kb.page(shortOf('b')))).toBeDefined()
    expect(ids(RECENT)).toEqual([shortOf('b')])
    expect(ids(FAV)).toEqual([shortOf('b')])
    // Another scope's lists are never touched.
    expect(ids(OTHER_RECENT)).toEqual([shortOf('a'), shortOf('b')])
  })

  it('resolves a short id argument to the whole subtree', async () => {
    const client = seed()
    svc.deletePage.mockResolvedValue(undefined as never)
    const { result } = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await result.current.mutateAsync(shortOf('a'))
    })
    expect(client.getQueryData(queryKeys.kb.page('a1'))).toBeUndefined()
    expect(ids(RECENT)).toEqual([shortOf('b')])
  })

  it('purges the short id of a page and its cached children when no tree is cached (QA-024, ALY-160.3)', async () => {
    const client = makeQueryClient()
    const root = makeKbPage({ id: 'a', short_id: shortOf('a') })
    const child = makeKbPage({ id: 'a1', short_id: shortOf('a1'), parent_id: 'a' })
    const other = makeKbPage({ id: 'b', short_id: shortOf('b') })
    client.setQueryData(queryKeys.kb.page(root.short_id), root)
    client.setQueryData(queryKeys.kb.page(child.short_id), child)
    client.setQueryData(queryKeys.kb.page(other.short_id), other)
    localStorage.setItem(RECENT, JSON.stringify([shortOf('b'), shortOf('a1'), shortOf('a')]))
    localStorage.setItem(FAV, JSON.stringify([shortOf('a'), shortOf('b')]))
    svc.deletePage.mockResolvedValue(undefined as never)
    const { result } = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await result.current.mutateAsync('a')
    })
    expect(ids(RECENT)).toEqual([shortOf('b')])
    expect(ids(FAV)).toEqual([shortOf('b')])
    expect(client.getQueryData(queryKeys.kb.page(shortOf('a1')))).toBeUndefined()
    expect(client.getQueryData(queryKeys.kb.page(shortOf('b')))).toBeDefined()
  })

  it('keeps the page queries and the stored ids when the DELETE fails', async () => {
    const client = seed()
    svc.deletePage.mockRejectedValue(kbCodedError('boom', 500, null))
    const { result } = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await result.current.mutateAsync('a').catch(() => undefined)
    })
    expect(client.getQueryData(queryKeys.kb.page('a'))).toBeDefined()
    expect(client.getQueryData(queryKeys.kb.page(shortOf('a1')))).toBeDefined()
    expect(ids(RECENT)).toEqual([shortOf('b'), shortOf('a1'), shortOf('a')])
    expect(ids(FAV)).toEqual([shortOf('a'), shortOf('b')])
  })

  it('is idempotent: deleting again and a storage event leave the lists as they are', async () => {
    const client = seed()
    svc.deletePage.mockResolvedValue(undefined as never)
    const { result } = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await result.current.mutateAsync('a')
    })
    await act(async () => {
      await result.current.mutateAsync('a')
      window.dispatchEvent(new StorageEvent('storage', { key: RECENT }))
    })
    expect(ids(RECENT)).toEqual([shortOf('b')])
    expect(ids(FAV)).toEqual([shortOf('b')])
  })

  it('a visit after the page was restored records it in Recent again', async () => {
    const client = seed()
    svc.deletePage.mockResolvedValue(undefined as never)
    const del = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await del.result.current.mutateAsync('a')
    })
    expect(ids(RECENT)).not.toContain(shortOf('a'))
    renderHook(() => useRecordKbRecent(shortOf('a')), { wrapper: kbWrapper('/kb', client) })
    expect(ids(RECENT)).toEqual([shortOf('a'), shortOf('b')])
  })
})

// ALY-156 (BR-08, AC-07, D-05): recents and favourites follow the team of the team-scope store.
describe('recents and favourites per team (ALY-156 AC-07)', () => {
  const LEGACY_RECENT = 'allye:kb:recent:t1:u1'
  const A_RECENT = 'allye:kb:recent:t1:u1:team-a'
  const A_FAV = 'allye:kb:favourites:t1:u1:team-a'
  const B_RECENT = 'allye:kb:recent:t1:u1:team-b'
  const stored = (key: string) => JSON.parse(localStorage.getItem(key) ?? 'null') as string[] | null

  it("shows the selected team's lists only: A's are not shown under B and come back under A", async () => {
    localStorage.setItem(LEGACY_RECENT, JSON.stringify(['legacyidxx']))
    localStorage.setItem(A_RECENT, JSON.stringify(['recentaaaa']))
    localStorage.setItem(A_FAV, JSON.stringify(['favouritea']))
    teamScopeStore.setReady('team-a', true)
    const recent = renderHook(() => useKbRecents(), { wrapper: kbWrapper() })
    const fav = renderHook(() => useKbFavourites(), { wrapper: kbWrapper() })
    expect(recent.result.current).toEqual(['recentaaaa'])
    expect(fav.result.current.ids).toEqual(['favouritea'])

    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(recent.result.current).toEqual([]))
    expect(fav.result.current.ids).toEqual([])
    act(() => fav.result.current.toggle('favouriteb'))
    await waitFor(() => expect(fav.result.current.ids).toEqual(['favouriteb']))
    expect(stored('allye:kb:favourites:t1:u1:team-b')).toEqual(['favouriteb'])

    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(recent.result.current).toEqual(['recentaaaa']))
    expect(fav.result.current.ids).toEqual(['favouritea'])
    // The un-suffixed list is neither read nor migrated (D-05).
    expect(stored(LEGACY_RECENT)).toEqual(['legacyidxx'])
  })

  it('records nothing while the team is pending, then records under the ready team', async () => {
    teamScopeStore.setPending()
    const recent = renderHook(() => useKbRecents(), { wrapper: kbWrapper() })
    renderHook(() => useRecordKbRecent('openedpage'), { wrapper: kbWrapper() })
    expect(recent.result.current).toEqual([])
    expect(localStorage.length).toBe(0)

    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(recent.result.current).toEqual(['openedpage']))
    expect(stored(B_RECENT)).toEqual(['openedpage'])
    expect(stored(LEGACY_RECENT)).toBeNull()
  })

  it('keeps the rail visibility on its un-suffixed key whatever the team', () => {
    teamScopeStore.setReady('team-a', true)
    const scope = renderHook(() => useKbPrefsScope(), { wrapper: kbWrapper() })
    expect(scope.result.current).toEqual({ tenantId: 't1', userId: 'u1', teamId: 'team-a' })
    setKbRailVisible(scope.result.current, false)
    expect(localStorage.getItem('allye:kb:rail:t1:u1')).toBe('hidden')
    act(() => teamScopeStore.setPending())
    expect(scope.result.current.teamId).toBeNull()
    expect(getKbRailVisible(scope.result.current)).toBe(false)
  })
})
