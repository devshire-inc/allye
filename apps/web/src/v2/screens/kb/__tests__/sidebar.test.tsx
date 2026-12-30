import { render, screen, waitFor, within } from '@testing-library/react'
import { useLocation } from 'react-router-dom'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities, KbSpace } from '@/types/kb.types'
import { KbPane } from '../KbPane'
import { KbPhoneShortcuts } from '../KbPhoneTree'
import { kbExpansion } from '../kb-pane-state'
import { paneStrings } from '../pane-strings'
import { KbDialogProvider, useKbDialogs } from '../dialog-store'
import { KB_EMPTY_SHELL, KbShellContext } from '../kb-shell-context'
import { FULL_CAPS, kbCodedError, kbWrapper, makeKbPage, makeKbSpace, makeKbTree, makeKbTreeNode } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), movePage: vi.fn(), deletePage: vi.fn() } }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar

const SPACES: KbSpace[] = [
  makeKbSpace({ id: 's-co', space_kind: 'company', key: '_company', name: null, project_id: null, project_key: null }),
  makeKbSpace({ id: 's-aly', key: 'ALY', name: 'Allye' }),
  makeKbSpace({ id: 's-sec', key: 'SECRET', name: 'Hidden', capabilities: { read: false, write: false, delete: false } }),
  makeKbSpace({ id: 's-me', space_kind: 'personal', key: '~me', name: null, project_id: null, project_key: null }),
]

function Dialog() {
  const { request } = useKbDialogs()
  const { pathname, search } = useLocation()
  return (
    <>
      <output data-testid="dialog">{JSON.stringify(request)}</output>
      <output data-testid="where">{pathname + search}</output>
    </>
  )
}

function setup(path = '/kb', spaceKey: string | null = null, caps: KbCapabilities = FULL_CAPS) {
  svc.tree.mockImplementation(() => Promise.resolve(makeKbTree([makeKbTreeNode('a')], caps)))
  const Wrapper = kbWrapper(path)
  return render(
    <Wrapper>
      <ConfirmProvider>
        <KbDialogProvider>
          <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey }}>
            <KbPane />
          </KbShellContext.Provider>
          <Dialog />
        </KbDialogProvider>
      </ConfirmProvider>
    </Wrapper>,
  )
}

/** The phone list's Pinned and Recent (ALY-253.6: the root level is gone), both opened in place. */
async function setupRoot() {
  const Wrapper = kbWrapper('/kb')
  const view = render(
    <Wrapper>
      <KbPhoneShortcuts trashSpaceKey="~me" />
    </Wrapper>,
  )
  await userEvent.click(screen.getByRole('button', { name: paneStrings.footer.pinned }))
  await userEvent.click(screen.getByRole('button', { name: paneStrings.footer.recent }))
  return view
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
  kbExpansion.collapseAll(['_company', 'ALY', '~me', 'GHOST', 'SECRET'])
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(SPACES)
  svc.tree.mockReset()
  svc.getPage.mockReset()
})
afterEach(() => vi.clearAllMocks())

const rows = () => screen.getAllByRole('treeitem').map((el) => el.getAttribute('aria-label'))
const spaceRows = () =>
  screen
    .getAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-level') === '1')
    .map((el) => el.getAttribute('aria-label'))
const current = () =>
  screen
    .queryAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-current') === 'page' || (el.getAttribute('aria-selected') === 'true' && !el.closest('[aria-multiselectable]')))
    .map((el) => el.getAttribute('aria-label'))
/** Generated ids (Radix row menus, dnd-kit live regions) differ between two renders; everything else must be identical. */
const withoutGeneratedIds = (html: string) =>
  html.replace(/radix-_r_[a-z0-9]+_/g, 'radix-id').replace(/(DndDescribedBy|DndLiveRegion)-\d+/g, '$1-id')
const footer = () => within(screen.getByRole('navigation', { name: paneStrings.footer.label }))

