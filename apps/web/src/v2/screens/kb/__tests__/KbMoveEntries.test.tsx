import { useEffect } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbCapabilities, KbPage as KbPageData, KbTreeNode } from '@/types/kb.types'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { KbLayout } from '../KbLayout'
import { KbPage } from '../KbPage'
import { kbPaneState } from '../kb-pane-state'
import { KbPageContextProvider } from '../kb-page-context'
import { paneStrings } from '../pane-strings'
import type { KbResolveState } from '../useKbResolve'
import { FULL_CAPS, kbPageWrapper, kbWrapper, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd } from './harness'

// ALY-161.3 (BR-02, AC-03, D-09): the Move to… entries (row menu, page menu) and the pane-only keys `m` and
// Shift+Cmd/Ctrl+M. The dialog itself is replaced by a probe that prints its request.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [], isLoading: false }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), deletePage: vi.fn(), presence: vi.fn(), closeSession: vi.fn(), updatePage: vi.fn() },
  }
})
vi.mock('../dialogs/KbMoveDialog', () => ({
  KbMoveDialog: ({ request }: { request: unknown }) => <output data-testid="move-request">{JSON.stringify(request)}</output>,
}))
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: () => <div data-testid="viewer" />,
  Editor: () => <div data-testid="editor">editor</div>,
}))

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar
const MOVE = 'Move to…'
const READ_ONLY: KbCapabilities = { read: true, write: false, delete: false }

const NODES: KbTreeNode[] = [
  makeKbTreeNode('f1', { has_children: true, position: 'a0' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('a', { position: 'a2' }),
  makeKbTreeNode('c1', { parent_id: 'f1', position: 'a0' }),
]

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
  stubMediaMd(true)
  teamScopeStore.reset()
  kbPaneState.reset()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES) : makeKbTree([])))
  svc.getPage.mockReset().mockResolvedValue(makeKbPage())
  svc.presence.mockReset().mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 } as never)
})
afterEach(() => {
  teamScopeStore.reset()
  kbPaneState.reset()
  vi.restoreAllMocks()
})

describe('Move to… in the row menu (BR-02, AC-03)', () => {
  // The row menu of a node row in the spaces tree pane (ALY-253.3): the open space's tree, expanded in place.
  function renderRow(caps: KbCapabilities) {
    svc.tree.mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES, caps) : makeKbTree([])))
    return mount()
  }
  const entries = async () => {
    await userEvent.click(await within(pane()).findByRole('button', { name: t.nodeMenu('B') }))
    return within(await screen.findByRole('menu')).getAllByRole('menuitem')
  }

  it('offers Move to… between Copy to space and the favourite when the space is writable', async () => {
    renderRow(FULL_CAPS)
    const labels = (await entries()).map((i) => i.textContent)
    expect(labels.indexOf(MOVE)).toBe(labels.indexOf(kbStrings.personal.copyAction) + 1)
    expect(labels.indexOf(MOVE)).toBeLessThan(labels.indexOf(t.favourite))
  })

  it('offers no Move to… without write capability', async () => {
    renderRow(READ_ONLY)
    expect((await entries()).map((i) => i.textContent)).not.toContain(MOVE)
  })
})

describe('Move to… in the page menu (BR-02, AC-03, Deviation 7)', () => {
  async function pageMenu(caps: KbCapabilities) {
    const page: KbPageData = makeKbPage({ capabilities: caps })
    const Wrapper = kbPageWrapper(page, makeQueryClient())
    render(
      <Wrapper>
        <KbPageContextProvider page={page} canWrite={caps.write}>
          <KbPage />
        </KbPageContextProvider>
      </Wrapper>,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Page actions' }))
    return within(await screen.findByRole('menu'))
  }

  it('lists Move to… for a writable page', async () => {
    const menu = await pageMenu(FULL_CAPS)
    expect(menu.getByRole('menuitem', { name: MOVE })).toBeInTheDocument()
  })

  it('lists no Move to… for a read-only page', async () => {
    const menu = await pageMenu(READ_ONLY)
    expect(menu.queryByRole('menuitem', { name: MOVE })).not.toBeInTheDocument()
  })
})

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
  const state: KbResolveState = {
    status: 'ready',
    error: null,
    refetch: () => {},
    spaceKey: 'ALY',
    page: null,
    capabilities: FULL_CAPS,
    canonicalPath: null,
  }
  return (
    <KbLayout state={state} dialogs={<KbDialogHost />}>
      <Probe />
    </KbLayout>
  )
}
function mount() {
  const Wrapper = kbWrapper('/kb/ALY', makeQueryClient())
  return render(
    <Wrapper>
      <ConfirmProvider>
        <Live />
      </ConfirmProvider>
    </Wrapper>,
  )
}
const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
const row = async (name: string) => {
  const el = await within(pane()).findByRole('treeitem', { name })
  el.focus()
  return el
}
const requested = () => screen.queryByTestId('move-request')

