import { act, render, screen, waitFor, within } from '@testing-library/react'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbTree, KbTreeNode } from '@/types/kb.types'
import { KbLayout } from '../KbLayout'
import { KB_REVEAL_TTL_MS, kbExpansion, kbPaneState } from '../kb-pane-state'
import type { KbResolveState } from '../useKbResolve'
import { FULL_CAPS, kbWrapper, makeKbSpaceSet, makeKbTree, makeKbTreeNode, stubMediaMd } from './harness'

// ALY-160.7 (AC-11, BR-06): the reveal channel. One request in the pane-state store, acted on by the pane.
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn() } }
})

const svc = vi.mocked(kbService)

const NODES: KbTreeNode[] = [
  makeKbTreeNode('f1', { has_children: true, position: 'a0' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('c1', { parent_id: 'f1', position: 'a0' }),
  makeKbTreeNode('f2', { parent_id: 'f1', has_children: true, position: 'a1' }),
  makeKbTreeNode('deep', { parent_id: 'f2', position: 'a0' }),
]

describe('kbPaneState reveal intent', () => {
  beforeEach(() => {
    teamScopeStore.reset()
    kbPaneState.reset()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('a request is readable by its team, newest wins and consuming an older seq keeps the newer', () => {
    kbPaneState.requestReveal(null, 'ALY', 'p1')
    const first = kbPaneState.getReveal(null)!
    expect(first).toMatchObject({ spaceKey: 'ALY', pageId: 'p1' })
    kbPaneState.requestReveal(null, 'OPS', 'p2')
    const second = kbPaneState.getReveal(null)!
    expect(second).toMatchObject({ spaceKey: 'OPS', pageId: 'p2' })
    expect(second.seq).toBeGreaterThan(first.seq)
    kbPaneState.consumeReveal(first.seq)
    expect(kbPaneState.getReveal(null)).toEqual(second)
    kbPaneState.consumeReveal(second.seq)
    expect(kbPaneState.getReveal(null)).toBeNull()
  })

  it('another team reads nothing, a write for another team is dropped and a reset clears it', () => {
    kbPaneState.requestReveal('other-team', 'ALY', 'p1')
    expect(kbPaneState.getReveal(null)).toBeNull()
    kbPaneState.requestReveal(null, 'ALY', 'p1')
    expect(kbPaneState.getReveal('other-team')).toBeNull()
    kbPaneState.reset()
    expect(kbPaneState.getReveal(null)).toBeNull()
  })

  it('an intent nobody consumed expires', () => {
    vi.useFakeTimers()
    kbPaneState.requestReveal(null, 'ALY', 'p1')
    vi.advanceTimersByTime(KB_REVEAL_TTL_MS + 1)
    expect(kbPaneState.getReveal(null)).toBeNull()
  })
})

function Live() {
  const { pathname } = useLocation()
  const state: KbResolveState = {
    status: 'ready',
    error: null,
    refetch: () => {},
    spaceKey: pathname.startsWith('/kb/ALY') ? 'ALY' : null,
    page: null,
    capabilities: FULL_CAPS,
    canonicalPath: null,
  }
  return <KbLayout state={state}>{null}</KbLayout>
}

function mount(path: string) {
  const Wrapper = kbWrapper(path)
  return render(
    <Wrapper>
      <ConfirmProvider>
        <Live />
      </ConfirmProvider>
    </Wrapper>,
  )
}

const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
const findItem = (name: string) => within(pane()).findByRole('treeitem', { name })
const expanded = () =>
  within(pane())
    .queryAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-expanded') === 'true')
    .map((el) => el.getAttribute('aria-label'))

let restoreViewport: () => void
const originalMatchMedia = window.matchMedia
beforeAll(() => {
  restoreViewport = installViewport({ height: 480 })
})
afterAll(async () => {
  await drainVirtualizer()
  restoreViewport()
  window.matchMedia = originalMatchMedia
})

describe('KbPane acts on a reveal intent without opening the page (AC-10)', () => {
  beforeEach(() => {
    localStorage.clear()
    kbExpansion.collapseAll(['_company', 'ALY', '~me'])
    stubMediaMd(true)
    teamScopeStore.reset()
    kbPaneState.reset()
    auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
    svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
    svc.tree.mockReset().mockImplementation(async (key: string): Promise<KbTree> => makeKbTree(key === 'ALY' ? NODES : []))
    svc.getPage.mockReset()
  })
  afterEach(() => {
    teamScopeStore.reset()
    kbPaneState.reset()
  })

  it('expands the space and ancestors of a leaf hit and focuses it, stays on the same location and consumes the intent', async () => {
    mount('/kb/search?q=x&space=ALY')
    await findItem('Allye')
    await act(async () => kbPaneState.requestReveal(null, 'ALY', 'deep'))
    const deep = await findItem('DEEP')
    await waitFor(() => expect(deep).toHaveFocus())
    expect(expanded()).toEqual(['Allye', 'F1', 'F2'])
    expect(deep).not.toHaveAttribute('aria-current')
    expect(kbPaneState.getReveal(null)).toBeNull()
    expect(svc.getPage).not.toHaveBeenCalled()
  })

  it('a folder hit is focused with its ancestors expanded, itself left as it was', async () => {
    mount('/kb/search?q=x&space=ALY')
    await findItem('Allye')
    await act(async () => kbPaneState.requestReveal(null, 'ALY', 'f2'))
    const f2 = await findItem('F2')
    await waitFor(() => expect(f2).toHaveFocus())
    expect(f2).toHaveAttribute('aria-expanded', 'false')
  })

  it('works for a hit in any listed space, whatever the search names', async () => {
    svc.tree.mockImplementation(async (key: string): Promise<KbTree> => makeKbTree(key === '~me' ? [makeKbTreeNode('mine')] : []))
    mount('/kb/search?q=x&space=ALY')
    await findItem('Personal')
    await act(async () => kbPaneState.requestReveal(null, '~me', 'mine'))
    await waitFor(() => expect(within(pane()).getByRole('treeitem', { name: 'MINE' })).toHaveFocus())
    expect(expanded()).toEqual(['Personal'])
  })

  it('a page the tree does not know is dropped without changing the expansion', async () => {
    mount('/kb/search?q=x&space=ALY')
    await findItem('Allye')
    await act(async () => kbPaneState.requestReveal(null, 'ALY', 'nope'))
    await waitFor(() => expect(kbPaneState.getReveal(null)).toBeNull())
    expect(expanded()).toEqual([])
  })

  it('a hit in a space that is not listed is dropped', async () => {
    mount('/kb/search?q=x')
    await findItem('Allye')
    await act(async () => kbPaneState.requestReveal(null, 'NOPE', 'deep'))
    await waitFor(() => expect(kbPaneState.getReveal(null)).toBeNull())
    expect(expanded()).toEqual([])
  })
})
