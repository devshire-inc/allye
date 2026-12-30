import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MATRIX_ROLES, V1_SIDEBAR, roleAuth, type MatrixRole } from '@v2/access/testing'
import { CommandBar } from '@v2/ui'
import { addKbRecent } from '@/lib/kb-local-prefs'
import { teamScopeStore } from '@/lib/team-scope-store'
import { useLeaveGuard } from '@v2/patterns/document/use-leave-guard'
import { CommandPalette } from '../CommandPalette'
import { paletteStore } from '../../palette-store'
import { Editor as CoreEditor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { TextSelection } from '@tiptap/pm/state'
import type { Editor as TiptapEditor } from '@tiptap/react'
import { kbStrings } from '@/lib/kb-strings'
import { mountEditor } from '@v2/patterns/editor/__tests__/editor-harness'
import { destroyKbEditors } from '@v2/patterns/editor/__tests__/kb-harness'
import { dockStrings } from '@v2/patterns/editor/menus/dock-strings'

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render: vi.fn() } }))
const auth = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.value }))

const useProjects = vi.fn()
const useSpecs = vi.fn()
vi.mock('@/hooks/use-projects', () => ({ useProjects: (...a: unknown[]) => useProjects(...a) }))
vi.mock('@/hooks/use-specs', () => ({ useSpecs: (...a: unknown[]) => useSpecs(...a) }))

const getPage = vi.fn()
vi.mock('@/services/kb.service', () => ({ kbService: { getPage: (id: string) => getPage(id), search: () => Promise.resolve([]) } }))

const TENANT = 't1'
const USER = 'u1'
const PROJECTS = [
  { id: 'p1', key: 'ALY', name: 'Allye', status: 'active', team: { id: 'team-own', name: 'Own' }, specs_count: 3 },
  { id: 'p2', key: 'SHO', name: 'ShopApp', status: 'active', team: { id: 'team-own', name: 'Own' }, specs_count: 1 },
]
const SPEC_BANK: Record<string, unknown[]> = {
  shell: [{ id: 's1', key: 'ALY-71', project_id: 'p1', title: 'Shell spec', status: 'in_progress' }],
  shelf: [{ id: 's2', key: 'ALY-72', project_id: 'p1', title: 'Shelf spec', status: 'approved' }],
}

function setAuth(role: MatrixRole = 'admin', over: Record<string, unknown> = {}) {
  auth.value = { ...roleAuth(role), user: { id: USER }, tenant: { id: TENANT }, ...over }
}

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>
}

function view() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const tree = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>
        <CommandPalette />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(tree)
  return { ...utils, again: () => utils.rerender(tree) }
}

/** Label line of every rendered option (segments joined). */
const optionTexts = () =>
  screen.queryAllByRole('option').map((o) => o.querySelector('span.truncate')?.textContent ?? '')

const press = (init: KeyboardEventInit = { key: 'k', ctrlKey: true }) =>
  act(() => {
    fireEvent.keyDown(document.body, init)
  })

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  paletteStore.reset()
  setAuth()
  useProjects.mockImplementation((_f: unknown, o?: { enabled?: boolean }) => ({ data: o?.enabled === false ? undefined : PROJECTS }))
  useSpecs.mockImplementation((f: { q?: string }, o?: { enabled?: boolean }) => ({
    data: o?.enabled === false ? undefined : SPEC_BANK[f.q ?? ''] ?? [],
  }))
})

