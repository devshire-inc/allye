import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider, toast } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbTreeNode } from '@/types/kb.types'
import { KbMovePicker, type KbMovePickerProps } from '../KbMovePicker'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
import { kbDialogStrings } from '../dialogs/strings'
import { queryKeys } from '@/lib/query-keys'
import { kbCodedError, kbWrapper, makeKbTreeNode, makeQueryClient } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { tree: vi.fn(), movePage: vi.fn() } }
})

const svc = vi.mocked(kbService)
const m = kbDialogStrings.move

/** Root: a (a1), b, f (g (h)), x, y. Folder titles are their uppercase ids. */
const NODES: KbTreeNode[] = [
  makeKbTreeNode('a', { position: '1', has_children: true }),
  makeKbTreeNode('a1', { parent_id: 'a', position: '1' }),
  makeKbTreeNode('b', { position: '2' }),
  makeKbTreeNode('f', { position: '3', has_children: true }),
  makeKbTreeNode('g', { parent_id: 'f', position: '1', has_children: true }),
  makeKbTreeNode('h', { parent_id: 'g', position: '1' }),
  makeKbTreeNode('x', { position: '4' }),
  makeKbTreeNode('y', { position: '5' }),
]

function setup(props: Partial<KbMovePickerProps> = {}) {
  const handlers = { onDone: vi.fn(), onCancel: vi.fn() }
  const client = makeQueryClient()
  const Wrapper = kbWrapper('/kb/ALY', client)
  const element = (extra: Partial<KbMovePickerProps> = {}) => (
    <Wrapper>
      <ConfirmProvider>
        <KbMovePicker spaceKey="ALY" pageIds={['x']} nodes={NODES} {...handlers} {...props} {...extra} />
      </ConfirmProvider>
    </Wrapper>
  )
  const view = render(element())
  return { ...view, ...handlers, client, rerenderWith: (extra: Partial<KbMovePickerProps>) => view.rerender(element(extra)) }
}

const treeInvalidations = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([filters]) => JSON.stringify((filters as { queryKey?: unknown })?.queryKey) === JSON.stringify(queryKeys.kb.tree('ALY'))).length
const rows = () => screen.getAllByRole('treeitem').map((el) => el.getAttribute('aria-label'))
const row = (name: string) => screen.getByRole('treeitem', { name })
const here = (name: string) => screen.getByRole('button', { name: m.hereTo(name) })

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
  svc.movePage.mockReset().mockResolvedValue({ id: 'x', version: 2, revision: 2, updated_at: 'x' } as never)
})
afterEach(() => {
  // Unmount first: resetting the pane store notifies mounted pickers.
  cleanup()
  kbPaneState.reset()
  vi.restoreAllMocks()
})

