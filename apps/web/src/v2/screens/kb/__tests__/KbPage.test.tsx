import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, type ComponentProps } from 'react'
import { useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { SAVING_MIN_MS } from '@v2/patterns/document/SaveStatus'
import { toast } from '@v2/ui'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities } from '@/types/kb.types'
import { KbPage } from '../KbPage'
import { KbPageFrame } from '../KbPageFrame'
import { KbPageHeader } from '../KbPageHeader'
import { KbPageContextProvider, useKbPageContext } from '../kb-page-context'
import { useKbDialogs } from '../dialog-store'
import { FULL_CAPS, kbPageWrapper, kbWrapper, makeKbPage, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd } from './harness'

// ALY-73.4 (AC-02, BR-04): the page view by capability set, its chrome, links and the context it publishes.

interface Props {
  [key: string]: unknown
}
const captured = vi.hoisted(() => ({
  editor: [] as Props[],
  viewer: [] as Props[],
  port: {
    getMarkdown: () => '# Intro',
    applyMarkdown: () => true,
    insertMarkdown: () => {},
    focus: () => {},
    setEditable: () => {},
    headings: () => [] as Array<{ level: number; text: string }>,
  },
  headings: [] as string[],
  fakeEditor: { isDestroyed: false },
}))
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))

vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [{ id: 'u1', name: 'Ada Lovelace' }] }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: { tree: vi.fn(), deletePage: vi.fn(), getPage: vi.fn(), updatePage: vi.fn(), closeSession: vi.fn(), presence: vi.fn(), search: vi.fn() },
  }
})
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }
})
vi.mock('@/components/kb/editor/page-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/kb/editor/page-context')>()
  return { ...actual, createEditorPort: () => captured.port }
})
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: (props: Props) => {
    captured.viewer.push(props)
    return (
      <div data-testid="viewer">
        {String(props.content)}
        {captured.headings.map((text, index) => (
          <h2 key={index}>{text}</h2>
        ))}
      </div>
    )
  },
  Editor: (props: Props) => {
    captured.editor.push(props)
    useEffect(() => {
      ;(props.onEditorReady as ((editor: unknown) => void) | undefined)?.(captured.fakeEditor)
    }, [props.onEditorReady])
    return <div data-testid="editor">editor</div>
  },
}))

const svc = vi.mocked(kbService)
const lastEditor = () => captured.editor[captured.editor.length - 1]
const lastViewer = () => captured.viewer[captured.viewer.length - 1]

const READER: KbCapabilities = { read: true, write: false, delete: false }
const WRITER: KbCapabilities = { read: true, write: true, delete: false }
const NOTHING: KbCapabilities = { read: false, write: false, delete: false }

function Probe() {
  const { request } = useKbDialogs()
  const location = useLocation()
  const context = useKbPageContext()
  return (
    <>
      <output data-testid="dialog">{request ? request.kind : ''}</output>
      <output data-testid="path">{location.pathname + location.hash}</output>
      <output data-testid="history">{String(context.historyOpen)}</output>
      <output data-testid="ctx-editor">{String(context.editor !== null)}</output>
      <output data-testid="ctx-session">{String(context.session !== null)}</output>
    </>
  )
}

function setup(capabilities: KbCapabilities, overrides = {}) {
  const page = makeKbPage({ capabilities, ...overrides })
  const Wrapper = kbPageWrapper(page, makeQueryClient(), `${page.url_path}${(overrides as { hash?: string }).hash ?? ''}`)
  const view = render(
    <Wrapper>
      <KbPageContextProvider page={page} canWrite={capabilities.write}>
        <KbPage />
        <Probe />
      </KbPageContextProvider>
    </Wrapper>,
  )
  return { page, ...view }
}

async function openMenu() {
  await userEvent.click(screen.getByRole('button', { name: 'Page actions' }))
  return screen.findByRole('menu')
}
const itemNames = (menu: HTMLElement) => within(menu).getAllByRole('menuitem').map((item) => item.textContent)

beforeEach(() => {
  // The desktop crumbs bar; the phone top bar lives in KbPage-phone.test.tsx (ALY-253.5).
  stubMediaMd(true)
  captured.editor.length = 0
  captured.viewer.length = 0
  captured.headings = []
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.tree.mockReset()
  svc.tree.mockResolvedValue(
    makeKbTree([
      makeKbTreeNode('root', { title: 'Handbook', has_children: true }),
      makeKbTreeNode('page-1', { parent_id: 'root', title: 'Intro', short_id: 'abcdefghij', url_path: '/kb/ALY/intro-abcdefghij' }),
    ]),
  )
  svc.updatePage.mockReset()
  svc.deletePage.mockReset()
  svc.presence.mockReset()
  svc.presence.mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
  vi.mocked(toast.error).mockClear()
  vi.mocked(toast.success).mockClear()
  vi.mocked(toast.info).mockClear()
})
afterEach(() => vi.clearAllMocks())

