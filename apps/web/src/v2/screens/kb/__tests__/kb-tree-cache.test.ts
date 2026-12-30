import { act, renderHook, waitFor } from '@testing-library/react'
import type { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { clearKbLocalPrefs } from '@/lib/kb-local-prefs'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import { kbService } from '@/services/kb.service'
import type { KbTree } from '@/types/kb.types'
import { useCopyKbPage, useCreateKbPageNode } from '../kb-dialog-queries'
import { refreshRestoredPage, loadRestoredPage } from '../kb-history-state'
import { kbExpansion, useKbExpansion } from '../kb-pane-state'
import { patchKbCaches } from '../kb-page-session'
import { useDeleteKbNode, useKbPageEntry, useKbSpaceTrees, useKbTreeData, useMoveKbNode } from '../kb-queries'
import { buildKbSpaceEntries, readKbExpanded } from '../kb-sidebar-state'
import { useKbBulkTrash, usePurgeKbTrashed, useRestoreKbTrashed } from '../kb-trash-queries'
import { insertKbNode, moveKbNodeLocal, patchKbTitle, pruneKbSubtree } from '../kb-tree-cache'
import { kbCodedError, kbWrapper, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, treeAnswers } from './harness'

// ALY-253.2: one whole-space tree request per readable space at open, none afterwards except on failure
// (rollback + that space only), restore/purge/copy (affected spaces only) and a team switch (BR-05, BR-06,
// BR-07, BR-14, AC-02, AC-03, AC-12..AC-17, AC-30, NFR-01). Every test counts kbService.tree calls.

vi.mock('@/contexts/auth.context', () => ({
  useOptionalAuth: () => ({ tenant: { id: 't1' }, user: { id: 'u1' } }),
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      tree: vi.fn(),
      createPage: vi.fn(),
      movePage: vi.fn(),
      deletePage: vi.fn(),
      restorePage: vi.fn(),
      purgePage: vi.fn(),
      copyPage: vi.fn(),
      getPage: vi.fn(),
      trash: vi.fn(),
    },
  }
})

const svc = vi.mocked(kbService)

/** ALY: dec (folder) > adr; road (page). */
const alyNodes = () => [
  makeKbTreeNode('dec', { title: 'Decisions', has_children: true, position: 'a0' }),
  makeKbTreeNode('adr', { title: 'ADR-1', parent_id: 'dec', position: 'a0' }),
  makeKbTreeNode('road', { title: 'Roadmap', position: 'a1' }),
]
const answers = () =>
  treeAnswers({
    _company: makeKbTree([makeKbTreeNode('hb')]),
    ALY: makeKbTree(alyNodes()),
    '~me': makeKbTree([]),
  })

const entries = buildKbSpaceEntries(makeKbSpaceSet())
const calls = (key?: string) => svc.tree.mock.calls.filter(([space]) => key === undefined || space === key).length
const alyTree = (client: QueryClient) => client.getQueryData<KbTree>(queryKeys.kb.tree('ALY')) as KbTree
const node = (client: QueryClient, id: string) => alyTree(client).nodes.find((n) => n.id === id)

/** Opens the KB: the trees of every listed space through `useKbSpaceTrees`, as the pane mounts them. */
async function openKb(client = makeQueryClient()) {
  const view = renderHook(() => useKbSpaceTrees(entries), { wrapper: kbWrapper('/kb', client) })
  await waitFor(() => expect(Object.values(view.result.current).every((q) => q.isSuccess)).toBe(true))
  return { client, view }
}

beforeEach(() => {
  clearKbLocalPrefs()
  teamScopeStore.setReady('team-a', true)
  for (const fn of Object.values(svc)) fn.mockReset()
  svc.tree.mockImplementation(answers())
  svc.trash.mockResolvedValue({ items: [] } as never)
})

