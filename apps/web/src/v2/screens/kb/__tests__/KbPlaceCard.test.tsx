import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities, KbPage as KbPageData, KbTreeNode } from '@/types/kb.types'
import { KbPage } from '../KbPage'
import { KbPageContextProvider } from '../kb-page-context'
import { KbRailProvider } from '../kb-rail-context'
import { KbRightRail } from '../KbRightRail'
import { paneStrings } from '../pane-strings'
import { kbPageWrapper, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaLg } from './harness'

// ALY-253.5 (AC-26, F29-F33, D-18, D-23): the desktop page through its route DOM: the 52 px crumbs bar (kb / space /
// folders / page, real links, the page actions then the save status on the right), the h1 with "_", the meta line and
// the "WHERE THIS PAGE LIVES" card as the first block of the right column. Data from the cached trees only.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({ users: [{ id: 'u2', name: 'Ada Lovelace' }] }),
}))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      spaces: vi.fn(),
      tree: vi.fn(),
      getPage: vi.fn(),
      updatePage: vi.fn(),
      closeSession: vi.fn(),
      presence: vi.fn(),
      search: vi.fn(),
      backlinks: vi.fn(),
      versions: vi.fn(),
      resolvePage: vi.fn(),
    },
  }
})
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: ({ content }: { content: string }) => <div data-testid="viewer">{content}</div>,
  Editor: () => <div data-testid="editor">editor</div>,
}))

const svc = vi.mocked(kbService)
const t = paneStrings.place
const READER: KbCapabilities = { read: true, write: false, delete: false }
const originalMatchMedia = window.matchMedia
const DAY = 24 * 60 * 60 * 1000

// Handbook (hb) > Team (tm) > Intro (page-1).
const NODES: KbTreeNode[] = [
  makeKbTreeNode('hb', {
    title: 'Handbook',
    has_children: true,
    position: 'a',
  }),
  makeKbTreeNode('tm', {
    title: 'Team',
    parent_id: 'hb',
    has_children: true,
    position: 'a',
  }),
  makeKbTreeNode('page-1', {
    title: 'Intro',
    parent_id: 'tm',
    short_id: 'abcdefghij',
    url_path: '/kb/ALY/intro-abcdefghij',
  }),
]

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}

function setup(overrides: Partial<KbPageData> = {}, nodes: KbTreeNode[] = NODES) {
  svc.tree.mockResolvedValue(makeKbTree(nodes))
  const page = makeKbPage({
    parent_id: 'tm',
    capabilities: READER,
    updated_by: 'u2',
    updated_at: new Date(Date.now() - 3 * DAY - 1000).toISOString(),
    ...overrides,
  })
  const Wrapper = kbPageWrapper(page, makeQueryClient(), page.url_path)
  const view = render(
    <Wrapper>
      <KbPageContextProvider page={page} canWrite={page.capabilities.write}>
        <KbRailProvider>
          <div className="flex">
            <section aria-label="main">
              <KbPage />
            </section>
            <KbRightRail />
          </div>
          <Where />
        </KbRailProvider>
      </KbPageContextProvider>
    </Wrapper>,
  )
  return { page, ...view }
}

const crumbs = () => screen.getByRole('navigation', { name: paneStrings.pathBar.label })
const card = () => screen.findByRole('region', { name: t.title })
const rowOf = (region: HTMLElement, key: string) => {
  const term = within(region).getByText(key, { selector: 'dt' })
  return term.nextElementSibling as HTMLElement
}

beforeEach(() => {
  localStorage.clear()
  stubMediaLg(true)
  auth.current = {
    ...roleAuth('member'),
    user: { id: 'u1' },
    tenant: { id: 't1' },
  }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset()
  svc.presence.mockReset().mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
  svc.backlinks.mockReset().mockResolvedValue({
    page_id: 'page-1',
    items: [],
    next_cursor: null,
  } as never)
  svc.versions.mockReset().mockResolvedValue({ items: [], next_cursor: null } as never)
})
afterEach(() => vi.clearAllMocks())
afterAll(() => {
  window.matchMedia = originalMatchMedia
})