describe('KbPage by capability set (AC-02, BR-04)', () => {
  it('renders nothing when the frame has no page (the frame owns loading, not-found and error)', () => {
    const Wrapper = kbWrapper('/kb/ALY/intro-abcdefghij')
    const { container } = render(<KbPage />, { wrapper: Wrapper })
    expect(container).toBeEmptyDOMElement()
  })

  it('a writer gets the kb editor preset, uncontrolled, session-debounced, with the page services', async () => {
    setup(WRITER)
    await screen.findByTestId('editor')
    expect(lastEditor()).toMatchObject({ preset: 'kb', mode: 'uncontrolled', changeDebounceMs: 0, value: '# Intro' })
    expect(lastEditor().services).toMatchObject({ hostPersonal: false, urlPath: '/kb/ALY/intro-abcdefghij' })
    expect(captured.viewer).toHaveLength(0)
    expect(screen.getByRole('textbox', { name: kbStrings.create.titleLabel })).toHaveValue('Intro')
    expect(screen.getByRole('group', { name: kbStrings.editor.bodyLabel })).toHaveAttribute('data-kb-page-content', 'page-1')
    expect(screen.getByTestId('kb-page-editor')).toBeInTheDocument()
    // The live editor and session are published for the rail and the history.
    await waitFor(() => expect(screen.getByTestId('ctx-editor')).toHaveTextContent('true'))
    expect(screen.getByTestId('ctx-session')).toHaveTextContent('true')
  })

  it('a reader gets the viewer under the page policy, a plain heading, no editor and no session', async () => {
    setup(READER, { content_md: 'Body text' })
    await screen.findByTestId('viewer')
    expect(captured.editor).toHaveLength(0)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: 'Intro' })).toBeInTheDocument()
    expect(lastViewer().content).toBe('Body text')
    expect(lastViewer().kb).toMatchObject({ pageHref: expect.any(Function), onPageNavigate: expect.any(Function) })
    expect(screen.getByTestId('ctx-session')).toHaveTextContent('false')
    expect(screen.queryByTestId('kb-page-editor')).toBeNull()
  })

  it('actions per set: writer (no delete), deleter, reader, no capability', async () => {
    const copyToSpace = kbStrings.personal.copyAction
    const base = [kbStrings.editor.copyLink, kbStrings.history.title, copyToSpace, kbStrings.menus.shortcuts.title]

    // ALY-161.3: Move to… follows write capability, right after Copy to space
    const writable = [kbStrings.editor.copyLink, kbStrings.history.title, copyToSpace, 'Move to…', kbStrings.menus.shortcuts.title]

    const writer = setup(WRITER)
    expect(itemNames(await openMenu())).toEqual(writable)
    writer.unmount()

    const deleter = setup(FULL_CAPS)
    expect(itemNames(await openMenu())).toEqual([...writable, kbStrings.trash.deleteAction])
    deleter.unmount()

    const reader = setup(READER)
    expect(itemNames(await openMenu())).toEqual(base)
    reader.unmount()

    setup(NOTHING)
    expect(itemNames(await openMenu())).toEqual([kbStrings.editor.copyLink, kbStrings.menus.shortcuts.title])
    expect(screen.queryByRole('button', { name: /History/ })).toBeNull()
  })

  it('personal pages show the private label and the capture entry only with the capture gate', async () => {
    const writer = setup(WRITER, { space_kind: 'personal', url_path: '/kb/~me/note-abcdefghij' })
    expect(screen.getByTestId('kb-private-label')).toHaveTextContent(kbStrings.personal.privateLabel)
    expect(itemNames(await openMenu())).toContain(kbStrings.sidebar.newNote)
    writer.unmount()
    setup(READER, { space_kind: 'personal', url_path: '/kb/~me/note-abcdefghij' })
    expect(itemNames(await openMenu())).not.toContain(kbStrings.sidebar.newNote)
  })
})