describe('pure patches recompute has_children (BR-02, BR-06)', () => {
  const tree = () => makeKbTree(alyNodes())

  it('insertKbNode turns a page parent into a folder and replaces by id', () => {
    const next = insertKbNode(tree(), makeKbTreeNode('new', { parent_id: 'road' }))
    expect(next.nodes.find((n) => n.id === 'road')?.has_children).toBe(true)
    expect(insertKbNode(next, makeKbTreeNode('new', { parent_id: 'road', title: 'Again' })).nodes.filter((n) => n.id === 'new')).toHaveLength(1)
  })

  it('patchKbTitle patches one node and keeps the tree identity when nothing changes', () => {
    const t = tree()
    expect(patchKbTitle(t, 'road', 'Plan').nodes.find((n) => n.id === 'road')?.title).toBe('Plan')
    expect(patchKbTitle(t, 'road', 'Roadmap')).toBe(t)
    expect(patchKbTitle(t, 'missing', 'x')).toBe(t)
  })

  it('moveKbNodeLocal: the old parent left empty is a page again, the new parent a folder', () => {
    const next = moveKbNodeLocal(tree(), { page: 'adr', parent: 'road' })
    expect(next.nodes.find((n) => n.id === 'adr')?.parent_id).toBe('road')
    expect(next.nodes.find((n) => n.id === 'dec')?.has_children).toBe(false)
    expect(next.nodes.find((n) => n.id === 'road')?.has_children).toBe(true)
  })

  it('pruneKbSubtree by id or short id drops the subtree and recomputes the parent', () => {
    const byShort = pruneKbSubtree(tree(), 'adrxxxxxxx')
    expect(byShort.nodes.map((n) => n.id)).toEqual(['dec', 'road'])
    expect(byShort.nodes.find((n) => n.id === 'dec')?.has_children).toBe(false)
    expect(pruneKbSubtree(tree(), 'dec').nodes.map((n) => n.id)).toEqual(['road'])
  })
})

describe('opening the KB (BR-05, AC-02, AC-03, NFR-01)', () => {
  it('requests each listed space tree exactly once, whole (no parent or depth)', async () => {
    await openKb()
    expect(svc.tree.mock.calls).toEqual(expect.arrayContaining([['_company', {}], ['ALY', {}], ['~me', {}]]))
    expect(calls()).toBe(3)
  })

  it('expand, collapse, collapse-all, select (rerender) and a later mount issue no request', async () => {
    const { client, view } = await openKb()
    const expansion = renderHook(() => useKbExpansion(), { wrapper: kbWrapper('/kb', client) })
    act(() => expansion.result.current.toggle('ALY', 'space:ALY'))
    act(() => expansion.result.current.expand('ALY', ['dec']))
    act(() => expansion.result.current.toggle('ALY', 'dec'))
    act(() => expansion.result.current.collapseAll(['_company', 'ALY', '~me']))
    view.rerender()
    const later = renderHook(() => useKbTreeData('ALY'), { wrapper: kbWrapper('/kb/ALY', client) })
    await waitFor(() => expect(later.result.current.isSuccess).toBe(true))
    expect(calls()).toBe(3)
  })

  it('a team switch (all trees removed) refetches every space exactly once (BR-14, AC-30)', async () => {
    const { client, view } = await openKb()
    act(() => {
      teamScopeStore.setReady('team-b', true)
      client.removeQueries({ queryKey: queryKeys.kb.trees() })
    })
    view.rerender()
    await waitFor(() => expect(calls()).toBe(6))
    await waitFor(() => expect(Object.values(view.result.current).every((q) => q.isSuccess)).toBe(true))
    expect(['_company', 'ALY', '~me'].map((key) => calls(key))).toEqual([2, 2, 2])
  })
})

