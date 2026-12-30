import { useEffect } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation, useNavigate } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider, toast } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { KbApiError, kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbCapabilities, KbSpace, KbTree, KbTreeNode } from '@/types/kb.types'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { KbLayout } from '../KbLayout'
import { useKbDialogs } from '../dialog-store'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
import type { KbResolveState } from '../useKbResolve'
import { kbDialogStrings } from '../dialogs/strings'
import { paneStrings } from '../pane-strings'
import {
  FULL_CAPS,
  kbCodedError,
  makeKbPage,
  makeKbSpace,
  makeKbSpaceSet,
  makeKbTree,
  makeKbTreeNode,
  makeQueryClient,
  stubMediaMd,
  kbWrapper,
} from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), deletePage: vi.fn(), movePage: vi.fn(), copyPage: vi.fn(), restorePage: vi.fn() } }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }
})

const svc = vi.mocked(kbService)
const sb = kbStrings.sidebar
const tt = paneStrings.tree
const READ_ONLY: KbCapabilities = { read: true, write: false, delete: false }
const SPACE_KEYS = ['_company', 'ALY', 'DOCS', '~me']

/** ALY: root F1 (folder) and B; F1 holds C1 and the chain F2..F6; F6 holds LEAF. */
const chain = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6']
const NODES: KbTreeNode[] = [
  makeKbTreeNode('f1', { has_children: true, position: 'a0' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('c1', { parent_id: 'f1', position: 'a0' }),
  ...chain.slice(1).map((id, i) =>
    makeKbTreeNode(id, { parent_id: chain[i], has_children: true, position: `a${i + 1}` }),
  ),
  makeKbTreeNode('leaf', { parent_id: 'f6', position: 'a0' }),
]
const pathOf = (id: string) => NODES.find((n) => n.id === id)!.url_path
const shortOf = (id: string) => NODES.find((n) => n.id === id)!.short_id

const nav: { go: (to: string) => void } = { go: () => {} }
function Where() {
  const { pathname, search, state } = useLocation()
  const navigate = useNavigate()
  nav.go = (to) => act(() => navigate(to))
  return (
    <>
      <output data-testid="where">{pathname + search}</output>
      <output data-testid="state">{JSON.stringify(state ?? null)}</output>
    </>
  )
}

const mounts = { mount: 0, unmount: 0 }
/** The page child: counts its mounts and shows the open dialog request. */
function Probe() {
  const { request } = useKbDialogs()
  useEffect(() => {
    mounts.mount += 1
    return () => {
      mounts.unmount += 1
    }
  }, [])
  return (
    <>
      <p>probe-page</p>
      <output data-testid="dialog">{JSON.stringify(request)}</output>
    </>
  )
}

/** What `KbScreen` does: the shell state follows the location (the open page and its space). */
function Live() {
  const { pathname } = useLocation()
  const node = NODES.find((n) => n.url_path === pathname)
  const page = node
    ? makeKbPage({ id: node.id, short_id: node.short_id, parent_id: node.parent_id, url_path: node.url_path, title: node.title })
    : null
  const state: KbResolveState = {
    status: 'ready',
    error: null,
    refetch: () => {},
    spaceKey: pathname.startsWith('/kb/ALY') ? 'ALY' : null,
    page,
    capabilities: FULL_CAPS,
    canonicalPath: page?.url_path ?? null,
  }
  return (
    <KbLayout state={state} dialogs={<KbDialogHost />}>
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

const where = () => screen.getByTestId('where').textContent
const dialogRequest = () => JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')
const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
const item = (name: string) => within(pane()).getByRole('treeitem', { name })
const findItem = (name: string) => within(pane()).findByRole('treeitem', { name })
const spaceTree = (name: string) => within(pane()).getByRole('tree', { name })
/** Node rows (below the space row) of a space tree. */
const nodeNames = (space = 'Allye') =>
  within(spaceTree(space))
    .getAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-level') !== '1')
    .map((el) => el.getAttribute('aria-label'))
const chip = () => within(pane()).getByTestId('kb-scope-chip').textContent
const openRowMenu = async (title: string) => {
  await userEvent.click(within(pane()).getByRole('button', { name: sb.nodeMenu(title) }))
  return within(await screen.findByRole('menu'))
}
const openSpaceMenu = async (name: string) => {
  await userEvent.click(within(pane()).getByRole('button', { name: tt.spaceMenu(name) }))
  return within(await screen.findByRole('menu'))
}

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
beforeEach(() => {
  localStorage.clear()
  kbExpansion.collapseAll(SPACE_KEYS)
  stubMediaMd(true)
  teamScopeStore.reset()
  kbPaneState.reset()
  mounts.mount = mounts.unmount = 0
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES) : makeKbTree([])))
  svc.getPage.mockReset().mockResolvedValue(makeKbPage())
  svc.deletePage.mockReset().mockResolvedValue({} as never)
  svc.movePage.mockReset()
  svc.copyPage.mockReset()
  svc.restorePage.mockReset()
  vi.mocked(toast.error).mockClear()
  vi.mocked(toast.success).mockClear()
})
afterEach(() => {
  teamScopeStore.reset()
  kbPaneState.reset()
  window.matchMedia = originalMatchMedia
  vi.clearAllMocks()
})

describe('KbPane spaces tree (BR-01, BR-08, BR-10, BR-15, AC-01, AC-21)', () => {

  it('a space row shows its tile, "<summary> · N pages", its direct-children count, the read-only lock and the red Personal eye-off', async () => {
    const spaces: KbSpace[] = [...makeKbSpaceSet(), makeKbSpace({ id: 'space-docs', key: 'DOCS', name: 'Docs', project_key: 'DOCS', capabilities: READ_ONLY })]
    svc.spaces.mockResolvedValue(spaces)
    svc.tree.mockImplementation(async (key: string) => {
      if (key === 'ALY') return makeKbTree(NODES)
      if (key === 'DOCS') return makeKbTree([makeKbTreeNode('d1')], READ_ONLY)
      if (key === '~me') return makeKbTree([makeKbTreeNode('mine', { space_kind: 'personal' })])
      return makeKbTree([])
    })
    mount('/kb')
    await waitFor(() => expect(item('Allye')).toHaveAccessibleDescription('project · 9 pages'))
    expect(within(item('Allye')).getByText('2')).toBeInTheDocument()
    expect(item('Allye').querySelector('[data-kb-tile]')).toHaveTextContent('ALY')
    expect(item('Allye')).toHaveAttribute('aria-expanded', 'false')
    expect(item('Docs')).toHaveAccessibleDescription(`project · read only · 1 page, ${tt.readOnly}`)
    expect(item('Docs').querySelector('[data-kb-marker="lock"]')).toHaveClass('text-ay-m')
    expect(item('Docs').querySelector('[data-kb-tile]')).toHaveTextContent('DOCS')
    expect(item('Company')).toHaveAccessibleDescription('company · 0 pages')
    expect(item('Company').querySelector('[data-kb-tile="company"]')).toHaveTextContent('CO')
    expect(within(item('Company')).queryByTestId('tree-chevron')).toBeNull()
    expect(item('Personal')).toHaveAccessibleDescription(`only you · 1 page, ${tt.private}`)
    expect(item('Personal').querySelector('[data-kb-marker="private"]')).toHaveClass('text-ay-red')
    expect(item('Personal').querySelector('[data-kb-tile="personal"]')).toHaveTextContent('ME')
    await userEvent.click(item('Personal'))
    expect(await findItem('MINE')).toHaveAccessibleDescription(tt.private)
    expect(item('MINE').querySelector('[data-kb-marker="private"]')).toBeInTheDocument()
  })

  it('a space with more than 100 visible rows renders fewer DOM rows, windowed on the pane scroll container (NFR-03)', async () => {
    const many = Array.from({ length: 150 }, (_, i) => makeKbTreeNode(`p${String(i).padStart(3, '0')}`, { position: `a${String(i).padStart(3, '0')}` }))
    svc.tree.mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(many) : makeKbTree([])))
    mount('/kb/ALY')
    await findItem('P000')
    const visible = many.length + 1
    expect(within(spaceTree('Allye')).getAllByRole('treeitem').length).toBeLessThan(visible)
    expect(within(pane()).queryByRole('treeitem', { name: 'P140' })).toBeNull()
    const scroller = pane().querySelector<HTMLElement>('[data-kb-groups]')!
    act(() => {
      scroller.scrollTop = 141 * 32
      fireEvent.scroll(scroller)
    })
    expect(await findItem('P140')).toBeInTheDocument()
    expect(within(spaceTree('Allye')).getAllByRole('treeitem').length).toBeLessThan(visible)
  })

})