describe('KbPage chrome', () => {
  it('breadcrumb: kb, space and folders link to their overviews; the page is the current item', async () => {
    setup(WRITER)
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' })
    expect(within(nav).getByRole('link', { name: 'kb' })).toHaveAttribute('href', '/kb')
    // The spaces list is not mocked here: the space crumb falls back to its key until the list answers.
    expect(within(nav).getByRole('link', { name: 'ALY' })).toHaveAttribute('href', '/kb/ALY')
    const ancestor = await within(nav).findByRole('link', { name: 'Handbook' })
    expect(ancestor).toHaveAttribute('href', '/kb/ALY?level=rootxxxxxx')
    expect(within(nav).getByText('Intro')).toHaveAttribute('aria-current', 'page')
  })

  it('shows the real editor and edit age as the meta line, no property pills and never the prototype status or + property', async () => {
    setup(WRITER, { updated_at: new Date(Date.now() - 5 * 60 * 60 * 1000 - 1000).toISOString() })
    expect(screen.getByTestId('kb-page-meta')).toHaveTextContent('Ada Lovelace · edited 5h ago')
    expect(screen.queryByRole('group', { name: 'Properties' })).toBeNull()
    expect(screen.queryByText(/\+ property/i)).toBeNull()
    expect(screen.queryByText(/Share|Comments/)).toBeNull()
  })

  it('History dock action carries the version and drives historyOpen of the page context', async () => {
    setup(READER, { version: 12 })
    const history = screen.getByRole('button', { name: /History/ })
    expect(history).toHaveTextContent('v12')
    expect(screen.getByTestId('history')).toHaveTextContent('false')
    await userEvent.click(history)
    expect(screen.getByTestId('history')).toHaveTextContent('true')
    await userEvent.click(screen.getByRole('button', { name: /History/ }))
    expect(screen.getByTestId('history')).toHaveTextContent('false')
  })

  it('menu: history, copy and shortcuts entries act through the context and the dialog store', async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
    setup(WRITER)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: kbStrings.history.title }))
    expect(screen.getByTestId('history')).toHaveTextContent('true')
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: kbStrings.personal.copyAction }))
    expect(screen.getByTestId('dialog')).toHaveTextContent('copy')
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: kbStrings.menus.shortcuts.title }))
    expect(screen.getByTestId('dialog')).toHaveTextContent('shortcuts')
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: kbStrings.editor.copyLink }))
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    expect(write.mock.calls[0][0]).toMatch(/\/kb\/ALY\/intro-abcdefghij$/)
    expect(toast.success).toHaveBeenCalledWith(kbStrings.editor.linkCopied)
  })

  it('delete: confirms, trashes through the tree mutation, says so once and goes to the KB space switcher', async () => {
    svc.deletePage.mockResolvedValue({ id: 'page-1' } as never)
    setup(FULL_CAPS)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(svc.deletePage).toHaveBeenCalledWith('page-1'))
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent(/^\/kb$/))
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith(kbStrings.trash.deletedNotice)
  })

  it('delete failure is ONE error toast with the mapped copy and the server detail; the page stays', async () => {
    const { kbCodedError } = await import('./harness')
    svc.deletePage.mockRejectedValue(kbCodedError('Server says no', 403, 'KB_FORBIDDEN'))
    setup(FULL_CAPS)
    await userEvent.click(within(await openMenu()).getByRole('menuitem', { name: kbStrings.trash.deleteAction }))
    await userEvent.click(await screen.findByRole('button', { name: kbStrings.trash.deleteConfirm }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    const [title, options] = vi.mocked(toast.error).mock.calls[0] as [string, { description?: string }]
    expect(title).toBe(kbStrings.shell.errors.KB_FORBIDDEN)
    expect(options.description).toBe('Server says no')
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/ALY/intro-abcdefghij')
    expect(toast.success).not.toHaveBeenCalled()
  })
})

type KbSaveState = ComponentProps<typeof KbPageHeader>['saveState']

/** The header alone, driven by its `saveState` prop (the session is not involved). */
function renderHeader(saveState: KbSaveState) {
  const page = makeKbPage({ capabilities: WRITER })
  const Wrapper = kbPageWrapper(page, makeQueryClient())
  const tree = (state: KbSaveState) => (
    <Wrapper>
      <KbPageContextProvider page={page} canWrite>
        <KbPageHeader page={page} saveState={state} />
      </KbPageContextProvider>
    </Wrapper>
  )
  const view = render(tree(saveState))
  return { ...view, setSaveState: (state: KbSaveState) => view.rerender(tree(state)) }
}
const saveRegion = () => screen.getByRole('status')
const chipOf = (region: HTMLElement) => region.closest('[data-save-state]')
const labels = kbStrings.editor.saveState

