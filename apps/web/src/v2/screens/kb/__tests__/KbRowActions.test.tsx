import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider, toast } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { UseQueryResult } from '@tanstack/react-query'
import type { KbCapabilities, KbTree, KbTreeNode } from '@/types/kb.types'
import { KbSpaceTree } from '../KbTreeRow'
import { KbDialogProvider, useKbDialogs } from '../dialog-store'
import { buildKbSpaceEntries } from '../kb-sidebar-state'
import { buildKbTreeGroups, kbSpaceRowId } from '../kb-tree-model'
import { paneStrings } from '../pane-strings'
import { FULL_CAPS, KB_CAPABILITY_SETS, kbCodedError, kbWrapper, makeKbSpace, makeKbTree, makeKbTreeNode, v1Passes } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { tree: vi.fn(), movePage: vi.fn(), deletePage: vi.fn(), getPage: vi.fn() } }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar

/** a (folder: a1), b, c */
const NODES: KbTreeNode[] = [
  makeKbTreeNode('a', { has_children: true, position: 'a0' }),
  makeKbTreeNode('a1', { parent_id: 'a', position: 'a0' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('c', { position: 'a2' }),
]

function Probe() {
  const { request } = useKbDialogs()
  const location = useLocation()
  return (
    <>
      <output data-testid="dialog">{JSON.stringify(request)}</output>
      <output data-testid="path">{location.pathname}</output>
      <output data-testid="search">{location.search}</output>
    </>
  )
}

/** The rows of space ALY with the space and folder A expanded, in the pane's own `KbSpaceTree` (ALY-253.3). */
function setup(props: { caps?: KbCapabilities; activePageId?: string; onAfterDelete?: () => void; touch?: boolean } = {}) {
  const caps = props.caps ?? FULL_CAPS
  const handlers = { onOpen: vi.fn(), onToggle: vi.fn() }
  const query = { data: makeKbTree(NODES, caps), status: 'success', isError: false, error: null, refetch: vi.fn() } as unknown as UseQueryResult<KbTree>
  const rows = buildKbTreeGroups({
    // Listed as readable: the tree response capabilities are what the row actions read.
    entries: buildKbSpaceEntries([makeKbSpace()]),
    trees: { ALY: query },
    expandedFor: (key) => new Set(key === 'ALY' ? [kbSpaceRowId('ALY'), 'a'] : []),
    selectedId: null,
  }).find((group) => group.id === 'projects')!.rows
  const Wrapper = kbWrapper('/kb/ALY')
  const view = render(
    <Wrapper>
      <ConfirmProvider>
        <KbDialogProvider>
          <KbSpaceTree
            rows={rows}
            query={query}
            {...handlers}
            variant={props.touch ? 'kb-touch' : 'kb'}
            activePageId={props.activePageId}
            onAfterDelete={props.onAfterDelete}
          />
          <Probe />
        </KbDialogProvider>
      </ConfirmProvider>
    </Wrapper>,
  )
  return { ...view, ...handlers }
}

const item = (name: string) => screen.getByRole('treeitem', { name })
const openMenu = (title: string) => userEvent.click(screen.getByRole('button', { name: t.nodeMenu(title) }))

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
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.deletePage.mockReset()
  vi.mocked(toast.error).mockClear()
  vi.mocked(toast.success).mockClear()
})
afterEach(() => vi.clearAllMocks())

describe('KbRowActions role matrix (AC-16, BR-08)', () => {
  it.each(KB_CAPABILITY_SETS.map((s) => [s.name, s.caps] as const))('%s: exactly the permitted actions', async (name, caps) => {
    setup({ caps })
    await screen.findByRole('treeitem', { name: 'C' })
    expect(!!screen.queryByRole('button', { name: t.addSubpage('C') })).toBe(v1Passes(name, 'kb.page.create-child'))
    const menu = screen.queryByRole('button', { name: t.nodeMenu('C') })
    if (!caps.read) {
      expect(menu).toBeNull()
      return
    }
    await openMenu('C')
    const labels = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    expect(labels.includes(kbStrings.personal.copyAction)).toBe(v1Passes(name, 'kb.page.copy-to-space'))
    expect(labels.includes(kbStrings.trash.deleteAction)).toBe(v1Passes(name, 'kb.page.delete'))
    expect(labels).toContain(t.favourite)
  })
})