describe('CommandPalette (AC-08, D-02)', () => {
  it('opens and toggles on Ctrl/Cmd+K', () => {
    view()
    expect(screen.queryByRole('dialog')).toBeNull()
    press()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    press({ key: 'k', metaKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    press({ key: 'K', metaKey: true })
    expect(screen.getByRole('combobox', { name: 'Search Allye' })).toBeInTheDocument()
  })

  it('has one owner for the shortcut: the header CommandBar handles it, the palette does not toggle it back', () => {
    const onOpen = vi.fn(() => paletteStore.openPalette())
    const client = new QueryClient()
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CommandBar onOpen={onOpen} />
          <CommandPalette />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    press()
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(paletteStore.getState().open).toBe(true)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it.each(MATRIX_ROLES)('lists only the destinations %s may see', (role) => {
    setAuth(role)
    view()
    press()
    const group = screen.getByRole('group', { name: 'NAVIGATE' })
    const titles = within(group)
      .getAllByRole('option')
      .map((o) => within(o).getAllByText(/./)[0].textContent)
    const v1 = V1_SIDEBAR[role].desktop
    // ALY-185: one Home entry (v1 'Dashboard'), no My Work entry.
    const primary = v1.primary.filter((t) => t !== 'My Work').map((t) => (t === 'Dashboard' ? 'Home' : t))
    expect(titles.filter((t) => [...primary, ...v1.secondary].includes(t as string)).sort()).toEqual(
      [...primary, ...v1.secondary].sort(),
    )
  })

  it('Enter navigates to the active item and closes; arrows move the selection', async () => {
    view()
    press()
    const input = screen.getByRole('combobox')
    await userEvent.type(input, 'todos')
    await userEvent.keyboard('{Enter}')
    expect(screen.getByTestId('where')).toHaveTextContent('/todos')
    expect(paletteStore.getState().open).toBe(false)
    expect(paletteStore.getState().query).toBe('')
  })

  describe('leave guard (ALY-292.1, AC-01, AC-02, D-02)', () => {
    function DirtyDocument({ confirm, onDiscard }: { confirm: () => Promise<boolean>; onDiscard?: () => void }) {
      useLeaveGuard(true, { confirm, onDiscard })
      return null
    }
    function viewWithDocument(confirm: () => Promise<boolean>, onDiscard?: () => void) {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      return render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={['/']}>
            <CommandPalette />
            <DirtyDocument confirm={confirm} onDiscard={onDiscard} />
            <Where />
          </MemoryRouter>
        </QueryClientProvider>,
      )
    }
    const typeTodos = async () => {
      press()
      await userEvent.type(screen.getByRole('combobox'), 'todos')
    }

    it('Enter over a dirty Document asks, closes the palette and stays on cancel', async () => {
      const confirm = vi.fn().mockResolvedValue(false)
      const onDiscard = vi.fn()
      viewWithDocument(confirm, onDiscard)
      await typeTodos()
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
      expect(screen.getByTestId('where')).toHaveTextContent('/')
      expect(screen.getByTestId('where')).not.toHaveTextContent('/todos')
      expect(onDiscard).not.toHaveBeenCalled()
      expect(paletteStore.getState().open).toBe(false)
    })

    it('Enter over a dirty Document discards and navigates on confirm', async () => {
      const confirm = vi.fn().mockResolvedValue(true)
      const onDiscard = vi.fn()
      viewWithDocument(confirm, onDiscard)
      await typeTodos()
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/todos'))
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(onDiscard).toHaveBeenCalledTimes(1)
    })

    it('Enter with no dirty Document navigates without a prompt', async () => {
      const confirm = vi.fn().mockResolvedValue(false)
      view()
      await typeTodos()
      await userEvent.keyboard('{Enter}')
      expect(screen.getByTestId('where')).toHaveTextContent('/todos')
      expect(confirm).not.toHaveBeenCalled()
    })

    it('Cmd/Ctrl+Enter to a new tab is not a leave and never asks', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      const confirm = vi.fn().mockResolvedValue(false)
      viewWithDocument(confirm)
      await typeTodos()
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter', ctrlKey: true })
      expect(confirm).not.toHaveBeenCalled()
      open.mockRestore()
    })
  })

  it('ignores Enter during IME composition (keyCode 229)', async () => {
    view()
    press()
    await userEvent.type(screen.getByRole('combobox'), 'todos')
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter', keyCode: 229 })
    expect(screen.getByTestId('where')).toHaveTextContent('/')
    expect(screen.getByTestId('where')).not.toHaveTextContent('/todos')
    expect(paletteStore.getState().open).toBe(true)
  })

  it('resets the store when it unmounts (forced logout)', async () => {
    const { unmount } = view()
    press()
    await userEvent.type(screen.getByRole('combobox'), 'abc')
    expect(paletteStore.getState().query).toBe('abc')
    unmount()
    expect(paletteStore.getState().open).toBe(false)
    expect(paletteStore.getState().query).toBe('')
  })

  it('moves the active option with ArrowDown/ArrowUp', async () => {
    view()
    press()
    const input = screen.getByRole('combobox')
    const options = () => screen.getAllByRole('option')
    expect(options()[0]).toHaveAttribute('aria-selected', 'true')
    await userEvent.type(input, '{ArrowDown}')
    expect(options()[1]).toHaveAttribute('aria-selected', 'true')
    await userEvent.type(input, '{ArrowUp}{ArrowUp}')
    expect(options()[options().length - 1]).toHaveAttribute('aria-selected', 'true')
  })

  it('shows recents only from the KB local prefs of this user and tenant', async () => {
    addKbRecent({ tenantId: TENANT, userId: USER }, 'AAAAAAAAAA')
    addKbRecent({ tenantId: TENANT, userId: 'someone-else' }, 'BBBBBBBBBB')
    getPage.mockImplementation(async (id: string) => ({ id, title: `Page ${id}`, url_path: `/kb/_company/page-${id}` }))
    view()
    press()
    expect(await screen.findByRole('option', { name: /Page AAAAAAAAAA/ })).toBeInTheDocument()
    expect(getPage).toHaveBeenCalledTimes(1)
    expect(getPage).toHaveBeenCalledWith('AAAAAAAAAA')
    expect(screen.queryByText(/BBBBBBBBBB/)).toBeNull()
    await userEvent.click(screen.getByRole('option', { name: /Page AAAAAAAAAA/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/_company/page-AAAAAAAAAA')
  })

  it('fetches nothing while closed or while the query is empty', () => {
    view()
    expect(useProjects).toHaveBeenCalledWith(expect.anything(), { enabled: false })
    press()
    expect(useProjects).toHaveBeenLastCalledWith(expect.anything(), { enabled: false })
    expect(useSpecs).toHaveBeenLastCalledWith(expect.anything(), { enabled: false })
  })

  it('matches projects and (after the debounce) specs of the current team', async () => {
    view()
    press()
    await userEvent.type(screen.getByRole('combobox'), 'shell')
    expect(screen.queryByRole('group', { name: 'SPECS' })).toBeNull()
    expect(await screen.findByRole('group', { name: 'SPECS' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Shell spec/ })).toBeInTheDocument()
    await userEvent.clear(screen.getByRole('combobox'))
    await userEvent.type(screen.getByRole('combobox'), 'shop')
    await waitFor(() => expect(optionTexts()).toContain('ShopApp'))
  })

  it('drops a stale answer while the user keeps typing', async () => {
    view()
    press()
    const input = screen.getByRole('combobox')
    await userEvent.type(input, 'shell')
    expect(await screen.findByRole('option', { name: /Shell spec/ })).toBeInTheDocument()
    await userEvent.type(input, 'f')
    // "shellf" is not settled yet: the answer for "shell" must not be offered.
    expect(screen.queryByRole('option', { name: /Shell spec/ })).toBeNull()
    expect(useSpecs).not.toHaveBeenCalledWith({ q: 'shellf', limit: expect.any(Number) }, { enabled: true })
  })

  it('shows the empty state for a query without matches', async () => {
    view()
    press()
    await userEvent.type(screen.getByRole('combobox'), 'zzzz')
    expect(await screen.findByText(/no matches for "zzzz"/)).toBeInTheDocument()
  })

  it('is cleared and closed on a team switch, with no item of the previous team', async () => {
    const { again } = view()
    press()
    await userEvent.type(screen.getByRole('combobox'), 'shop')
    await waitFor(() => expect(optionTexts()).toContain('ShopApp'))
    setAuth('admin', { currentTeamId: 'team-other', team: { id: 'team-other', name: 'Other' } })
    again()
    await waitFor(() => expect(paletteStore.getState().open).toBe(false))
    expect(paletteStore.getState().query).toBe('')
    expect(optionTexts()).not.toContain('ShopApp')
    press()
    expect(screen.getByRole('combobox')).toHaveValue('')
    expect(optionTexts()).not.toContain('ShopApp')
  })

  it('is cleared and closed on sign-out', async () => {
    const { again } = view()
    press()
    await userEvent.type(screen.getByRole('combobox'), 'shop')
    await waitFor(() => expect(optionTexts()).toContain('ShopApp'))
    setAuth('admin', { user: null, tenant: null })
    again()
    await waitFor(() => expect(paletteStore.getState().open).toBe(false))
    expect(paletteStore.getState().query).toBe('')
  })

  it('hides projects and specs without projects:select', async () => {
    setAuth('admin', { permissions: [] })
    view()
    press()
    await userEvent.type(screen.getByRole('combobox'), 'allye')
    expect(screen.queryByRole('group', { name: 'PROJECTS' })).toBeNull()
    expect(useProjects).toHaveBeenLastCalledWith(expect.anything(), { enabled: false })
  })
})


// Cmd/Ctrl+K inside an editor (ALY-136.3; AC-05, BR-05): the REAL shell CommandPalette and the REAL header CommandBar
// are mounted next to a real v2 Editor and a real KeyboardEvent is dispatched from every editor surface. (The REAL
// KbCommandPalette is proved in components/kb/__tests__/kb-command-palette-editor.test.tsx: a v2 test may not import it.)
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn(), success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))
vi.setConfig({ testTimeout: 30_000 })

describe.each([
  ['Ctrl', { ctrlKey: true }],
  ['Cmd', { metaKey: true, ctrlKey: false }],
] as Array<[string, KeyboardEventInit]>)('%s+K and the editor palette (ALY-136.3; AC-05, BR-05)', (_name, mod) => {
  const onOpen = vi.fn(() => paletteStore.openPalette())
  afterEach(() => {
    cleanup()
    destroyKbEditors()
    document.querySelectorAll('[data-foreign]').forEach((el) => el.remove())
  })

  function globals() {
    onOpen.mockClear()
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <CommandBar onOpen={onOpen} />
          <CommandPalette />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  }
  const closed = () => {
    expect(onOpen).not.toHaveBeenCalled()
    expect(paletteStore.getState().open).toBe(false)
  }
  const editorPalette = () => screen.queryByRole('dialog', { name: dockStrings.palette.label })
  const chord = (target: Element, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true, ...mod, ...init })
    act(() => {
      target.dispatchEvent(event)
    })
    return event
  }
  const caret = (editor: TiptapEditor, pos: number, to = pos) =>
    act(() => {
      editor.view.focus()
      fireEvent.focus(editor.view.dom)
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos, to)))
    })
  const posOf = (editor: TiptapEditor, name: string) => {
    let found = -1
    editor.state.doc.descendants((node, pos) => {
      if (found === -1 && node.type.name === name) found = pos
      return found === -1
    })
    return found
  }
  const mount = (value: string, readOnly = false) => mountEditor(value, { preset: 'base', readOnly })

  it('the editor itself: prevented, both global palettes stay closed, the editor palette opens', async () => {
    globals()
    const { editor } = await mount('hello world\n')
    caret(editor, 3)
    expect(chord(editor.view.dom).defaultPrevented).toBe(true)
    closed()
    expect(editorPalette()).not.toBeNull()
  })

  it('the dock', async () => {
    globals()
    const { editor } = await mount('hello world\n')
    caret(editor, 3)
    const bar = await screen.findByRole('toolbar', { name: dockStrings.toolbarLabel })
    expect(chord(within(bar).getByRole('button', { name: 'Bold' })).defaultPrevented).toBe(true)
    closed()
    expect(editorPalette()).not.toBeNull()
  })

  it('a popover input: the dock link input', async () => {
    globals()
    const { editor } = await mount('see [docs](https://example.com/a) now\n')
    caret(editor, 7)
    const bar = await screen.findByRole('toolbar', { name: dockStrings.toolbarLabel })
    fireEvent.mouseDown(within(bar).getByRole('button', { name: 'Link' }))
    fireEvent.click(within(bar).getByRole('button', { name: 'Link' }))
    const input = await screen.findByRole('textbox', { name: dockStrings.link.inputLabel })
    expect(chord(input).defaultPrevented).toBe(true)
    closed()
    expect(editorPalette()).not.toBeNull()
  })

  it('a popover input: the bubble menu link input', async () => {
    globals()
    const { editor } = await mount('hello world\n')
    caret(editor, 1, 6)
    const bubble = await screen.findByRole('toolbar', { name: kbStrings.menus.bubble.label })
    fireEvent.click(within(bubble).getByRole('button', { name: kbStrings.menus.bubble.link }))
    const input = await within(bubble).findByRole('textbox')
    expect(chord(input).defaultPrevented).toBe(true)
    closed()
    expect(editorPalette()).not.toBeNull()
  })

  it('a comment-input-like foreign editor (no extension of ours): only the global palettes stay closed', async () => {
    globals()
    const element = document.createElement('div')
    element.setAttribute('data-foreign', '')
    document.body.appendChild(element)
    const foreign = new CoreEditor({ element, extensions: [StarterKit], content: '<p>comment</p>' })
    await mount('hello\n')
    expect(chord(foreign.view.dom).defaultPrevented).toBe(true)
    closed()
    expect(editorPalette()).toBeNull()
    foreign.destroy()
  })

  it('a code block and a table cell', async () => {
    globals()
    const code = await mount('```ts\nconst a = 1\n```\n')
    caret(code.editor, posOf(code.editor, 'codeBlock') + 2)
    expect(chord(code.editor.view.dom).defaultPrevented).toBe(true)
    closed()
    expect(editorPalette()).not.toBeNull()
    cleanup()
    globals()
    const table = await mount('| a | b |\n| - | - |\n| 1 | 2 |\n')
    caret(table.editor, posOf(table.editor, 'tableCell') + 2)
    expect(chord(table.editor.view.dom).defaultPrevented).toBe(true)
    closed()
    expect(editorPalette()).not.toBeNull()
  })

  it('IME composition: prevented, nothing opens (event.isComposing and view.composing)', async () => {
    globals()
    const { editor } = await mount('hello world\n')
    caret(editor, 3)
    expect(chord(editor.view.dom, { isComposing: true }).defaultPrevented).toBe(true)
    Object.defineProperty(editor.view, 'composing', { configurable: true, get: () => true })
    expect(chord(editor.view.dom).defaultPrevented).toBe(true)
    delete (editor.view as unknown as { composing?: boolean }).composing
    closed()
    expect(editorPalette()).toBeNull()
  })

  it('outside an editor (document.body) the global palette opens', async () => {
    globals()
    await mount('hello world\n')
    chord(document.body)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(paletteStore.getState().open).toBe(true)
    expect(editorPalette()).toBeNull()
  })

  it('a read-only editor lets the global palette open', async () => {
    globals()
    const { editor } = await mount('hello world\n', true)
    chord(editor.view.dom)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(paletteStore.getState().open).toBe(true)
    expect(editorPalette()).toBeNull()
  })

  it('the palette alone (no header bar) behaves the same inside and outside an editor', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <CommandPalette />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    const { editor } = await mount('hello world\n')
    caret(editor, 3)
    chord(editor.view.dom)
    expect(paletteStore.getState().open).toBe(false)
    chord(document.body)
    expect(paletteStore.getState().open).toBe(true)
  })
})

