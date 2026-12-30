import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities } from '@/types/kb.types'
import KbScreen from '../KbScreen'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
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
} from './harness'

// ALY-253.6 (AC-06..AC-10, AC-12, AC-28, NFR-04, D-24): below 768 px the KB list is the spaces tree, through the real
// KbScreen composition with the KB service mocked. A space or folder tap only toggles it; a page tap opens the page.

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
      resolvePage: vi.fn(),
      getPage: vi.fn(),
      presence: vi.fn(),
      outline: vi.fn(),
      backlinks: vi.fn(),
      versions: vi.fn(),
      trash: vi.fn(),
      search: vi.fn(),
      closeSession: vi.fn(),
    },
  }
})
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: ({ content }: { content: string }) => <div data-testid="viewer">{content}</div>,
  Editor: () => <div data-testid="editor" />,
}))

const svc = vi.mocked(kbService)
const sb = kbStrings.sidebar
const tt = paneStrings.tree
const originalMatchMedia = window.matchMedia
const READ_ONLY: KbCapabilities = { read: true, write: false, delete: false }

// Allye: Folder One > (Folder Two > Grand Leaf), Child Leaf; Zed Leaf at the root.
const NODES = [
  makeKbTreeNode('f1', { title: 'Folder One', position: 'a', has_children: true }),
  makeKbTreeNode('f2', { title: 'Folder Two', parent_id: 'f1', position: 'b', has_children: true }),
  makeKbTreeNode('c1', { title: 'Child Leaf', parent_id: 'f1', position: 'a' }),
  makeKbTreeNode('g1', { title: 'Grand Leaf', parent_id: 'f2', position: 'a' }),
  makeKbTreeNode('z', { title: 'Zed Leaf', position: 'z' }),
]
const F1 = 'f1xxxxxxxx'
const F2 = 'f2xxxxxxxx'
const SPACES = ['_company', 'ALY', '~me', 'SECRET', 'GHOST']

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}
function BrowserBack() {
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>history-back</button>
}

