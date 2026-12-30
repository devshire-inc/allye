import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import type { Editor } from '@tiptap/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { toast } from '@v2/ui'
import { kbService } from '@/services/kb.service'
import { specService } from '@/services/spec.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbBacklinkList, KbPage } from '@/types/kb.types'
import { KbPageContextProvider, useKbPageContext } from '../kb-page-context'
import { KbRailProvider, useKbRail } from '../kb-rail-context'
import { KbRailToggle, KbRightRail } from '../KbRightRail'
import { kbCodedError, kbWrapper, makeKbPage, makeQueryClient } from './harness'

// ALY-73.5 (AC-03, BR-03, AC-14): the v2 right rail, ported from components/kb/__tests__/kb-right-rail.test.tsx.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({ users: [{ id: 'u1', name: 'Ana Souza' }], isLoading: false }),
}))
vi.mock('@/services/spec.service', () => ({ specService: { get: vi.fn() } }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { backlinks: vi.fn(), versions: vi.fn(), resolvePage: vi.fn() } }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }
})

const kb = vi.mocked(kbService)
const spec = vi.mocked(specService)
const r = kbStrings.rail
const SHORT = 'k7Xp3mQ9ab'
const originalMatchMedia = window.matchMedia

function stubMedia(opts: { md: boolean; lg: boolean }) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes('1024px') ? opts.lg : query.includes('768px') ? opts.md : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia
}

const page = (over: Partial<KbPage> = {}): KbPage =>
  makeKbPage({
    id: 'p1',
    short_id: SHORT,
    url_path: `/kb/ALY/deploy-${SHORT}`,
    title: 'Deploy guide',
    content_md: '# One\n\n## Two\n\n## Three\n',
    version: 4,
    revision: 9,
    created_by: 'u1',
    updated_by: 'ghost-uuid',
    created_at: '2026-10-01T10:00:00Z',
    updated_at: '2026-10-02T10:00:00Z',
    capabilities: { read: true, write: true, delete: false },
    ...over,
  })

const list = (items: KbBacklinkList['items'], next: string | null = null): KbBacklinkList => ({ page_id: 'p1', items, next_cursor: next })
const backlink = (n: number, over: Record<string, unknown> = {}) => ({
  id: `b${n}`,
  short_id: `bbbbbbbb0${n}`,
  url_path: `/kb/ALY/page-${n}-bbbbbbbb0${n}`,
  space_kind: 'project' as const,
  title: `Page ${n}`,
  snippet: `...mentions [[this]] number ${n}...`,
  ...over,
})

function Probe() {
  const loc = useLocation()
  return <div data-testid="location">{`${loc.pathname}${loc.hash}`}</div>
}

/** Publishes a live editor/session the way `KbPage` does. */
function Publish({ editor, session }: { editor?: unknown; session?: unknown }) {
  const { setEditor, setSession } = useKbPageContext()
  useEffect(() => {
    setEditor((editor ?? null) as Editor | null)
    setSession((session ?? null) as never)
  }, [editor, session, setEditor, setSession])
  return null
}

function OpenSheet() {
  const { openSheet } = useKbRail()
  return <button onClick={openSheet}>dock-links</button>
}

interface SetupOptions {
  page?: KbPage
  path?: string
  children?: ReactNode
  editor?: unknown
  session?: unknown
}

function setup(opts: SetupOptions = {}) {
  const p = opts.page ?? page()
  const Wrapper = kbWrapper(opts.path ?? p.url_path, makeQueryClient())
  return render(
    <Wrapper>
      <KbRailProvider>
        <KbPageContextProvider page={p} canWrite={p.capabilities.write}>
          <Publish editor={opts.editor} session={opts.session} />
          <OpenSheet />
          <KbRightRail />
          <KbRailToggle />
          {opts.children}
          <Probe />
        </KbPageContextProvider>
      </KbRailProvider>
    </Wrapper>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  stubMedia({ md: true, lg: true })
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  kb.backlinks.mockResolvedValue(list([]))
  kb.versions.mockResolvedValue({ items: [], next_cursor: null } as never)
  kb.resolvePage.mockRejectedValue(kbCodedError('nf', 404, 'KB_NOT_FOUND'))
  spec.get.mockRejectedValue(new Error('nf'))
})