describe('KbSidebar spaces (AC-01)', () => {
  it('lists the readable spaces: company, projects, personal (an unreadable one is not listed)', async () => {
    setup('/kb', 'ALY')
    await screen.findByRole('treeitem', { name: 'Allye' })
    expect(spaceRows()).toEqual([t.company, 'Allye', t.personal])
    expect(screen.queryByText('Hidden')).not.toBeInTheDocument()
  })

  it('shows the tree of the open space and marks that space current', async () => {
    setup('/kb/ALY', 'ALY')
    await screen.findByRole('treeitem', { name: 'A' })
    expect(svc.tree).toHaveBeenCalledWith('ALY', {})
    expect(current()).toEqual(['Allye'])
    expect(screen.getByRole('treeitem', { name: 'Allye' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('honours ?space= when the path names no space', async () => {
    setup('/kb?space=ALY')
    await screen.findByRole('treeitem', { name: 'A' })
    expect(svc.tree).toHaveBeenCalledWith('ALY', {})
    expect(screen.getByRole('treeitem', { name: 'Allye' })).toHaveAttribute('aria-expanded', 'true')
    expect(current()).toEqual([])
  })

  it('without a space nothing is selected, every space row is collapsed and every listed tree is fetched once', async () => {
    setup('/kb')
    await screen.findByRole('treeitem', { name: 'Allye' })
    await waitFor(() => expect(svc.tree).toHaveBeenCalledTimes(3))
    expect(svc.tree.mock.calls.map((c) => c[0]).sort()).toEqual(['_company', 'ALY', '~me'].sort())
    expect(current()).toEqual([])
    expect(rows()).toEqual([t.company, 'Allye', t.personal])
  })

  it('renders IDENTICAL DOMs for a missing and an unreadable space, and never fetches either', async () => {
    const missing = setup('/kb?space=GHOST')
    await screen.findByRole('treeitem', { name: 'Allye' })
    await waitFor(() => expect(svc.tree).toHaveBeenCalledTimes(3))
    await screen.findAllByText('1')
    const missingHtml = withoutGeneratedIds(screen.getByRole('complementary').outerHTML)
    missing.unmount()
    svc.tree.mockClear()
    const unreadable = setup('/kb?space=SECRET')
    await screen.findByRole('treeitem', { name: 'Allye' })
    await waitFor(() => expect(svc.tree).toHaveBeenCalledTimes(3))
    await screen.findAllByText('1')
    expect(withoutGeneratedIds(screen.getByRole('complementary').outerHTML)).toBe(missingHtml)
    unreadable.unmount()
    expect(missingHtml).not.toMatch(/GHOST|SECRET|Hidden/)
    expect(svc.tree).not.toHaveBeenCalledWith('GHOST', expect.anything())
    expect(svc.tree).not.toHaveBeenCalledWith('SECRET', expect.anything())
  })

  it('shows a skeleton while the spaces load and a retryable error when they fail', async () => {
    svc.spaces.mockReturnValueOnce(new Promise(() => {}))
    const loading = setup('/kb', 'ALY')
    expect(await screen.findByRole('status', { name: kbStrings.shell.loading })).toBeInTheDocument()
    loading.unmount()
    svc.spaces.mockRejectedValueOnce(kbCodedError('boom', 500))
    setup('/kb', 'ALY')
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByRole('button', { name: /try again|retry/i })).toBeInTheDocument()
    svc.spaces.mockResolvedValue(SPACES)
    await userEvent.click(within(alert).getByRole('button', { name: /try again|retry/i }))
    await screen.findByRole('treeitem', { name: 'Allye' })
  })
})

describe('KbSidebar entries and actions', () => {
  it('submits the pane search box to /kb/search', async () => {
    setup('/kb/ALY', 'ALY')
    await screen.findByRole('treeitem', { name: 'A' })
    await userEvent.type(screen.getByRole('searchbox', { name: paneStrings.search.label }), 'notes{Enter}')
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/search?q=notes&space=ALY')
  })

  it('opens the create dialog for the current space from New note', async () => {
    setup('/kb/ALY', 'ALY')
    await screen.findByRole('treeitem', { name: 'A' })
    await userEvent.click(screen.getByRole('button', { name: paneStrings.tree.newPage }))
    expect(JSON.parse(screen.getByTestId('dialog').textContent ?? 'null')).toEqual({
      kind: 'create',
      spaceKey: 'ALY',
      parentId: null,
    })
  })

  it('shows the footer Trash only with write, linking the selected space; no Templates entry in the pane', async () => {
    const writer = setup('/kb/ALY', 'ALY')
    await screen.findByRole('treeitem', { name: 'A' })
    expect(await footer().findByRole('link', { name: paneStrings.footer.trash })).toHaveAttribute('href', '/kb/trash/ALY')
    expect(screen.queryByRole('button', { name: kbStrings.create.templatesLabel })).not.toBeInTheDocument()
    writer.unmount()
    setup('/kb/ALY', 'ALY', { read: true, write: false, delete: false })
    await screen.findByRole('treeitem', { name: 'A' })
    expect(footer().queryByRole('link', { name: paneStrings.footer.trash })).not.toBeInTheDocument()
  })

  it('links the company trash with its encoded key', async () => {
    setup('/kb/_company', '_company')
    expect(await footer().findByRole('link', { name: paneStrings.footer.trash })).toHaveAttribute('href', '/kb/trash/_company')
  })

  it('hides and forgets a stored entry whose page answers 200 with deleted_at set (trashed elsewhere)', async () => {
    localStorage.setItem('allye:kb:favourites:t1:u1', JSON.stringify(['abcdefghij']))
    localStorage.setItem('allye:kb:recent:t1:u1', JSON.stringify(['klmnopqrst']))
    svc.getPage.mockImplementation((id: string) =>
      Promise.resolve(
        makeKbPage({ short_id: id, title: 'Trashed elsewhere', url_path: `/kb/ALY/trashed-${id}`, deleted_at: '2026-10-17T10:00:00Z' }),
      ),
    )
    await setupRoot()
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('allye:kb:favourites:t1:u1') ?? '[]')).toEqual([])
      expect(JSON.parse(localStorage.getItem('allye:kb:recent:t1:u1') ?? '[]')).toEqual([])
    })
    expect(screen.queryByRole('link', { name: 'Trashed elsewhere' })).not.toBeInTheDocument()
  })
})
