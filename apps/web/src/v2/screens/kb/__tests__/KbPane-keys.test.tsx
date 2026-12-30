import { useEffect } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbTreeNode } from '@/types/kb.types'
import { KbLayout } from '../KbLayout'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
import type { KbResolveState } from '../useKbResolve'
import { useKbPaneKeys } from '../useKbPaneKeys'
import { paneStrings } from '../pane-strings'
import { FULL_CAPS, kbWrapper, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), deletePage: vi.fn() } }
})

const svc = vi.mocked(kbService)

/** ALY: F1 (folder, holds C1 and C2), B and A (leaves). */
const NODES: KbTreeNode[] = [
  makeKbTreeNode('f1', { has_children: true, position: 'a0' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('a', { position: 'a2' }),
  makeKbTreeNode('c1', { parent_id: 'f1', position: 'a0' }),
  makeKbTreeNode('c2', { parent_id: 'f1', position: 'a1' }),
]

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}
function Probe() {
  useEffect(() => {}, [])
  return (
    <div>
      <p>probe-page</p>
      <input aria-label="outside-field" />
    </div>
  )
}
function Live() {
  const { pathname } = useLocation()
  const node = NODES.find((n) => n.url_path === pathname)
  const page = node ? makeKbPage({ id: node.id, short_id: node.short_id, url_path: node.url_path, title: node.title }) : null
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
    <KbLayout state={state}>
      <Probe />
    </KbLayout>
  )
}
function mount(path: string) {
  const Wrapper = kbWrapper(path, makeQueryClient())
  return render(
    <Wrapper>
      <ConfirmProvider>
        <Live />
        <Where />
      </ConfirmProvider>
    </Wrapper>,
  )
}

const where = () => screen.getByTestId('where').textContent
const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
const item = (name: string) => within(pane()).getByRole('treeitem', { name })
const findItem = (name: string) => within(pane()).findByRole('treeitem', { name })
const tree = () => within(pane()).getByRole('tree', { name: 'Allye' })
const READ_ONLY = { read: true, write: false, delete: false }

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
  kbExpansion.collapseAll(['_company', 'ALY', '~me'])
  stubMediaMd(true)
  teamScopeStore.reset()
  kbPaneState.reset()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES) : makeKbTree([])))
  svc.getPage.mockReset().mockResolvedValue(makeKbPage())
})
afterEach(() => {
  teamScopeStore.reset()
  kbPaneState.reset()
  vi.restoreAllMocks()
})

/** `/kb/ALY` (the space expanded by the URL) with F1 expanded and C1 focused. */
async function inFolder() {
  mount('/kb/ALY')
  await userEvent.click(await findItem('F1'))
  const first = await findItem('C1')
  first.focus()
  return first
}