describe('successful local mutations patch the cache and refetch no tree (BR-06, NFR-01)', () => {
  it('create inserts the server node under a page parent (now a folder), expands it, no tree request (AC-13)', async () => {
    const { client } = await openKb()
    svc.createPage.mockResolvedValue({ id: 'new', short_id: 'newxxxxxxx', url_path: '/kb/ALY/n-newxxxxxxx', space_kind: 'project', revision: 1, version: 1, updated_at: 'x' })
    const create = renderHook(() => useCreateKbPageNode(), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await create.result.current.mutateAsync({ space: 'ALY', parent: 'road', title: 'Child' })
    })
    expect(node(client, 'new')).toMatchObject({ short_id: 'newxxxxxxx', parent_id: 'road', title: 'Child', url_path: '/kb/ALY/n-newxxxxxxx' })
    expect(alyTree(client).nodes.filter((n) => n.id.startsWith('kb-temp'))).toEqual([])
    expect(node(client, 'road')?.has_children).toBe(true)
    expect(kbExpansion.isExpanded('ALY', 'road')).toBe(true)
    expect(kbExpansion.isExpanded('ALY', 'space:ALY')).toBe(true)
    await act(async () => {})
    expect(calls()).toBe(3)
  })

  it('a confirmed title patches only the tree that holds the page (AC-14)', async () => {
    const { client } = await openKb()
    const company = client.getQueryData(queryKeys.kb.tree('_company'))
    patchKbCaches(client, 'road', { revision: 2, title: 'Plan' })
    expect(node(client, 'road')?.title).toBe('Plan')
    expect(client.getQueryData(queryKeys.kb.tree('_company'))).toBe(company)
    expect(calls()).toBe(3)
  })

  it('a version restore patches the restored title and refetches no tree', async () => {
    const { client } = await openKb()
    svc.getPage.mockResolvedValue(makeKbPage({ id: 'road', title: 'Restored' }))
    refreshRestoredPage(client, 'road', 'ALY', true)
    await act(async () => {
      await loadRestoredPage(client, 'road')
    })
    expect(node(client, 'road')?.title).toBe('Restored')
    expect(calls()).toBe(3)
  })

  it('a stale version-restore refusal patches the title the refreshed page carries, no tree request', async () => {
    const { client } = await openKb()
    svc.getPage.mockResolvedValue(makeKbPage({ id: 'road', title: 'Roadmap' }))
    const open = renderHook(() => useKbPageEntry('road'), { wrapper: kbWrapper('/kb', client) })
    await waitFor(() => expect(open.result.current.isSuccess).toBe(true))
    svc.getPage.mockResolvedValue(makeKbPage({ id: 'road', title: 'Theirs' }))
    act(() => refreshRestoredPage(client, 'road', 'ALY', false))
    await waitFor(() => expect(node(client, 'road')?.title).toBe('Theirs'))
    expect(calls()).toBe(3)
  })

  it('move keeps the local result and recomputes both parents (AC-15)', async () => {
    const { client } = await openKb()
    svc.movePage.mockResolvedValue({ id: 'adr', revision: 2, version: 2, updated_at: 'x' })
    const move = renderHook(() => useMoveKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await move.result.current.mutateAsync({ page: 'adr', parent: 'road' })
    })
    expect(node(client, 'adr')?.parent_id).toBe('road')
    expect(node(client, 'dec')?.has_children).toBe(false)
    expect(node(client, 'road')?.has_children).toBe(true)
    await act(async () => {})
    expect(calls()).toBe(3)
  })

  it('trash prunes the subtree, refreshes the trash and refetches no tree (AC-16)', async () => {
    const { client } = await openKb()
    svc.deletePage.mockResolvedValue({ id: 'adr', deleted_count: 1, delete_batch_id: 'b1' })
    const spy = vi.spyOn(client, 'invalidateQueries')
    const del = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await del.result.current.mutateAsync('adr')
    })
    expect(alyTree(client).nodes.map((n) => n.id)).toEqual(['dec', 'road'])
    expect(node(client, 'dec')?.has_children).toBe(false)
    const keys = spy.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey))
    expect(keys).toContain(JSON.stringify(queryKeys.kb.trash('ALY')))
    expect(keys.some((key) => key.includes('"tree"'))).toBe(false)
    await act(async () => {})
    expect(calls()).toBe(3)
  })

  it('bulk trash prunes every page and refetches no tree (AC-16)', async () => {
    const { client } = await openKb()
    svc.deletePage.mockImplementation(async (id) => ({ id, deleted_count: 1, delete_batch_id: 'b' }))
    const bulk = renderHook(() => useKbBulkTrash('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await bulk.result.current.trash(['adr', 'road'])
    })
    expect(alyTree(client).nodes.map((n) => n.id)).toEqual(['dec'])
    await act(async () => {})
    expect(calls()).toBe(3)
  })
})