describe('KbRowActions behavior', () => {
  it('+ opens the create dialog under the row and never toggles or opens it', async () => {
    const { onOpen, onToggle } = setup()
    await userEvent.click(screen.getByRole('button', { name: t.addSubpage('A') }))
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toMatchObject({ kind: 'create', spaceKey: 'ALY', parentId: 'a' })
    expect(onOpen).not.toHaveBeenCalled()
    expect(onToggle).not.toHaveBeenCalled()
  })

  it('the menu button and its entries never toggle or open the row', async () => {
    const { onOpen, onToggle } = setup()
    await openMenu('A')
    await userEvent.click(await screen.findByRole('menuitem', { name: t.favourite }))
    expect(onOpen).not.toHaveBeenCalled()
    expect(onToggle).not.toHaveBeenCalled()
  })

  it('a folder row starts its menu with Open overview and Open page; a page row has neither (AC-09)', async () => {
    setup()
    await openMenu('A')
    const folder = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    expect(folder.slice(0, 2)).toEqual([paneStrings.tree.openOverview, paneStrings.tree.openPage])
    await userEvent.click(screen.getByRole('menuitem', { name: paneStrings.tree.openOverview }))
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
    expect(screen.getByTestId('search')).toHaveTextContent('?level=axxxxxxxxx')
    await openMenu('A')
    await userEvent.click(await screen.findByRole('menuitem', { name: paneStrings.tree.openPage }))
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY/a-axxxxxxxxx')
    await openMenu('C')
    const page = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    expect(page).not.toContain(paneStrings.tree.openOverview)
    expect(page).not.toContain(paneStrings.tree.openPage)
  })

  it('a space row offers Open overview and, with write, New page at its root (AC-07, AC-09)', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: paneStrings.tree.newPageIn('Allye') }))
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toEqual({ kind: 'create', spaceKey: 'ALY', parentId: null })
    await userEvent.click(screen.getByRole('button', { name: paneStrings.tree.spaceMenu('Allye') }))
    await userEvent.click(await screen.findByRole('menuitem', { name: paneStrings.tree.openOverview }))
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
    expect(screen.getByTestId('search')).toBeEmptyDOMElement()
  })

  it('touch rows carry one ⋯ only: New page inside is its first entry, under the row or at the space root, behind the create gate (F36)', async () => {
    setup({ touch: true })
    await screen.findByRole('treeitem', { name: 'C' })
    for (const name of ['Allye', 'A', 'C']) expect(within(item(name)).getAllByRole('button')).toHaveLength(1)
    await openMenu('A')
    const folder = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    expect(folder.slice(0, 3)).toEqual([paneStrings.tree.newPageInside, paneStrings.tree.openOverview, paneStrings.tree.openPage])
    await userEvent.click(screen.getByRole('menuitem', { name: paneStrings.tree.newPageInside }))
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toMatchObject({ kind: 'create', spaceKey: 'ALY', parentId: 'a' })
    await userEvent.click(screen.getByRole('button', { name: paneStrings.tree.spaceMenu('Allye') }))
    await userEvent.click(await screen.findByRole('menuitem', { name: paneStrings.tree.newPageInside }))
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toEqual({ kind: 'create', spaceKey: 'ALY', parentId: null })
  })

  it('touch rows of a read-only space offer no New page inside', async () => {
    setup({ touch: true, caps: { read: true, write: false, delete: false } })
    await screen.findByRole('treeitem', { name: 'C' })
    await openMenu('C')
    expect(within(await screen.findByRole('menu')).queryByRole('menuitem', { name: paneStrings.tree.newPageInside })).toBeNull()
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('button', { name: paneStrings.tree.spaceMenu('Allye') }))
    const space = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    expect(space).toEqual([paneStrings.tree.openOverview])
  })

  it('copy opens the copy dialog', async () => {
    setup()
    await openMenu('C')
    await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.personal.copyAction }))
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toMatchObject({ kind: 'copy', pageId: 'c', title: 'C' })
  })

  it('toggles the favourite on this device', async () => {
    setup()
    await openMenu('C')
    await userEvent.click(await screen.findByRole('menuitem', { name: t.favourite }))
    expect(JSON.parse(localStorage.getItem('allye:kb:favourites:t1:u1') ?? '[]')).toEqual(['cxxxxxxxxx'])
    await waitFor(() => expect(item('C')).toHaveAttribute('data-favourite', 'true'))
    await openMenu('C')
    expect(await screen.findByRole('menuitem', { name: t.unfavourite })).toBeInTheDocument()
  })

  it('confirms, deletes, toasts and stays when the open page is elsewhere', async () => {
    svc.deletePage.mockResolvedValue({} as never)
    const onAfterDelete = vi.fn()
    setup({ activePageId: 'c', onAfterDelete })
    await openMenu('B')
    await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    expect(svc.deletePage).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledWith('b'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(kbStrings.trash.deletedNotice))
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
    expect(onAfterDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
  })

  it('cancelling the confirm deletes nothing', async () => {
    setup()
    await openMenu('B')
    await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteCancel }))
    expect(svc.deletePage).not.toHaveBeenCalled()
  })

  it('navigates to the space root when the open page is inside the deleted subtree', async () => {
    svc.deletePage.mockResolvedValue({} as never)
    setup({ activePageId: 'a1' })
    await openMenu('A')
    await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledWith('a'))
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent(/^\/kb$/))
  })

  it('a failed delete is one error surface, no success toast, no navigation, row stays', async () => {
    svc.deletePage.mockRejectedValue(kbCodedError('not yours', 403, 'KB_FORBIDDEN'))
    const onAfterDelete = vi.fn()
    setup({ activePageId: 'c', onAfterDelete })
    await openMenu('C')
    await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    expect(onAfterDelete).not.toHaveBeenCalled()
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY')
    expect(item('C')).toBeInTheDocument()
  })
})
