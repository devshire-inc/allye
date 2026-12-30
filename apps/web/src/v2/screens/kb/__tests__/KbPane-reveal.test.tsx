import { useEffect } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation, useNavigate } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbTree, KbTreeNode } from '@/types/kb.types'
import { KbLayout } from '../KbLayout'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
import type { KbResolveState } from '../useKbResolve'
import { FULL_CAPS, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd, kbWrapper } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
const notify = vi.hoisted(() => vi.fn())
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@v2/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@v2/ui')>()
  return { ...actual, notifyError: (...args: unknown[]) => notify(...args) }
})
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), deletePage: vi.fn() } }
})

const svc = vi.mocked(kbService)

const chain = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6']
const NODES: KbTreeNode[] = [
  makeKbTreeNode('f1', { has_children: true, position: 'a0' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('c1', { parent_id: 'f1', position: 'a0' }),
  ...chain.slice(1).map((id, i) => makeKbTreeNode(id, { parent_id: chain[i], has_children: true, position: `a${i + 1}` })),
  makeKbTreeNode('leaf', { parent_id: 'f6', position: 'a0' }),
]
/** A page the tree does not know yet (created elsewhere): only its own record names its parent. */
const GHOST = makeKbTreeNode('ghost', { parent_id: 'f2', position: 'z' })
const pathOf = (id: string) => [...NODES, GHOST].find((n) => n.id === id)!.url_path

const nav: { go: (to: string) => void } = { go: () => {} }
function Where() {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  nav.go = (to) => act(() => navigate(to))
  return <output data-testid="where">{pathname + search}</output>
}

function Probe() {
  useEffect(() => {}, [])
  return <button type="button">elsewhere</button>
}

function Live() {
  const { pathname } = useLocation()
  const node = [...NODES, GHOST].find((n) => n.url_path === pathname)
  const page = node
    ? makeKbPage({ id: node.id, short_id: node.short_id, url_path: node.url_path, title: node.title, parent_id: node.parent_id })
    : null
  const state: KbResolveState = {
    status: !node && pathname.startsWith('/kb/ALY/') ? 'not-found' : 'ready',
    error: null,
    refetch: () => {},
    spaceKey: pathname.startsWith('/kb/ALY') ? 'ALY' : null,
    page,
    capabilities: FULL_CAPS,
    canonicalPath: page?.url_path ?? null,
  }
  return (
    <KbLayout state={state}>
      <Probe />
    </KbLayout>
  )
}

function mount(path: string, client = makeQueryClient()) {
  const Wrapper = kbWrapper(path, client)
  const view = render(
    <Wrapper>
      <ConfirmProvider>
        <Live />
        <Where />
      </ConfirmProvider>
    </Wrapper>,
  )
  return { ...view, client }
}

const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
const findItem = (name: string) => within(pane()).findByRole('treeitem', { name })
const item = (name: string) => within(pane()).getByRole('treeitem', { name })
const where = () => screen.getByTestId('where').textContent
const selected = () =>
  within(pane())
    .queryAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-current') === 'page')
    .map((el) => el.getAttribute('aria-label'))
const expanded = () =>
  within(pane())
    .queryAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-expanded') === 'true')
    .map((el) => el.getAttribute('aria-label'))
const scrolledTo = () => scrollIntoView.mock.contexts.map((el) => (el as HTMLElement).getAttribute('aria-label'))

/** A tree call that stays pending until released. */
function hold(nodes: KbTreeNode[]) {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  svc.tree.mockImplementation(async (key: string): Promise<KbTree> => {
    if (key !== 'ALY') return makeKbTree([])
    await gate
    return makeKbTree(nodes)
  })
  return release
}

let restoreViewport: () => void
const originalMatchMedia = window.matchMedia
const scrollIntoView = vi.fn()
beforeAll(() => {
  restoreViewport = installViewport({ height: 480 })
  Element.prototype.scrollIntoView = scrollIntoView
})
afterAll(async () => {
  await drainVirtualizer()
  restoreViewport()
  window.matchMedia = originalMatchMedia
})
beforeEach(() => {
  localStorage.clear()
  kbExpansion.collapseAll(['_company', 'ALY', '~me'])
  stubMediaMd(true)
  teamScopeStore.reset()
  kbPaneState.reset()
  scrollIntoView.mockClear()
  notify.mockClear()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES) : makeKbTree([])))
  svc.getPage.mockReset().mockResolvedValue(makeKbPage())
  svc.deletePage.mockReset().mockResolvedValue({} as never)
})
afterEach(() => {
  teamScopeStore.reset()
  kbPaneState.reset()
  vi.clearAllMocks()
})

