import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { KB_TEMPLATES } from '@/lib/kb-templates'
import type { KbCapabilities } from '@/types/kb.types'
import { KbPage } from '../KbPage'
import { KbPageContextProvider } from '../kb-page-context'
import { kbPageWrapper, makeKbPage, makeKbTree, makeKbTreeNode, makeQueryClient } from './harness'

// ALY-73.27 (AC-04, BR-03): the v1 empty-page template chips on the v2 KB page.

interface Props {
  [key: string]: unknown
}
const captured = vi.hoisted(() => ({
  editor: [] as Props[],
  port: {
    getMarkdown: () => '',
    applyMarkdown: () => true,
    insertMarkdown: (() => {}) as (markdown: string) => void,
    focus: () => {},
    setEditable: () => {},
    headings: () => [] as Array<{ level: number; text: string }>,
  },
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

const WRITER: KbCapabilities = { read: true, write: true, delete: false }
const READER: KbCapabilities = { read: true, write: false, delete: false }
const NOTHING: KbCapabilities = { read: false, write: false, delete: false }
const t = kbStrings.create

function setup(capabilities: KbCapabilities, content = '') {
  const page = makeKbPage({ capabilities, content_md: content })
  const Wrapper = kbPageWrapper(page, makeQueryClient())
  return render(
    <Wrapper>
      <KbPageContextProvider page={page} canWrite={capabilities.write}>
        <KbPage />
      </KbPageContextProvider>
    </Wrapper>,
  )
}

const chips = () => screen.queryAllByRole('button', { name: /^Insert the .* template$/ })

beforeEach(() => {
  captured.editor.length = 0
  captured.port.insertMarkdown = vi.fn()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.tree.mockReset()
  svc.tree.mockResolvedValue(makeKbTree([makeKbTreeNode('page-1', { title: 'Intro' })]))
  svc.updatePage.mockReset()
  svc.presence.mockReset()
  svc.presence.mockResolvedValue({ page_id: 'page-1', editors: [], ttl_seconds: 30 })
})
afterEach(() => vi.clearAllMocks())

describe('KbEmptyPage (AC-04, BR-03)', () => {
  it('a writer on an empty page sees one chip per template, in a labelled region', async () => {
    setup(WRITER)
    await screen.findByTestId('editor')
    expect(screen.getByRole('region', { name: t.templatesLabel })).toBeInTheDocument()
    expect(chips().map((chip) => chip.textContent)).toEqual(KB_TEMPLATES.map((template) => t.templates[template.id]))
    expect(chips()[0]).toHaveAccessibleName(t.templateInsert('Meeting notes'))
  })

  it('shows no chips for a non-empty page, a reader or a user without write', async () => {
    const full = setup(WRITER, '# Intro')
    await screen.findByTestId('editor')
    expect(chips()).toHaveLength(0)
    full.unmount()

    const reader = setup(READER)
    await screen.findByTestId('viewer')
    expect(chips()).toHaveLength(0)
    reader.unmount()

    setup(NOTHING)
    expect(chips()).toHaveLength(0)
  })

  it('a whitespace-only page counts as empty', async () => {
    setup(WRITER, '  \n ')
    await screen.findByTestId('editor')
    expect(chips()).toHaveLength(4)
  })

  it('clicking a chip inserts that template markdown through the session once and the chips go away', async () => {
    setup(WRITER)
    await screen.findByTestId('editor')
    const runbook = KB_TEMPLATES.find((template) => template.id === 'runbook')!
    await userEvent.click(screen.getByRole('button', { name: t.templateInsert(t.templates.runbook) }))
    await waitFor(() => expect(captured.port.insertMarkdown).toHaveBeenCalled())
    expect(captured.port.insertMarkdown).toHaveBeenCalledTimes(1)
    expect(captured.port.insertMarkdown).toHaveBeenCalledWith(runbook.markdown)
    expect(chips()).toHaveLength(0)
    expect(screen.queryByRole('region', { name: t.templatesLabel })).toBeNull()
  })

  it('typing hides the hint, emptying the page brings it back', async () => {
    setup(WRITER)
    await screen.findByTestId('editor')
    expect(chips()).toHaveLength(4)
    act(() => (lastEditor().onChange as (md: string) => void)('hello'))
    await waitFor(() => expect(chips()).toHaveLength(0))
    act(() => (lastEditor().onChange as (md: string) => void)(''))
    await waitFor(() => expect(chips()).toHaveLength(4))
  })

  it('chips are keyboard operable', async () => {
    setup(WRITER)
    await screen.findByTestId('editor')
    const first = chips()[0]
    first.focus()
    expect(first).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(captured.port.insertMarkdown).toHaveBeenCalledWith(KB_TEMPLATES[0].markdown))
    expect(captured.port.insertMarkdown).toHaveBeenCalledTimes(1)
  })

  it('passes the slash placeholder to the editor for a writer only', async () => {
    const writer = setup(WRITER, '# Intro')
    await screen.findByTestId('editor')
    expect(lastEditor().placeholder).toBe(kbStrings.create.typeSlash)
    writer.unmount()
    captured.editor.length = 0
    setup(READER)
    await screen.findByTestId('viewer')
    expect(captured.editor).toHaveLength(0)
  })
})
