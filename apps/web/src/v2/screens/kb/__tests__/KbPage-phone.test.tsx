import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities, KbPage as KbPageData, KbTreeNode } from '@/types/kb.types'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { kbDialogStrings } from '../dialogs/strings'
import { KbPage } from '../KbPage'
import { KbPageContextProvider } from '../kb-page-context'
import { kbPaneState } from '../kb-pane-state'
import { paneStrings } from '../pane-strings'
import { kbPageWrapper, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd } from './harness'

// ALY-253.5 (AC-28, F37, F39, D-24): the page screen below md has the top bar `‹ <parent title>` back to the list and the
// kebab with today's page actions, then the path line, the h1 and the meta; no crumbs bar, save status or place card.
// ALY-161.9 (AC-15): Move to… opens as a bottom sheet. At md and above the crumbs bar shows instead.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [] }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      spaces: vi.fn(),
      tree: vi.fn(),
      getPage: vi.fn(),
      updatePage: vi.fn(),
      movePage: vi.fn(),
      deletePage: vi.fn(),
      closeSession: vi.fn(),
      presence: vi.fn(),
      search: vi.fn(),
    },
  }
})
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: ({ content }: { content: string }) => <div data-testid="viewer">{content}</div>,
  Editor: () => <div data-testid="editor">editor</div>,
}))

const svc = vi.mocked(kbService)
const h = paneStrings.header
const m = kbDialogStrings.move
const READER: KbCapabilities = { read: true, write: false, delete: false }
const originalMatchMedia = window.matchMedia

// Handbook (hb) > Team (tm) > Intro (page-1); Solo is a top-level page.
const NODES: KbTreeNode[] = [
  makeKbTreeNode('hb', { title: 'Handbook', has_children: true, position: 'a' }),
  makeKbTreeNode('tm', { title: 'Team', parent_id: 'hb', has_children: true, position: 'a' }),
  makeKbTreeNode('page-1', { title: 'Intro', parent_id: 'tm', short_id: 'abcdefghij', url_path: '/kb/ALY/intro-abcdefghij', position: 'a' }),
  makeKbTreeNode('other', { title: 'Other', position: 'b' }),
  makeKbTreeNode('solo', { title: 'Solo', short_id: 'soloxxxxxx', url_path: '/kb/ALY/solo-soloxxxxxx', position: 'c' }),
]
const TM = 'tmxxxxxxxx'

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}
const where = () => screen.getByTestId('where').textContent

function setup(overrides: Partial<KbPageData> = {}, nodes: KbTreeNode[] = NODES) {
  svc.tree.mockResolvedValue(makeKbTree(nodes))
  const page = makeKbPage({ parent_id: 'tm', ...overrides })
  const Wrapper = kbPageWrapper(page, makeQueryClient(), page.url_path)
  const view = render(
    <Wrapper>
      <KbPageContextProvider page={page} canWrite={page.capabilities.write}>
        <KbPage />
        <KbDialogHost />
        <Where />
      </KbPageContextProvider>
    </Wrapper>,
  )
  return { page, ...view }
}

const back = (title: string) => screen.findByRole('link', { name: h.backTo(title) })
const menuButton = () => screen.getByRole('button', { name: 'Page actions' })
const topBar = () => screen.getByTestId('kb-phone-back').closest('[data-kb-phone-bar]') as HTMLElement

let restore: () => void
beforeAll(() => {
  restore = installViewport({ height: 640 })
})
afterAll(async () => {
  await drainVirtualizer()
  restore()
  window.matchMedia = originalMatchMedia
})
beforeEach(() => {
  localStorage.clear()
  stubMediaMd(false)
  kbPaneState.reset()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset()
  svc.getPage.mockReset().mockResolvedValue(makeKbPage())
  svc.updatePage.mockReset()
  svc.deletePage.mockReset()
  svc.presence.mockReset().mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
  svc.movePage.mockReset().mockResolvedValue({ id: 'page-1', version: 2, revision: 2, updated_at: 'x' } as never)
})
afterEach(() => {
  kbPaneState.reset()
  vi.clearAllMocks()
})

