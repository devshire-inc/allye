import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { hasDirtyWork } from '@v2/patterns/shared/dirty-work'
import { ConfirmProvider, toast } from '@v2/ui'
import { kbService, KbApiError } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import type { KbPage as KbPageData, KbTree } from '@/types/kb.types'
import { KbPage } from '../KbPage'
import { KbDialogProvider } from '../dialog-store'
import { KbShellContext } from '../kb-shell-context'
import { resetKbPageTitleState } from '../kb-page-session'
import { FULL_CAPS, kbCodedError, kbWrapper, makeKbPage, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd } from './harness'

// ALY-73.4 (AC-02, AC-13, AC-14): the page session wiring, recovery and conflict panels, and the title.

interface Props {
  [key: string]: unknown
}
const captured = vi.hoisted(() => ({
  editor: [] as Props[],
  md: '# Intro',
  applied: [] as string[],
  fakeEditor: { isDestroyed: false },
}))
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))

vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [] }) }))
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
  return {
    ...actual,
    createEditorPort: () => ({
      getMarkdown: () => captured.md,
      applyMarkdown: (markdown: string) => {
        captured.applied.push(markdown)
        captured.md = markdown
        return true
      },
      insertMarkdown: () => {},
      focus: () => {},
      setEditable: () => {},
      headings: () => [],
    }),
  }
})
vi.mock('@v2/patterns/document/editor-module', () => ({
  EDITOR_CHUNK_MARKER: 'mock-chunk-marker',
  MarkdownViewer: () => <div data-testid="viewer" />,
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
const change = (markdown: string) => {
  captured.md = markdown
  act(() => (lastEditor().onChange as (md: string) => void)(markdown))
}
const save = () => act(() => void (lastEditor().onSave as () => unknown)())
/** The shared save chip (ALY-135.4): its root carries the drawn state, the polite live region the label. */
const saveChip = () => screen.getByRole('status').closest('[data-save-state]')

function Frame({ page, children }: { page: KbPageData; children?: ReactNode }) {
  return (
    <KbShellContext.Provider
      value={{ spaceKey: 'ALY', page, capabilities: page.capabilities, canonicalPath: page.url_path }}
    >
      {children}
    </KbShellContext.Provider>
  )
}

function mount(page = makeKbPage(), client = makeQueryClient()) {
  const Router = kbWrapper(page.url_path, client)
  const tree = (current: KbPageData) => (
    <Router>
      <ConfirmProvider>
        <KbDialogProvider>
          <Frame page={current}>
            <KbPage />
          </Frame>
        </KbDialogProvider>
      </ConfirmProvider>
    </Router>
  )
  const view = render(tree(page))
  return { ...view, rerenderPage: (next: KbPageData) => view.rerender(tree(next)) }
}

const saved = (revision = 2) => ({
  kind: 'saved' as const,
  result: { id: 'page-1', revision, version: revision, updated_at: '2026-10-02T00:00:00Z' },
})

const originalMatchMedia = window.matchMedia

beforeEach(() => {
  // The save chip lives in the desktop crumbs bar (ALY-253.5: the phone page draws no save status).
  stubMediaMd(true)
  captured.editor.length = 0
  captured.applied.length = 0
  captured.md = '# Intro'
  sessionStorage.clear()
  resetKbPageTitleState()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  for (const fn of [svc.tree, svc.updatePage, svc.getPage, svc.closeSession, svc.presence]) fn.mockReset()
  svc.tree.mockResolvedValue({ space_id: 's', parent_id: null, depth: 8, capabilities: FULL_CAPS, nodes: [] })
  svc.presence.mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
  vi.mocked(toast.error).mockClear()
  vi.mocked(toast.success).mockClear()
  vi.mocked(toast.info).mockClear()
})
afterEach(() => {
  window.matchMedia = originalMatchMedia
  vi.clearAllMocks()
})

describe('KbPage session lifecycle (AC-02)', () => {
  it('seeds the editor once: a refetched page is adopted by the session, never re-seeded into the editor', async () => {
    const view = mount()
    await screen.findByTestId('editor')
    const first = lastEditor().value
    expect(first).toBe('# Intro')
    view.rerenderPage(makeKbPage({ revision: 2, content_md: '# Intro from server', title: 'Intro' }))
    await waitFor(() => expect(screen.getByTestId('editor')).toBeInTheDocument())
    expect(lastEditor().value).toBe('# Intro')
    expect(captured.editor.every((props) => props.value === '# Intro')).toBe(true)
  })

  it('an edit is saved on the editor save (Cmd/Ctrl+S flush) with the confirmed base, then shows Saved', async () => {
    svc.updatePage.mockResolvedValue(saved())
    mount()
    await screen.findByTestId('editor')
    change('# Intro\n\nHello')
    expect(svc.updatePage).not.toHaveBeenCalled()
    save()
    await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(1))
    expect(svc.updatePage).toHaveBeenCalledWith('page-1', {
      base_revision: 1,
      content_md: '# Intro\n\nHello',
      base_md: '# Intro',
    })
    // Saved follows the chip's minimum "Saving…" time.
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(kbStrings.editor.saveState.saved), { timeout: 2000 })
    expect(saveChip()).toHaveAttribute('data-save-state', 'saved')
  })

  it('leaving the page (unmount) flushes the pending edit and closes the session', async () => {
    svc.updatePage.mockResolvedValue(saved())
    const view = mount()
    await screen.findByTestId('editor')
    change('# Intro\n\nLeft behind')
    view.unmount()
    await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(1))
    expect(svc.updatePage.mock.calls[0][1]).toMatchObject({ content_md: '# Intro\n\nLeft behind' })
    await waitFor(() => expect(svc.closeSession).toHaveBeenCalledWith('page-1'))
  })

  it('is keyed per page: another page mounts a new editor seeded from it and retires the old session', async () => {
    const view = mount()
    await screen.findByTestId('editor')
    const before = captured.editor.length
    view.rerenderPage(makeKbPage({ id: 'page-2', short_id: 'bbbbbbbbbb', content_md: 'Second', url_path: '/kb/ALY/second-bbbbbbbbbb' }))
    await waitFor(() => expect(lastEditor().value).toBe('Second'))
    expect(captured.editor.length).toBeGreaterThan(before)
    await waitFor(() => expect(svc.closeSession).toHaveBeenCalledWith('page-1'))
  })

  it('a capability change (write lost) re-keys the page into the read-only viewer', async () => {
    const view = mount()
    await screen.findByTestId('editor')
    view.rerenderPage(makeKbPage({ capabilities: { read: true, write: false, delete: false } }))
    await screen.findByTestId('viewer')
    expect(screen.queryByTestId('editor')).toBeNull()
  })
})