describe('CommandPalette recents per team (ALY-156 BR-08, AC-07)', () => {
  const recentOf = (teamId: string, id: string) => addKbRecent({ tenantId: TENANT, userId: USER, teamId }, id)

  it("shows the selected team's KB recents only: A's are not shown under B and come back under A", async () => {
    recentOf('team-a', 'AAAAAAAAAA')
    recentOf('team-b', 'BBBBBBBBBB')
    // The un-suffixed list of before the team suffix is never read (D-05).
    addKbRecent({ tenantId: TENANT, userId: USER }, 'CCCCCCCCCC')
    getPage.mockImplementation(async (id: string) => ({ id, title: `Page ${id}`, url_path: `/kb/_company/page-${id}` }))
    teamScopeStore.setReady('team-a', true)
    view()
    press()
    expect(await screen.findByRole('option', { name: /Page AAAAAAAAAA/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Page BBBBBBBBBB/ })).toBeNull()
    press()

    act(() => teamScopeStore.setReady('team-b', true))
    press()
    expect(await screen.findByRole('option', { name: /Page BBBBBBBBBB/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Page AAAAAAAAAA/ })).toBeNull()
    press()

    act(() => teamScopeStore.setReady('team-a', true))
    press()
    expect(await screen.findByRole('option', { name: /Page AAAAAAAAAA/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Page BBBBBBBBBB/ })).toBeNull()
    expect(getPage).not.toHaveBeenCalledWith('CCCCCCCCCC')
  })

  it('shows no recents for a team without a list, nor while the team is pending', async () => {
    recentOf('team-a', 'AAAAAAAAAA')
    getPage.mockImplementation(async (id: string) => ({ id, title: `Page ${id}`, url_path: `/kb/_company/page-${id}` }))
    teamScopeStore.setPending()
    view()
    press()
    expect(screen.getByRole('group', { name: 'NAVIGATE' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'RECENT' })).toBeNull()
    press()
    act(() => teamScopeStore.setReady('team-new', true))
    press()
    expect(screen.getByRole('group', { name: 'NAVIGATE' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'RECENT' })).toBeNull()
    expect(getPage).not.toHaveBeenCalled()
  })
})