describe('KbPage phone page (ALY-253 AC-28, F37, F39, D-24)', () => {
  it('shows the top bar with the "‹ <parent>" back link and the kebab; no crumbs bar, save status or place card', async () => {
    const { container } = setup()
    const link = await back('Team')
    const bar = topBar()
    expect(bar.className).toContain('border-b')
    expect(bar.className).toContain('border-ay-b')
    expect(link).toHaveTextContent('Team')
    expect(link.className).toContain('font-mono')
    expect(link.className).toContain('text-ay-md')
    expect(link.className).toContain('text-ay-a')
    expect(within(bar).getByRole('button', { name: 'Page actions' })).toBeInTheDocument()
    expect(bar.closest('[data-part="cover"]')).toBeNull()
    expect(container.querySelector('[data-save-state]')).toBeNull()
    expect(screen.queryByRole('navigation', { name: paneStrings.pathBar.label })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: paneStrings.place.title })).not.toBeInTheDocument()
  })

  it('keeps the top bar on one line: the back link truncates the parent title and the kebab never shrinks', async () => {
    const long = 'A very long folder title '.repeat(8).trim()
    setup({}, NODES.map((n) => (n.id === 'tm' ? { ...n, title: long } : n)))
    const link = await back(long)
    expect(link.className).toContain('min-w-ay-0')
    expect(link.className).toContain('min-h-ay-40')
    const label = link.querySelector('span') as HTMLElement
    expect(label.className).toContain('truncate')
    expect(label.className).toContain('min-w-ay-0')
    expect(menuButton().closest('span.shrink-0')).not.toBeNull()
  })

  it('the back link names the parent folder and returns to its level of the list (pushed, built from node data)', async () => {
    setup()
    await userEvent.click(await back('Team'))
    await waitFor(() => expect(where()).toBe(`/kb/ALY?level=${TM}`))
  })

  it('for a top-level page the back link names the space and returns to the space list', async () => {
    setup({ id: 'solo', short_id: 'soloxxxxxx', url_path: '/kb/ALY/solo-soloxxxxxx', parent_id: null, title: 'Solo' })
    const link = await back('Allye')
    expect(link).toHaveTextContent('Allye')
    await userEvent.click(link)
    await waitFor(() => expect(where()).toBe('/kb/ALY'))
  })

  it('shows the path line in mono 11 muted, the h1 with "_" and the meta above the body', async () => {
    setup({ updated_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000 - 1000).toISOString() })
    const path = await screen.findByTestId('kb-page-path')
    await waitFor(() => expect(path).toHaveTextContent('Allye / Handbook / Team'))
    expect(path.className).toContain('font-mono')
    expect(path.className).toContain('text-ay-xs')
    expect(path.className).toContain('text-ay-m')
    expect(path.closest('[data-part="cover"]')).not.toBeNull()
    const h1 = screen.getByRole('heading', { level: 1 })
    expect(screen.getByRole('textbox', { name: kbStrings.create.titleLabel })).toHaveValue('Intro')
    expect(h1.querySelector('.text-ay-a')?.textContent).toBe('_')
    const meta = screen.getByTestId('kb-page-meta')
    expect(meta).toHaveTextContent(/^edited 2d ago$/)
    expect(meta.className).toContain('text-ay-xs')
  })

  it("the kebab opens today's page actions", async () => {
    setup()
    await userEvent.click(within(topBar()).getByRole('button', { name: 'Page actions' }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: kbStrings.editor.copyLink })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: m.title })).toBeInTheDocument()
  })

  it('renders untrusted titles as text', async () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>'
    const nodes = NODES.map((n) => (n.id === 'tm' ? { ...n, title: evil } : n))
    const { container } = setup({}, nodes)
    const link = await back(evil)
    expect(link).toHaveAttribute('aria-label', h.backTo(evil))
    expect(link).toHaveAttribute('title', evil)
    expect(link).toHaveTextContent(evil)
    expect(link.innerHTML).not.toContain('<script')
    expect(screen.getByTestId('kb-page-path')).toHaveTextContent(evil)
    expect(container.ownerDocument.querySelector('script, img[onerror]')).toBeNull()
  })

  it('at md and above the page shows the crumbs bar and no phone controls', async () => {
    stubMediaMd(true)
    setup()
    expect(await screen.findByRole('navigation', { name: paneStrings.pathBar.label })).toBeInTheDocument()
    expect(screen.queryByTestId('kb-phone-back')).not.toBeInTheDocument()
    expect(screen.queryByTestId('kb-page-path')).not.toBeInTheDocument()
  })
})

describe('KbPage phone Move to… (AC-15)', () => {
  async function openMove() {
    await userEvent.click(menuButton())
    await userEvent.click(await screen.findByRole('menuitem', { name: m.title }))
    return screen.findByRole('dialog', { name: m.title })
  }

  it('opens the picker as a sheet with FROM, TO, Cancel and Move here at 44 px', async () => {
    setup()
    const sheet = await openMove()
    expect(within(sheet).getByRole('region', { name: m.fromLabel })).toHaveTextContent('Intro')
    expect(within(sheet).getByRole('region', { name: m.toLabel })).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: kbStrings.personal.cancel }).className).toContain('min-h-ay-dock-item-mobile')
    expect(within(sheet).getByRole('button', { name: m.hereTo(m.root) }).className).toContain('min-h-ay-dock-item-mobile')
  })

  it('moves the page with the shared mutation, stays on the page and closes the sheet', async () => {
    const { page } = setup()
    const sheet = await openMove()
    fireEvent.click(await within(sheet).findByRole('treeitem', { name: 'Other' }))
    fireEvent.click(within(sheet).getByRole('button', { name: m.hereTo('Other') }))
    await waitFor(() => expect(svc.movePage).toHaveBeenCalledTimes(1))
    expect(svc.movePage.mock.calls[0][0]).toBe(page.id)
    expect(JSON.stringify(svc.movePage.mock.calls[0].slice(1))).toContain('other')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: m.title })).not.toBeInTheDocument())
    expect(where()).toBe(page.url_path)
  })

  it('Cancel closes the sheet and focus returns to the opener', async () => {
    setup()
    const sheet = await openMove()
    fireEvent.click(within(sheet).getByRole('button', { name: kbStrings.personal.cancel }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: m.title })).not.toBeInTheDocument())
    await waitFor(() => expect(menuButton()).toHaveFocus())
    expect(svc.movePage).not.toHaveBeenCalled()
  })

  it('a read-only page has no Move to… entry', async () => {
    setup({ capabilities: READER })
    await userEvent.click(menuButton())
    const menu = await screen.findByRole('menu')
    expect(within(menu).queryByRole('menuitem', { name: m.title })).not.toBeInTheDocument()
  })
})