// ALY-292.2 (AC-04, D-03): an open writer session holds the stale-chunk reload back while it has unsaved text.
describe('KbPage dirty work (ALY-292.2)', () => {
  it('is clean on open, dirty after an edit, clean once saved, and clean after unmount', async () => {
    svc.updatePage.mockResolvedValue(saved())
    const view = mount()
    await screen.findByTestId('editor')
    await waitFor(() => expect(hasDirtyWork()).toBe(false))
    change('# Intro\n\nHalf written')
    expect(hasDirtyWork()).toBe(true)
    save()
    await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(hasDirtyWork()).toBe(false), { timeout: 2000 })
    change('# Intro\n\nMore')
    expect(hasDirtyWork()).toBe(true)
    view.unmount()
    expect(hasDirtyWork()).toBe(false)
  })

  it('stays dirty while a save failed (the text is not on the server)', async () => {
    svc.updatePage.mockRejectedValue(kbCodedError('Nope', 422, 'KB_INVALID_CONTENT'))
    const view = mount()
    await screen.findByTestId('editor')
    change('# Intro\n\nUnsaved')
    save()
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(hasDirtyWork()).toBe(true)
    view.unmount()
    expect(hasDirtyWork()).toBe(false)
  })

  it('an unsent title edit counts as dirty work and is unregistered on unmount', async () => {
    svc.updatePage.mockResolvedValue(saved())
    const view = mount()
    await screen.findByTestId('editor')
    await userEvent.type(screen.getByRole('textbox', { name: kbStrings.create.titleLabel }), 'x')
    expect(hasDirtyWork()).toBe(true)
    view.unmount()
    expect(hasDirtyWork()).toBe(false)
  })

  it('a reader never registers dirty work', async () => {
    const view = mount(makeKbPage({ capabilities: { read: true, write: false, delete: false } }))
    await screen.findByTestId('viewer')
    expect(hasDirtyWork()).toBe(false)
    view.unmount()
  })
})