describe('KbMovePicker: FROM and TO (AC-01, BR-01)', () => {
  it('shows FROM with the name and path of every page being moved', () => {
    setup({ pageIds: ['h', 'x'] })
    const from = screen.getByRole('region', { name: m.fromLabel })
    expect(within(from).getByText('H')).toBeInTheDocument()
    expect(within(from).getByText('F / G')).toBeInTheDocument()
    expect(within(from).getByText('X')).toBeInTheDocument()
    expect(within(from).getByText(m.root)).toBeInTheDocument()
  })

  it('summarises a long FROM list instead of listing every page', () => {
    const many = Array.from({ length: 9 }, (_, i) => makeKbTreeNode(`p${i}`, { position: `p${i}` }))
    setup({ nodes: many, pageIds: many.map((n) => n.id) })
    const from = screen.getByRole('region', { name: m.fromLabel })
    expect(within(from).getAllByRole('listitem')).toHaveLength(5)
    expect(within(from).getByText(m.more(4))).toBeInTheDocument()
  })

  it('shows the source space as one expandable tree: the top level row open, folders closed, nothing drilled', () => {
    setup()
    const to = screen.getByRole('region', { name: m.toLabel })
    const tree = within(to).getByRole('tree')
    expect(within(tree).getAllByRole('treeitem').map((el) => el.getAttribute('aria-label'))).toEqual([m.root, 'A', 'B', 'F', 'X', 'Y'])
    expect(row(m.root)).toHaveAttribute('aria-level', '1')
    expect(row(m.root)).toHaveAttribute('aria-expanded', 'true')
    expect(row('F')).toHaveAttribute('aria-level', '2')
    expect(row('F')).toHaveAttribute('aria-expanded', 'false')
    expect(row('B')).not.toHaveAttribute('aria-expanded')
    // The top level is the target until a row is chosen.
    expect(row(m.root)).toHaveAttribute('aria-selected', 'true')
  })

  it('expands a folder in place: its children show below it and every other row stays (no drill, no back row)', async () => {
    setup()
    await userEvent.click(row('F'))
    expect(rows()).toEqual([m.root, 'A', 'B', 'F', 'G', 'X', 'Y'])
    expect(row('G')).toHaveAttribute('aria-level', '3')
    await userEvent.click(row('G'))
    expect(rows()).toEqual([m.root, 'A', 'B', 'F', 'G', 'H', 'X', 'Y'])
    expect(screen.queryByRole('button', { name: /^Back to/ })).not.toBeInTheDocument()
  })

  it('disables the moved pages and their subtrees as targets: they cannot be chosen or expanded', async () => {
    setup({ pageIds: ['a', 'x'] })
    expect(row('A')).toHaveAttribute('aria-disabled', 'true')
    expect(row('X')).toHaveAttribute('aria-disabled', 'true')
    expect(row('B')).not.toHaveAttribute('aria-disabled')
    await userEvent.click(row('A'))
    expect(screen.queryByRole('treeitem', { name: 'A1' })).not.toBeInTheDocument()
    expect(here(m.root)).toBeInTheDocument()
    row('A').focus()
    await userEvent.keyboard('{ArrowRight}{Enter}')
    expect(screen.queryByRole('treeitem', { name: 'A1' })).not.toBeInTheDocument()
    expect(here(m.root)).toBeInTheDocument()
  })

  it('a moved folder holding the way down offers nothing below it', async () => {
    setup({ pageIds: ['f'] })
    expect(row('F')).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(row('F'))
    expect(rows()).toEqual([m.root, 'A', 'B', 'F', 'X', 'Y'])
  })

  it('renders rows without links and without drag handles', () => {
    setup()
    expect(screen.queryAllByRole('link')).toHaveLength(0)
    expect(screen.queryAllByTestId('tree-handle')).toHaveLength(0)
  })

  it('names the target in Move here: the top level first, then the chosen row, and the top level row again', async () => {
    setup()
    expect(here(m.root)).toBeInTheDocument()
    await userEvent.click(row('F'))
    expect(here('F')).toBeInTheDocument()
    expect(row('F')).toHaveAttribute('aria-selected', 'true')
    expect(row(m.root)).toHaveAttribute('aria-selected', 'false')
    await userEvent.click(row('G'))
    expect(here('G')).toBeInTheDocument()
    await userEvent.click(row(m.root))
    expect(here(m.root)).toBeInTheDocument()
  })

  it('lets any page be a target, a page without children included', async () => {
    setup()
    await userEvent.click(row('B'))
    expect(here('B')).toBeInTheDocument()
    expect(row('B')).toHaveAttribute('aria-selected', 'true')
  })

  it('keeps its expansion local: the pane expansion stored per space is not touched (AC-30)', async () => {
    const before = [...kbExpansion.expandedFor('ALY')]
    setup()
    await userEvent.click(row('F'))
    await userEvent.click(row('G'))
    expect([...kbExpansion.expandedFor('ALY')]).toEqual(before)
    expect(Object.keys(localStorage).filter((key) => key.startsWith('allye:kb:expanded:'))).toEqual([])
  })

})

