import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider, toast } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities } from '@/types/kb.types'
import { KbPane } from '../KbPane'
import { KbDialogProvider, useKbDialogs } from '../dialog-store'
import { KB_EMPTY_SHELL, KbShellContext } from '../kb-shell-context'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
import { canDropKbNode } from '../kb-sidebar-state'
import { paneStrings } from '../pane-strings'
import {
  FULL_CAPS,
  kbCodedError,
  kbWrapper,
  makeKbPage,
  makeKbSpaceSet,
  makeKbTree,
  makeKbTreeNode,
  makeQueryClient,
} from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), movePage: vi.fn(), deletePage: vi.fn(), getPage: vi.fn() } }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar

/** a (open: a1, a2) , b (b1) , c */
const NODES = [
  makeKbTreeNode('a', { has_children: true, position: 'a0' }),
  makeKbTreeNode('a1', { parent_id: 'a', position: 'a0' }),
  makeKbTreeNode('a2', { parent_id: 'a', position: 'a1' }),
  makeKbTreeNode('b', { has_children: true, position: 'a1' }),
  makeKbTreeNode('b1', { parent_id: 'b', position: 'a0' }),
  makeKbTreeNode('c', { position: 'a2' }),
]

function Probe() {
  const { request } = useKbDialogs()
  const location = useLocation()
  return (
    <>
      <output data-testid="dialog">{JSON.stringify(request)}</output>
      <output data-testid="path">{location.pathname}</output>
    </>
  )
}

/** The open page the shell carries for `activeId` (the pane reveals the level it is in). */
function shellFor(nodes: typeof NODES, activeId?: string) {
  const node = activeId ? nodes.find((n) => n.id === activeId) : undefined
  const page = node
    ? makeKbPage({ id: node.id, short_id: node.short_id, parent_id: node.parent_id, url_path: node.url_path, title: node.title })
    : null
  return { ...KB_EMPTY_SHELL, spaceKey: 'ALY', page }
}

/** The KB pane on the root level of ALY, or on the level of the page named by `activeId`. */
function setup(props: { activeId?: string; caps?: KbCapabilities; nodes?: typeof NODES; client?: ReturnType<typeof makeQueryClient> } = {}) {
  // Only ALY holds the nodes: the tree pane loads every listed space (ALY-253 AC-02).
  svc.tree.mockImplementation((key: string) => Promise.resolve(makeKbTree(key === 'ALY' ? (props.nodes ?? NODES) : [], props.caps ?? FULL_CAPS)))
  const active = props.activeId ? (props.nodes ?? NODES).find((n) => n.id === props.activeId) : undefined
  const Wrapper = kbWrapper(active?.url_path ?? '/kb/ALY', props.client)
  return render(
    <Wrapper>
      <ConfirmProvider>
        <KbDialogProvider>
          <KbShellContext.Provider value={shellFor(props.nodes ?? NODES, props.activeId)}>
            <KbPane />
          </KbShellContext.Provider>
          <Probe />
        </KbDialogProvider>
      </ConfirmProvider>
    </Wrapper>,
  )
}

/** Node rows of the ALY space tree (below its space row). */
const names = () =>
  within(screen.getByRole('tree', { name: 'Allye' }))
    .getAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-level') !== '1')
    .map((el) => el.getAttribute('aria-label'))
/** Generated ids (Radix row menus, dnd-kit live regions) differ between two renders. */
const withoutGeneratedIds = (html: string) =>
  html.replace(/radix-_r_[a-z0-9]+_/g, 'radix-id').replace(/(DndDescribedBy|DndLiveRegion)-\d+/g, '$1-id')
/** The DOM with sorted attributes: an attribute set on a later commit lands last, the content is what counts. */
function canonical(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (!(node instanceof Element)) return ''
  const attrs = Array.from(node.attributes)
    .map((a) => `${a.name}="${a.value}"`)
    .sort()
    .join(' ')
  return `<${node.tagName} ${attrs}>${Array.from(node.childNodes).map(canonical).join('')}</${node.tagName}>`
}
const item = (name: string) => screen.getByRole('treeitem', { name })