function mount(path: string) {
  return render(
    <QueryClientProvider client={makeQueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Routes>
            <Route path="*" element={<KbScreen />} />
          </Routes>
          <Where />
          <BrowserBack />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const where = () => screen.getByTestId('where').textContent
const ready = () => screen.findByTestId('kb-phone-tree')
const list = () => screen.getByTestId('kb-phone-tree')
const row = (name: string | RegExp) => within(list()).getByRole('treeitem', { name })
const findRow = async (name: string | RegExp) => within(await ready()).findByRole('treeitem', { name })
const rowNames = () => within(list()).queryAllByRole('treeitem').map((el) => el.getAttribute('aria-label'))
const shortcuts = () => within(screen.getByRole('region', { name: paneStrings.footer.label }))

let restore: () => void
beforeAll(() => {
  restore = installViewport({ height: 640 })
})
afterAll(async () => {
  await drainVirtualizer()
  restore()
})
beforeEach(() => {
  localStorage.clear()
  kbExpansion.collapseAll(SPACES)
  kbPaneState.reset()
  stubMediaMd(false)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation((key: string) =>
    key === 'ALY' ? Promise.resolve(makeKbTree(NODES)) : Promise.resolve(makeKbTree([])),
  )
  svc.resolvePage.mockReset().mockResolvedValue(makeKbPage())
  svc.getPage.mockReset().mockResolvedValue(makeKbPage())
  svc.presence.mockReset().mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
  svc.outline.mockReset().mockResolvedValue({ page_id: 'page-1', headings: [] } as never)
  svc.backlinks.mockReset().mockResolvedValue({ items: [], next_cursor: null } as never)
  svc.versions.mockReset().mockResolvedValue({ items: [], next_cursor: null } as never)
  svc.trash.mockReset().mockResolvedValue({ items: [], capabilities: FULL_CAPS } as never)
})
afterEach(() => {
  window.matchMedia = originalMatchMedia
  kbPaneState.reset()
  vi.clearAllMocks()
})

describe('KbPhoneTree list (AC-28, F35, F36, NFR-04)', () => {
  it('below md /kb is the tree list: kb_ header, "+", the 44 px search without kbd, the groups, no collapse-all and no pane', async () => {
    mount('/kb')
    await findRow('Allye')
    const header = within(list()).getByRole('link', { name: tt.home })
    expect(header).toHaveAttribute('href', '/kb')
    expect(header.textContent).toContain('kb_')
    expect(within(header).getByText('kb').className).toContain('text-ay-3xl')
    const plus = within(list()).getByRole('button', { name: tt.newPage })
    expect(plus.className).toContain('h-ay-control')
    const search = within(list()).getByRole('search', { name: paneStrings.search.label })
    expect(search.className).toContain('h-ay-kb-search-touch')
    expect(search.className).toContain('rounded-ay-12')
    expect(search.querySelector('kbd')).toBeNull()
    expect(within(search).getByTestId('kb-scope-chip')).toHaveTextContent('all')
    expect(within(list()).queryByRole('button', { name: tt.collapseAll })).toBeNull()
    expect(screen.queryByRole('complementary', { name: kbStrings.shell.sidebarLabel })).toBeNull()
    expect(within(list()).getByRole('region', { name: sb.company })).toBeInTheDocument()
    expect(within(list()).getByRole('region', { name: sb.projects })).toBeInTheDocument()
    expect(within(list()).getByRole('region', { name: sb.personal })).toBeInTheDocument()
    expect(rowNames()).toEqual(['Company', 'Allye', 'Personal'])
  })

  it('lists the readable spaces as tree rows: company, projects, personal; an unreadable one is absent', async () => {
    svc.spaces.mockResolvedValue([
      ...makeKbSpaceSet(),
      makeKbSpace({ id: 's-sec', key: 'SECRET', name: 'Hidden', capabilities: { read: false, write: false, delete: false } }),
    ])
    mount('/kb')
    await findRow('Allye')
    expect(rowNames()).toEqual(['Company', 'Allye', 'Personal'])
    expect(list().textContent).not.toContain('Hidden')
    expect(svc.tree).not.toHaveBeenCalledWith('SECRET', expect.anything())
  })

  it('a space tap only toggles it in place: same route, no overview, no ?level=', async () => {
    mount('/kb')
    await userEvent.click(await findRow('Allye'))
    expect(await findRow('Folder One')).toBeInTheDocument()
    expect(row('Allye')).toHaveAttribute('aria-expanded', 'true')
    expect(where()).toBe('/kb')
    await userEvent.click(row('Allye'))
    await waitFor(() => expect(within(list()).queryByRole('treeitem', { name: 'Folder One' })).toBeNull())
    expect(where()).toBe('/kb')
  })

  it('a folder tap, Enter or Space only toggles it in place, never writes ?level=', async () => {
    mount('/kb/ALY')
    await userEvent.click(await findRow('Folder One'))
    expect(await findRow('Child Leaf')).toBeInTheDocument()
    expect(where()).toBe('/kb/ALY')
    row('Folder One').focus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(row('Folder One')).toHaveAttribute('aria-expanded', 'false'))
    await userEvent.keyboard(' ')
    await waitFor(() => expect(row('Folder One')).toHaveAttribute('aria-expanded', 'true'))
    expect(where()).toBe('/kb/ALY')
  })

  it('a page tap opens the page full screen with the "‹ <parent>" top bar', async () => {
    svc.resolvePage.mockResolvedValue(makeKbPage({ id: 'c1', short_id: 'c1xxxxxxxx', url_path: '/kb/ALY/c1-c1xxxxxxxx', parent_id: 'f1', title: 'Child Leaf' }))
    mount(`/kb/ALY?level=${F1}`)
    await userEvent.click(await findRow('Child Leaf'))
    await waitFor(() => expect(where()).toBe('/kb/ALY/c1-c1xxxxxxxx'))
    expect(await screen.findByRole('link', { name: paneStrings.header.backTo('Folder One') })).toBeInTheDocument()
    expect(screen.queryByTestId('kb-phone-tree')).toBeNull()
  })
})

describe('KbPhoneTree routes and reveal (AC-09, AC-10, D-24)', () => {
  it('/kb/:space shows the list with that space expanded and selected (in: scope)', async () => {
    mount('/kb/ALY')
    expect(await findRow('Folder One')).toBeInTheDocument()
    expect(row('Allye')).toHaveAttribute('aria-expanded', 'true')
    expect(row('Allye')).toHaveAttribute('aria-selected', 'true')
    expect(within(list()).getByTestId('kb-scope-chip')).toHaveTextContent('in:ALY')
  })

  it('/kb/:space?level=<short id> shows the list with that folder revealed and expanded, selected and scrolled into view', async () => {
    const scrolled = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrolled
    try {
      mount(`/kb/ALY?level=${F2}`)
      expect(await findRow('Grand Leaf')).toBeInTheDocument()
      expect(row('Folder One')).toHaveAttribute('aria-expanded', 'true')
      expect(row('Folder Two')).toHaveAttribute('aria-expanded', 'true')
      expect(row('Folder Two')).toHaveAttribute('aria-selected', 'true')
      expect(within(list()).getByTestId('kb-scope-chip')).toHaveTextContent('under:folder two')
      await waitFor(() => expect(scrolled).toHaveBeenCalled())
      expect(scrolled.mock.contexts.some((el) => (el as HTMLElement).dataset.nodeId === 'f2')).toBe(true)
      expect(where()).toBe(`/kb/ALY?level=${F2}`)
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('an untrusted ?level= shows the list with the space expanded and nothing else', async () => {
    mount('/kb/ALY?level=javascript:alert(1)')
    expect(await findRow('Folder One')).toBeInTheDocument()
    expect(row('Folder One')).toHaveAttribute('aria-expanded', 'false')
    expect(row('Allye')).toHaveAttribute('aria-selected', 'true')
    expect(list().innerHTML).not.toContain('javascript')
  })

  it("Open page in the folder row menu opens the folder's own page", async () => {
    mount('/kb/ALY')
    await findRow('Folder One')
    await userEvent.click(within(list()).getByRole('button', { name: sb.nodeMenu('Folder One') }))
    await userEvent.click(await screen.findByRole('menuitem', { name: tt.openPage }))
    await waitFor(() => expect(where()).toBe('/kb/ALY/f1-f1xxxxxxxx'))
  })

  it('the space row menu offers Open overview to /kb/:space', async () => {
    mount('/kb')
    await findRow('Allye')
    await userEvent.click(within(list()).getByRole('button', { name: tt.spaceMenu('Allye') }))
    await userEvent.click(await screen.findByRole('menuitem', { name: tt.openOverview }))
    await waitFor(() => expect(where()).toBe('/kb/ALY'))
    expect(await findRow('Folder One')).toBeInTheDocument()
  })

  it('/kb?space=KEY of a readable space opens that space in the list (replace, ALY-177 AC-05)', async () => {
    mount('/kb?space=ALY')
    await waitFor(() => expect(where()).toBe('/kb/ALY'))
    expect(await findRow('Folder One')).toBeInTheDocument()
  })

  it('an unreadable ?space= is the same not-found view, with no leak', async () => {
    svc.spaces.mockResolvedValue([...makeKbSpaceSet(), makeKbSpace({ id: 's-sec', key: 'SECRET', name: 'Hidden', capabilities: { read: false, write: false, delete: false } })])
    mount('/kb?space=SECRET')
    expect(await screen.findByText(kbStrings.shell.notFoundTitle)).toBeInTheDocument()
    expect(screen.queryByTestId('kb-phone-tree')).toBeNull()
    expect(document.body.innerHTML).not.toContain('Hidden')
  })

  it("a search Alt+Enter reveal request expands the page's ancestors and focuses it", async () => {
    kbPaneState.requestReveal(null, 'ALY', 'g1')
    mount('/kb')
    const grand = await findRow('Grand Leaf')
    await waitFor(() => expect(document.activeElement).toBe(grand))
    expect(kbPaneState.getReveal(null)).toBeNull()
  })
})

describe('KbPhoneTree back from a page (AC-12, BR-07)', () => {
  it('back from a phone page returns to the list with the same rows expanded and the scroll position kept', async () => {
    svc.resolvePage.mockResolvedValue(makeKbPage({ id: 'z', short_id: 'zxxxxxxxxx', url_path: '/kb/ALY/z-zxxxxxxxxx', title: 'Zed Leaf' }))
    mount('/kb/ALY')
    await userEvent.click(await findRow('Folder One'))
    await userEvent.click(await findRow('Folder Two'))
    expect(await findRow('Grand Leaf')).toBeInTheDocument()
    const scroller = within(list()).getByTestId('kb-phone-scroll')
    scroller.scrollTop = 120
    fireEvent.scroll(scroller)
    expect(kbPaneState.getLevel(null, 'phone-list', null)?.scrollTop).toBe(120)

    await userEvent.click(row('Zed Leaf'))
    await waitFor(() => expect(where()).toBe('/kb/ALY/z-zxxxxxxxxx'))
    await waitFor(() => expect(screen.queryByTestId('kb-phone-tree')).toBeNull())
    await userEvent.click(screen.getByRole('button', { name: 'history-back' }))
    await waitFor(() => expect(where()).toBe('/kb/ALY'))
    expect(await findRow('Grand Leaf')).toBeInTheDocument()
    expect(row('Folder One')).toHaveAttribute('aria-expanded', 'true')
    expect(row('Folder Two')).toHaveAttribute('aria-expanded', 'true')
    await waitFor(() => expect(within(list()).getByTestId('kb-phone-scroll').scrollTop).toBe(120))
  })

  /**
   * A real browser moves the list when a row is scrolled into view: the spy does the same (scrollTop back to 0), so a
   * scroll-into-view after the restore would lose the kept offset.
   */
  async function backKeepsScroll(path: string, page: { name: string; url: string }) {
    const scrolled = vi.fn(() => {
      const scroller = screen.queryByTestId('kb-phone-scroll')
      if (scroller) scroller.scrollTop = 0
    })
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrolled
    try {
      mount(path)
      await findRow(page.name)
      await waitFor(() => expect(scrolled).toHaveBeenCalled())
      const scroller = within(list()).getByTestId('kb-phone-scroll')
      scroller.scrollTop = 120
      fireEvent.scroll(scroller)

      await userEvent.click(row(page.name))
      await waitFor(() => expect(where()).toBe(page.url))
      await waitFor(() => expect(screen.queryByTestId('kb-phone-tree')).toBeNull())
      scrolled.mockClear()
      await userEvent.click(screen.getByRole('button', { name: 'history-back' }))
      await waitFor(() => expect(where()).toBe(path))
      await findRow(page.name)
      await waitFor(() => expect(within(list()).getByTestId('kb-phone-scroll').scrollTop).toBe(120))
      // Let every pending effect run: nothing may scroll a row into view on the way back.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(scrolled).not.toHaveBeenCalled()
      expect(within(list()).getByTestId('kb-phone-scroll').scrollTop).toBe(120)
    } finally {
      Element.prototype.scrollIntoView = original
    }
  }

  /** From `/kb`, open a page of the expanded list, then use the page's own "‹ <parent>" top bar to come back. */
  async function topBarBackKeepsScroll(page: { name: string; url: string; back: string }, open: string[]) {
    const scrolled = vi.fn(() => {
      const scroller = screen.queryByTestId('kb-phone-scroll')
      if (scroller) scroller.scrollTop = 0
    })
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrolled
    try {
      mount('/kb')
      for (const name of open) await userEvent.click(await findRow(name))
      await findRow(page.name)
      const scroller = within(list()).getByTestId('kb-phone-scroll')
      scroller.scrollTop = 120
      fireEvent.scroll(scroller)

      await userEvent.click(row(page.name))
      await waitFor(() => expect(where()).toBe(page.url))
      scrolled.mockClear()
      await userEvent.click(await screen.findByTestId('kb-phone-back'))
      await waitFor(() => expect(where()).toBe(page.back))
      await findRow(page.name)
      await waitFor(() => expect(within(list()).getByTestId('kb-phone-scroll').scrollTop).toBe(120))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(scrolled).not.toHaveBeenCalled()
      expect(within(list()).getByTestId('kb-phone-scroll').scrollTop).toBe(120)
      for (const name of open) expect(row(name)).toHaveAttribute('aria-expanded', 'true')
    } finally {
      Element.prototype.scrollIntoView = original
    }
  }

  it('expanding fetches nothing: one tree request per listed space', async () => {
    mount('/kb')
    await userEvent.click(await findRow('Allye'))
    await userEvent.click(await findRow('Folder One'))
    await findRow('Child Leaf')
    expect(svc.tree).toHaveBeenCalledTimes(3)
  })
})

describe('KbPhoneTree header actions (D-10, D-20, BR-10)', () => {
  it('"+" opens the create flow under the selected folder', async () => {
    mount(`/kb/ALY?level=${F1}`)
    await findRow('Child Leaf')
    await userEvent.click(within(list()).getByRole('button', { name: tt.newPage }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  it('"+" is hidden when the selected space cannot create pages', async () => {
    svc.tree.mockImplementation((key: string) => Promise.resolve(makeKbTree(key === 'ALY' ? NODES : [], key === 'ALY' ? READ_ONLY : FULL_CAPS)))
    mount('/kb/ALY')
    await findRow('Folder One')
    expect(within(list()).queryByRole('button', { name: tt.newPage })).toBeNull()
  })

  it('the search box submits to /kb/search with the scope parameters (never the chip text)', async () => {
    mount(`/kb/ALY?level=${F1}`)
    await findRow('Child Leaf')
    await userEvent.type(within(list()).getByRole('searchbox', { name: paneStrings.search.label }), 'notes{Enter}')
    await waitFor(() => expect(where()).toBe(`/kb/search?q=notes&space=ALY&under=${F1}`))
  })

  it('a read-only space shows no sub-page or Trash in its rows, only the personal actions', async () => {
    svc.tree.mockImplementation((key: string) => Promise.resolve(makeKbTree(key === 'ALY' ? NODES : [], key === 'ALY' ? READ_ONLY : FULL_CAPS)))
    mount('/kb/ALY')
    await findRow('Zed Leaf')
    expect(within(list()).queryByRole('button', { name: sb.addSubpage('Zed Leaf') })).toBeNull()
    await userEvent.click(within(list()).getByRole('button', { name: sb.nodeMenu('Zed Leaf') }))
    expect(await screen.findByRole('menuitem', { name: sb.favourite })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: kbStrings.trash.deleteAction })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: tt.newPageInside })).toBeNull()
  })

  it('a failing spaces fetch shows a retryable error', async () => {
    svc.spaces.mockRejectedValue(kbCodedError('Spaces detail', 500))
    mount('/kb')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })
})

describe('KbPhoneTree Pinned, Recent and Trash group (AC-28, D-24; K46-K48)', () => {

  it("Trash links the selected space's trash and is hidden without trash access", async () => {
    const view = mount('/kb/ALY')
    await findRow('Folder One')
    expect(await shortcuts().findByRole('link', { name: paneStrings.footer.trash })).toHaveAttribute('href', '/kb/trash/ALY')
    view.unmount()
    svc.tree.mockImplementation((key: string) => Promise.resolve(makeKbTree(key === 'ALY' ? NODES : [], key === 'ALY' ? READ_ONLY : FULL_CAPS)))
    mount('/kb/ALY')
    await findRow('Folder One')
    expect(shortcuts().queryByRole('link', { name: paneStrings.footer.trash })).toBeNull()
  })

  it('shows stored favourites and recents resolved through the page API, linking the canonical url_path', async () => {
    localStorage.setItem('allye:kb:favourites:t1:u1', JSON.stringify(['abcdefghij']))
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['klmnopqrst']))
    svc.getPage.mockImplementation((id: string) =>
      Promise.resolve(
        id === 'abcdefghij'
          ? makeKbPage({ short_id: 'abcdefghij', title: 'Fav page', url_path: '/kb/ALY/fav-page-abcdefghij' })
          : makeKbPage({ short_id: 'klmnopqrst', title: 'Recent page', url_path: '/kb/ALY/recent-page-klmnopqrst' }),
      ),
    )
    mount('/kb')
    await findRow('Personal')
    await userEvent.click(shortcuts().getByRole('button', { name: paneStrings.footer.pinned }))
    await userEvent.click(shortcuts().getByRole('button', { name: paneStrings.footer.recent }))
    const pinned = within(shortcuts().getByRole('list', { name: paneStrings.footer.pinned }))
    const fav = await pinned.findByRole('link', { name: 'Fav page' })
    expect(fav).toHaveAttribute('href', '/kb/ALY/fav-page-abcdefghij')
    expect(fav.className).toContain('min-h-ay-52')
    const recent = within(shortcuts().getByRole('list', { name: paneStrings.footer.recent }))
    expect(await recent.findByRole('link', { name: 'Recent page' })).toHaveAttribute('href', '/kb/ALY/recent-page-klmnopqrst')
  })

})

