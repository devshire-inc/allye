import type { ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor, act } from '@testing-library/react'
import { createTestQueryClient } from '@/test/query-client'
import { queryKeys } from '@/lib/query-keys'
import { kbStrings } from '@/lib/kb-strings'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbSpace, KbTreeNode } from '@/types/kb.types'

const kb = vi.hoisted(() => ({
  spaces: vi.fn(),
  tree: vi.fn(),
  getPage: vi.fn(),
  movePage: vi.fn(),
  deletePage: vi.fn(),
  createPage: vi.fn(),
  restorePage: vi.fn(),
}))
vi.mock('@/services/kb.service', () => ({ kbService: kb }))

const members = vi.hoisted(() => ({ users: [] as Array<{ id: string; name: string }> }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: members.users, isLoading: false }) }))

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const { useKbSpaces, useKbTree, useKbPage, useMoveKbPage, useDeleteKbPage, useCreateKbPage, useKbUserName, applyKbTreeMove, removeKbTreeSubtree } =
  await import('@/hooks/use-kb')
const { useKbSpacesWithAddressed } = await import('@/hooks/use-kb')

const node = (id: string, parent: string | null, extra: Partial<KbTreeNode> = {}): KbTreeNode => ({
  id,
  short_id: id,
  url_path: `/kb/ALY/${id}`,
  space_kind: 'project',
  parent_id: parent,
  title: id,
  position: 'a0',
  has_children: false,
  version: 1,
  revision: 1,
  updated_at: 't',
  ...extra,
})
const tree = (nodes: KbTreeNode[]) => ({
  space_id: 's1',
  parent_id: null,
  depth: 8,
  capabilities: { read: true, write: true, delete: true },
  nodes,
})