describe('KbPage save chip (ALY-135.4, AC-04)', () => {
  // KbSaveState -> the shared chip: the label shown today and the chip state drawn.
  it.each([
    ['idle', '', 'idle'],
    ['dirty', labels.saving, 'saving'],
    ['saving', labels.saving, 'saving'],
    ['saved', labels.saved, 'saved'],
    ['offline', labels.offline, 'offline'],
    ['conflict', labels.conflict, 'conflict'],
    ['failed', labels.failed, 'failed'],
    ['read-only', '', 'idle'],
  ] as Array<[KbSaveState, string, string]>)('maps %s to the shared chip with the label "%s"', (state, label, chip) => {
    renderHeader(state)
    const region = saveRegion()
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region.textContent).toBe(label)
    expect(chipOf(region)).toHaveAttribute('data-save-state', chip)
  })

  it('reserves the chip width for the longest label, so the header never jumps', () => {
    renderHeader('idle')
    const longest = Object.values(labels).reduce((a, b) => (b.length > a.length ? b : a))
    const sizer = chipOf(saveRegion())?.querySelector('[aria-hidden="true"].invisible')
    expect(sizer).toHaveTextContent(longest)
  })

  it('keeps Saving… on screen for the shared minimum before Saved', async () => {
    vi.useFakeTimers()
    try {
      const { setSaveState } = renderHeader('dirty')
      expect(saveRegion().textContent).toBe(labels.saving)
      setSaveState('saving')
      setSaveState('saved') // the request ended at once
      expect(saveRegion().textContent).toBe(labels.saving)
      await act(async () => void (await vi.advanceTimersByTimeAsync(SAVING_MIN_MS - 50)))
      expect(saveRegion().textContent).toBe(labels.saving)
      await act(async () => void (await vi.advanceTimersByTimeAsync(100)))
      expect(saveRegion().textContent).toBe(labels.saved)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('KbPage links and fragments', () => {
  it('a kb-page link click navigates through the router after validating the short id and fragment', async () => {
    setup(READER)
    await screen.findByTestId('viewer')
    const kb = lastViewer().kb as { pageHref: (s: string, f: string | null) => string; onPageNavigate: (s: string, f: string | null) => void }
    expect(kb.pageHref('abcdefghij', null)).toBe('/kb/_/abcdefghij')
    expect(kb.pageHref('abcdefghij', 'a b')).toBe('/kb/_/abcdefghij#a%20b')
    kb.onPageNavigate('abcdefghij', 'section-1')
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/kb/_/abcdefghij#section-1'))
    kb.onPageNavigate('../../evil', null)
    kb.onPageNavigate('abcdefghij', '<script>')
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/_/abcdefghij#section-1')
  })

  it('reader: heading ids are set from the computed slug and the location hash scrolls to the heading', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    captured.headings = ['Hello World', 'Hello World']
    setup(READER, { hash: '#hello-world-1' })
    await screen.findByTestId('viewer')
    await waitFor(() => expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.id)).toEqual(['hello-world', 'hello-world-1']))
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('group', { name: kbStrings.editor.bodyLabel })).toHaveAttribute('data-kb-page-content', 'page-1')
  })

  it('a fragment that is not a heading slug never scrolls', async () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    captured.headings = ['Hello']
    setup(READER, { hash: '#%3Cscript%3E' })
    await screen.findByTestId('viewer')
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(scroll).not.toHaveBeenCalled()
  })
})

describe('KbPage behind the frame (BR-05)', () => {
  const state = (status: 'loading' | 'not-found' | 'error' | 'ready') => ({
    status,
    error: status === 'error' ? new Error('boom') : null,
    refetch: () => {},
    spaceKey: 'ALY',
    page: null,
    capabilities: { read: false, write: false, delete: false },
    canonicalPath: null,
  })

  it.each(['loading', 'not-found', 'error'] as const)('is never rendered for the %s state', (status) => {
    const Wrapper = kbWrapper('/kb/ALY/x-abcdefghij')
    const { container } = render(
      <Wrapper>
        <KbPageFrame state={state(status)}>
          <KbPage />
          <span data-testid="page-rendered" />
        </KbPageFrame>
      </Wrapper>,
    )
    // The frame does not render its children for these states: no Document, no page marker.
    expect(screen.queryByTestId('page-rendered')).toBeNull()
    expect(container.querySelector('[data-part="column"]')).toBeNull()
    if (status === 'not-found') expect(screen.getByText(kbStrings.shell.notFoundTitle)).toBeInTheDocument()
  })
})