afterEach(() => {
  window.matchMedia = originalMatchMedia
})

afterAll(() => {
  window.matchMedia = originalMatchMedia
})

const openTab = (name: string) => userEvent.click(screen.getByRole('tab', { name }))

describe('structure and a11y', () => {
  it('is a labelled complementary region with a labelled tablist and arrow-key navigation', async () => {
    setup()
    const region = screen.getByRole('complementary', { name: r.label })
    const tablist = within(region).getByRole('tablist', { name: r.tabsLabel })
    const tabs = within(tablist).getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual([r.tabs.outline, r.tabs.links, r.tabs.info])
    expect(within(tablist).getByRole('tab', { name: r.tabs.outline, selected: true })).toBeInTheDocument()
    tabs[0].focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: r.tabs.links, selected: true })).toHaveFocus()
    expect(screen.getByRole('tabpanel')).toBeInTheDocument()
  })
})

describe('capabilities', () => {
  it('shows the rail to a reader (read-only page)', () => {
    setup({ page: page({ capabilities: { read: true, write: false, delete: false } }) })
    expect(screen.getByRole('complementary', { name: r.label })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: r.hide })).toBeInTheDocument()
  })

  it('renders nothing without read access, and nothing without a page', () => {
    const { unmount } = setup({ page: page({ capabilities: { read: false, write: false, delete: false } }) })
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: r.hide })).not.toBeInTheDocument()
    expect(kb.backlinks).not.toHaveBeenCalled()
    unmount()
    const Wrapper = kbWrapper('/kb')
    render(
      <Wrapper>
        <KbRightRail />
        <KbRailToggle />
      </Wrapper>,
    )
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: r.hide })).not.toBeInTheDocument()
  })
})

