import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider, toast } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { KbPane } from '../KbPane'
import { KbDialogProvider } from '../dialog-store'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
import { KB_EMPTY_SHELL, KbShellContext } from '../kb-shell-context'
import { FULL_CAPS, kbCodedError, kbWrapper, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, stubMediaMd } from './harness'

// ALY-73.10 (AC-09, BR-08, D-03): the kb-trash "delete robustness" cases of components/kb/__tests__/kb-trash.test.tsx
// that the v2 tree test (tree.test.tsx) does not cover: which delete takes the user off the open page, and that
// Cancel never deletes. ALY-55 is CANCELLED and has no repo artifacts: this is ALY-44 behavior ported to the v2 tree.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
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

/** a (a1, a2), b, c: a1 is the open page in most tests. */
const NODES = [
  makeKbTreeNode('a', { has_children: true, position: 'a0' }),
  makeKbTreeNode('a1', { parent_id: 'a', position: 'a0' }),
  makeKbTreeNode('a2', { parent_id: 'a', position: 'a1' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('c', { position: 'a2' }),
]

/** The URL of the open page A1: the pane expands its space and ancestors from it. */
const OPEN_PATH = NODES[1].url_path

function Where() {
  const location = useLocation()
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>
}

/** The open page the shell carries; the pane reveals the level it is in. */
function activePage(activeId: string | undefined) {
  const node = NODES.find((n) => n.id === activeId)
  return node
    ? makeKbPage({ id: node.id, short_id: node.short_id, parent_id: node.parent_id, url_path: node.url_path, title: node.title })
    : null
}

function setup(activeId: string | undefined) {
  svc.tree.mockImplementation(() => Promise.resolve(makeKbTree(NODES, FULL_CAPS)))
  const Wrapper = kbWrapper(OPEN_PATH)
  return render(
    <Wrapper>
      <ConfirmProvider>
        <KbDialogProvider>
          <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey: 'ALY', page: activePage(activeId) }}>
            <KbPane />
          </KbShellContext.Provider>
          <Where />
        </KbDialogProvider>
      </ConfirmProvider>
    </Wrapper>,
  )
}

/** The tree shows the open page A1 with its ancestors expanded: every row of the test is visible. */
async function askDelete(title: string) {
  await screen.findByRole('treeitem', { name: title })
  // A closing Radix layer leaves `pointer-events: none` on the body for a moment.
  await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'))
  await userEvent.click(screen.getByRole('button', { name: t.nodeMenu(title) }))
  await userEvent.click(await screen.findByRole('menuitem', { name: kbStrings.trash.deleteAction }))
}

let restore: () => void
const originalMatchMedia = window.matchMedia
beforeAll(() => {
  restore = installViewport({ height: 480 })
})
afterAll(async () => {
  await drainVirtualizer()
  restore()
  window.matchMedia = originalMatchMedia
})
beforeEach(() => {
  localStorage.clear()
  kbExpansion.collapseAll(['_company', 'ALY', '~me'])
  stubMediaMd(true)
  kbPaneState.reset()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  for (const fn of Object.values(svc)) (fn as ReturnType<typeof vi.fn>).mockReset()
  svc.spaces.mockResolvedValue(makeKbSpaceSet())
  svc.deletePage.mockResolvedValue({} as never)
})
afterEach(() => vi.clearAllMocks())

describe('KbTree delete robustness (kb-trash parity)', () => {
  it('leaves for the KB space switcher when the deleted node is the open page, and says so once', async () => {
    setup('a1')
    await askDelete('A1')
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledWith('a1'))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/kb?space=ALY'))
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith(kbStrings.trash.deletedNotice)
  })

  it('leaves when the deleted node is an ancestor of the open page', async () => {
    setup('a1')
    await askDelete('A')
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledWith('a'))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/kb?space=ALY'))
  })

  it('stays on the open page when an unrelated node is deleted', async () => {
    setup('a1')
    await askDelete('C')
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledWith('c'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('where')).toHaveTextContent(OPEN_PATH)
  })

  it('does not delete on Cancel, on Escape or on an outside click', async () => {
    setup('a1')
    await askDelete('C')
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteCancel }))
    expect(svc.deletePage).not.toHaveBeenCalled()
    await askDelete('C')
    await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('button', { name: kbStrings.trash.deleteConfirm })).toBeNull())
    expect(svc.deletePage).not.toHaveBeenCalled()
    await askDelete('C')
    await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm })
    // The modal layer blocks pointer events on the page behind it: click it anyway, as a stray outside click.
    fireEvent.pointerDown(document.body)
    fireEvent.pointerUp(document.body)
    fireEvent.click(document.body)
    expect(svc.deletePage).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('button', { name: kbStrings.trash.deleteConfirm })).toBeNull())
    expect(screen.getByTestId('where')).toHaveTextContent(OPEN_PATH)
  })

  it('a failed delete of the open page keeps the user on it and shows the failure once with no success notice', async () => {
    svc.deletePage.mockRejectedValue(kbCodedError('not yours', 403, 'KB_FORBIDDEN'))
    setup('a1')
    await askDelete('A1')
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByTestId('where')).toHaveTextContent(OPEN_PATH)
    await waitFor(() => expect(screen.getByRole('treeitem', { name: 'A1' })).toBeInTheDocument())
  })
})
