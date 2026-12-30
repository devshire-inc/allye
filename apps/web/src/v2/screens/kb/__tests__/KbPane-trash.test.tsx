import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbCapabilities, KbTrashItem, KbTreeNode } from '@/types/kb.types'
import { KbLayout } from '../KbLayout'
import { KbTrash } from '../KbTrash'
import { kbExpansion, kbPaneState } from '../kb-pane-state'
import { parseKbLocation } from '../kb-location'
import type { KbResolveState } from '../useKbResolve'
import { paneStrings } from '../pane-strings'
import { FULL_CAPS, makeKbPage, makeKbSpaceSet, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd, kbWrapper } from './harness'

// ALY-253.3 (AC-10, AC-27, D-21): the trash is the main region's (KbTrash); the pane keeps the tree, its footer
// Trash entry follows the selected space, and a Restore reveals the page in the tree.

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({
  useSearchMembers: () => ({ users: [{ id: 'u9', name: 'Ana Souza' }], isLoading: false }),
}))
vi.mock('sonner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('sonner')>()
  return { ...actual, toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), info: vi.fn() }) }
})
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), trash: vi.fn(), restorePage: vi.fn() },
  }
})

const svc = vi.mocked(kbService)
const ft = paneStrings.footer

const NODES: KbTreeNode[] = [
  makeKbTreeNode('f1', { has_children: true, position: 'a0' }),
  makeKbTreeNode('b', { position: 'a1' }),
  makeKbTreeNode('c1', { parent_id: 'f1', position: 'a0' }),
]
const WITHOUT_C1 = NODES.filter((n) => n.id !== 'c1')
const trashed = (over: Partial<KbTrashItem> = {}): KbTrashItem => ({
  id: 'c1',
  short_id: 'k7Xp3mQ9ab',
  url_path: NODES[2].url_path,
  space_kind: 'project',
  title: 'Old plan',
  parent_id: 'f1',
  deleted_at: '2026-10-01T10:00:00Z',
  deleted_by: 'u9',
  delete_batch_id: 'b1',
  ...over,
})

function Where() {
  const { pathname } = useLocation()
  return <output data-testid="where">{pathname}</output>
}

/** What `KbScreen` does for the trash and page routes. */
function Live() {
  const { pathname, search } = useLocation()
  const loc = parseKbLocation(pathname, search)
  const node = NODES.find((n) => n.url_path === pathname)
  const page = node ? makeKbPage({ id: node.id, short_id: node.short_id, url_path: node.url_path, title: node.title, parent_id: node.parent_id }) : null
  const state: KbResolveState = {
    status: 'ready',
    error: null,
    refetch: () => {},
    spaceKey: loc.kind === 'trash' || loc.kind === 'space' || loc.kind === 'page' ? loc.spaceKey : null,
    page,
    capabilities: FULL_CAPS,
    canonicalPath: page?.url_path ?? null,
  }
  return (
    <KbLayout state={state}>{loc.kind === 'trash' ? <KbTrash spaceKey={loc.spaceKey} spaceParam={null} /> : <p>elsewhere</p>}</KbLayout>
  )
}

function mount(path: string) {
  const Wrapper = kbWrapper(path, makeQueryClient())
  return render(
    <Wrapper>
      <ConfirmProvider>
        <Live />
        <Where />
      </ConfirmProvider>
    </Wrapper>,
  )
}

const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
const main = () => screen.getByRole('region', { name: kbStrings.shell.mainLabel })
const trashEntry = () => within(within(pane()).getByRole('navigation', { name: ft.label })).queryByRole('link', { name: ft.trash })
const findItem = (name: string) => within(pane()).findByRole('treeitem', { name })