describe('outline', () => {
  it('has no Outline tab with fewer than 3 headings and starts on Links', async () => {
    setup({ page: page({ content_md: '# One\n\n## Two\n' }) })
    expect(screen.queryByRole('tab', { name: r.tabs.outline })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: r.tabs.links, selected: true })).toBeInTheDocument()
    await waitFor(() => expect(kb.backlinks).toHaveBeenCalled())
  })

  it('lists the headings of the markdown and scrolls to the clicked one with a replaced fragment', async () => {
    const content = document.createElement('div')
    content.setAttribute('data-kb-page-content', 'p1')
    const target = document.createElement('h2')
    target.id = 'two'
    target.scrollIntoView = vi.fn()
    content.appendChild(target)
    document.body.appendChild(content)
    setup()
    const nav = screen.getByRole('navigation', { name: r.outline.label })
    expect(within(nav).getAllByRole('link').map((a) => a.textContent)).toEqual(['One', 'Two', 'Three'])
    await userEvent.click(within(nav).getByRole('link', { name: r.outline.item('Two') }))
    expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
    expect(screen.getByTestId('location').textContent).toBe(`/kb/ALY/deploy-${SHORT}#two`)
    content.remove()
  })

  it('scrolls the heading of this page content, not a lookalike elsewhere', async () => {
    const lookalike = document.createElement('h2')
    lookalike.id = 'two'
    lookalike.scrollIntoView = vi.fn()
    document.body.appendChild(lookalike)
    setup()
    await userEvent.click(screen.getByRole('link', { name: r.outline.item('Two') }))
    expect(lookalike.scrollIntoView).not.toHaveBeenCalled()
    lookalike.remove()
  })

  it('reads the live document of an editing session and follows its updates', async () => {
    const content = document.createElement('div')
    content.setAttribute('data-kb-page-content', 'p1')
    for (const [tag, id, text] of [['h1', 'live-a', 'Live A'], ['h2', 'live-b', 'Live B'], ['h2', 'live-c', 'Live C']]) {
      const heading = document.createElement(tag)
      heading.id = id
      heading.textContent = text
      content.appendChild(heading)
    }
    document.body.appendChild(content)
    const handlers = new Set<() => void>()
    const editor = { on: (_e: string, fn: () => void) => handlers.add(fn), off: (_e: string, fn: () => void) => handlers.delete(fn) }
    setup({ editor, session: { headings: () => [] } })
    const nav = screen.getByRole('navigation', { name: r.outline.label })
    await waitFor(() => expect(within(nav).getAllByRole('link').map((a) => a.textContent)).toEqual(['Live A', 'Live B', 'Live C']))
    const added = document.createElement('h2')
    added.id = 'live-d'
    added.textContent = 'Live D'
    content.appendChild(added)
    act(() => handlers.forEach((fn) => fn()))
    await waitFor(() => expect(within(nav).getAllByRole('link').map((a) => a.textContent)).toContain('Live D'))
    content.remove()
  })

  it('falls back to the session headings (duplicate-safe slugs) while the content is not mounted', async () => {
    const editor = { on: () => {}, off: () => {} }
    const session = {
      headings: () => [
        { level: 1, text: 'Deploy' },
        { level: 2, text: 'Deploy' },
        { level: 2, text: 'Third' },
      ],
    }
    setup({ editor, session, page: page({ content_md: 'no headings' }) })
    const nav = await screen.findByRole('navigation', { name: r.outline.label })
    expect(within(nav).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Deploy', expect.stringMatching(/#deploy$/)],
      ['Deploy', expect.stringMatching(/#deploy-1$/)],
      ['Third', expect.stringMatching(/#third$/)],
    ])
  })

  it('renders hostile heading text as text', () => {
    const { container } = setup({ page: page({ content_md: '# <img src=x onerror=alert(1)>\n\n## b\n\n## c\n' }) })
    expect(container.querySelector('img')).toBeNull()
  })
})

describe('links tab', () => {
  it('does nothing while the Links tab is not active', async () => {
    setup({ page: page({ content_md: `# A\n\n## B\n\n## C\n\n@ALY-1 [x](kb-page:${SHORT})` }) })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(kb.backlinks).not.toHaveBeenCalled()
    expect(spec.get).not.toHaveBeenCalled()
    expect(kb.resolvePage).not.toHaveBeenCalled()
  })

  it('resolves mentioned specs, leaves unresolved keys as text and skips code', async () => {
    spec.get.mockImplementation(async (key: string) => {
      if (key === 'ALY-44') return { id: 's44', key: 'ALY-44', title: 'Notion-like KB' } as never
      throw new Error('not found')
    })
    setup({ page: page({ content_md: 'Mentions @ALY-44 and @ZZZ-1.\n\n`@ALY-99`\n\n```\n@ALY-98\n```\n' }) })
    await openTab(r.tabs.links)
    const specs = await screen.findByRole('list', { name: r.links.specsList })
    const chip = await within(specs).findByRole('link', { name: r.links.openSpec('ALY-44') })
    expect(chip).toHaveAttribute('href', '/projects/ALY/specs/ALY-44')
    expect(within(specs).getByText('ZZZ-1').closest('a')).toBeNull()
    await waitFor(() => expect(spec.get).toHaveBeenCalledTimes(2))
    expect(spec.get.mock.calls.map((c) => c[0]).sort()).toEqual(['ALY-44', 'ZZZ-1'])
  })

  it('links kb-page references through the canonical path and fragment; unreadable ones stay non-revealing', async () => {
    kb.resolvePage.mockImplementation(async (path: string) => {
      if (path.endsWith(SHORT)) return page({ title: 'Rollout <b>plan</b>', url_path: `/kb/ALY/rollout-${SHORT}` })
      throw kbCodedError('gone', 403, 'KB_FORBIDDEN')
    })
    setup({ page: page({ content_md: `[Roll](kb-page:${SHORT}#rollout) [gone](kb-page:Zzzzzzzzzz)` }) })
    await openTab(r.tabs.links)
    const pages = await screen.findByRole('list', { name: r.links.pagesList })
    const link = await within(pages).findByRole('link')
    expect(link).toHaveAttribute('href', `/kb/ALY/rollout-${SHORT}#rollout`)
    expect(link.textContent).toContain('Rollout <b>plan</b>')
    await waitFor(() => expect(within(pages).getByText(r.links.unavailablePage)).toBeInTheDocument())
    expect(within(pages).getAllByRole('link')).toHaveLength(1)
    expect(within(pages).queryByText('Zzzzzzzzzz')).not.toBeInTheDocument()
  })

  it('never links a resolved page whose path is not an in-app KB path', async () => {
    kb.resolvePage.mockResolvedValue(page({ title: 'Evil', url_path: 'https://evil.example.com/x' }))
    setup({ page: page({ content_md: `[x](kb-page:${SHORT})` }) })
    await openTab(r.tabs.links)
    const pages = await screen.findByRole('list', { name: r.links.pagesList })
    await waitFor(() => expect(kb.resolvePage).toHaveBeenCalled())
    expect(within(pages).queryByRole('link')).not.toBeInTheDocument()
  })

  it('shows empty states for specs and pages', async () => {
    setup({ page: page({ content_md: 'plain' }) })
    expect(await screen.findByText(r.links.specsEmpty)).toBeInTheDocument()
    expect(screen.getByText(r.links.pagesEmpty)).toBeInTheDocument()
    expect(await screen.findByText(r.links.backlinksEmpty)).toBeInTheDocument()
  })

  it('resolves only the first 10 mentions and reveals more on demand', async () => {
    spec.get.mockResolvedValue({ id: 's', key: 'ALY-1', title: 'T' } as never)
    const many = Array.from({ length: 15 }, (_, i) => `@ALY-${i + 1}`).join(' ')
    setup({ page: page({ content_md: many }) })
    await openTab(r.tabs.links)
    const specs = await screen.findByRole('list', { name: r.links.specsList })
    expect(within(specs).getAllByRole('listitem')).toHaveLength(10)
    await waitFor(() => expect(spec.get).toHaveBeenCalledTimes(10))
    await userEvent.click(screen.getByRole('button', { name: r.links.showMore }))
    expect(within(specs).getAllByRole('listitem')).toHaveLength(15)
    await waitFor(() => expect(spec.get).toHaveBeenCalledTimes(15))
  })

  it('resolves only the first 10 page links', async () => {
    const ids = Array.from({ length: 14 }, (_, i) => `ppppppppp${String.fromCharCode(97 + i)}`)
    kb.resolvePage.mockResolvedValue(page())
    setup({ page: page({ content_md: ids.map((id) => `[x](kb-page:${id})`).join(' ') }) })
    await openTab(r.tabs.links)
    const pages = await screen.findByRole('list', { name: r.links.pagesList })
    expect(within(pages).getAllByRole('listitem')).toHaveLength(10)
    await waitFor(() => expect(kb.resolvePage).toHaveBeenCalledTimes(10))
  })
})

describe('backlinks', () => {
  it('shows a loading skeleton, then entries with snippets as text and loads more with the cursor', async () => {
    let resolveFirst!: (value: KbBacklinkList) => void
    kb.backlinks
      .mockImplementationOnce(() => new Promise((res) => (resolveFirst = res)))
      .mockResolvedValueOnce(list([backlink(2)], null))
    const { container } = setup()
    await openTab(r.tabs.links)
    expect(await screen.findByRole('status', { name: r.links.loading })).toBeInTheDocument()
    await act(async () => {
      resolveFirst(list([backlink(1, { title: '<img src=x onerror=alert(1)>', snippet: '<script>alert(2)</script>' })], 'c1'))
    })
    const backlinks = await screen.findByRole('list', { name: r.links.backlinksList })
    expect(within(backlinks).getByText('<script>alert(2)</script>')).toBeInTheDocument()
    expect(within(backlinks).getByRole('link', { name: r.links.openPage('<img src=x onerror=alert(1)>') })).toHaveAttribute(
      'href',
      '/kb/ALY/page-1-bbbbbbbb01',
    )
    expect(container.querySelector('img, script')).toBeNull()
    expect(kb.backlinks).toHaveBeenLastCalledWith('p1', { limit: 25 })

    await userEvent.click(screen.getByRole('button', { name: r.links.loadMore }))
    await waitFor(() => expect(within(backlinks).getAllByRole('listitem')).toHaveLength(2))
    expect(kb.backlinks).toHaveBeenLastCalledWith('p1', { limit: 25, cursor: 'c1' })
    expect(screen.queryByRole('button', { name: r.links.loadMore })).not.toBeInTheDocument()
  })

  it('renders a backlink with a hostile path as plain text (no link)', async () => {
    kb.backlinks.mockResolvedValue(
      list([backlink(1, { title: 'Evil one', url_path: 'javascript:alert(1)' }), backlink(2, { title: 'Evil two', url_path: '//evil.example.com/kb/x' })]),
    )
    setup()
    await openTab(r.tabs.links)
    const backlinks = await screen.findByRole('list', { name: r.links.backlinksList })
    expect(within(backlinks).getByText('Evil one')).toBeInTheDocument()
    expect(within(backlinks).getByText('Evil two')).toBeInTheDocument()
    expect(within(backlinks).queryByRole('link')).not.toBeInTheDocument()
  })

  it('shows a failed load once, with the mapped copy and the server detail, and retries', async () => {
    kb.backlinks.mockRejectedValueOnce(kbCodedError('Detail from server 91', 429, 'KB_LIMIT_EXCEEDED'))
    setup()
    await openTab(r.tabs.links)
    const alert = await screen.findByRole('alert')
    expect(within(alert).getAllByText(/Detail from server 91/)).toHaveLength(1)
    expect(alert).toHaveTextContent(kbStrings.shell.errors.KB_LIMIT_EXCEEDED)
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
    kb.backlinks.mockResolvedValueOnce(list([backlink(1)]))
    await userEvent.click(within(alert).getByRole('button', { name: /retry|try again/i }))
    expect(await screen.findByRole('link', { name: r.links.openPage('Page 1') })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('info tab', () => {
  it('shows people, version, revision, times and the source of the latest version, no Copied from row', async () => {
    kb.versions.mockResolvedValue({ items: [{ version: 4, source: 'agent' }], next_cursor: null } as never)
    setup()
    await openTab(r.tabs.info)
    const info = screen.getByLabelText(r.info.label)
    await waitFor(() => expect(within(info).getByText(r.info.sourceName.agent)).toBeInTheDocument())
    const text = info.textContent ?? ''
    expect(text).toContain('Ana Souza')
    expect(text).toContain(kbStrings.shell.unknownUser)
    expect(text).not.toContain('ghost-uuid')
    expect(within(info).getByText(r.info.version).nextElementSibling?.textContent).toBe('4')
    expect(within(info).getByText(r.info.revision).nextElementSibling?.textContent).toBe('9')
    expect(kb.versions).toHaveBeenCalledWith('p1', { limit: 1 })
    expect(text).not.toContain(r.info.copiedFrom)
  })

  it('omits the source row when the versions list is unavailable or the source is not a known key', async () => {
    kb.versions.mockRejectedValue(new Error('boom'))
    const first = setup()
    await openTab(r.tabs.info)
    await waitFor(() => expect(kb.versions).toHaveBeenCalled())
    expect(screen.queryByText(r.info.source)).not.toBeInTheDocument()
    first.unmount()
    kb.versions.mockReset()
    kb.versions.mockResolvedValue({ items: [{ version: 1, source: 'constructor' }], next_cursor: null } as never)
    setup()
    await openTab(r.tabs.info)
    await waitFor(() => expect(kb.versions).toHaveBeenCalled())
    expect(screen.queryByText(r.info.source)).not.toBeInTheDocument()
  })

  it('takes the source of the highest version returned', async () => {
    kb.versions.mockResolvedValue({
      items: [
        { version: 1, source: 'migration' },
        { version: 3, source: 'agent' },
      ],
      next_cursor: null,
    } as never)
    setup()
    await openTab(r.tabs.info)
    expect(await screen.findByText(r.info.sourceName.agent)).toBeInTheDocument()
  })

  it('shows Copied from only when the page carries a readable copied_from', async () => {
    kb.resolvePage.mockResolvedValue(page({ id: 'src', title: 'Original', url_path: '/kb/OPS/original-aaaaaaaaaa' }))
    setup({ page: page({ copied_from: { id: 'src', short_id: 'aaaaaaaaaa' } as never }) })
    await openTab(r.tabs.info)
    expect(await screen.findByText(r.info.copiedFrom)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Original' })).toHaveAttribute('href', '/kb/OPS/original-aaaaaaaaaa')
  })

  it('shows no Copied from row when the source is not readable', async () => {
    setup({ page: page({ copied_from: { id: 'src', short_id: 'aaaaaaaaaa' } as never }) })
    await openTab(r.tabs.info)
    await waitFor(() => expect(kb.resolvePage).toHaveBeenCalled())
    expect(screen.queryByText(r.info.copiedFrom)).not.toBeInTheDocument()
  })
})

describe('rail visibility', () => {
  it('is visible by default, remembered per tenant and user under the allye:kb: prefix', async () => {
    const view = setup()
    expect(screen.getByRole('complementary', { name: r.label })).toBeInTheDocument()
    const toggle = screen.getByRole('button', { name: r.hide })
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(toggle)
    expect(localStorage.getItem('allye:kb:rail:t1:u1')).toBe('hidden')
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: r.show })).toHaveAttribute('aria-pressed', 'false')
    view.unmount()

    auth.current = { ...roleAuth('member'), user: { id: 'u2' }, tenant: { id: 't1' } }
    setup()
    expect(screen.getByRole('complementary', { name: r.label })).toBeInTheDocument()
  })

  it('hides the rail when the stored preference says so', () => {
    localStorage.setItem('allye:kb:rail:t1:u1', 'hidden')
    setup()
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })
})

describe('below the desktop breakpoint', () => {
  it('renders no inline rail and no toggle; the dock action opens the same content in a sheet', async () => {
    stubMedia({ md: false, lg: false })
    setup()
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: r.hide })).not.toBeInTheDocument()
    expect(kb.backlinks).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'dock-links' }))
    const dialog = await screen.findByRole('dialog', { name: r.label })
    expect(within(dialog).getByRole('tablist', { name: r.tabsLabel })).toBeInTheDocument()
    expect(within(dialog).getByRole('navigation', { name: r.outline.label })).toBeInTheDocument()
    // vaul's pointer handlers need layout jsdom lacks: a plain click activates the Radix tab.
    fireEvent.mouseDown(within(dialog).getByRole('tab', { name: r.tabs.links }))
    await waitFor(() => expect(kb.backlinks).toHaveBeenCalledTimes(1))
  })

  it('opens as a drawer at md and closes with the context', async () => {
    stubMedia({ md: true, lg: false })
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'dock-links' }))
    expect(await screen.findByRole('dialog', { name: r.label })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('does not open for a reader without read access', async () => {
    stubMedia({ md: false, lg: false })
    setup({ page: page({ capabilities: { read: false, write: false, delete: false } }) })
    await userEvent.click(screen.getByRole('button', { name: 'dock-links' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