describe('KbPage recovery and conflict panels (AC-13)', () => {
  const recover = (text: string) =>
    sessionStorage.setItem('allye:kb:recover:page-1', JSON.stringify({ userId: 'u1', tenantId: 't1', text }))

  it('offers unsaved text of an earlier visit: copy and dismiss; nothing for a reader or for equal text', async () => {
    recover('Lost words')
    const write = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
    const view = mount()
    const region = await screen.findByRole('region', { name: kbStrings.editor.recoveredTitle })
    expect(within(region).getByText('Lost words')).toBeInTheDocument()
    await userEvent.click(within(region).getByRole('button', { name: kbStrings.editor.copyRecovered }))
    await waitFor(() => expect(write).toHaveBeenCalledWith('Lost words'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(kbStrings.editor.recoveredCopied))
    await userEvent.click(within(region).getByRole('button', { name: kbStrings.editor.dismissRecovered }))
    expect(screen.queryByRole('region', { name: kbStrings.editor.recoveredTitle })).toBeNull()
    expect(sessionStorage.getItem('allye:kb:recover:page-1')).toBeNull()
    view.unmount()

    recover('# Intro')
    mount()
    await screen.findByTestId('editor')
    expect(screen.queryByRole('region', { name: kbStrings.editor.recoveredTitle })).toBeNull()
    expect(sessionStorage.getItem('allye:kb:recover:page-1')).toBeNull()
  })

  it('text of another organization stays on the device, unseen, until that organization is open again (ALY-331 AC-09)', async () => {
    const entry = (userId: string, tenantId: string, text: string) => JSON.stringify({ userId, tenantId, text })
    const ofOther = entry('u1', 't2', 'Words of the other organization')
    sessionStorage.setItem('allye:kb:recover:page-1', ofOther)
    sessionStorage.setItem('allye:kb:recover:page-2', ofOther)
    sessionStorage.setItem('allye:kb:recover:page-3', entry('u2', 't1', 'Words of another person'))
    const view = mount()
    await screen.findByTestId('editor')
    expect(screen.queryByRole('region', { name: kbStrings.editor.recoveredTitle })).toBeNull()
    expect(document.body.textContent).not.toContain('Words of')
    expect(sessionStorage.getItem('allye:kb:recover:page-1')).toBe(ofOther)
    expect(sessionStorage.getItem('allye:kb:recover:page-2')).toBe(ofOther)
    expect(sessionStorage.getItem('allye:kb:recover:page-3')).toBeNull()

    // A save here neither sends that text nor settles its entry
    svc.updatePage.mockResolvedValue(saved())
    change('# Intro\n\nHere')
    save()
    await waitFor(() => expect(svc.updatePage).toHaveBeenCalled())
    await waitFor(() => expect(saveChip()).toHaveAttribute('data-save-state', 'saved'))
    expect(JSON.stringify(svc.updatePage.mock.calls)).not.toContain('Words of')
    view.unmount()
    expect(sessionStorage.getItem('allye:kb:recover:page-1')).toBe(ofOther)

    auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't2' } }
    mount()
    const region = await screen.findByRole('region', { name: kbStrings.editor.recoveredTitle })
    expect(within(region).getByText('Words of the other organization')).toBeInTheDocument()
  })

  it('a reader never sees the recovery panel', async () => {
    recover('Lost words')
    mount(makeKbPage({ capabilities: { read: true, write: false, delete: false } }))
    await screen.findByTestId('viewer')
    expect(screen.queryByRole('region', { name: kbStrings.editor.recoveredTitle })).toBeNull()
  })

  it('stale conflict: both versions shown; "Use the current version" applies the server text', async () => {
    svc.updatePage.mockResolvedValue({ kind: 'stale', stale: { revision: 2, content_md: 'Theirs', content_sha256: 'x' } })
    mount()
    await screen.findByTestId('editor')
    change('# Intro\n\nMine')
    save()
    const alert = await screen.findByRole('alert', { name: kbStrings.editor.conflictTitle })
    expect(within(alert).getByText('Theirs')).toBeInTheDocument()
    expect(within(alert).getByText(/Mine/)).toBeInTheDocument()
    await waitFor(() => expect(saveChip()).toHaveAttribute('data-save-state', 'conflict'))
    expect(screen.getByRole('status')).toHaveTextContent(kbStrings.editor.saveState.conflict)
    await userEvent.click(within(alert).getByRole('button', { name: kbStrings.editor.useCurrent }))
    await waitFor(() => expect(captured.applied).toEqual(['Theirs']))
    await waitFor(() => expect(screen.queryByRole('alert', { name: kbStrings.editor.conflictTitle })).toBeNull())
  })

  it('stale conflict: "Replace with my version" resends my text on the current revision', async () => {
    svc.updatePage
      .mockResolvedValueOnce({ kind: 'stale', stale: { revision: 2, content_md: 'Theirs', content_sha256: 'x' } })
      .mockResolvedValueOnce(saved(3))
    mount()
    await screen.findByTestId('editor')
    change('# Intro\n\nMine')
    save()
    const alert = await screen.findByRole('alert', { name: kbStrings.editor.conflictTitle })
    await userEvent.click(within(alert).getByRole('button', { name: kbStrings.editor.replaceWithMine }))
    await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(2))
    expect(svc.updatePage.mock.calls[1][1]).toMatchObject({ base_revision: 2, content_md: '# Intro\n\nMine' })
  })

  it('block conflict: choose per part, then "Save my choices" resolves it', async () => {
    svc.updatePage
      .mockResolvedValueOnce({
        kind: 'conflict',
        conflict: {
          revision: 2,
          content_md: '# Intro theirs',
          content_sha256: 'x',
          conflicts: [{ base_index: 0, mine: '# Intro mine', theirs: '# Intro theirs', kind: 'both_changed' }],
        },
      })
      .mockResolvedValueOnce(saved(3))
    mount()
    await screen.findByTestId('editor')
    change('# Intro mine')
    save()
    const alert = await screen.findByRole('alert', { name: kbStrings.editor.conflictTitle })
    const apply = within(alert).getByRole('button', { name: kbStrings.editor.applyResolution })
    expect(apply).toBeDisabled()
    expect(within(alert).getByText('Part 1')).toBeInTheDocument()
    await userEvent.click(within(alert).getByRole('button', { name: kbStrings.editor.keepMine }))
    expect(within(alert).getByRole('button', { name: kbStrings.editor.keepMine })).toHaveAttribute('aria-pressed', 'true')
    expect(apply).toBeEnabled()
    await userEvent.click(apply)
    await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(2))
    expect(svc.updatePage.mock.calls[1][1]).toMatchObject({ base_revision: 2, content_md: '# Intro mine' })
  })

  it('a merged save raises the one informational toast shared with v1', async () => {
    svc.updatePage.mockResolvedValue({
      kind: 'merged',
      result: { id: 'page-1', revision: 2, version: 2, updated_at: '2026-10-02T00:00:00Z', merged: true },
    })
    svc.getPage.mockResolvedValue(makeKbPage({ revision: 2, content_md: '# Intro\n\nMerged', version: 2 }))
    mount()
    await screen.findByTestId('editor')
    change('# Intro\n\nMine')
    save()
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    expect(toast.info).toHaveBeenCalledWith(kbStrings.editor.merged)
  })
})