describe('KbMovePicker: keyboard (AC-04)', () => {
  it('walks the tree: arrows move, Right expands then goes to the first child, Left collapses or goes to the parent, Enter and Space choose', async () => {
    setup()
    row('A').focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(row('B')).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    expect(row('F')).toHaveFocus()
    await userEvent.keyboard('{ArrowRight}')
    await waitFor(() => expect(row('G')).toBeInTheDocument())
    expect(here(m.root)).toBeInTheDocument()
    await userEvent.keyboard('{ArrowRight}')
    expect(row('G')).toHaveFocus()
    // Choosing a closed folder also opens it.
    await userEvent.keyboard('{Enter}')
    expect(here('G')).toBeInTheDocument()
    await waitFor(() => expect(row('H')).toBeInTheDocument())
    await userEvent.keyboard('{ArrowLeft}')
    expect(screen.queryByRole('treeitem', { name: 'H' })).not.toBeInTheDocument()
    expect(row('G')).toHaveFocus()
    await userEvent.keyboard('{ArrowLeft}')
    expect(row('F')).toHaveFocus()
    await userEvent.keyboard(' ')
    expect(here('F')).toBeInTheDocument()
    expect(row('G')).toBeInTheDocument()
    await userEvent.keyboard('{ArrowLeft}')
    expect(screen.queryByRole('treeitem', { name: 'G' })).not.toBeInTheDocument()
    expect(here('F')).toBeInTheDocument()
    await userEvent.keyboard('{Backspace}')
    expect(here('F')).toBeInTheDocument()
  })
})