function setup() {
  const client = createTestQueryClient()
  // gcTime 0 would drop the seeded cache entries (no observers) before the mutation runs
  client.setDefaultOptions({ ...client.getDefaultOptions(), queries: { ...client.getDefaultOptions().queries, gcTime: Infinity } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

beforeEach(() => {
  vi.clearAllMocks()
  members.users = []
})

describe('queries', () => {
  it('useKbSpaces loads spaces under queryKeys.kb', async () => {
    kb.spaces.mockResolvedValue([{ id: 's1', key: 'ALY' }])
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useKbSpaces(), { wrapper })
    await waitFor(() => expect(result.current.data).toEqual([{ id: 's1', key: 'ALY' }]))
    expect(client.getQueryData(queryKeys.kb.spaces())).toBeTruthy()
  })

  it('useKbTree is disabled without a space', () => {
    const { wrapper } = setup()
    renderHook(() => useKbTree(undefined), { wrapper })
    expect(kb.tree).not.toHaveBeenCalled()
  })

  it('useKbTree and useKbPage fetch with the given identifiers', async () => {
    kb.tree.mockResolvedValue(tree([]))
    kb.getPage.mockResolvedValue({ id: 'p1' })
    const { wrapper } = setup()
    const t = renderHook(() => useKbTree('~me'), { wrapper })
    const p = renderHook(() => useKbPage('p1'), { wrapper })
    await waitFor(() => expect(t.result.current.data).toBeTruthy())
    await waitFor(() => expect(p.result.current.data).toEqual({ id: 'p1' }))
    expect(kb.tree).toHaveBeenCalledWith('~me', {})
    expect(kb.getPage).toHaveBeenCalledWith('p1')
  })
})

describe('tree helpers', () => {
  it('applyKbTreeMove re-parents a node and flags has_children', () => {
    const t = tree([node('a', null, { has_children: false }), node('b', null)])
    const next = applyKbTreeMove(t, 'b', 'a')
    expect(next.nodes.find((n) => n.id === 'b')?.parent_id).toBe('a')
    expect(next.nodes.find((n) => n.id === 'a')?.has_children).toBe(true)
    expect(t.nodes.find((n) => n.id === 'b')?.parent_id).toBeNull()
  })

  it('removeKbTreeSubtree drops the node and its descendants', () => {
    const t = tree([node('a', null), node('b', 'a'), node('c', 'b'), node('d', null)])
    expect(removeKbTreeSubtree(t, 'a').nodes.map((n) => n.id)).toEqual(['d'])
  })
})

describe('optimistic mutations', () => {
  it('move updates the cached tree immediately and rolls back on error', async () => {
    const { client, wrapper } = setup()
    const key = queryKeys.kb.tree('ALY')
    client.setQueryData(key, tree([node('a', null), node('b', null)]))
    let fail: (e: Error) => void = () => undefined
    kb.movePage.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    const { result } = renderHook(() => useMoveKbPage('ALY'), { wrapper })
    const parentOf = () =>
      client.getQueryData<ReturnType<typeof tree>>(key)?.nodes.find((n) => n.id === 'b')?.parent_id
    act(() => {
      result.current.mutate({ page: 'b', parent: 'a' })
    })
    await waitFor(() => expect(parentOf()).toBe('a'))
    await act(async () => {
      fail(new Error('boom'))
    })
    await waitFor(() => expect(parentOf()).toBeNull())
    expect(kb.movePage).toHaveBeenCalledWith('b', { parent: 'a' })
  })

  it('delete removes the subtree optimistically', async () => {
    const { client, wrapper } = setup()
    const key = queryKeys.kb.tree('ALY')
    client.setQueryData(key, tree([node('a', null), node('b', 'a')]))
    let release: (v: unknown) => void = () => undefined
    kb.deletePage.mockReturnValue(new Promise((r) => (release = r)))
    const { result } = renderHook(() => useDeleteKbPage('ALY'), { wrapper })
    act(() => {
      result.current.mutate('a')
    })
    await waitFor(() => expect(client.getQueryData<ReturnType<typeof tree>>(key)?.nodes).toEqual([]))
    release({ id: 'a', deleted_count: 2, delete_batch_id: 'b' })
  })
})

describe('error toasts', () => {
  it('shows kb-strings copy chosen by error code, never the server message', async () => {
    const { wrapper } = setup()
    kb.createPage.mockRejectedValue(
      Object.assign(new Error('SERVER SECRET MESSAGE for "Private title"'), { code: 'KB_FORBIDDEN', status: 403 }),
    )
    const { result } = renderHook(() => useCreateKbPage('ALY'), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ space: 'ALY', title: 'T' }).catch(() => undefined)
    })
    expect(toast.error).toHaveBeenCalledWith(kbStrings.shell.errors.KB_FORBIDDEN)
    expect(JSON.stringify(toast.error.mock.calls)).not.toContain('SECRET')
  })

  it('falls back to the generic copy for unknown errors', async () => {
    const { wrapper } = setup()
    kb.createPage.mockRejectedValue(new Error('network'))
    const { result } = renderHook(() => useCreateKbPage('ALY'), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ space: 'ALY', title: 'T' }).catch(() => undefined)
    })
    expect(toast.error).toHaveBeenCalledWith(kbStrings.shell.errors.generic)
  })
})

describe('useKbUserName', () => {
  it('returns the member name', () => {
    members.users = [{ id: 'u1', name: 'Ada' }]
    const { wrapper } = setup()
    const { result } = renderHook(() => useKbUserName('u1'), { wrapper })
    expect(result.current).toBe('Ada')
  })

  it('falls back to the unknown-user string, never the raw id', () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useKbUserName('11111111-2222-4333-8444-555555555555'), { wrapper })
    expect(result.current).toBe(kbStrings.shell.unknownUser)
  })
})

// ── Team scope of the spaces list (ALY-156 AC-05, BR-06, AC-18) ─────────────────────────────────────