describe('KbPage save and title failures (AC-14: one surface each)', () => {
  it('a rejected save is ONE toast with the mapped copy and the server detail', async () => {
    svc.updatePage.mockRejectedValue(kbCodedError('Body too large for the server', 422, 'KB_INVALID_CONTENT'))
    mount()
    await screen.findByTestId('editor')
    change('# Intro\n\nBad')
    save()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    const [title, options] = vi.mocked(toast.error).mock.calls[0] as [string, { description?: string }]
    expect(title).toBe(kbStrings.shell.errors.KB_INVALID_CONTENT)
    expect(options.description).toBe('Body too large for the server')
    await waitFor(() => expect(saveChip()).toHaveAttribute('data-save-state', 'failed'))
    expect(screen.getByRole('status')).toHaveTextContent(kbStrings.editor.saveState.failed)
  })

  it('a refused remote image has its own fixed copy (one toast)', async () => {
    svc.updatePage.mockRejectedValue(
      new KbApiError({ code: 'KB_INVALID_CONTENT', status: 422, message: 'x', details: { rule: 'content.image_target' } }),
    )
    mount()
    await screen.findByTestId('editor')
    change('# Intro\n\n![x](https://example.com/a.png)')
    save()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(kbStrings.editor.remoteImageRefused)
  })

  describe('title rename', () => {
    const titleBox = () => screen.getByRole('textbox', { name: kbStrings.create.titleLabel })

    it('is debounced (one rename after the pause) and goes through the session with the base title', async () => {
      svc.updatePage.mockResolvedValue(saved())
      mount()
      await screen.findByTestId('editor')
      await userEvent.type(titleBox(), ' now')
      expect(svc.updatePage).not.toHaveBeenCalled()
      await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(1), { timeout: 2000 })
      expect(svc.updatePage).toHaveBeenCalledWith('page-1', { base_revision: 1, title: 'Intro now', base_title: 'Intro' })
    })

    it('is flushed at once on blur, without waiting for the debounce', async () => {
      svc.updatePage.mockResolvedValue(saved())
      mount()
      await screen.findByTestId('editor')
      await userEvent.type(titleBox(), '!')
      await userEvent.tab()
      await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(1), { timeout: 400 })
      expect(svc.updatePage.mock.calls[0][1]).toMatchObject({ title: 'Intro!' })
    })

    it('Enter commits the rename; leaving the page flushes a pending one', async () => {
      svc.updatePage.mockResolvedValue(saved())
      const view = mount()
      await screen.findByTestId('editor')
      await userEvent.type(titleBox(), 'A{Enter}')
      await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(1), { timeout: 400 })
      expect(svc.updatePage.mock.calls[0][1]).toMatchObject({ title: 'IntroA' })
      svc.updatePage.mockClear()
      view.rerenderPage(makeKbPage({ title: 'IntroA', revision: 2 })) // the server echo of the rename
      await userEvent.type(titleBox(), 'B')
      view.unmount()
      await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(1))
      expect(svc.updatePage.mock.calls[0][1]).toMatchObject({ title: 'IntroAB' })
    })

    it('a rejected rename shows the mapped copy plus the server detail ONCE', async () => {
      svc.updatePage.mockRejectedValue(kbCodedError('Title is reserved', 403, 'KB_FORBIDDEN'))
      mount()
      await screen.findByTestId('editor')
      await userEvent.type(titleBox(), 'x')
      await userEvent.tab()
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
      const [title, options] = vi.mocked(toast.error).mock.calls[0] as [string, { description?: string }]
      expect(title).toBe(kbStrings.shell.errors.KB_FORBIDDEN)
      expect(options.description).toBe('Title is reserved')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(toast.error).toHaveBeenCalledTimes(1)
    })

    it('a stale title save opens the conflict panel instead of a toast', async () => {
      svc.updatePage.mockResolvedValue({ kind: 'stale', stale: { revision: 2, content_md: 'Theirs', content_sha256: 'x' } })
      mount()
      await screen.findByTestId('editor')
      await userEvent.type(titleBox(), 'x')
      await userEvent.tab()
      await screen.findByRole('alert', { name: kbStrings.editor.conflictTitle })
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('a confirmed rename patches the cached tree node and refetches no tree (ALY-253 AC-14, NFR-01)', async () => {
      svc.updatePage.mockResolvedValue(saved())
      const client = makeQueryClient()
      client.setQueryData(queryKeys.kb.tree('ALY'), makeKbTree([makeKbTreeNode('page-1', { title: 'Intro' }), makeKbTreeNode('other')]))
      const invalidate = vi.spyOn(client, 'invalidateQueries')
      mount(makeKbPage(), client)
      await screen.findByTestId('editor')
      await userEvent.type(titleBox(), ' now')
      await userEvent.tab()
      await waitFor(() => expect(svc.updatePage).toHaveBeenCalledTimes(1), { timeout: 400 })
      await waitFor(() => expect(client.getQueryData<KbTree>(queryKeys.kb.tree('ALY'))?.nodes.find((n) => n.id === 'page-1')?.title).toBe('Intro now'))
      const keys = invalidate.mock.calls.map(([filters]) => JSON.stringify(filters?.queryKey) ?? '')
      expect(keys.filter((key) => key.includes('"tree"'))).toEqual([])
      expect(svc.tree).not.toHaveBeenCalled()
    })

    it('follows the server title when no rename of mine is waiting', async () => {
      const view = mount()
      await screen.findByTestId('editor')
      view.rerenderPage(makeKbPage({ title: 'Renamed elsewhere', revision: 2 }))
      await waitFor(() => expect(titleBox()).toHaveValue('Renamed elsewhere'))
    })
  })
})
