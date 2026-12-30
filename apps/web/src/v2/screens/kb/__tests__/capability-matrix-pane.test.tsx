import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbCapabilities, KbTreeNode } from '@/types/kb.types'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { kbDialogStrings } from '../dialogs/strings'
import { KbDialogProvider, useKbDialogs, type KbDialogRequest } from '../dialog-store'
import { KB_EMPTY_SHELL, KbShellContext } from '../kb-shell-context'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
import { KbPage } from '../KbPage'
import { KbPageContextProvider } from '../kb-page-context'
import { KbPane } from '../KbPane'
import { KbPhoneTree } from '../KbPhoneTree'
import { paneStrings } from '../pane-strings'
import {
  KB_CAPABILITY_SETS,
  kbCodedError,
  kbPageWrapper,
  kbWrapper,
  makeKbPage,
  makeKbSpaceSet,
  makeKbTree,
  makeKbTreeNode,
  makeQueryClient,
  stubMediaMd,
  v1Passes,
} from './harness'

// ALY-161.10 (BR-09, AC-16): for no access, read-only, writer, deleter and delete without write, the controls the
// epic added or moved show EXACTLY where their gate passes, in both directions: pane row actions, drag handles,
// selection and bulk bar, the `m` keys, the Move picker, the phone tree list and the phone page menu, the pane on the trash
// route (ALY-253.3: the trash is the main region's; the pane never offers Restore or Delete forever).
// The expectations come from the hand-derived v1 table in harness.ts (V1_KB_GATES), never from the v2 wrappers.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [], isLoading: false }) }))
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: ({ content }: { content: string }) => <div data-testid="viewer">{content}</div>,
  Editor: () => <div data-testid="editor">editor</div>,
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      spaces: vi.fn(),
      tree: vi.fn(),
      getPage: vi.fn(),
      movePage: vi.fn(),
      deletePage: vi.fn(),
      copyPage: vi.fn(),
      trash: vi.fn(),
      restorePage: vi.fn(),
      presence: vi.fn(),
      closeSession: vi.fn(),
      updatePage: vi.fn(),
      search: vi.fn(),
    },
  }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar
const bulk = paneStrings.bulk
const MOVE = kbDialogStrings.move.title
const SETS = KB_CAPABILITY_SETS.map((s) => [s.name, s.caps] as const)
const READABLE = SETS.filter(([name]) => name !== 'no access')

// Root: A, B (leaves) and F (folder holding FC).
const NODES: KbTreeNode[] = [
  makeKbTreeNode('a', { position: 'a0' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('f', { position: 'a2', has_children: true }),
  makeKbTreeNode('fc', { parent_id: 'f', position: 'a0' }),
]

/** What the gates permit for a set, derived from the v1 table. */
const allowed = (name: string) => ({
  create: v1Passes(name, 'kb.page.create-child'),
  reorder: v1Passes(name, 'kb.tree.reorder'),
  copy: v1Passes(name, 'kb.page.copy-to-space'),
  trash: v1Passes(name, 'kb.page.delete'),
  trashLink: v1Passes(name, 'kb.space.trash-link'),
  newPage: v1Passes(name, 'kb.space.empty.create'),
})

function DialogKind() {
  const { request } = useKbDialogs()
  return <output data-testid="dialog">{request?.kind ?? ''}</output>
}

function setTree(caps: KbCapabilities, nodes: KbTreeNode[] = NODES) {
  svc.tree.mockReset().mockImplementation(async (key: string) => {
    if (key === 'ALY') return makeKbTree(nodes, caps)
    return makeKbTree([])
  })
}

let restoreViewport: () => void
const originalMatchMedia = window.matchMedia
beforeAll(() => {
  restoreViewport = installViewport({ height: 640 })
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
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  for (const fn of Object.values(svc)) (fn as ReturnType<typeof vi.fn>).mockReset()
  svc.spaces.mockResolvedValue(makeKbSpaceSet())
  svc.getPage.mockResolvedValue(makeKbPage())
  svc.presence.mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 } as never)
  svc.trash.mockResolvedValue({ space_id: 'space-1', items: [] })
})
afterEach(() => {
  window.matchMedia = originalMatchMedia
  teamScopeStore.reset()
  kbPaneState.reset()
  vi.restoreAllMocks()
})