describe('KbPane keyboard model (AC-19, AC-20)', () => {
  it('exposes role tree and treeitem with aria-level, aria-selected and aria-expanded on spaces and folders', async () => {
    mount('/kb/ALY')
    await findItem('F1')
    expect(tree()).toBeInTheDocument()
    expect(item('Allye')).toHaveAttribute('aria-level', '1')
    expect(item('Allye')).toHaveAttribute('aria-expanded', 'true')
    expect(item('F1')).toHaveAttribute('aria-level', '2')
    expect(item('F1')).toHaveAttribute('aria-expanded', 'false')
    expect(item('B')).not.toHaveAttribute('aria-expanded')
    for (const row of within(pane()).getAllByRole('treeitem')) expect(row).toHaveAttribute('aria-selected')
  })

  it('each space tree is one tab stop: a single treeitem per tree is tabbable', async () => {
    mount('/kb/ALY')
    await findItem('F1')
    for (const each of within(pane()).getAllByRole('tree')) {
      expect(within(each).getAllByRole('treeitem').filter((el) => el.tabIndex === 0)).toHaveLength(1)
    }
  })

  it('ArrowDown, ArrowUp, End and Home move between rows', async () => {
    mount('/kb/ALY')
    const f1 = await findItem('F1')
    f1.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(item('B'))
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(item('A'))
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(item('B'))
    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(item('Allye'))
  })

  it('ArrowRight expands a folder, then goes to its first child; ArrowLeft goes to the parent, then collapses it; no navigation', async () => {
    mount('/kb/ALY')
    const f1 = await findItem('F1')
    f1.focus()
    fireEvent.keyDown(f1, { key: 'ArrowRight' })
    await findItem('C1')
    expect(item('F1')).toHaveAttribute('aria-expanded', 'true')
    fireEvent.keyDown(item('F1'), { key: 'ArrowRight' })
    expect(document.activeElement).toBe(item('C1'))
    fireEvent.keyDown(item('C1'), { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(item('F1'))
    fireEvent.keyDown(item('F1'), { key: 'ArrowLeft' })
    await waitFor(() => expect(item('F1')).toHaveAttribute('aria-expanded', 'false'))
    expect(where()).toBe('/kb/ALY')
  })

  it('Enter on a space or folder only toggles it; Enter on a page opens it (BR-03)', async () => {
    mount('/kb/ALY')
    const f1 = await findItem('F1')
    f1.focus()
    fireEvent.keyDown(f1, { key: 'Enter' })
    await findItem('C1')
    expect(where()).toBe('/kb/ALY')
    fireEvent.keyDown(item('Allye'), { key: 'Enter' })
    await waitFor(() => expect(within(pane()).queryByRole('treeitem', { name: 'F1' })).toBeNull())
    expect(where()).toBe('/kb/ALY')
    fireEvent.keyDown(item('Allye'), { key: 'Enter' })
    fireEvent.keyDown(await findItem('C1'), { key: 'Enter' })
    await waitFor(() => expect(where()).toBe(NODES[3].url_path))
  })

  it('Space toggles a folder for a reader; for a user who can select it checks the row (deviation 42)', async () => {
    svc.tree.mockImplementation(async () => makeKbTree(NODES, READ_ONLY))
    const readOnly = mount('/kb/ALY')
    const f1 = await findItem('F1')
    f1.focus()
    fireEvent.keyDown(f1, { key: ' ' })
    await findItem('C1')
    expect(where()).toBe('/kb/ALY')
    readOnly.unmount()
    kbExpansion.collapseAll(['ALY'])
    svc.tree.mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES) : makeKbTree([])))
    mount('/kb/ALY')
    const writer = await findItem('B')
    writer.focus()
    fireEvent.keyDown(writer, { key: ' ' })
    await waitFor(() => expect(item('B')).toHaveAttribute('aria-selected', 'true'))
    expect(where()).toBe('/kb/ALY')
  })

  it.each([{ ctrlKey: true }, { metaKey: true }])('%o + ArrowUp focuses the space row of the focused node once, without navigating', async (mods) => {
    const first = await inFolder()
    expect(fireEvent.keyDown(first, { key: 'ArrowUp', ...mods })).toBe(false)
    expect(document.activeElement).toBe(item('Allye'))
    expect(where()).toBe('/kb/ALY')
    expect(item('C1')).toBeInTheDocument()
  })

  it('Cmd/Ctrl+ArrowUp from a non-row control of the pane reaches the selected space row', async () => {
    await inFolder()
    const collapse = within(pane()).getByRole('button', { name: paneStrings.tree.collapseAll })
    fireEvent.keyDown(collapse, { key: 'ArrowUp', ctrlKey: true })
    expect(document.activeElement).toBe(item('Allye'))
  })

  it.each(['input', 'textarea', 'select', 'editable'])('no pane key acts when the target is a %s', async (kind) => {
    const first = await inFolder()
    const el = document.createElement(kind === 'editable' ? 'div' : kind)
    if (kind === 'editable') {
      el.setAttribute('contenteditable', 'true')
      Object.defineProperty(el, 'isContentEditable', { value: true })
    }
    pane().appendChild(el)
    el.focus()
    const here = where()
    for (const init of [{ key: 'Backspace' }, { key: 'ArrowLeft' }, { key: 'ArrowUp', ctrlKey: true }, { key: '/' }, { key: 'm' }]) {
      expect(fireEvent.keyDown(el, init)).toBe(true)
    }
    expect(where()).toBe(here)
    expect(first).toBeInTheDocument()
    expect(item('F1')).toHaveAttribute('aria-expanded', 'true')
  })

  it('IME composition is ignored', async () => {
    const first = await inFolder()
    fireEvent.keyDown(first, { key: 'ArrowUp', ctrlKey: true, isComposing: true })
    fireEvent.keyDown(first, { key: 'ArrowUp', ctrlKey: true, keyCode: 229 })
    expect(document.activeElement).toBe(first)
  })

  it('a keydown outside the pane region does nothing and the pane adds no document listener', async () => {
    // the layout owns its two KB globals (Cmd/Ctrl+/, Alt+N); the pane and its keys add none on top of them
    mount('/kb/ALY')
    const f1 = await findItem('F1')
    const add = vi.spyOn(document, 'addEventListener')
    const addWindow = vi.spyOn(window, 'addEventListener')
    fireEvent.click(f1) // not userEvent: it installs its own document listeners
    const first = await findItem('C1')
    first.focus()
    // Radix menus (row actions) register their own capture listener; the pane adds no other one
    expect(add.mock.calls.filter((c) => c[0] === 'keydown' && !(c[2] === true || (typeof c[2] === 'object' && c[2]?.capture === true)))).toHaveLength(0)
    expect(addWindow.mock.calls.filter((c) => c[0] === 'keydown')).toHaveLength(0)
    const outside = screen.getByLabelText('outside-field')
    fireEvent.keyDown(outside, { key: '/' })
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' })
    fireEvent.keyDown(document.body, { key: 'ArrowUp', ctrlKey: true })
    expect(document.activeElement).toBe(first)
    expect(within(pane()).getByRole('searchbox')).not.toHaveFocus()
    expect(item('F1')).toHaveAttribute('aria-expanded', 'true')
  })

  it('Cmd/Ctrl+K is not touched', async () => {
    const first = await inFolder()
    expect(fireEvent.keyDown(first, { key: 'k', ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(first, { key: 'k', metaKey: true })).toBe(true)
  })
})

describe('KbPane: "/" focuses the pane search box', () => {
  it('focuses the box from a row and types the slash nowhere else', async () => {
    const first = await inFolder()
    expect(fireEvent.keyDown(first, { key: '/' })).toBe(false)
    expect(within(pane()).getByRole('searchbox', { name: paneStrings.search.label })).toHaveFocus()
  })
})

describe('useKbPaneKeys', () => {
  function Region({ onSearch, onRoot, onMove, canMove }: { onSearch: () => void; onRoot: (from: HTMLElement | null) => void; onMove?: (id: string) => void; canMove?: boolean | ((id: string) => boolean) }) {
    const { onKeyDown } = useKbPaneKeys({ onSearch, onRoot, onMove, canMove })
    return (
      <div data-testid="region" onKeyDown={onKeyDown}>
        <button type="button">row</button>
        <div role="treeitem" aria-selected="false" data-node-id="p1" tabIndex={0}>
          P1
        </div>
        <div role="treeitem" aria-selected="false" data-node-id="p2" tabIndex={-1}>
          P2
        </div>
        <input aria-label="field" />
      </div>
    )
  }

  it('"/" calls onSearch from a pane control, prevents the character and ignores text fields and chords', () => {
    const onSearch = vi.fn()
    render(<Region onSearch={onSearch} onRoot={vi.fn()} />)
    expect(fireEvent.keyDown(screen.getByRole('button'), { key: '/' })).toBe(false)
    expect(onSearch).toHaveBeenCalledTimes(1)
    expect(fireEvent.keyDown(screen.getByRole('textbox'), { key: '/' })).toBe(true)
    fireEvent.keyDown(screen.getByRole('button'), { key: '/', ctrlKey: true })
    fireEvent.keyDown(screen.getByRole('button'), { key: '/', metaKey: true })
    fireEvent.keyDown(screen.getByRole('button'), { key: '/', altKey: true })
    fireEvent.keyDown(screen.getByRole('button'), { key: '/', isComposing: true })
    expect(onSearch).toHaveBeenCalledTimes(1)
  })

  it('reserves "m" and Shift+Cmd/Ctrl+M: they are not bound', () => {
    const onSearch = vi.fn()
    render(<Region onSearch={onSearch} onRoot={vi.fn()} />)
    expect(fireEvent.keyDown(screen.getByRole('button'), { key: 'm' })).toBe(true)
    expect(fireEvent.keyDown(screen.getByRole('button'), { key: 'M', ctrlKey: true, shiftKey: true })).toBe(true)
    expect(onSearch).not.toHaveBeenCalled()
  })

  it('a canMove predicate binds "m" per focused row: only rows it allows are moved and prevent the default', () => {
    const onMove = vi.fn()
    render(<Region onSearch={vi.fn()} onRoot={vi.fn()} onMove={onMove} canMove={(id) => id === 'p1'} />)
    const [p1, p2] = screen.getAllByRole('treeitem')
    expect(fireEvent.keyDown(p2, { key: 'm' })).toBe(true)
    expect(onMove).not.toHaveBeenCalled()
    expect(fireEvent.keyDown(p1, { key: 'm' })).toBe(false)
    expect(fireEvent.keyDown(p1, { key: 'M', shiftKey: true, metaKey: true })).toBe(false)
    expect(onMove.mock.calls).toEqual([['p1'], ['p1']])
  })

  it('Cmd/Ctrl+ArrowUp hands the focused element to onRoot, once per press', () => {
    const onRoot = vi.fn()
    render(<Region onSearch={vi.fn()} onRoot={onRoot} />)
    const [p1] = screen.getAllByRole('treeitem')
    fireEvent.keyDown(p1, { key: 'ArrowUp', ctrlKey: true })
    fireEvent.keyDown(p1, { key: 'ArrowUp', ctrlKey: true, repeat: true })
    expect(onRoot.mock.calls).toEqual([[p1]])
    act(() => {})
  })
})