const READ_ONLY = { read: true, write: false, delete: false }
const NO_READ = { read: false, write: false, delete: false }
const kbSpace = (key: string, extra: Partial<KbSpace> = {}): KbSpace => ({
  id: `s-${key}`,
  space_kind: 'project',
  key,
  name: key,
  project_id: `p-${key}`,
  project_key: key,
  archived: false,
  capabilities: { read: true, write: true, delete: true },
  ...extra,
})
const COMPANY = kbSpace('_company', { space_kind: 'company', name: null, project_id: null, project_key: null })
const PERSONAL = kbSpace('~me', { space_kind: 'personal', name: null, project_id: null, project_key: null })
const ALY = kbSpace('ALY')
const SHO = kbSpace('SHO', { capabilities: READ_ONLY })
const SEC = kbSpace('SEC', { capabilities: NO_READ })
/** The API: `team_id` lists that team's project spaces plus company and personal; without it, every space. */
const PROJECTS_BY_TEAM: Record<string, KbSpace[]> = { 'team-a': [ALY], 'team-b': [SHO, SEC] }
const answerSpaces = async (query?: { team_id?: string }): Promise<KbSpace[]> => [
  COMPANY,
  ...(query?.team_id ? (PROJECTS_BY_TEAM[query.team_id] ?? []) : [ALY, SHO, SEC]),
  PERSONAL,
]
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)))

describe('useKbSpaces team scope (ALY-156 AC-05)', () => {
  it('keeps the exact unscoped key and argument-less call while the store is unset', async () => {
    kb.spaces.mockImplementation(answerSpaces)
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useKbSpaces(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(kb.spaces.mock.calls).toEqual([[]])
    expect(client.getQueryCache().findAll({ queryKey: queryKeys.kb.spaces() }).map((q) => q.queryKey)).toEqual([['kb', 'spaces']])
  })

  it('requests the ready team, keys the list by it and refetches with the new team on a switch', async () => {
    kb.spaces.mockImplementation(answerSpaces)
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useKbSpaces(), { wrapper })
    await waitFor(() => expect(result.current.data?.map((s) => s.key)).toEqual(['_company', 'ALY', '~me']))
    expect(kb.spaces.mock.calls).toEqual([[{ team_id: 'team-a' }]])
    expect(client.getQueryData(queryKeys.kb.spaces('team-a'))).toBeTruthy()
    expect(client.getQueryData(queryKeys.kb.spaces())).toBeUndefined()

    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(result.current.data?.map((s) => s.key)).toEqual(['_company', 'SHO', 'SEC', '~me']))
    expect(kb.spaces.mock.calls).toEqual([[{ team_id: 'team-a' }], [{ team_id: 'team-b' }]])
    expect(client.getQueryData(queryKeys.kb.spaces('team-b'))).toBeTruthy()
  })

  it('sends nothing while the team is pending, then requests the ready team', async () => {
    kb.spaces.mockImplementation(answerSpaces)
    teamScopeStore.setPending()
    const { wrapper } = setup()
    const { result } = renderHook(() => useKbSpaces(), { wrapper })
    await settle()
    expect(kb.spaces).not.toHaveBeenCalled()
    expect(result.current.isPending).toBe(true)
    act(() => teamScopeStore.setReady('team-a', true))
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(kb.spaces.mock.calls).toEqual([[{ team_id: 'team-a' }]])
  })

  it('allTeams asks without a team under the unscoped key', async () => {
    kb.spaces.mockImplementation(answerSpaces)
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useKbSpaces({ allTeams: true }), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(kb.spaces.mock.calls).toEqual([[]])
    expect(client.getQueryData(queryKeys.kb.spaces())).toHaveLength(5)
  })

  it('a prefix invalidation of kb.spaces() still refetches the scoped list', async () => {
    kb.spaces.mockImplementation(answerSpaces)
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useKbSpaces(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.kb.spaces() }))
    expect(kb.spaces.mock.calls).toEqual([[{ team_id: 'team-a' }], [{ team_id: 'team-a' }]])
  })
})