// ── 1. The desktop pane ────────────────────────────────────────────────────────────────────────────

describe('pane (KbPane): row actions, drag handles, selection and bulk bar per capability set', () => {
  function mountPane() {
    const Wrapper = kbWrapper('/kb/ALY')
    return render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey: 'ALY' }}>
              <KbPane />
            </KbShellContext.Provider>
            <DialogKind />
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
  }
  const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
  const rowOf = (name: string) => within(pane()).findByRole('treeitem', { name })

  it('no access: an unreadable space tree shows the neutral unavailable line and no node row, no node menu, no selection and no bar', async () => {
    svc.tree.mockImplementation(async (key: string) => {
      if (key === 'ALY') throw kbCodedError('no', 403, 'KB_FORBIDDEN')
      return makeKbTree([])
    })
    mountPane()
    const tree = within(await within(pane()).findByRole('tree', { name: 'Allye' }))
    await within(pane()).findByText(paneStrings.tree.unavailable)
    expect(tree.getAllByRole('treeitem').map((el) => el.getAttribute('aria-label'))).toEqual(['Allye'])
    expect(screen.queryByText(kbStrings.shell.notFoundTitle)).toBeNull()
    expect(screen.queryByTestId('tree-handle')).toBeNull()
    expect(screen.queryByRole('toolbar', { name: bulk.barLabel })).toBeNull()
    expect(screen.queryByRole('button', { name: /subpage/i })).toBeNull()
    expect(screen.queryByRole('button', { name: paneStrings.tree.newPageIn('Allye') })).toBeNull()
    expect(within(pane()).getByRole('tree', { name: 'Allye' })).not.toHaveAttribute('aria-multiselectable')
    expect(pane().textContent).not.toMatch(/permission/i)
  })

  it.each(READABLE)('%s: the row menu holds exactly Copy to space, Move to…, favourite and Trash its gates permit; add sub-page only with write', async (name, caps) => {
    setTree(caps)
    mountPane()
    await rowOf('B')
    const want = allowed(name)
    expect(!!screen.queryByRole('button', { name: t.addSubpage('B') })).toBe(want.create)
    await userEvent.click(screen.getByRole('button', { name: t.nodeMenu('B') }))
    const labels = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    expect(labels).toEqual([
      ...(want.copy ? [kbStrings.personal.copyAction] : []),
      ...(want.reorder ? [MOVE] : []),
      t.favourite,
      ...(want.trash ? [kbStrings.trash.deleteAction] : []),
    ])
  })

  it.each(READABLE)('%s: drag handles exist only with reorder (kb.tree.reorder)', async (name, caps) => {
    setTree(caps)
    mountPane()
    await rowOf('B')
    await waitFor(() => expect(screen.queryAllByTestId('tree-handle').length > 0).toBe(allowed(name).reorder))
  })

  it.each(READABLE)('%s: selection controls and the bulk bar offer exactly Move to…, Copy to space… and Move to trash the gates permit', async (name, caps) => {
    setTree(caps)
    mountPane()
    const a = await rowOf('A')
    const b = await rowOf('B')
    const want = allowed(name)
    const selectable = want.reorder || want.trash
    const tree = within(pane()).getByRole('tree', { name: 'Allye' })
    if (selectable) expect(tree).toHaveAttribute('aria-multiselectable', 'true')
    else expect(tree).not.toHaveAttribute('aria-multiselectable')
    fireEvent.click(a, { ctrlKey: true })
    fireEvent.click(b, { ctrlKey: true })
    const bar = () => within(pane()).queryByRole('toolbar', { name: bulk.barLabel })
    if (!selectable) {
      // Nothing is selectable: the click opens nothing selected and no bar ever appears.
      expect(bar()).toBeNull()
      return
    }
    await waitFor(() => expect(bar()).toHaveTextContent(bulk.count(2)))
    expect(within(bar()!).getAllByRole('button').map((el) => el.textContent)).toEqual([
      ...(want.reorder ? [bulk.move] : []),
      ...(want.copy ? [bulk.copy] : []),
      ...(want.trash ? [bulk.trash] : []),
      bulk.clear,
    ])
  })

  const KEYS = [
    ['m', 'm'],
    ['Shift+Ctrl+M', '{Control>}{Shift>}m{/Shift}{/Control}'],
  ] as const
  it.each(READABLE.flatMap(([name, caps]) => KEYS.map(([label, keys]) => [name, label, keys, caps] as const)))(
    '%s: the %s key opens Move to… only with reorder',
    async (name, _label, keys, caps) => {
      setTree(caps)
      mountPane()
      const row = await rowOf('B')
      row.focus()
      await userEvent.keyboard(keys)
      const expected = allowed(name).reorder ? 'move' : ''
      await waitFor(() => expect(screen.getByTestId('dialog')).toHaveTextContent(expected))
      // A key that is refused stays refused after the tree settles.
      expect(screen.getByTestId('dialog').textContent).toBe(expected)
    },
  )
})