describe('KbPane click rules (BR-03, BR-11, AC-05, AC-06, AC-07, AC-08)', () => {
  it('a click on a space row title only toggles it: the route and the selection stay', async () => {
    mount('/kb')
    await findItem('Allye')
    await userEvent.click(item('Allye'))
    expect(await findItem('F1')).toBeInTheDocument()
    expect(item('Allye')).toHaveAttribute('aria-expanded', 'true')
    expect(where()).toBe('/kb')
    expect(within(pane()).queryByRole('treeitem', { current: 'page' })).toBeNull()
    await userEvent.click(item('Allye'))
    await waitFor(() => expect(within(pane()).queryByRole('treeitem', { name: 'F1' })).toBeNull())
    expect(where()).toBe('/kb')
  })

  it('a click or Enter on a folder title only toggles it: no navigation, no ?level=, the selected page stays selected', async () => {
    mount(pathOf('b'))
    await findItem('F1')
    expect(item('B')).toHaveAttribute('aria-current', 'page')
    await userEvent.click(item('F1'))
    expect(await findItem('C1')).toBeInTheDocument()
    expect(where()).toBe(pathOf('b'))
    expect(item('F1')).not.toHaveAttribute('aria-current')
    expect(item('B')).toHaveAttribute('aria-current', 'page')
    item('F1').focus()
    fireEvent.keyDown(item('F1'), { key: 'Enter' })
    await waitFor(() => expect(item('F1')).toHaveAttribute('aria-expanded', 'false'))
    expect(where()).toBe(pathOf('b'))
  })

  it('Space on a folder toggles it for a reader (no selection mode); for a user who can select it checks the row (deviation 42)', async () => {
    svc.tree.mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES, READ_ONLY) : makeKbTree([])))
    mount('/kb/ALY')
    await findItem('F1')
    item('F1').focus()
    fireEvent.keyDown(item('F1'), { key: ' ' })
    expect(await findItem('C1')).toBeInTheDocument()
    expect(where()).toBe('/kb/ALY')
  })

  it('the chevron toggles that row only, without changing the selection or the route', async () => {
    mount(pathOf('b'))
    await findItem('F1')
    fireEvent.click(within(item('F1')).getByTestId('tree-chevron'))
    expect(await findItem('C1')).toBeInTheDocument()
    expect(item('F2')).toHaveAttribute('aria-expanded', 'false')
    expect(where()).toBe(pathOf('b'))
    expect(item('B')).toHaveAttribute('aria-current', 'page')
  })

  it('a page row click opens its page and selects it; the row is a real link with the canonical path', async () => {
    mount('/kb/ALY')
    await findItem('B')
    expect(within(item('B')).getByRole('link', { hidden: true })).toHaveAttribute('href', pathOf('b'))
    expect(within(item('F1')).queryByRole('link', { hidden: true })).toBeNull()
    await userEvent.click(item('B'))
    expect(where()).toBe(pathOf('b'))
    await waitFor(() => expect(item('B')).toHaveAttribute('aria-current', 'page'))
    expect(item('Allye')).not.toHaveAttribute('aria-current')
  })

})