describe('useKbSpacesWithAddressed (ALY-156 BR-06, AC-18, D-06)', () => {
  it('merges the addressed space of another team from ONE unscoped request, with its real capabilities', async () => {
    kb.spaces.mockImplementation(answerSpaces)
    teamScopeStore.setReady('team-a', true)
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useKbSpacesWithAddressed('SHO'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.map((s) => s.key)).toEqual(['_company', 'ALY', '~me', 'SHO'])
    expect(result.current.data?.find((s) => s.key === 'SHO')?.capabilities).toEqual(READ_ONLY)
    expect(kb.spaces.mock.calls).toEqual([[{ team_id: 'team-a' }], []])
    expect(client.getQueryData(queryKeys.kb.spaces())).toHaveLength(5)
  })

  it('stays pending (never settled without the space) until the merge answers', async () => {
    let release: (spaces: KbSpace[]) => void = () => undefined
    kb.spaces.mockImplementation((query?: { team_id?: string }) =>
      query ? answerSpaces(query) : new Promise<KbSpace[]>((resolve) => (release = resolve)),
    )
    teamScopeStore.setReady('team-a', true)
    const { wrapper } = setup()
    const { result } = renderHook(() => useKbSpacesWithAddressed('SHO'), { wrapper })
    await waitFor(() => expect(kb.spaces).toHaveBeenCalledTimes(2))
    expect(result.current.isPending).toBe(true)
    expect(result.current.isSuccess).toBe(false)
    await act(async () => release(await answerSpaces()))
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.isPending).toBe(false)
    expect(result.current.data?.map((s) => s.key)).toContain('SHO')
  })

  it('sends no merge request when the scoped list has the key, without a key, or for company / personal', async () => {
    kb.spaces.mockImplementation(async (query?: { team_id?: string }) => (query?.team_id ? [ALY] : answerSpaces()))
    teamScopeStore.setReady('team-a', true)
    const { wrapper } = setup()
    const { result } = renderHook(
      () => [
        useKbSpacesWithAddressed('ALY'),
        useKbSpacesWithAddressed(null),
        useKbSpacesWithAddressed(undefined),
        useKbSpacesWithAddressed('~me'),
        useKbSpacesWithAddressed('_company'),
      ],
      { wrapper },
    )
    await waitFor(() => expect(result.current.every((r) => r.isSuccess)).toBe(true))
    await settle()
    expect(kb.spaces.mock.calls).toEqual([[{ team_id: 'team-a' }]])
    result.current.forEach((r) => expect(r.data?.map((s) => s.key)).toEqual(['ALY']))
  })

  it('never merges an unknown or an unreadable space', async () => {
    kb.spaces.mockImplementation(answerSpaces)
    teamScopeStore.setReady('team-a', true)
    const { wrapper } = setup()
    const { result } = renderHook(() => [useKbSpacesWithAddressed('GHOST'), useKbSpacesWithAddressed('SEC')], { wrapper })
    await waitFor(() => expect(result.current.every((r) => r.isSuccess)).toBe(true))
    result.current.forEach((r) => expect(r.data?.map((s) => s.key)).toEqual(['_company', 'ALY', '~me']))
    // One unscoped request serves every reader.
    expect(kb.spaces.mock.calls).toEqual([[{ team_id: 'team-a' }], []])
  })

  it('is a no-op while the store is unset: one request under the unscoped key', async () => {
    kb.spaces.mockImplementation(async () => [COMPANY, ALY, PERSONAL])
    const { client, wrapper } = setup()
    const { result } = renderHook(() => useKbSpacesWithAddressed('SHO'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    await settle()
    expect(kb.spaces.mock.calls).toEqual([[]])
    expect(result.current.data?.map((s) => s.key)).toEqual(['_company', 'ALY', '~me'])
    expect(client.getQueryCache().findAll({ queryKey: queryKeys.kb.spaces() })).toHaveLength(1)
  })

  it('a failed merge is an error of the list, and refetch retries it', async () => {
    let fail = true
    kb.spaces.mockImplementation(async (query?: { team_id?: string }) => {
      if (!query && fail) throw new Error('network')
      return answerSpaces(query)
    })
    teamScopeStore.setReady('team-a', true)
    const { wrapper } = setup()
    const { result } = renderHook(() => useKbSpacesWithAddressed('SHO'), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.isSuccess).toBe(false)
    expect(result.current.error).toBeInstanceOf(Error)
    fail = false
    await act(async () => {
      await result.current.refetch()
    })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.map((s) => s.key)).toContain('SHO')
  })
})