// ── 2. The Move picker ─────────────────────────────────────────────────────────────────────────────

describe('Move picker (KbMoveDialog): opens with write only, one space, never the moved pages', () => {
  function Opener({ request }: { request: KbDialogRequest }) {
    const { show } = useKbDialogs()
    return <button onClick={() => show(request)}>open-move</button>
  }
  async function showMove(caps: KbCapabilities | 'forbidden') {
    if (caps === 'forbidden') svc.tree.mockRejectedValue(kbCodedError('no', 403, 'KB_FORBIDDEN'))
    else setTree(caps)
    const Wrapper = kbWrapper('/kb/ALY')
    render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <Opener request={{ kind: 'move', pageIds: ['f'], spaceKey: 'ALY' }} />
            <KbDialogHost />
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'open-move' }))
  }

  it('no access: no picker, only the generic failure notice', async () => {
    await showMove('forbidden')
    expect(await screen.findByRole('alert')).toHaveTextContent(kbStrings.shell.errors.generic)
    expect(screen.queryByRole('button', { name: /^Move here/ })).toBeNull()
    expect(screen.queryByRole('treeitem')).toBeNull()
  })

  it.each(READABLE)('%s: the picker (Move here, targets of this space only, never the moved folder or what is inside it) or the notice', async (name, caps) => {
    await showMove(caps)
    if (!allowed(name).reorder) {
      expect(await screen.findByText(kbDialogStrings.move.notAllowed)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Move here/ })).toBeNull()
      expect(screen.queryByRole('treeitem')).toBeNull()
      return
    }
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('button', { name: /^Move here/ })
    await within(dialog).findByRole('treeitem', { name: 'A' })
    expect(within(dialog).getByRole('treeitem', { name: 'B' })).toBeInTheDocument()
    // The moved folder is a disabled row and its child is never offered (ALY-253 AC-23); nothing offers another space.
    expect(within(dialog).getByRole('treeitem', { name: 'F' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(dialog).queryByRole('treeitem', { name: 'FC' })).toBeNull()
    expect(within(dialog).queryAllByRole('radio')).toHaveLength(0)
    expect(within(dialog).queryByRole('combobox')).toBeNull()
    expect(within(dialog).queryByRole('link', { name: 'Personal' })).toBeNull()
  })
})

// ── 3. The phone levels and the phone page menu ────────────────────────────────────────────────────