describe('CommandPalette ACTIONS (ALY-254.4, AC-25, D-16)', () => {
  function FullUrl() {
    const { pathname, search, hash } = useLocation()
    return <output data-testid="url">{`${pathname}${search}${hash}`}</output>
  }

  function viewAt(entry: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>
          <CommandPalette />
          <FullUrl />
        </MemoryRouter>
      </QueryClientProvider>,
    )
  }

  const actionLabels = () =>
    within(screen.getByRole('group', { name: 'ACTIONS' }))
      .getAllByRole('option')
      .map((o) => o.querySelector('span.truncate')?.textContent)

  it.each(['connect', 'conn', 'agents', 'MCP', 'Setup', 'install', 'oauth'])('shows the ACTIONS section for "%s"', async (query) => {
    viewAt('/')
    press()
    await userEvent.type(screen.getByRole('combobox'), query)
    expect(actionLabels()).toEqual(['Connect agent', 'Settings › Devices', 'Settings › Security › Connected MCP applications'])
  })

  it.each(['a', 'fix a bug'])('shows no ACTIONS section for the one-letter token in "%s"', async (query) => {
    viewAt('/')
    press()
    await userEvent.type(screen.getByRole('combobox'), query)
    expect(screen.queryByRole('group', { name: 'ACTIONS' })).toBeNull()
  })

  it.each(['ag', 'conn', 'MCP'])('still shows the ACTIONS section for the short prefix "%s"', async (query) => {
    viewAt('/')
    press()
    await userEvent.type(screen.getByRole('combobox'), query)
    expect(actionLabels()).toContain('Connect agent')
  })

  it('shows no ACTIONS section for an empty query or an unrelated one, and leaves the built-in sections alone', async () => {
    viewAt('/')
    press()
    expect(screen.queryByRole('group', { name: 'ACTIONS' })).toBeNull()
    await userEvent.type(screen.getByRole('combobox'), 'todos')
    expect(screen.queryByRole('group', { name: 'ACTIONS' })).toBeNull()
    expect(screen.getByRole('group', { name: 'NAVIGATE' })).toBeInTheDocument()
  })

  it('appends ACTIONS after the built-in sections', async () => {
    viewAt('/')
    press()
    await userEvent.type(screen.getByRole('combobox'), 'agent')
    const groups = screen.getAllByRole('group').map((g) => g.getAttribute('aria-label'))
    expect(groups[groups.length - 1]).toBe('ACTIONS')
  })

  it('Connect agent carries the meta and opens the dialog through ?connect=<last harness>, keeping path, query and hash', async () => {
    localStorage.setItem('allye:connect:harness', 'codex')
    viewAt('/projects?tab=specs#top')
    press()
    await userEvent.type(screen.getByRole('combobox'), 'connect')
    const option = within(screen.getByRole('group', { name: 'ACTIONS' })).getByRole('option', { name: /Connect agent/ })
    expect(option).toHaveTextContent('setup guide · status')
    await userEvent.click(option)
    const url = new URL(screen.getByTestId('url').textContent ?? '', 'http://x')
    expect(url.pathname).toBe('/projects')
    expect(url.searchParams.get('tab')).toBe('specs')
    expect(url.searchParams.get('connect')).toBe('codex')
    expect(url.hash).toBe('#top')
    expect(paletteStore.getState().open).toBe(false)
  })

  it('defaults to Claude Code when no harness was chosen', async () => {
    viewAt('/')
    press()
    await userEvent.type(screen.getByRole('combobox'), 'connect')
    await userEvent.click(within(screen.getByRole('group', { name: 'ACTIONS' })).getByRole('option', { name: /Connect agent/ }))
    expect(screen.getByTestId('url')).toHaveTextContent('/?connect=claude-code')
  })

  it('links the two Settings rows to their tabs', async () => {
    viewAt('/')
    press()
    await userEvent.type(screen.getByRole('combobox'), 'mcp')
    const group = within(screen.getByRole('group', { name: 'ACTIONS' }))
    expect(group.getByRole('option', { name: /Settings › Devices/ })).toHaveTextContent('paired hooks')
    await userEvent.click(group.getByRole('option', { name: /Settings › Devices/ }))
    expect(screen.getByTestId('url')).toHaveTextContent('/settings?tab=devices')
    press()
    await userEvent.type(screen.getByRole('combobox'), 'mcp')
    await userEvent.click(screen.getByRole('option', { name: /Connected MCP applications/ }))
    expect(screen.getByTestId('url')).toHaveTextContent('/settings?tab=security')
  })
})
