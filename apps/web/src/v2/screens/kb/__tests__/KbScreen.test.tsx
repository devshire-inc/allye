import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import KbScreen from '../KbScreen'
import { kbHomeStrings } from '../kb-home-state'
import { FULL_CAPS, kbCodedError, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaLg } from './harness'

// ALY-73.11: the real composition (providers, layout, router, lazy page) under a router, with the KB service mocked.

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
const originalMatchMedia = window.matchMedia
/** The home's Spaces region (the main region only: the pane's root level has a section of the same name). */
const homeSpaces = async () =>
  within(await screen.findByRole('region', { name: kbStrings.shell.mainLabel })).findByRole('region', { name: kbHomeStrings.spaces })
const sidebar = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
/** The tree pane is there (ALY-253.3): the Allye space is one of its trees. */
const sidebarTree = async () => within(sidebar()).findByRole('tree', { name: 'Allye' })

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}

function mount(path: string) {
  const client = makeQueryClient()
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Routes>
            <Route path="*" element={<KbScreen />} />
          </Routes>
          <Where />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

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
  stubMediaLg(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation((key: string) => Promise.resolve(makeKbTree(key === 'ALY' ? [makeKbTreeNode('a')] : [])))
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
  vi.clearAllMocks()
})

describe('KbScreen routes (AC-01, AC-02)', () => {
  it('/kb is the home inside the layout (sidebar and main region)', async () => {
    mount('/kb')
    expect(await homeSpaces()).toBeInTheDocument()
    expect(screen.getByRole('region', { name: kbStrings.shell.mainLabel })).toBeInTheDocument()
    expect(await sidebarTree()).toBeInTheDocument()
  })

  it('/kb/:spaceKey renders the space home (no redirect)', async () => {
    mount('/kb/ALY')
    expect(await screen.findByRole('region', { name: kbStrings.sidebar.sectionLabel('Allye') })).toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/ALY')
  })

  it('/kb/trash/:spaceKey renders the trash of the space', async () => {
    mount('/kb/trash/ALY')
    await waitFor(() => expect(svc.trash).toHaveBeenCalledWith('ALY'))
  })

  it('/kb/search renders the search page', async () => {
    mount('/kb/search')
    const main = await screen.findByRole('region', { name: kbStrings.shell.mainLabel })
    expect(await within(main).findByRole('searchbox')).toBeInTheDocument()
  })

  it('bare /kb/trash goes back to /kb as in v1', async () => {
    mount('/kb/trash')
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/kb$/))
    expect(await homeSpaces()).toBeInTheDocument()
  })

  it('unknown paths under /kb render the non-revealing not-found view inside the layout', async () => {
    mount('/kb/a/b/c')
    expect(await screen.findByText(kbStrings.shell.notFoundTitle)).toBeInTheDocument()
    expect(await sidebarTree()).toBeInTheDocument()
  })
})

describe('KbScreen page (AC-02, AC-10)', () => {
  it('a SpecPage-shaped link /kb/<space>/<slug>-<shortId> resolves by short id and renders the page, rail and history once', async () => {
    mount('/kb/ALY/intro-abcdefghij')
    expect(await screen.findByTestId('editor')).toBeInTheDocument()
    expect(svc.resolvePage).toHaveBeenCalledWith('/kb/ALY/abcdefghij')
    expect(await screen.findByRole('complementary', { name: kbStrings.rail.label })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: /History/ }))
    expect(await screen.findAllByRole('dialog')).toHaveLength(1)
  })

  it('a reader gets the viewer and the sidebar follows the page space', async () => {
    svc.resolvePage.mockResolvedValue(makeKbPage({ capabilities: { read: true, write: false, delete: false } }))
    mount('/kb/ALY/intro-abcdefghij')
    expect(await screen.findByTestId('viewer')).toHaveTextContent('# Intro')
    expect(svc.tree).toHaveBeenCalledWith('ALY', {})
    await waitFor(() => expect(within(sidebar()).getByRole('treeitem', { name: 'Allye' })).toHaveAttribute('aria-expanded', 'true'))
  })
})

describe('KbScreen ProjectHeader link (AC-10)', () => {
  it('/kb?space=ALY shows the home in the ALY space context', async () => {
    mount('/kb?space=ALY')
    await within(sidebar()).findByRole('treeitem', { name: 'A' })
    // Every listed space tree is fetched once (ALY-253 AC-02), Personal included; the ALY space is expanded.
    await waitFor(() => expect(svc.tree.mock.calls.map((call) => call[0]).sort()).toEqual(['ALY', '_company', '~me'].sort()))
    for (const call of svc.tree.mock.calls) expect(call[1]).toEqual({})
    expect(within(sidebar()).getByRole('treeitem', { name: 'Allye' })).toHaveAttribute('aria-expanded', 'true')
    expect(await homeSpaces()).toBeInTheDocument()
  })
})

describe('KbScreen errors (AC-14)', () => {
  it('a failing page resolve shows exactly one surface with the mapped copy and the server detail', async () => {
    svc.resolvePage.mockRejectedValue(kbCodedError('Detail from server 77', 429, 'KB_LIMIT_EXCEEDED'))
    mount('/kb/ALY/intro-abcdefghij')
    const alert = await screen.findByRole('alert')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_LIMIT_EXCEEDED)
    expect(within(alert).getAllByText(/Detail from server 77/)).toHaveLength(1)
    expect(await sidebarTree()).toBeInTheDocument()
  })

  it('a missing page is the not-found view with no server message (BR-05)', async () => {
    svc.resolvePage.mockRejectedValue(kbCodedError('secret server detail', 404, 'KB_NOT_FOUND'))
    mount('/kb/ALY/intro-abcdefghij')
    expect(await screen.findByText(kbStrings.shell.notFoundTitle)).toBeInTheDocument()
    expect(screen.queryByText(/secret server detail/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('KbScreen dialog host (mount once)', () => {
  it('registers one keydown handler for the host, opens ONE shortcuts dialog and releases the listener on unmount', async () => {
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    const view = mount('/kb')
    await homeSpaces()
    await userEvent.keyboard('{Control>}/{/Control}')
    expect(await screen.findAllByRole('dialog')).toHaveLength(1)
    view.unmount()
    const live = (type: string) => {
      const added = add.mock.calls.filter(([t]) => t === type).map(([, handler]) => handler)
      const removed = remove.mock.calls.filter(([t]) => t === type).map(([, handler]) => handler)
      return added.filter((handler) => !removed.includes(handler))
    }
    expect(live('keydown')).toEqual([])
    expect(live('focusin')).toEqual([])
    add.mockRestore()
    remove.mockRestore()
  })
})