let restore: () => void
beforeAll(() => {
  restore = installViewport({ height: 480 })
})
afterAll(async () => {
  await drainVirtualizer()
  restore()
})
beforeEach(() => {
  localStorage.clear()
  kbExpansion.collapseAll(['_company', 'ALY', '~me'])
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  kbPaneState.reset()
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset()
  svc.movePage.mockReset()
  svc.deletePage.mockReset()
  svc.getPage.mockReset()
  vi.mocked(toast.error).mockClear()
})
afterEach(() => vi.clearAllMocks())

describe('KbTree data and selection (AC-01)', () => {
  it('renders the visible rows of the space with levels, selection and the active page ancestors open', async () => {
    setup({ activeId: 'a1' })
    await screen.findByRole('treeitem', { name: 'A1' })
    // Tree pane (ALY-253.3): the open page's space and ancestors are expanded in place, other folders stay closed.
    expect(names()).toEqual(['A', 'A1', 'A2', 'B', 'C'])
    expect(item('A')).toHaveAttribute('aria-expanded', 'true')
    expect(item('A1')).toHaveAttribute('aria-level', '3')
    expect(item('A1')).toHaveAttribute('aria-current', 'page')
    expect(item('A2')).toHaveAttribute('aria-selected', 'false')
    expect(item('B')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('treeitem', { name: 'B1' })).not.toBeInTheDocument()
    expect(svc.tree).toHaveBeenCalledWith('ALY', {})
  })

  it('navigates to the node url_path on select', async () => {
    setup()
    await screen.findByRole('treeitem', { name: 'C' })
    await userEvent.click(item('C'))
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY/c-cxxxxxxxxx')
  })

  it('never navigates to an unsafe url_path', async () => {
    setup({ nodes: [makeKbTreeNode('c', { url_path: 'https://evil.example/x' })] as typeof NODES })
    await screen.findByRole('treeitem', { name: 'C' })
    await userEvent.click(item('C'))
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
    expect(screen.getByTestId('path')).not.toHaveTextContent('evil')
  })

  it('renders pane rows as real links to the canonical path, and no link for an unsafe url_path', async () => {
    setup({
      nodes: [
        makeKbTreeNode('c', { position: 'a0' }),
        makeKbTreeNode('d', { position: 'a1', url_path: 'javascript:alert(1)' }),
      ] as typeof NODES,
    })
    await screen.findByRole('treeitem', { name: 'D' })
    expect(within(item('C')).getByRole('link', { hidden: true })).toHaveAttribute('href', '/kb/ALY/c-cxxxxxxxxx')
    expect(within(item('D')).queryByRole('link', { hidden: true })).toBeNull()
  })

  it('shows a favourite star state from the local favourites', async () => {
    localStorage.setItem('allye:kb:favourites:t1:u1', JSON.stringify(['cxxxxxxxxx']))
    setup()
    await screen.findByRole('treeitem', { name: 'C' })
    expect(item('C')).toHaveAttribute('data-favourite', 'true')
    expect(item('B')).not.toHaveAttribute('data-favourite')
  })
})

describe('KbTree states (AC-14)', () => {
  it('renders the same neutral unavailable line for a forbidden and a missing space tree', async () => {
    const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
    svc.tree.mockImplementation(async (key: string) => {
      if (key === 'ALY') throw kbCodedError('secret', 403, 'KB_FORBIDDEN')
      return makeKbTree([])
    })
    const Wrapper = kbWrapper('/kb/ALY')
    const tree = (
      <Wrapper>
        <ConfirmProvider>
          <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey: 'ALY' }}>
            <KbPane />
          </KbShellContext.Provider>
        </ConfirmProvider>
      </Wrapper>
    )
    // Every other listed tree has answered: only the failing space can differ between the two renders.
    const settled = async () => {
      await screen.findByText(paneStrings.tree.unavailable)
      await waitFor(() => expect(screen.getByRole('treeitem', { name: kbStrings.sidebar.personal })).toHaveAccessibleDescription(/0 pages/))
      await waitFor(() => expect(screen.getByRole('treeitem', { name: kbStrings.sidebar.company })).toHaveAccessibleDescription(/0 pages/))
    }
    const a = render(tree)
    await settled()
    const forbidden = withoutGeneratedIds(canonical(pane()))
    a.unmount()
    svc.tree.mockImplementation(async (key: string) => {
      if (key === 'ALY') throw kbCodedError('nope', 404, 'KB_NOT_FOUND')
      return makeKbTree([])
    })
    render(tree)
    await settled()
    expect(withoutGeneratedIds(canonical(pane()))).toBe(forbidden)
    expect(forbidden).not.toMatch(/secret|nope/)
  })

  it('shows a retryable inline error for a server failure, not not-found', async () => {
    svc.tree.mockRejectedValueOnce(kbCodedError('db down', 500))
    setup()
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByRole('button', { name: /try again|retry/i })).toBeInTheDocument()
    expect(screen.queryByText(kbStrings.shell.notFoundTitle)).not.toBeInTheDocument()
    await userEvent.click(within(alert).getByRole('button', { name: /try again|retry/i }))
    await screen.findByRole('treeitem', { name: 'A' })
  })

  it('an empty space has no node rows; New page at its root for writers and none for readers', async () => {
    const writer = setup({ nodes: [] })
    const create = await screen.findByRole('button', { name: paneStrings.tree.newPageIn('Allye') })
    expect(names()).toEqual([])
    await userEvent.click(create)
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toEqual({
      kind: 'create',
      spaceKey: 'ALY',
      parentId: null,
    })
    writer.unmount()
    setup({ nodes: [], caps: { read: true, write: false, delete: false } })
    await screen.findByRole('button', { name: paneStrings.tree.spaceMenu('Allye') })
    expect(screen.queryByRole('button', { name: paneStrings.tree.newPageIn('Allye') })).not.toBeInTheDocument()
  })
})