let restoreViewport: () => void
const originalMatchMedia = window.matchMedia
beforeAll(() => {
  restoreViewport = installViewport({ height: 480 })
})
afterAll(async () => {
  await drainVirtualizer()
  restoreViewport()
  window.matchMedia = originalMatchMedia
})
beforeEach(() => {
  localStorage.clear()
  kbExpansion.collapseAll(['_company', 'ALY', '~me'])
  stubMediaMd(true)
  teamScopeStore.reset()
  kbPaneState.reset()
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockResolvedValue(makeKbSpaceSet())
  svc.tree.mockReset().mockImplementation(async (key: string) => (key === 'ALY' ? makeKbTree(NODES) : makeKbTree([])))
  svc.getPage.mockReset().mockResolvedValue(makeKbPage())
  svc.trash.mockReset().mockResolvedValue({ space_id: 's1', items: [trashed()] })
  svc.restorePage.mockReset().mockResolvedValue({ id: 'c1', restored_count: 1, delete_batch_id: 'b1' } as never)
})
afterEach(() => {
  teamScopeStore.reset()
  kbPaneState.reset()
  vi.clearAllMocks()
})

describe('KbPane and the trash route', () => {
  it('the trash route keeps the tree in the pane while the main region shows the trash', async () => {
    mount('/kb/trash/ALY')
    expect(await within(main()).findByText('Old plan')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('trash_')
    expect(await findItem('Allye')).toBeInTheDocument()
    expect(within(pane()).queryByText('Old plan')).not.toBeInTheDocument()
    expect(within(pane()).queryByRole('group', { name: 'Trash level' })).not.toBeInTheDocument()
  })

  it('marks the footer Trash entry current and keeps it a real link to the trash route', async () => {
    mount('/kb/ALY')
    await findItem('F1')
    await userEvent.click(trashEntry()!)
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/trash/ALY')
    await waitFor(() => expect(trashEntry()).toHaveAttribute('aria-current', 'page'))
    expect(trashEntry()).toHaveAttribute('href', '/kb/trash/ALY')
  })

  it('the footer Trash entry is not marked current on the space list', async () => {
    mount('/kb/ALY')
    await findItem('F1')
    await waitFor(() => expect(trashEntry()).toHaveAttribute('href', '/kb/trash/ALY'))
    expect(trashEntry()).not.toHaveAttribute('aria-current')
  })

  it('shows no Trash entry for a reader of the selected space (kb.space.trash-link)', async () => {
    const caps: KbCapabilities = { read: true, write: false, delete: false }
    svc.tree.mockImplementation(async () => makeKbTree(NODES, caps))
    mount('/kb/ALY')
    await findItem('F1')
    expect(trashEntry()).toBeNull()
  })

  it('Restore expands the pane to the restored page and focuses it once the refreshed tree has it, without changing the URL selection', async () => {
    let restored = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    svc.tree.mockImplementation(async (key: string) => {
      if (key !== 'ALY') return makeKbTree([])
      if (!restored) return makeKbTree(WITHOUT_C1)
      await gate // the refresh after the restore is still in flight
      return makeKbTree(NODES)
    })
    svc.restorePage.mockImplementation((async () => {
      restored = true
      return { id: 'c1', restored_count: 1, delete_batch_id: 'b1' }
    }) as never)
    mount('/kb/trash/ALY')
    await findItem('Allye')
    expect(within(pane()).getByRole('treeitem', { name: 'Allye' })).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(await screen.findByRole('button', { name: /Restore Old plan/ }))
    await waitFor(() => expect(kbPaneState.getReveal(null)).not.toBeNull())
    // the pane waits for the refreshed tree: nothing is consumed on the stale one
    await act(async () => {})
    expect(kbPaneState.getReveal(null)).not.toBeNull()
    release()
    await waitFor(() => expect(kbPaneState.getReveal(null)).toBeNull())
    const row = await findItem('C1')
    await waitFor(() => expect(row).toHaveFocus())
    expect(within(pane()).getByRole('treeitem', { name: 'Allye' })).toHaveAttribute('aria-expanded', 'true')
    expect(within(pane()).getByRole('treeitem', { name: 'F1' })).toHaveAttribute('aria-expanded', 'true')
    expect(row).not.toHaveAttribute('aria-current')
    expect(screen.getByTestId('where')).toHaveTextContent('/kb/trash/ALY')
  })
})