describe('desktop page crumbs bar (AC-26, F29, F30, D-23)', () => {
  it('is a 52 px bar with a bottom border: kb, the space, every folder and the page last, lowercased mono 12', async () => {
    setup()
    const nav = crumbs()
    const bar = nav.closest('[data-kb-crumbs-bar]') as HTMLElement
    expect(bar).not.toBeNull()
    expect(bar.className).toContain('h-ay-52')
    expect(bar.className).toContain('border-b')
    expect(bar.className).toContain('border-ay-b')
    expect(nav.className).toContain('font-mono')
    expect(nav.className).toContain('text-ay-sm')
    expect(nav.className).toContain('lowercase')
    const n = within(nav)
    expect(n.getByRole('link', { name: paneStrings.pathBar.root })).toHaveAttribute('href', '/kb')
    expect(await n.findByRole('link', { name: 'Allye' })).toHaveAttribute('href', '/kb/ALY')
    expect(await n.findByRole('link', { name: 'Handbook' })).toHaveAttribute('href', '/kb/ALY?level=hbxxxxxxxx')
    expect(n.getByRole('link', { name: 'Team' })).toHaveAttribute('href', '/kb/ALY?level=tmxxxxxxxx')
    const current = n.getByText('Intro')
    expect(current).toHaveAttribute('aria-current', 'page')
    expect(current.closest('a')).toBeNull()
    expect(current.className).toContain('text-ay-t')
    expect(n.getByRole('link', { name: 'Team' }).className).toContain('text-ay-m')
    const separators = nav.querySelectorAll('[data-kb-crumb-separator]')
    expect(separators).toHaveLength(4)
    for (const s of separators) {
      expect(s).toHaveAttribute('aria-hidden', 'true')
      expect(s.textContent).toBe('/')
      expect(s.className).toContain('text-ay-b2')
    }
    expect(n.getAllByRole('link').map((a) => a.textContent)).toEqual(['kb', 'Allye', 'Handbook', 'Team'])
  })

  it('a folder crumb opens that folder overview in-app', async () => {
    setup()
    await userEvent.click(await within(crumbs()).findByRole('link', { name: 'Handbook' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/ALY?level=hbxxxxxxxx')
  })

  it('has no sibling drop-down and no folded-ancestor control (the board path is plain)', async () => {
    const deep = [
      makeKbTreeNode('n1', { title: 'L1', has_children: true }),
      makeKbTreeNode('n2', {
        title: 'L2',
        parent_id: 'n1',
        has_children: true,
      }),
      makeKbTreeNode('n3', {
        title: 'L3',
        parent_id: 'n2',
        has_children: true,
      }),
      makeKbTreeNode('n4', {
        title: 'L4',
        parent_id: 'n3',
        has_children: true,
      }),
      makeKbTreeNode('page-1', {
        title: 'Intro',
        parent_id: 'n4',
        short_id: 'abcdefghij',
        url_path: '/kb/ALY/intro-abcdefghij',
      }),
    ]
    setup({ parent_id: 'n4' }, deep)
    const n = within(crumbs())
    expect(await n.findByRole('link', { name: 'L1' })).toBeInTheDocument()
    expect(n.getByRole('link', { name: 'L4' })).toBeInTheDocument()
    expect(n.queryAllByRole('button')).toEqual([])
  })

  it('renders an unsafe or untrusted folder title as text', async () => {
    const evil = '<img src=x onerror=alert(1)>'
    setup(
      {},
      NODES.map((n) => (n.id === 'hb' ? { ...n, title: evil } : n)),
    )
    const link = await within(crumbs()).findByRole('link', { name: evil })
    expect(link).toHaveAttribute('title', evil)
    expect(crumbs().querySelector('img')).toBeNull()
  })

  it('puts the page actions, then the save status at the right end of the bar', async () => {
    setup()
    const bar = crumbs().closest('[data-kb-crumbs-bar]') as HTMLElement
    const menu = within(bar).getByRole('button', { name: 'Page actions' })
    const status = bar.querySelector('[data-save-state]') as HTMLElement
    expect(status).not.toBeNull()
    expect(status.className).toContain('font-mono')
    expect(status.className).toContain('lowercase')
    expect(menu.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(bar.lastElementChild?.contains(status)).toBe(true)
    // The bar sits above the document, outside the cover strip.
    expect(bar.closest('[data-part="cover"]')).toBeNull()
  })
})

describe('desktop page title and meta (AC-26, F31, F32)', () => {
  it('shows the h1 with the "_" cursor and the meta "<by> · edited <ago> ago" in mono 12 muted, no property pills', async () => {
    setup()
    const h1 = screen.getByRole('heading', { level: 1, name: /Intro/ })
    expect(h1.textContent).toBe('Intro_')
    const meta = await screen.findByTestId('kb-page-meta')
    await waitFor(() => expect(meta).toHaveTextContent('Ada Lovelace · edited 3d ago'))
    expect(meta.className).toContain('font-mono')
    expect(meta.className).toContain('text-ay-sm')
    expect(meta.className).toContain('text-ay-m')
    expect(screen.queryByRole('group', { name: 'Properties' })).toBeNull()
  })

  it('omits an unknown editor instead of printing a placeholder, and an unreadable time entirely', async () => {
    const unknown = setup({ updated_by: 'nobody' })
    expect(await screen.findByTestId('kb-page-meta')).toHaveTextContent(/^edited 3d ago$/)
    unknown.unmount()
    setup({ updated_at: 'not a date' })
    expect(await screen.findByTestId('kb-page-meta')).toHaveTextContent(/^Ada Lovelace$/)
  })

  it('says "edited just now" for an edit under an hour old', async () => {
    setup({ updated_at: new Date(Date.now() - 60 * 1000).toISOString() })
    expect(await screen.findByTestId('kb-page-meta')).toHaveTextContent('Ada Lovelace · edited just now')
  })

  it('leaves the body and editor to the Document (kb page content group)', async () => {
    setup()
    expect(await screen.findByTestId('viewer')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: kbStrings.editor.bodyLabel })).toHaveAttribute('data-kb-page-content', 'page-1')
  })
})

describe('WHERE THIS PAGE LIVES card (AC-26, F33, D-18, D-23)', () => {
  it('is the first block of the right column, above the rail tabs: path, space "Name (KEY)" and visible to', async () => {
    setup()
    const region = await card()
    const rail = screen.getByRole('complementary', {
      name: kbStrings.rail.label,
    })
    expect(rail.firstElementChild).toBe(region)
    const label = within(region).getByText(t.title)
    expect(label.className).toContain('uppercase')
    await waitFor(() => expect(rowOf(region, t.path)).toHaveTextContent('Allye / Handbook / Team'))
    expect(rowOf(region, t.space)).toHaveTextContent('Allye (ALY)')
    expect(rowOf(region, t.visibleTo)).toHaveTextContent('ALY members')
    expect(within(region).queryByText(/written by/i)).toBeNull()
  })

  it('a top-level personal page lives in "Personal", space "Personal (ME)", visible to only you', async () => {
    setup(
      {
        id: 'solo',
        parent_id: null,
        space_kind: 'personal',
        url_path: '/kb/~me/solo-soloxxxxxx',
        short_id: 'soloxxxxxx',
        title: 'Solo',
      },
      [
        makeKbTreeNode('solo', {
          title: 'Solo',
          short_id: 'soloxxxxxx',
          url_path: '/kb/~me/solo-soloxxxxxx',
        }),
      ],
    )
    const region = await card()
    await waitFor(() => expect(rowOf(region, t.space)).toHaveTextContent('Personal (ME)'))
    expect(rowOf(region, t.path)).toHaveTextContent(/^Personal$/)
    expect(rowOf(region, t.visibleTo)).toHaveTextContent('only you')
  })

  it('a company page is "Company (CO)", visible to everyone in the workspace', async () => {
    setup(
      {
        space_kind: 'company',
        url_path: '/kb/_company/intro-abcdefghij',
        parent_id: null,
      },
      [
        makeKbTreeNode('page-1', {
          title: 'Intro',
          short_id: 'abcdefghij',
          url_path: '/kb/_company/intro-abcdefghij',
        }),
      ],
    )
    const region = await card()
    await waitFor(() => expect(rowOf(region, t.space)).toHaveTextContent('Company (CO)'))
    expect(rowOf(region, t.visibleTo)).toHaveTextContent('everyone in the workspace')
  })

  it('reads the cached spaces and tree: one spaces request and one tree request, nothing more', async () => {
    setup()
    const region = await card()
    await waitFor(() => expect(rowOf(region, t.path)).toHaveTextContent('Allye / Handbook / Team'))
    expect(svc.spaces).toHaveBeenCalledTimes(1)
    expect(svc.tree).toHaveBeenCalledTimes(1)
    expect(svc.tree).toHaveBeenCalledWith('ALY', {})
  })

  it('hides with the rail when the rail is hidden', async () => {
    setup()
    await card()
    await userEvent.click(screen.getByRole('button', { name: kbStrings.rail.hide }))
    expect(screen.queryByRole('region', { name: t.title })).toBeNull()
  })
})