describe('failures roll back and refetch only that space (BR-06, AC-15, AC-16)', () => {
  it('a failed move restores the tree and refetches ALY once', async () => {
    const { client } = await openKb()
    svc.movePage.mockRejectedValue(kbCodedError('stale', 409, 'KB_STALE_REVISION'))
    const move = renderHook(() => useMoveKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await move.result.current.mutateAsync({ page: 'adr', parent: 'road' }).catch(() => undefined)
    })
    await waitFor(() => expect(calls('ALY')).toBe(2))
    expect(node(client, 'adr')?.parent_id).toBe('dec')
    expect([calls('_company'), calls('~me')]).toEqual([1, 1])
  })

  it('a failed trash restores the subtree and refetches ALY once', async () => {
    const { client } = await openKb()
    svc.deletePage.mockRejectedValue(kbCodedError('boom', 500))
    const del = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await del.result.current.mutateAsync('dec').catch(() => undefined)
    })
    await waitFor(() => expect(calls('ALY')).toBe(2))
    expect(alyTree(client).nodes.map((n) => n.id)).toEqual(['dec', 'adr', 'road'])
    expect(calls()).toBe(4)
  })

  it('a failed create drops the temporary node and refetches that space once', async () => {
    const { client } = await openKb()
    svc.createPage.mockRejectedValue(kbCodedError('boom', 500))
    const create = renderHook(() => useCreateKbPageNode(), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await create.result.current.mutateAsync({ space: 'ALY', parent: 'road', title: 'Child' }).catch(() => undefined)
    })
    await waitFor(() => expect(calls('ALY')).toBe(2))
    expect(calls()).toBe(4)
    expect(node(client, 'road')?.has_children).toBe(false)
  })
})

describe('concurrent mutations in one space (rollback while another is pending)', () => {
  it('a move that fails while a trash is in flight: the trash refetches its space once it commits', async () => {
    const { client } = await openKb()
    let failMove!: (error: unknown) => void
    let commitTrash!: () => void
    svc.movePage.mockImplementation(() => new Promise((_resolve, reject) => (failMove = reject)))
    svc.deletePage.mockImplementation(() => new Promise((resolve) => (commitTrash = () => resolve({ id: 'road', deleted_count: 1, delete_batch_id: 'b' }))))
    const move = renderHook(() => useMoveKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    const del = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    let moved!: Promise<unknown>
    let trashed!: Promise<unknown>
    act(() => {
      moved = move.result.current.mutateAsync({ page: 'adr', parent: null }).catch(() => undefined)
    })
    await waitFor(() => expect(svc.movePage).toHaveBeenCalled())
    act(() => {
      trashed = del.result.current.mutateAsync('road')
    })
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalled())
    expect(node(client, 'road')).toBeUndefined()
    // The move's snapshot predates the trash: its rollback brings `road` back and refetches before the trash commits.
    await act(async () => {
      failMove(kbCodedError('stale', 409, 'KB_STALE_REVISION'))
      await moved
    })
    await waitFor(() => expect(calls('ALY')).toBe(2))
    await waitFor(() => expect(node(client, 'road')).toBeDefined())
    // The server now holds the trash: settling it must refetch ALY once more.
    svc.tree.mockImplementation(
      treeAnswers({ _company: makeKbTree([makeKbTreeNode('hb')]), ALY: makeKbTree(alyNodes().filter((n) => n.id !== 'road')), '~me': makeKbTree([]) }),
    )
    await act(async () => {
      commitTrash()
      await trashed
    })
    await waitFor(() => expect(calls('ALY')).toBe(3))
    await waitFor(() => expect(node(client, 'road')).toBeUndefined())
    expect([calls('_company'), calls('~me')]).toEqual([1, 1])
  })

  it('without a rollback in between, two successful mutations still refetch nothing', async () => {
    const { client } = await openKb()
    svc.movePage.mockResolvedValue({ id: 'adr', revision: 2, version: 2, updated_at: 'x' })
    svc.deletePage.mockResolvedValue({ id: 'road', deleted_count: 1, delete_batch_id: 'b' })
    const move = renderHook(() => useMoveKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    const del = renderHook(() => useDeleteKbNode('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await Promise.all([move.result.current.mutateAsync({ page: 'adr', parent: null }), del.result.current.mutateAsync('road')])
    })
    await act(async () => {})
    expect(calls()).toBe(3)
    expect(node(client, 'road')).toBeUndefined()
    expect(node(client, 'adr')?.parent_id).toBeNull()
  })
})

describe('server-built changes refetch only the affected spaces (AC-17)', () => {
  it('restore, purge and copy refetch exactly their space', async () => {
    const { client } = await openKb()
    svc.restorePage.mockResolvedValue({ id: 'x', revision: 1, version: 1, updated_at: 'x', restored_count: 1, delete_batch_id: 'b' })
    svc.purgePage.mockResolvedValue({ id: 'x', delete_batch_id: 'b', purged_count: 1, remaining: false })
    svc.copyPage.mockResolvedValue({ id: 'c', short_id: 'cxxxxxxxxx', url_path: '/kb/~me/c-cxxxxxxxxx', space_kind: 'personal', revision: 1, version: 1, updated_at: 'x' })
    const restore = renderHook(() => useRestoreKbTrashed('ALY'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await restore.result.current.mutateAsync('x')
    })
    await waitFor(() => expect(calls('ALY')).toBe(2))
    const purge = renderHook(() => usePurgeKbTrashed('_company'), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await purge.result.current.mutateAsync({ page: 'x', batchId: 'b' })
    })
    await waitFor(() => expect(calls('_company')).toBe(2))
    const copy = renderHook(() => useCopyKbPage(), { wrapper: kbWrapper('/kb', client) })
    await act(async () => {
      await copy.result.current.mutateAsync({ page: 'road', space: 'space-me', spaceKey: '~me' })
    })
    await waitFor(() => expect(calls('~me')).toBe(2))
    expect(calls()).toBe(6)
  })
})

