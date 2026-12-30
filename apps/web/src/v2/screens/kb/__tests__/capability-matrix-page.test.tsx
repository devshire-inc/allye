import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { KB_TEMPLATES } from '@/lib/kb-templates'
import type { KbCapabilities, KbPage as KbPageData } from '@/types/kb.types'
import { KbHistory } from '../KbHistory'
import { KbPage } from '../KbPage'
import { KbPageContextProvider, useKbPageContext } from '../kb-page-context'
import { KB_CAPABILITY_SETS, kbPageWrapper, makeKbPage, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd, v1Passes } from './harness'

// ALY-73.2 (AC-11, BR-01, BR-04): the real KbPage, its header menu, empty-page chips, presence and history sheet per
// capability set, against the v1 outcome of the gate inventory (hand-derived table in harness.ts).

interface Props {
  [key: string]: unknown
}
const captured = vi.hoisted(() => ({
  editor: [] as Props[],
  viewer: [] as Props[],
  port: {
    getMarkdown: () => '',
    applyMarkdown: () => true,
    insertMarkdown: () => {},
    focus: () => {},
    setEditable: () => {},
    headings: () => [] as Array<{ level: number; text: string }>,
  },
  fakeEditor: { isDestroyed: false },
}))
const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))

vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [{ id: 'u1', name: 'Ada Lovelace' }], isLoading: false }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      tree: vi.fn(),
      deletePage: vi.fn(),
      getPage: vi.fn(),
      updatePage: vi.fn(),
      closeSession: vi.fn(),
      presence: vi.fn(),
      search: vi.fn(),
      versions: vi.fn(),
      diff: vi.fn(),
      restoreVersion: vi.fn(),
    },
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
    return <div data-testid="viewer" />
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
const SETS = KB_CAPABILITY_SETS.map((s) => [s.name, s.caps] as const)
const m = kbStrings

function setup(caps: KbCapabilities, over: Partial<KbPageData> = {}) {
  const page = makeKbPage({ capabilities: caps, ...over })
  const Wrapper = kbPageWrapper(page, makeQueryClient())
  return render(
    <Wrapper>
      <KbPageContextProvider page={page} canWrite={caps.write}>
        <KbPage />
      </KbPageContextProvider>
    </Wrapper>,
  )
}

const menuItems = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Page actions' }))
  return within(await screen.findByRole('menu'))
    .getAllByRole('menuitem')
    .map((item) => item.textContent)
}

beforeEach(() => {
  stubMediaMd(true)
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  captured.editor.length = 0
  captured.viewer.length = 0
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.tree.mockReset().mockResolvedValue(makeKbTree([makeKbTreeNode('page-1', { title: 'Intro' })]))
  svc.updatePage.mockReset()
  svc.presence.mockReset().mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
  svc.versions.mockReset().mockResolvedValue({
    id: 'page-1',
    short_id: 'abcdefghij',
    url_path: '/kb/ALY/intro-abcdefghij',
    space_kind: 'project',
    next_cursor: null,
    items: [
      {
        version: 1,
        title: 'Intro',
        actor_id: 'u1',
        source: 'human',
        actor_client: null,
        mission_ref: null,
        started_at: '2026-10-01T10:00:00Z',
        last_save_at: '2026-10-01T10:05:00Z',
        closed_at: null,
        restored_from: null,
        redacted_at: null,
      },
    ],
  } as never)
})
afterEach(() => vi.clearAllMocks())

describe('page by capability set', () => {
  it.each(SETS)('%s: editor vs viewer, title input vs heading, history, copy, delete follow the gates', async (name, caps) => {
    setup(caps, { content_md: 'Body' })
    const editable = v1Passes(name, 'kb.page.edit')
    await screen.findByTestId(editable ? 'editor' : 'viewer')
    expect(captured.editor.length > 0).toBe(editable)
    expect(captured.viewer.length > 0).toBe(!editable)
    expect(!!screen.queryByRole('textbox', { name: m.create.titleLabel })).toBe(v1Passes(name, 'kb.page.title.edit'))
    if (!v1Passes(name, 'kb.page.title.edit')) expect(screen.getByRole('heading', { level: 1, name: 'Intro' })).toBeInTheDocument()
    const labels = await menuItems()
    expect(labels.includes(m.history.title)).toBe(v1Passes(name, 'kb.page.read'))
    expect(labels.includes(m.personal.copyAction)).toBe(v1Passes(name, 'kb.page.copy-to-space'))
    expect(labels.includes(m.trash.deleteAction)).toBe(v1Passes(name, 'kb.page.delete'))
    expect(labels).toContain(m.editor.copyLink)
    expect(labels).toContain(m.menus.shortcuts.title)
  })

  it.each(SETS)('%s: the personal capture entry is the capture gate', async (name, caps) => {
    setup(caps, { space_kind: 'personal', url_path: '/kb/~me/note-abcdefghij' })
    await screen.findByTestId('kb-private-label')
    expect((await menuItems()).includes(m.sidebar.newNote)).toBe(v1Passes(name, 'kb.page.capture'))
  })

  it.each(SETS)('%s: the empty-page template chips are the templates gate', async (name, caps) => {
    setup(caps, { content_md: '' })
    await screen.findByTestId(v1Passes(name, 'kb.page.edit') ? 'editor' : 'viewer')
    const chips = screen.queryAllByRole('button', { name: /^Insert the .* template$/ })
    expect(chips.length).toBe(v1Passes(name, 'kb.page.empty.templates') ? KB_TEMPLATES.length : 0)
  })

  it.each(SETS)('%s: presence beats only for writers (kb.page.presence)', async (name, caps) => {
    setup(caps)
    await screen.findByTestId(v1Passes(name, 'kb.page.edit') ? 'editor' : 'viewer')
    if (v1Passes(name, 'kb.page.presence')) await waitFor(() => expect(svc.presence).toHaveBeenCalled())
    else {
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(svc.presence).not.toHaveBeenCalled()
    }
  })
})

const session = { adoptRemote: vi.fn() }
function HistoryHost() {
  const ctx = useKbPageContext()
  return (
    <>
      <button onClick={ctx.openHistory}>open-history</button>
      <button onClick={() => ctx.setSession(session as never)}>set-session</button>
      <KbHistory />
    </>
  )
}

describe('history sheet (kb.page.read, kb.page.history.restore)', () => {
  it.each(SETS)('%s: the sheet needs read, Restore needs write', async (name, caps) => {
    const page = makeKbPage({ revision: 5, capabilities: caps })
    const Wrapper = kbPageWrapper(page, makeQueryClient())
    render(
      <Wrapper>
        <KbPageContextProvider page={page} canWrite={caps.write}>
          <HistoryHost />
        </KbPageContextProvider>
      </Wrapper>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'set-session' }))
    await userEvent.click(screen.getByRole('button', { name: 'open-history' }))
    if (!v1Passes(name, 'kb.page.read')) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(screen.queryByRole('list', { name: m.history.listLabel })).toBeNull()
      expect(svc.versions).not.toHaveBeenCalled()
      return
    }
    await screen.findByRole('list', { name: m.history.listLabel })
    expect(screen.queryAllByRole('button', { name: /Restore version/ }).length > 0).toBe(v1Passes(name, 'kb.page.history.restore'))
  })
})