describe('KbPane reveals the URL target (BR-07, BR-11, AC-10)', () => {
  it('a page opened by a link expands its space and ancestors, selects it, scrolls it into view and never moves focus', async () => {
    mount('/kb')
    await findItem('Allye')
    const elsewhere = screen.getByRole('button', { name: 'elsewhere' })
    elsewhere.focus()
    nav.go(pathOf('leaf'))
    await findItem('LEAF')
    expect(expanded()).toEqual(['Allye', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6'])
    expect(selected()).toEqual(['LEAF'])
    await waitFor(() => expect(scrolledTo()).toContain('LEAF'))
    expect(document.activeElement).toBe(elsewhere)
  })

  it('a ?level= link expands the folder ancestors and selects the folder; every other expanded row stays expanded', async () => {
    svc.tree.mockImplementation(async (key: string) =>
      key === 'ALY' ? makeKbTree(NODES) : key === '~me' ? makeKbTree([makeKbTreeNode('mf', { has_children: true }), makeKbTreeNode('mc', { parent_id: 'mf' })]) : makeKbTree([]),
    )
    mount('/kb')
    await userEvent.click(await findItem('Personal'))
    await findItem('MF')
    nav.go(`/kb/ALY?level=${NODES.find((n) => n.id === 'f3')!.short_id}`)
    await findItem('F3')
    expect(expanded()).toEqual(['Allye', 'F1', 'F2', 'Personal'])
    expect(item('F3')).toHaveAttribute('aria-expanded', 'false')
    expect(selected()).toEqual(['F3'])
    await waitFor(() => expect(scrolledTo()).toContain('F3'))
  })

  it('/kb/:space selects the space row and expands it; /kb selects nothing', async () => {
    mount('/kb')
    await findItem('Allye')
    expect(selected()).toEqual([])
    expect(expanded()).toEqual([])
    nav.go('/kb/ALY')
    await findItem('F1')
    expect(selected()).toEqual(['Allye'])
    nav.go('/kb')
    await waitFor(() => expect(selected()).toEqual([]))
    expect(item('F1')).toBeInTheDocument()
  })

  it('the URL reveal runs once per target: a row collapsed afterwards stays collapsed while the same page is open', async () => {
    const { client } = mount(pathOf('leaf'))
    await findItem('LEAF')
    await userEvent.click(item('F1'))
    await waitFor(() => expect(within(pane()).queryByRole('treeitem', { name: 'LEAF' })).toBeNull())
    await act(async () => {
      await client.invalidateQueries()
    })
    expect(item('F1')).toHaveAttribute('aria-expanded', 'false')
    expect(where()).toBe(pathOf('leaf'))
  })

  it('a page the tree does not know yet expands its space, selects nothing and shows its parent scope only once it is known', async () => {
    mount(pathOf('ghost'))
    await findItem('F1')
    expect(selected()).toEqual([])
    expect(expanded()).toEqual(['Allye'])
  })

  it('on search and trash routes the last URL selection stays', async () => {
    mount(pathOf('b'))
    await findItem('B')
    expect(selected()).toEqual(['B'])
    nav.go('/kb/search?q=x')
    expect(selected()).toEqual(['B'])
    nav.go('/kb/trash/ALY')
    expect(selected()).toEqual(['B'])
    nav.go('/kb')
    await waitFor(() => expect(selected()).toEqual([]))
  })
})

describe('KbPane keeps the expansion through data changes (BR-05, BR-07)', () => {
  it('a tree refetch with the open page unchanged does not change the expansion or the selection', async () => {
    const { client } = mount(pathOf('leaf'))
    await findItem('LEAF')
    const before = expanded()
    await act(async () => {
      await client.invalidateQueries()
    })
    expect(svc.tree.mock.calls.length).toBeGreaterThan(3)
    expect(expanded()).toEqual(before)
    expect(selected()).toEqual(['LEAF'])
  })

  it('a title autosave of the open page does not change the expansion', async () => {
    const { client } = mount(pathOf('leaf'))
    await findItem('LEAF')
    const before = expanded()
    svc.tree.mockImplementation(async (key: string) =>
      makeKbTree(key === 'ALY' ? NODES.map((n) => (n.id === 'leaf' ? { ...n, title: 'Renamed leaf' } : n)) : []),
    )
    await act(async () => {
      await client.invalidateQueries()
    })
    await findItem('Renamed leaf')
    expect(expanded()).toEqual(before)
  })

  it('a move of some other page does not change the selection', async () => {
    const { client } = mount(pathOf('leaf'))
    await findItem('LEAF')
    svc.tree.mockImplementation(async (key: string) => makeKbTree(key === 'ALY' ? NODES.map((n) => (n.id === 'b' ? { ...n, parent_id: 'f1' } : n)) : []))
    await act(async () => {
      await client.invalidateQueries()
    })
    await waitFor(() => expect(item('B')).toHaveAttribute('aria-level', '3'))
    expect(selected()).toEqual(['LEAF'])
  })
})

describe('KbPane when the selected node disappears (BR-11)', () => {
  it('a selected folder deleted elsewhere falls back to its space row (an unknown ?level is the space root) and keeps the tree, with no toast', async () => {
    const { client } = mount(`/kb/ALY?level=${NODES.find((n) => n.id === 'f3')!.short_id}`)
    await findItem('F3')
    svc.tree.mockImplementation(async (key: string) => makeKbTree(key === 'ALY' ? NODES.filter((n) => !['f3', 'f4', 'f5', 'f6', 'leaf'].includes(n.id)) : []))
    await act(async () => {
      await client.invalidateQueries()
    })
    await waitFor(() => expect(within(pane()).queryByRole('treeitem', { name: 'F3' })).toBeNull())
    expect(selected()).toEqual(['Allye'])
    expect(item('F2')).toBeInTheDocument()
    expect(notify).not.toHaveBeenCalled()
  })

  it('a deleted or unreadable page URL shows the identical not-found and no selected row, with no toast', async () => {
    mount(pathOf('leaf'))
    await findItem('LEAF')
    nav.go('/kb/ALY/gone-zzzzzzzzzz')
    await waitFor(() => expect(selected()).toEqual([]))
    const main = () => screen.getByRole('region', { name: kbStrings.shell.mainLabel })
    expect(within(main()).getByText(kbStrings.shell.notFoundTitle)).toBeInTheDocument()
    const first = main().innerHTML
    nav.go('/kb/ALY/other-missing-zzzzzzzzzz')
    await waitFor(() => expect(main().innerHTML).toBe(first))
    expect(item('LEAF')).toBeInTheDocument()
    expect(notify).not.toHaveBeenCalled()
  })

  it('a slow tree reveals the page once it answers', async () => {
    const release = hold(NODES)
    mount(pathOf('leaf'))
    await findItem('Allye')
    expect(selected()).toEqual([])
    await act(async () => release())
    await findItem('LEAF')
    expect(selected()).toEqual(['LEAF'])
  })
})