describe('KbTree move (AC-01, BR-03, AC-14)', () => {
  it('moves optimistically through kbService.movePage and keeps the new order', async () => {
    let resolve!: (v: unknown) => void
    svc.movePage.mockImplementation(() => new Promise((r) => (resolve = r)) as never)
    setup()
    await screen.findByRole('treeitem', { name: 'C' })
    fireEvent.keyDown(item('C'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(1))
    expect(svc.movePage).toHaveBeenCalledWith('c', { parent: null, before: 'b' })
    await waitFor(() => expect(names()).toEqual(['A', 'C', 'B']))
    resolve({ id: 'c', revision: 2, version: 2, updated_at: '' })
    await waitFor(() => expect(screen.getByRole('tree', { name: 'Allye' })).not.toHaveAttribute('aria-busy', 'true'))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('rolls back on a coded rejection and shows mapped copy plus the server detail on ONE surface', async () => {
    svc.movePage.mockRejectedValue(kbCodedError('Revision 7 is stale for page c', 409, 'KB_STALE_REVISION'))
    setup()
    await screen.findByRole('treeitem', { name: 'C' })
    fireEvent.keyDown(item('C'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(
      kbStrings.shell.errors.KB_STALE_REVISION,
      expect.objectContaining({ description: expect.stringContaining('Revision 7 is stale for page c') }),
    )
    await waitFor(() => expect(names()).toEqual(['A', 'B', 'C']))
    // exactly one surface: no inline error next to the tree
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('does not emit a cycle: a page is never dropped into its own subtree', async () => {
    // The open page A1 expands A in place, so A sits right above its own child A1 in the space tree.
    setup({ activeId: 'a1' })
    await screen.findByRole('treeitem', { name: 'A1' })
    expect(names()).toEqual(['A', 'A1', 'A2', 'B', 'C'])
    // A moved after its next visible row (its own child A1) is forbidden
    fireEvent.keyDown(item('A'), { key: 'ArrowDown', altKey: true })
    // One tree per space: the refusal is announced in the ALY tree's own live region.
    const space = screen.getByRole('tree', { name: 'Allye' }).closest('[data-kb-space]') as HTMLElement
    await waitFor(() => expect(within(space).getByTestId('tree-live')).toHaveTextContent(/can.?t be moved/i))
    expect(svc.movePage).not.toHaveBeenCalled()
  })

  it('canDropKbNode forbids itself and every descendant for every mode, allows siblings and others', () => {
    for (const mode of ['before', 'after', 'inside'] as const) {
      expect(canDropKbNode(NODES, 'a', 'a', mode)).toBe(false)
      expect(canDropKbNode(NODES, 'a', 'a1', mode)).toBe(false)
      expect(canDropKbNode(NODES, 'a', 'b', mode)).toBe(true)
      expect(canDropKbNode(NODES, 'a1', 'a', mode)).toBe(true)
    }
    expect(canDropKbNode(NODES, 'zzz', 'a', 'inside')).toBe(false)
  })

  it('has no drag handles and no move intent without write capability', async () => {
    setup({ caps: { read: true, write: false, delete: false } })
    await screen.findByRole('treeitem', { name: 'C' })
    expect(screen.queryAllByTestId('tree-handle')).toHaveLength(0)
    fireEvent.keyDown(item('C'), { key: 'ArrowUp', altKey: true })
    await Promise.resolve()
    expect(svc.movePage).not.toHaveBeenCalled()
  })
})

describe('KbTree row actions by capability (BR-03, BR-06)', () => {
  const CASES: Array<{ name: string; caps: KbCapabilities; add: boolean; copy: boolean; trash: boolean; handles: boolean }> = [
    { name: 'no access', caps: { read: false, write: false, delete: false }, add: false, copy: false, trash: false, handles: false },
    { name: 'read-only', caps: { read: true, write: false, delete: false }, add: false, copy: true, trash: false, handles: false },
    { name: 'writer', caps: { read: true, write: true, delete: false }, add: true, copy: true, trash: false, handles: true },
    { name: 'deleter', caps: { read: true, write: true, delete: true }, add: true, copy: true, trash: true, handles: true },
  ]

  it.each(CASES)('$name gets exactly the permitted actions', async ({ caps, add, copy, trash, handles }) => {
    setup({ caps })
    await screen.findByRole('treeitem', { name: 'C' })
    expect(!!screen.queryByRole('button', { name: t.addSubpage('C') })).toBe(add)
    expect(screen.queryAllByTestId('tree-handle').length > 0).toBe(handles)
    if (!caps.read) {
      // An unreadable space has no rows to act on (BR-08): not even the device-local favourite.
      expect(screen.queryByRole('button', { name: t.nodeMenu('C') })).toBeNull()
      return
    }
    await userEvent.click(screen.getByRole('button', { name: t.nodeMenu('C') }))
    const menu = await screen.findByRole('menu')
    const labels = within(menu).getAllByRole('menuitem').map((el) => el.textContent)
    expect(labels.includes(kbStrings.personal.copyAction)).toBe(copy)
    expect(labels.includes(kbStrings.trash.deleteAction)).toBe(trash)
    expect(labels).toContain(t.favourite)
  })

  it('opens the create dialog for a child from the + button without selecting the row', async () => {
    setup()
    await screen.findByRole('treeitem', { name: 'C' })
    await userEvent.click(screen.getByRole('button', { name: t.addSubpage('C') }))
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toEqual({
      kind: 'create',
      spaceKey: 'ALY',
      parentId: 'c',
    })
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
    expect(screen.getByTestId('path')).not.toHaveTextContent('c-cxxxxxxxxx')
  })

  it('opens the copy dialog and toggles the favourite from the menu', async () => {
    setup()
    await screen.findByRole('treeitem', { name: 'C' })
    await userEvent.click(screen.getByRole('button', { name: t.nodeMenu('C') }))
    await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.personal.copyAction }))
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toMatchObject({ kind: 'copy', pageId: 'c', title: 'C' })
    await userEvent.click(screen.getByRole('button', { name: t.nodeMenu('C') }))
    await userEvent.click(await screen.findByRole('menuitem', { name: t.favourite }))
    expect(JSON.parse(localStorage.getItem('allye:kb:favourites:t1:u1') ?? '[]')).toEqual(['cxxxxxxxxx'])
    await waitFor(() => expect(item('C')).toHaveAttribute('data-favourite', 'true'))
  })

  it('confirms before moving to the trash, removes the subtree optimistically and calls deletePage', async () => {
    svc.deletePage.mockResolvedValue({} as never)
    setup()
    await screen.findByRole('treeitem', { name: 'B' })
    await userEvent.click(screen.getByRole('button', { name: t.nodeMenu('B') }))
    await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    expect(svc.deletePage).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledWith('b'))
  })

  it('shows a rejected delete once through the toast and restores the row', async () => {
    svc.deletePage.mockRejectedValue(kbCodedError('not yours', 403, 'KB_FORBIDDEN'))
    setup()
    await screen.findByRole('treeitem', { name: 'C' })
    await userEvent.click(screen.getByRole('button', { name: t.nodeMenu('C') }))
    await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(kbStrings.shell.errors.KB_FORBIDDEN, expect.objectContaining({ description: 'not yours' }))
    expect(toast.error).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(names()).toContain('C'))
  })
})