describe('phone tree list (KbPhoneTree, below md; ALY-253.6)', () => {
  function mountList() {
    stubMediaMd(false)
    const Wrapper = kbWrapper('/kb/ALY')
    return render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbPhoneTree spaceKey="ALY" />
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
  }
  const list = () => screen.getByTestId('kb-phone-tree')
  const shortcuts = () => within(screen.getByRole('region', { name: paneStrings.footer.label }))

  it('no access: the space shows the neutral unavailable line, no node rows, no "+" and no Trash for it', async () => {
    svc.tree.mockRejectedValue(kbCodedError('no', 403, 'KB_FORBIDDEN'))
    mountList()
    expect(await within(await screen.findByTestId('kb-phone-tree')).findByText(paneStrings.tree.unavailable)).toBeInTheDocument()
    expect(within(list()).queryByRole('treeitem', { name: /^B/ })).toBeNull()
    expect(within(list()).queryByRole('button', { name: paneStrings.tree.newPage })).toBeNull()
    expect(shortcuts().queryByRole('link', { name: paneStrings.footer.trash })).toBeNull()
  })

  it.each(READABLE)('%s: "+", the row menu and Trash follow the gates; no drag handle (Move to… moves); the phone has no selection or bulk bar', async (name, caps) => {
    setTree(caps)
    mountList()
    const row = await within(await screen.findByTestId('kb-phone-tree')).findByRole('treeitem', { name: /^B/ })
    const want = allowed(name)
    expect(!!within(list()).queryByRole('button', { name: paneStrings.tree.newPage })).toBe(want.create)
    // One trailing ⋯ per row on touch: New page inside lives in the menu (fidelity F36).
    expect(within(list()).queryByRole('button', { name: t.addSubpage('B') })).toBeNull()
    expect(!!shortcuts().queryByRole('link', { name: paneStrings.footer.trash })).toBe(want.trashLink)
    await userEvent.click(within(list()).getByRole('button', { name: t.nodeMenu('B') }))
    const labels = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    expect(labels).toEqual([
      ...(want.create ? [paneStrings.tree.newPageInside] : []),
      ...(want.copy ? [kbStrings.personal.copyAction] : []),
      ...(want.reorder ? [MOVE] : []),
      t.favourite,
      ...(want.trash ? [kbStrings.trash.deleteAction] : []),
    ])
    await userEvent.keyboard('{Escape}')
    // The phone list reuses the pane's space trees without drag (Move to… moves, when reorder allows) and without a
    // selection model for any set (no multiselect, no bar after a Ctrl click).
    expect(within(list()).queryAllByTestId('tree-handle')).toHaveLength(0)
    for (const tree of within(list()).getAllByRole('tree')) expect(tree).not.toHaveAttribute('aria-multiselectable')
    fireEvent.click(row, { ctrlKey: true })
    expect(screen.queryByRole('toolbar', { name: bulk.barLabel })).toBeNull()
  })
})

describe('phone page header page menu (below md)', () => {
  it.each(SETS)('%s: Copy to space, Move to… and Trash follow the page capabilities', async (name, caps) => {
    stubMediaMd(false)
    setTree(caps)
    const page = makeKbPage({ parent_id: null, capabilities: caps })
    const Wrapper = kbPageWrapper(page, makeQueryClient(), page.url_path)
    render(
      <Wrapper>
        <KbPageContextProvider page={page} canWrite={caps.write}>
          <KbPage />
          <KbDialogHost />
        </KbPageContextProvider>
      </Wrapper>,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Page actions' }))
    const labels = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    const want = allowed(name)
    expect(labels.includes(kbStrings.personal.copyAction)).toBe(want.copy)
    expect(labels.includes(MOVE)).toBe(want.reorder)
    expect(labels.includes(kbStrings.trash.deleteAction)).toBe(want.trash)
  })
})

// ── 4. The pane on the trash route ─────────────────────────────────────────────────────────────────

describe('the pane on the trash route and its Trash entry', () => {
  function mountPaneAt(path: string) {
    const Wrapper = kbWrapper(path)
    return render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey: 'ALY' }}>
              <KbPane />
            </KbShellContext.Provider>
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
  }
  const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })

  it.each(SETS)('%s: the pane offers no Restore and no Delete forever on the trash route for any set', async (_name, caps) => {
    setTree(caps)
    mountPaneAt('/kb/trash/ALY')
    await within(pane()).findByRole('treeitem', { name: 'Allye' })
    await waitFor(() => expect(svc.tree).toHaveBeenCalledWith('ALY', {}))
    expect(within(pane()).queryByRole('button', { name: /restore|delete forever|purge/i })).toBeNull()
    expect(svc.trash).not.toHaveBeenCalled()
  })

  it.each(READABLE)('%s: the pane footer offers the Trash link iff kb.space.trash-link (write)', async (name, caps) => {
    setTree(caps)
    mountPaneAt('/kb/ALY')
    await screen.findByRole('treeitem', { name: 'B' })
    const footer = within(within(pane()).getByRole('navigation', { name: paneStrings.footer.label }))
    await waitFor(() => expect(!!footer.queryByRole('link', { name: paneStrings.footer.trash })).toBe(allowed(name).trashLink))
  })
})