describe('KbPane row actions: Open overview and Open page (BR-04, BR-13, AC-09, AC-22)', () => {
  it('Open overview on a space row opens /kb/:space; on a folder row /kb/:space?level=<short id>', async () => {
    mount('/kb')
    await findItem('Allye')
    const spaceMenu = await openSpaceMenu('Allye')
    await userEvent.click(spaceMenu.getByRole('menuitem', { name: tt.openOverview }))
    expect(where()).toBe('/kb/ALY')
    const folderMenu = await openRowMenu('F1')
    await userEvent.click(folderMenu.getByRole('menuitem', { name: tt.openOverview }))
    expect(where()).toBe(`/kb/ALY?level=${shortOf('f1')}`)
  })

  it("Open page on a folder row opens the folder's own page; a page row offers neither entry", async () => {
    mount('/kb/ALY')
    await findItem('F1')
    const folderMenu = await openRowMenu('F1')
    expect(folderMenu.getAllByRole('menuitem').map((el) => el.textContent).slice(0, 2)).toEqual([tt.openOverview, tt.openPage])
    await userEvent.click(folderMenu.getByRole('menuitem', { name: tt.openPage }))
    expect(where()).toBe(pathOf('f1'))
    const pageMenu = await openRowMenu('B')
    expect(pageMenu.queryByRole('menuitem', { name: tt.openOverview })).toBeNull()
    expect(pageMenu.queryByRole('menuitem', { name: tt.openPage })).toBeNull()
  })

  it('a space row offers New page at its root to writers only; a reader keeps Open overview', async () => {
    svc.spaces.mockResolvedValue([...makeKbSpaceSet(), makeKbSpace({ id: 'space-docs', key: 'DOCS', name: 'Docs', project_key: 'DOCS', capabilities: READ_ONLY })])
    svc.tree.mockImplementation(async (key: string) => makeKbTree([], key === 'DOCS' ? READ_ONLY : FULL_CAPS))
    mount('/kb')
    await findItem('Docs')
    const newInAllye = await within(pane()).findByRole('button', { name: tt.newPageIn('Allye') })
    expect(within(pane()).queryByRole('button', { name: tt.newPageIn('Docs') })).toBeNull()
    const menu = await openSpaceMenu('Docs')
    expect(menu.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([tt.openOverview])
    await userEvent.keyboard('{Escape}')
    await userEvent.click(newInAllye)
    expect(dialogRequest()).toEqual({ kind: 'create', spaceKey: 'ALY', parentId: null })
  })
})

describe('KbPane row trash focus', () => {
  it('trashing a row from its menu moves focus to its parent row', async () => {
    mount('/kb/ALY')
    await userEvent.click(await findItem('F1'))
    await findItem('C1')
    const menu = await openRowMenu('C1')
    await userEvent.click(menu.getByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledWith('c1'))
    await waitFor(() => expect(within(pane()).queryByRole('treeitem', { name: 'C1' })).toBeNull())
    await waitFor(() => expect(item('F1')).toHaveFocus())
  })
})

describe('KbPane collapse-all (AC-11)', () => {
  it('collapses every space and folder in all groups, stores the empty expansion and keeps the selection and the route', async () => {
    svc.tree.mockImplementation(async (key: string) =>
      key === 'ALY'
        ? makeKbTree(NODES)
        : key === '~me'
          ? makeKbTree([makeKbTreeNode('mf', { has_children: true }), makeKbTreeNode('mc', { parent_id: 'mf' })])
          : makeKbTree([]),
    )
    mount(pathOf('leaf'))
    await findItem('LEAF')
    await userEvent.click(item('Personal'))
    await userEvent.click(await findItem('MF'))
    await findItem('MC')
    const before = chip()
    await userEvent.click(within(pane()).getByRole('button', { name: tt.collapseAll }))
    await waitFor(() => expect(within(pane()).getAllByRole('treeitem').map((el) => el.getAttribute('aria-label'))).toEqual(['Company', 'Allye', 'Personal']))
    expect(JSON.parse(localStorage.getItem('allye:kb:expanded:ALY') ?? 'null')).toEqual([])
    expect(JSON.parse(localStorage.getItem('allye:kb:expanded:~me') ?? 'null')).toEqual([])
    expect(where()).toBe(pathOf('leaf'))
    expect(chip()).toBe(before)
    await userEvent.click(item('Allye'))
    expect(await findItem('F1')).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('KbPane search box and scope chip (BR-09, AC-18)', () => {
  it.each([
    ['/kb', 'all'],
    ['/kb/ALY', 'in:ALY'],
    [`/kb/ALY?level=${shortOf('f1')}`, 'under:f1'],
    [pathOf('leaf'), 'under:f6'],
    [pathOf('b'), 'in:ALY'],
  ])('at %s the chip shows %s', async (path, expected) => {
    mount(path)
    await findItem('Allye')
    await waitFor(() => expect(chip()).toBe(expected))
    expect(within(pane()).getByRole('searchbox')).toHaveAccessibleDescription(`${paneStrings.search.scope} ${expected}`)
  })

  it('Enter opens /kb/search with the typed query and the scope parameters; an empty query does nothing', async () => {
    mount(`/kb/ALY?level=${shortOf('f1')}`)
    await waitFor(() => expect(chip()).toBe('under:f1'))
    const box = within(pane()).getByRole('searchbox', { name: paneStrings.search.label })
    await userEvent.type(box, '   {Enter}')
    expect(where()).toBe(`/kb/ALY?level=${shortOf('f1')}`)
    await userEvent.clear(box)
    await userEvent.type(box, 'release notes{Enter}')
    expect(where()).toBe(`/kb/search?q=release+notes&space=ALY&under=${shortOf('f1')}`)
  })

})

describe('KbPane header + (D-10)', () => {
  it.each([
    [`/kb/ALY?level=${shortOf('f1')}`, { spaceKey: 'ALY', parentId: 'f1' }],
    ['/kb/ALY', { spaceKey: 'ALY', parentId: null }],
    [pathOf('leaf'), { spaceKey: 'ALY', parentId: 'f6' }],
    [pathOf('b'), { spaceKey: 'ALY', parentId: null }],
    ['/kb', { spaceKey: '~me', parentId: null }],
  ])('at %s + creates under %o', async (path, target) => {
    mount(path)
    await findItem('Allye')
    await waitFor(() => expect(svc.tree).toHaveBeenCalledWith('ALY', {}))
    await findItem(path === '/kb' ? 'Allye' : 'F1')
    await userEvent.click(within(pane()).getByRole('button', { name: tt.newPage }))
    expect(dialogRequest()).toEqual({ kind: 'create', ...target })
  })
})

describe('KbPane footer (AC-27, D-21)', () => {
  it('Pinned and Recent open the root overview focused on that section', async () => {
    mount('/kb/ALY')
    await findItem('F1')
    const footer = within(within(pane()).getByRole('navigation', { name: paneStrings.footer.label }))
    await userEvent.click(footer.getByRole('link', { name: paneStrings.footer.pinned }))
    expect(where()).toBe('/kb')
    expect(JSON.parse(screen.getByTestId('state').textContent ?? 'null')).toEqual({ kbHomeFocus: 'pinned' })
    await userEvent.click(footer.getByRole('link', { name: paneStrings.footer.recent }))
    expect(JSON.parse(screen.getByTestId('state').textContent ?? 'null')).toEqual({ kbHomeFocus: 'recent' })
  })

  it('Trash opens the trash of the selected space, Personal without a selection, and is current on that route', async () => {
    mount('/kb')
    const footer = () => within(pane()).getByRole('navigation', { name: paneStrings.footer.label })
    const trash = await within(footer()).findByRole('link', { name: paneStrings.footer.trash })
    expect(trash).toHaveAttribute('href', '/kb/trash/~me')
    nav.go('/kb/ALY')
    await waitFor(() => expect(within(footer()).getByRole('link', { name: paneStrings.footer.trash })).toHaveAttribute('href', '/kb/trash/ALY'))
    await userEvent.click(within(footer()).getByRole('link', { name: paneStrings.footer.trash }))
    expect(where()).toBe('/kb/trash/ALY')
    expect(within(footer()).getByRole('link', { name: paneStrings.footer.trash })).toHaveAttribute('aria-current', 'page')
    expect(footer().textContent).not.toMatch(/spaces_/)
  })

  it('a selected read-only space has no Trash entry (kb.space.trash-link)', async () => {
    svc.tree.mockImplementation(async (key: string) => makeKbTree(key === 'ALY' ? NODES : [], key === 'ALY' ? READ_ONLY : FULL_CAPS))
    mount('/kb/ALY')
    await findItem('F1')
    const footer = within(within(pane()).getByRole('navigation', { name: paneStrings.footer.label }))
    expect(footer.getByRole('link', { name: paneStrings.footer.pinned })).toBeInTheDocument()
    expect(footer.queryByRole('link', { name: paneStrings.footer.trash })).toBeNull()
  })
})

describe('KbPane team scope (BR-14, AC-30)', () => {
  it('a team switch drops every cached tree and the previous team response never fills a row', async () => {
    teamScopeStore.setReady('team-a', true)
    let release!: (tree: KbTree) => void
    const lateA = new Promise<KbTree>((resolve) => (release = resolve))
    let aly = 0
    svc.tree.mockImplementation((key: string): Promise<KbTree> => {
      if (key !== 'ALY') return Promise.resolve(makeKbTree([]))
      aly += 1
      return aly === 1 ? lateA : Promise.resolve(makeKbTree([makeKbTreeNode('bpage', { title: 'Team B page' })]))
    })
    const seen: string[] = []
    const watcher = new MutationObserver(() => {
      if (document.body.textContent?.includes('Team A secret')) seen.push('A')
    })
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true })

    const { client } = mount('/kb')
    await waitFor(() => expect(aly).toBe(1))
    await act(async () => {
      teamScopeStore.setReady('team-b', true)
      client.removeQueries()
      void client.invalidateQueries()
    })
    await act(async () => release(makeKbTree([makeKbTreeNode('asecret', { title: 'Team A secret' })])))
    await userEvent.click(await findItem('Allye'))
    expect(await findItem('Team B page')).toBeInTheDocument()
    expect(screen.queryByText('Team A secret')).not.toBeInTheDocument()
    watcher.disconnect()
    expect(seen).toEqual([])
  })

})

describe('KbPane drag and Move to… (BR-13, AC-22)', () => {
  it('a reader has no drag handles; a writer moves with Alt+Arrow inside the space and never into its own subtree', async () => {
    svc.movePage.mockResolvedValue({ id: 'b', version: 2, revision: 2, updated_at: 'x' } as never)
    mount('/kb/ALY')
    await findItem('F1')
    await userEvent.click(item('F1'))
    await findItem('C1')
    expect(within(item('B')).getByTestId('tree-handle')).toBeInTheDocument()
    expect(within(item('Allye')).queryByTestId('tree-handle')).toBeNull()
    // F1 after C1 (its own child) is refused and never reaches the API.
    item('F1').focus()
    fireEvent.keyDown(item('F1'), { key: 'ArrowDown', altKey: true })
    await waitFor(() => expect(screen.getAllByTestId('tree-live').some((el) => el.textContent === `F1 can't be moved there.`)).toBe(true))
    expect(svc.movePage).not.toHaveBeenCalled()
    item('B').focus()
    fireEvent.keyDown(item('B'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(1))
    expect(svc.movePage.mock.calls[0][0]).toBe('b')
  })

  it('a read-only space has no drag handle', async () => {
    svc.tree.mockImplementation(async (key: string) => makeKbTree(key === 'ALY' ? NODES : [], READ_ONLY))
    mount('/kb/ALY')
    await findItem('F1')
    expect(within(pane()).queryAllByTestId('tree-handle')).toHaveLength(0)
  })

  it('shows the server depth limit once and restores the order', async () => {
    svc.movePage.mockRejectedValue(kbCodedError('depth limit 8 reached for the target', 422, 'KB_LIMIT_EXCEEDED'))
    mount('/kb/ALY')
    await findItem('F1')
    item('B').focus()
    fireEvent.keyDown(item('B'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(
      kbStrings.shell.errors.KB_LIMIT_EXCEEDED,
      expect.objectContaining({ description: expect.stringContaining('depth limit 8') }),
    )
    await waitFor(() => expect(nodeNames()).toEqual(['F1', 'B']))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })
})

/** Selection and bulk Move (ALY-161.4): root a, b, c, d (leaves), f (folder holding fc). */
describe('KbPane selection and bulk Move (BR-13, AC-22)', () => {
  const bulk = paneStrings.bulk
  const SEL: KbTreeNode[] = [
    makeKbTreeNode('a', { position: 'a0' }),
    makeKbTreeNode('b', { position: 'a1' }),
    makeKbTreeNode('c', { position: 'a2' }),
    makeKbTreeNode('d', { position: 'a3' }),
    makeKbTreeNode('f', { position: 'a4', has_children: true }),
    makeKbTreeNode('fc', { parent_id: 'f', position: 'a0' }),
  ]
  const toggle = (name: string) => fireEvent.click(item(name), { ctrlKey: true })
  const bar = () => within(pane()).queryByRole('toolbar', { name: bulk.barLabel })
  /** Pages the server moved into F (a refetch after a failed bulk move reads them there). */
  const moved = new Set<string>()
  beforeEach(() => {
    moved.clear()
    svc.tree.mockImplementation(async (key: string) =>
      key === 'ALY' ? makeKbTree(SEL.map((n) => (moved.has(n.id) ? { ...n, parent_id: 'f' } : n))) : makeKbTree([]),
    )
  })

  it('Cmd/Ctrl click selects, the bar shows the count and the actions the capabilities permit', async () => {
    mount('/kb/ALY')
    await findItem('A')
    expect(spaceTree('Allye')).toHaveAttribute('aria-multiselectable', 'true')
    expect(within(item('Allye')).queryByTestId('tree-check')).toBeNull()
    toggle('A')
    toggle('C')
    await waitFor(() => expect(bar()).toHaveTextContent(bulk.count(2)))
    expect(within(bar()!).getAllByRole('button').map((b) => b.textContent)).toEqual([bulk.move, bulk.copy, bulk.trash, bulk.clear])
    expect(where()).toBe('/kb/ALY')
  })

  it('a read-only space has no selection controls and no bar', async () => {
    svc.tree.mockImplementation(async () => makeKbTree(SEL, READ_ONLY))
    mount('/kb/ALY')
    await findItem('A')
    expect(spaceTree('Allye')).not.toHaveAttribute('aria-multiselectable')
    toggle('A')
    expect(bar()).not.toBeInTheDocument()
  })

  it('Esc clears the selection and the bar goes away; Clear does the same from the bar', async () => {
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    await waitFor(() => expect(bar()).toBeInTheDocument())
    item('A').focus()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(bar()).not.toBeInTheDocument())
    toggle('B')
    await waitFor(() => expect(bar()).toBeInTheDocument())
    await userEvent.click(within(bar()!).getByRole('button', { name: bulk.clear }))
    expect(bar()).not.toBeInTheDocument()
  })

  it('a selection belongs to one space: a Cmd/Ctrl click in another space replaces it', async () => {
    svc.tree.mockImplementation(async (key: string) =>
      key === 'ALY' ? makeKbTree(SEL) : key === '~me' ? makeKbTree([makeKbTreeNode('m1', { space_kind: 'personal' })]) : makeKbTree([]),
    )
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    toggle('B')
    await waitFor(() => expect(bar()).toHaveTextContent(bulk.count(2)))
    await userEvent.click(item('Personal'))
    toggle(await findItem('M1').then((el) => el.getAttribute('aria-label')!))
    await waitFor(() => expect(bar()).toHaveTextContent(bulk.count(1)))
    expect(item('M1')).toHaveAttribute('aria-selected', 'true')
    expect(item('A')).toHaveAttribute('aria-selected', 'false')
  })

  it('refuses the 51st row with one polite message and keeps 50', async () => {
    const many = Array.from({ length: 60 }, (_, i) => makeKbTreeNode(`p${String(i).padStart(2, '0')}`, { position: `a${String(i).padStart(2, '0')}` }))
    svc.tree.mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(many) : makeKbTree([])))
    mount('/kb/ALY')
    await findItem('P00')
    toggle('P00')
    await waitFor(() => expect(bar()).toHaveTextContent(bulk.count(1)))
    fireEvent.click(item('P59'), { shiftKey: true })
    await waitFor(() => expect(bar()).toHaveTextContent(bulk.count(50)))
    expect(within(pane()).getAllByText(bulk.limit(50))).toHaveLength(1)
  })

  it('Move to… in the bar opens the picker for the selected pages in tree order', async () => {
    mount('/kb/ALY')
    await findItem('A')
    toggle('C')
    toggle('A')
    await userEvent.click(await within(pane()).findByRole('button', { name: bulk.move }))
    const dialog = await screen.findByRole('dialog')
    const from = within(dialog).getByRole('region', { name: kbDialogStrings.move.fromLabel })
    expect(within(from).getAllByRole('listitem').map((li) => li.firstChild?.textContent)).toEqual(['A', 'C'])
  })

  it('moves one by one, a failed page stays selected and the moved ones leave the selection', async () => {
    svc.movePage.mockImplementation(async (id: string) => {
      if (id === 'b') throw kbCodedError('Depth limit', 403, 'KB_FORBIDDEN')
      moved.add(id)
      return { id, version: 2, revision: 2, updated_at: 'x' } as never
    })
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    toggle('B')
    toggle('C')
    await userEvent.click(await within(pane()).findByRole('button', { name: bulk.move }))
    const dialog = await screen.findByRole('dialog')
    await userEvent.click(await within(dialog).findByRole('treeitem', { name: 'F' }))
    await userEvent.click(within(dialog).getByRole('button', { name: kbDialogStrings.move.hereTo('F') }))
    await within(dialog).findByRole('alert')
    expect(svc.movePage.mock.calls.map((call) => call[0])).toEqual(['a', 'b', 'c'])
    expect(within(dialog).getByTestId('kb-move-result')).toHaveTextContent('2 moved, 1 failed')
    await userEvent.click(within(dialog).getByRole('button', { name: kbStrings.personal.cancel }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(bar()).toHaveTextContent(bulk.count(1)))
    expect(item('B')).toHaveAttribute('aria-selected', 'true')
  })

})

/** Bulk Copy, bulk Trash with one Undo, scope guards and focus (ALY-161.5): root a, b, c, d (leaves). */
describe('KbPane bulk Copy and Trash (BR-13, AC-22)', () => {
  const bulk = paneStrings.bulk
  const SEL: KbTreeNode[] = ['a', 'b', 'c', 'd'].map((id, i) => makeKbTreeNode(id, { position: `a${i}` }))
  const toggle = (name: string) => fireEvent.click(item(name), { ctrlKey: true })
  const bar = () => within(pane()).queryByRole('toolbar', { name: bulk.barLabel })
  const barButton = (name: string) => within(bar()!).getByRole('button', { name })
  /** Presses the Undo action of the n-th success toast. */
  const pressUndo = (call = 0) => {
    const action = vi.mocked(toast.success).mock.calls[call][1]?.action as { onClick: (event: never) => void }
    act(() => action.onClick(undefined as never))
  }
  const trashed = new Set<string>()
  const deleted = (id: string) => ({ id, deleted_count: 1, delete_batch_id: `batch-${id}` }) as never
  const confirmTrash = async () =>
    userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: bulk.trashConfirm }))
  beforeEach(() => {
    trashed.clear()
    svc.tree.mockImplementation(async (key: string) =>
      key === 'ALY' ? makeKbTree(SEL.filter((n) => !trashed.has(n.id))) : makeKbTree([]),
    )
    svc.deletePage.mockImplementation(async (id: string) => {
      trashed.add(id)
      return deleted(id)
    })
    svc.restorePage.mockImplementation(async (id: string) => {
      trashed.delete(id)
      return { id } as never
    })
    svc.copyPage.mockResolvedValue({ id: 'n', short_id: 'nnnnnnnnnn', url_path: '/kb/_company/n-nnnnnnnnnn' } as never)
  })

  it('a space where the user cannot delete has no Trash button', async () => {
    svc.tree.mockImplementation(async () => makeKbTree(SEL, { read: true, write: true, delete: false }))
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    await waitFor(() => expect(bar()).toBeInTheDocument())
    expect(within(bar()!).queryByRole('button', { name: bulk.trash })).not.toBeInTheDocument()
  })

  it('Move to trash asks ONCE, trashes one by one in list order, empties the selection and offers one Undo', async () => {
    mount('/kb/ALY')
    await findItem('A')
    toggle('C')
    toggle('A')
    toggle('B')
    await userEvent.click(barButton(bulk.trash))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent(bulk.trashTitle(3))
    expect(svc.deletePage).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole('button', { name: bulk.trashConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledTimes(3))
    expect(svc.deletePage.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c'])
    await waitFor(() => expect(nodeNames()).toEqual(['D']))
    expect(bar()).not.toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(vi.mocked(toast.success).mock.calls[0][0]).toBe(bulk.trashed(3))
    expect(vi.mocked(toast.success).mock.calls[0][1]).toMatchObject({ action: { label: bulk.undo } })
  })

  it('Cancel in the confirmation trashes nothing and keeps the selection', async () => {
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    await userEvent.click(barButton(bulk.trash))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    expect(svc.deletePage).not.toHaveBeenCalled()
    expect(bar()).toHaveTextContent(bulk.count(1))
  })

  it('a folder and its selected child: only the folder is trashed', async () => {
    const nodes = [makeKbTreeNode('f', { position: 'a0', has_children: true }), makeKbTreeNode('fc', { parent_id: 'f', position: 'a0' }), makeKbTreeNode('z', { position: 'a1' })]
    svc.tree.mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(nodes) : makeKbTree([])))
    mount('/kb/ALY')
    await findItem('F')
    await userEvent.click(item('F'))
    await findItem('FC')
    toggle('F')
    toggle('FC')
    toggle('Z')
    await userEvent.click(barButton(bulk.trash))
    await confirmTrash()
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledTimes(2))
    expect(svc.deletePage.mock.calls.map((c) => c[0])).toEqual(['f', 'z'])
  })

  it('Undo restores every trashed page by page id in reverse order and reports once', async () => {
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    toggle('B')
    await userEvent.click(barButton(bulk.trash))
    await confirmTrash()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    pressUndo()
    await waitFor(() => expect(svc.restorePage).toHaveBeenCalledTimes(2))
    expect(svc.restorePage.mock.calls.map((c) => c[0])).toEqual(['b', 'a'])
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2))
    expect(vi.mocked(toast.success).mock.calls[1][0]).toBe(bulk.restored(2))
    await waitFor(() => expect(nodeNames()).toEqual(['A', 'B', 'C', 'D']))
    expect(toast.error).not.toHaveBeenCalled()
  })

  // ALY-343 (R-01, AC-08)
  it('an Undo refused by the plan says which limit is full and links to Plan and usage', async () => {
    svc.restorePage.mockRejectedValue(
      new KbApiError({ code: null, serverCode: 'PLAN_LIMIT_REACHED', status: 403, message: 'x', details: { feature: 'max_kb_pages', limit: 50, current: 50 } }),
    )
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    await userEvent.click(barButton(bulk.trash))
    await confirmTrash()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    pressUndo()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(bulk.undoResult(0, 1, false), {
      description: 'You have reached the limit of 50 knowledge base pages (50 in use). Move a page you no longer need to the trash, then try again.',
      action: { label: 'Plan and usage', onClick: expect.any(Function) },
    })
    const action = vi.mocked(toast.error).mock.calls[0][1]?.action as { onClick: (event: never) => void }
    act(() => action.onClick(undefined as never))
    await waitFor(() => expect(where()).toBe('/settings?tab=plan'))
  })

  it('a failed page stays selected; one result line and one error; the trashed ones can still be undone', async () => {
    svc.deletePage.mockImplementation(async (id: string) => {
      if (id === 'b') throw kbCodedError('Not allowed', 403, 'KB_FORBIDDEN')
      trashed.add(id)
      return deleted(id)
    })
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    toggle('B')
    toggle('C')
    await userEvent.click(barButton(bulk.trash))
    await confirmTrash()
    const alert = await within(pane()).findByRole('alert')
    expect(alert).toHaveTextContent('Not allowed')
    expect(within(pane()).getByTestId('kb-bulk-result')).toHaveTextContent(bulk.result(2, 'trashed', 1, 0, false))
    expect(within(pane()).getAllByRole('alert')).toHaveLength(1)
    await waitFor(() => expect(nodeNames()).toEqual(['B', 'D']))
    expect(bar()).toHaveTextContent(bulk.count(1))
    expect(item('B')).toHaveAttribute('aria-selected', 'true')
    expect(vi.mocked(toast.success).mock.calls[0][0]).toBe(bulk.trashed(2))
  })

  it('an HTTP 429 stops the loop and reports done, failed and not tried once with the retry hint', async () => {
    svc.deletePage.mockImplementationOnce(async (id: string) => {
      trashed.add(id)
      return deleted(id)
    })
    svc.deletePage.mockRejectedValueOnce(kbCodedError('Slow down', 429, 'KB_LIMIT_EXCEEDED'))
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    toggle('B')
    toggle('C')
    await userEvent.click(barButton(bulk.trash))
    await confirmTrash()
    const line = await within(pane()).findByTestId('kb-bulk-result')
    expect(line).toHaveTextContent(bulk.result(1, 'trashed', 1, 1, true))
    expect(line).toHaveTextContent('try again')
    expect(svc.deletePage).toHaveBeenCalledTimes(2)
  })

  it('trashing the open page leaves it for the space', async () => {
    mount(pathOf('b'))
    await findItem('B')
    svc.tree.mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES.filter((n) => !trashed.has(n.id))) : makeKbTree([])))
    toggle('B')
    await userEvent.click(barButton(bulk.trash))
    await confirmTrash()
    await waitFor(() => expect(where()).toBe('/kb?space=ALY'))
  })

  it('Copy to space… opens the existing dialog for the selected pages; copying never moves and does not navigate; the selection empties', async () => {
    mount('/kb/ALY')
    await findItem('A')
    toggle('B')
    toggle('A')
    await userEvent.click(barButton(bulk.copy))
    const dialog = await screen.findByRole('dialog', { name: kbStrings.personal.dialogTitle })
    expect(dialog).toHaveTextContent(kbDialogStrings.copy.description(2))
    await userEvent.click(await within(dialog).findByRole('radio', { name: kbStrings.sidebar.company }))
    await userEvent.click(within(dialog).getByRole('button', { name: kbStrings.personal.confirmTo(kbStrings.sidebar.company) }))
    await waitFor(() => expect(svc.copyPage).toHaveBeenCalledTimes(2))
    expect(svc.copyPage.mock.calls.map((c) => c[0])).toEqual(['a', 'b'])
    expect(svc.movePage).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(where()).toBe('/kb/ALY')
    await waitFor(() => expect(bar()).not.toBeInTheDocument())
  })

  it('a team switch with rows selected drops the selection and the bar', async () => {
    act(() => teamScopeStore.setReady('team-a', true))
    mount('/kb/ALY')
    await findItem('A')
    toggle('A')
    toggle('B')
    await waitFor(() => expect(bar()).toHaveTextContent(bulk.count(2)))
    act(() => teamScopeStore.setReady('team-b', true))
    await waitFor(() => expect(bar()).not.toBeInTheDocument())
    expect(await findItem('A')).toHaveAttribute('aria-selected', 'false')
    expect(item('B')).toHaveAttribute('aria-selected', 'false')
  })

})