describe('Move to… keys, bound on the pane only (BR-02, AC-03, D-09)', () => {
  it('`m` on a focused row opens Move to… for that page and prevents the default', async () => {
    mount()
    const b = await row('B')
    expect(fireEvent.keyDown(b, { key: 'm' })).toBe(false)
    const out = await screen.findByTestId('move-request')
    await waitFor(() => expect(JSON.parse(out.textContent ?? '{}')).toEqual({ kind: 'move', pageIds: ['b'], spaceKey: 'ALY' }))
  })

  it.each([['ctrlKey'], ['metaKey']])('Shift+%s+M opens Move to… for the focused row', async (mod) => {
    mount()
    const a = await row('A')
    expect(fireEvent.keyDown(a, { key: 'M', shiftKey: true, [mod]: true })).toBe(false)
    const out = await screen.findByTestId('move-request')
    await waitFor(() => expect(JSON.parse(out.textContent ?? '{}')).toMatchObject({ pageIds: ['a'] }))
  })

  it.each([['ctrlKey'], ['altKey'], ['metaKey']])('`m` with %s does nothing', async (mod) => {
    mount()
    const b = await row('B')
    expect(fireEvent.keyDown(b, { key: 'm', [mod]: true })).toBe(true)
    expect(requested()).not.toBeInTheDocument()
  })

  it.each(['input', 'editable'])('does nothing and does not prevent the default in a %s inside the pane', async (kind) => {
    mount()
    await row('B')
    const el = document.createElement(kind === 'editable' ? 'div' : 'input')
    if (kind === 'editable') {
      el.setAttribute('contenteditable', 'true')
      Object.defineProperty(el, 'isContentEditable', { value: true })
    }
    pane().appendChild(el)
    expect(fireEvent.keyDown(el, { key: 'm' })).toBe(true)
    expect(fireEvent.keyDown(el, { key: 'M', shiftKey: true, ctrlKey: true })).toBe(true)
    expect(requested()).not.toBeInTheDocument()
  })

  it('does nothing during IME composition', async () => {
    mount()
    const b = await row('B')
    expect(fireEvent.keyDown(b, { key: 'm', isComposing: true })).toBe(true)
    expect(fireEvent.keyDown(b, { key: 'm', keyCode: 229 })).toBe(true)
    expect(fireEvent.keyDown(b, { key: 'M', shiftKey: true, metaKey: true, isComposing: true })).toBe(true)
    expect(requested()).not.toBeInTheDocument()
  })

  it('does nothing when focus is outside the pane (page content, editor, body)', async () => {
    mount()
    await row('B')
    const outside = screen.getByLabelText('outside-field')
    expect(fireEvent.keyDown(outside, { key: 'm' })).toBe(true)
    expect(fireEvent.keyDown(screen.getByText('probe-page'), { key: 'M', shiftKey: true, ctrlKey: true })).toBe(true)
    expect(fireEvent.keyDown(document.body, { key: 'm' })).toBe(true)
    expect(requested()).not.toBeInTheDocument()
  })

  it('does nothing without write capability', async () => {
    svc.tree.mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES, READ_ONLY) : makeKbTree([])))
    mount()
    const b = await row('B')
    expect(fireEvent.keyDown(b, { key: 'm' })).toBe(true)
    expect(fireEvent.keyDown(b, { key: 'M', shiftKey: true, ctrlKey: true })).toBe(true)
    expect(requested()).not.toBeInTheDocument()
  })

  it('does nothing when focus is on a pane control that is not a row', async () => {
    mount()
    await row('B')
    const control = within(pane()).getAllByRole('button')[0]
    expect(fireEvent.keyDown(control, { key: 'm' })).toBe(true)
    expect(requested()).not.toBeInTheDocument()
  })
})

describe('Move to… in the shortcut sheet (AC-03)', () => {
  it('lists `m` and the Shift+modifier+M chord among the pane rows', () => {
    const rows = paneStrings.shortcuts.map((s) => [s.label, s.keys])
    expect(rows).toEqual(
      expect.arrayContaining([
        [expect.stringContaining('Move to'), 'M'],
        [expect.stringContaining('Move to'), 'Shift+{mod}+M'],
      ]),
    )
  })
})