describe('expansion per space key on this device (BR-07, BR-14, AC-12)', () => {
  it('toggle, expand and collapse-all persist per space key', () => {
    act(() => kbExpansion.toggle('ALY', 'space:ALY'))
    act(() => kbExpansion.expand('ALY', ['dec', 'road']))
    act(() => kbExpansion.expand('~me', ['space:~me']))
    expect(readKbExpanded('ALY')).toEqual(new Set(['space:ALY', 'dec', 'road']))
    act(() => kbExpansion.toggle('ALY', 'road'))
    expect(kbExpansion.isExpanded('ALY', 'road')).toBe(false)
    expect(readKbExpanded('ALY')).toEqual(new Set(['space:ALY', 'dec']))
    act(() => kbExpansion.collapseAll(['ALY', '~me']))
    expect(readKbExpanded('ALY').size + readKbExpanded('~me').size).toBe(0)
    expect(kbExpansion.isExpanded('ALY', 'dec')).toBe(false)
  })

  it('reads what an earlier session stored, survives a team switch and is gone after logout', () => {
    // A key this tab never read: what a reload finds on the device.
    localStorage.setItem('allye:kb:expanded:OPS', JSON.stringify(['space:OPS', 'dec']))
    const hook = renderHook(() => useKbExpansion())
    expect(hook.result.current.expandedFor('OPS')).toEqual(new Set(['space:OPS', 'dec']))
    act(() => teamScopeStore.setReady('team-b', true))
    expect(kbExpansion.isExpanded('OPS', 'dec')).toBe(true)
    act(() => clearKbLocalPrefs())
    expect(hook.result.current.expandedFor('OPS').size).toBe(0)
    expect(kbExpansion.isExpanded('OPS', 'dec')).toBe(false)
  })

  it('expandedFor keeps its identity until that space changes (memoized rows, NFR-03)', () => {
    const before = kbExpansion.expandedFor('ALY')
    act(() => kbExpansion.expand('~me', ['space:~me']))
    expect(kbExpansion.expandedFor('ALY')).toBe(before)
    act(() => kbExpansion.expand('ALY', ['dec']))
    expect(kbExpansion.expandedFor('ALY')).not.toBe(before)
  })
})