describe('KbMovePicker: Move here (AC-02)', () => {
  it('moves under the target appended last, in list order, then reveals the first page and closes', async () => {
    const toastSuccess = vi.spyOn(toast, 'success')
    const { onDone } = setup({ pageIds: ['y', 'x'] })
    await userEvent.click(row('F'))
    await userEvent.click(row('G'))
    await userEvent.click(here('G'))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(svc.movePage).toHaveBeenCalledTimes(2)
    // G holds H: the first page goes after H, the second after the first (no extra order needed).
    expect(svc.movePage.mock.calls).toEqual([
      ['y', { parent: 'g', after: 'h' }],
      ['x', { parent: 'g', after: 'y' }],
    ])
    expect(kbPaneState.getReveal(null)).toMatchObject({ spaceKey: 'ALY', pageId: 'y' })
    expect(toastSuccess).toHaveBeenCalledTimes(1)
  })

  it('moves to the top level at the space root', async () => {
    const { onDone } = setup({ pageIds: ['h'] })
    await userEvent.click(here(m.root))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(svc.movePage).toHaveBeenCalledWith('h', { parent: null, after: 'y' })
  })

  it('disables Move here when every page is already in the target', async () => {
    setup({ pageIds: ['g'] })
    await userEvent.click(row('F'))
    expect(here('F')).toBeDisabled()
  })

  it('shows a coded failure once with the server detail, no toast, and keeps the picker open', async () => {
    const toastError = vi.spyOn(toast, 'error')
    svc.movePage.mockRejectedValue(kbCodedError('Depth limit', 403, 'KB_FORBIDDEN'))
    const { onDone } = setup()
    await userEvent.click(row('B'))
    await userEvent.click(here('B'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_FORBIDDEN)
    expect(alert).toHaveTextContent('Depth limit')
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(1))
    expect(screen.getAllByText(kbStrings.shell.errors.KB_FORBIDDEN)).toHaveLength(1)
    expect(toastError).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    await waitFor(() => expect(here('B')).toBeEnabled())
  })

  it('stops at an HTTP 429 and does not try the remaining pages', async () => {
    svc.movePage.mockResolvedValueOnce({ id: 'a', version: 2, revision: 2, updated_at: 'x' } as never)
    svc.movePage.mockRejectedValueOnce(kbCodedError('Slow down', 429, 'KB_LIMIT_EXCEEDED'))
    const { onDone } = setup({ pageIds: ['x', 'y', 'b'] })
    await userEvent.click(row('F'))
    await userEvent.click(here('F'))
    await screen.findByRole('alert')
    expect(svc.movePage).toHaveBeenCalledTimes(2)
    expect(onDone).not.toHaveBeenCalled()
  })

  it('a non-429 failure fails only that page: the others are tried, one result line and one error, picker stays open', async () => {
    svc.movePage.mockImplementation(async (id: string) => {
      if (id === 'y') throw kbCodedError('Depth limit', 403, 'KB_FORBIDDEN')
      return { id, version: 2, revision: 2, updated_at: 'x' } as never
    })
    const { onDone } = setup({ pageIds: ['x', 'y', 'b'] })
    await userEvent.click(row('F'))
    await userEvent.click(here('F'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Depth limit')
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(3))
    expect(screen.getByTestId('kb-move-result')).toHaveTextContent('2 moved, 1 failed')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(onDone).not.toHaveBeenCalled()
    expect(kbPaneState.getReveal(null)).toBeNull()
  })

  it('a 429 reports the pages moved, failed and not tried once, with the retry hint', async () => {
    svc.movePage.mockResolvedValueOnce({ id: 'x', version: 2, revision: 2, updated_at: 'x' } as never)
    svc.movePage.mockRejectedValueOnce(kbCodedError('Slow down', 429, 'KB_LIMIT_EXCEEDED'))
    setup({ pageIds: ['x', 'y', 'b'] })
    await userEvent.click(row('F'))
    await userEvent.click(here('F'))
    await screen.findByRole('alert')
    expect(screen.getByTestId('kb-move-result')).toHaveTextContent('1 moved, 1 failed. 1 not tried.')
    expect(screen.getByTestId('kb-move-result')).toHaveTextContent('try again')
    expect(svc.movePage).toHaveBeenCalledTimes(2)
  })

  it('refetches no tree after a successful multi-page loop: the local result stays (ALY-161.4, ALY-253 AC-15)', async () => {
    const { client, onDone } = setup({ pageIds: ['x', 'y', 'b'] })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    await userEvent.click(row('F'))
    await userEvent.click(here('F'))
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(treeInvalidations(invalidate)).toBe(0)
  })

  it('refetches the tree exactly once after a 429 stopped the loop', async () => {
    svc.movePage.mockResolvedValueOnce({ id: 'x', version: 2, revision: 2, updated_at: 'x' } as never)
    svc.movePage.mockRejectedValueOnce(kbCodedError('Slow down', 429, 'KB_LIMIT_EXCEEDED'))
    const { client } = setup({ pageIds: ['x', 'y', 'b'] })
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    await userEvent.click(row('F'))
    await userEvent.click(here('F'))
    await screen.findByRole('alert')
    expect(treeInvalidations(invalidate)).toBe(1)
  })

  it('moves only the topmost when a folder and its descendant are both given (the child is not pulled out of its parent)', async () => {
    const { onDone } = setup({ pageIds: ['g', 'h'] })
    await userEvent.click(here(m.root))
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    expect(svc.movePage.mock.calls.map((call) => call[0])).toEqual(['g'])
  })

  it('calls Cancel without moving anything', async () => {
    const { onCancel } = setup()
    await userEvent.click(screen.getByRole('button', { name: m.cancel }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(svc.movePage).not.toHaveBeenCalled()
  })
})

describe('KbMovePicker: a target that disappears (AC-20)', () => {
  const without = (...ids: string[]) => NODES.filter((n) => !ids.includes(n.id))

  it('drops to the nearest existing ancestor and says so', async () => {
    const { rerenderWith } = setup()
    await userEvent.click(row('F'))
    await userEvent.click(row('G'))
    expect(here('G')).toBeInTheDocument()
    rerenderWith({ nodes: without('g', 'h') })
    expect(here('F')).toBeInTheDocument()
    // The tree has its own polite live region: the notice is the other status.
    expect(screen.getByText(m.targetGone('F'))).toHaveAttribute('role', 'status')
  })

  it('drops to the top level when the whole chain is gone', async () => {
    const { rerenderWith } = setup()
    await userEvent.click(row('F'))
    await userEvent.click(row('G'))
    rerenderWith({ nodes: without('f', 'g', 'h') })
    expect(here(m.root)).toBeInTheDocument()
  })

  it('disables Move here when the pages being moved are gone', () => {
    const { rerenderWith } = setup()
    rerenderWith({ nodes: without('x') })
    expect(here(m.root)).toBeDisabled()
  })
})
