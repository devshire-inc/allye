import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MATRIX_ROLES, roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbCapabilities, KbSpace, KbTrashItem } from '@/types/kb.types'
import { KbHome } from '../KbHome'
import { KbPane } from '../KbPane'
import { KbSpaceHome } from '../KbSpaceHome'
import { KbTrash } from '../KbTrash'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { kbDialogStrings } from '../dialogs/strings'
import { KbDialogProvider, useKbDialogs, type KbDialogRequest } from '../dialog-store'
import { kbHomeStrings } from '../kb-home-state'
import { KB_EMPTY_SHELL, KbShellContext } from '../kb-shell-context'
import { kbExpansion } from '../kb-pane-state'
import { paneStrings } from '../pane-strings'
import {
  KB_CAPABILITY_SETS,
  kbCodedError,
  kbWrapper,
  makeKbSpace,
  makeKbSpaceSet,
  makeKbTree,
  makeKbTreeNode,
  stubMediaMd,
  treeAnswers,
  v1Passes,
} from './harness'

// ALY-73.2 (AC-11, BR-01, BR-03, BR-04): the visible actions of the real v2 KB entry surfaces per capability set equal
// the v1 outcome recorded in the gate inventory (hand-derived table in harness.ts, never read from the v2 wrappers).

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.current, useOptionalAuth: () => auth.current }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/hooks/use-users', () => ({ useSearchMembers: () => ({ users: [], isLoading: false }) }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      spaces: vi.fn(),
      tree: vi.fn(),
      getPage: vi.fn(),
      movePage: vi.fn(),
      deletePage: vi.fn(),
      createPage: vi.fn(),
      copyPage: vi.fn(),
      capture: vi.fn(),
      trash: vi.fn(),
      restorePage: vi.fn(),
      purgePage: vi.fn(),
    },
  }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar
const SETS = KB_CAPABILITY_SETS.map((s) => [s.name, s.caps] as const)

const spacesFor = (caps: KbCapabilities): KbSpace[] => [
  makeKbSpace({ id: 's-aly', key: 'ALY', name: 'Allye', capabilities: caps }),
  makeKbSpace({ id: 's-me', space_kind: 'personal', key: '~me', name: null, project_id: null, project_key: null }),
]

const paneFooter = () =>
  within(within(screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })).getByRole('navigation', { name: paneStrings.footer.label }))
const spaceRows = () =>
  screen
    .getAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-level') === '1')
    .map((el) => el.getAttribute('aria-label'))

function Dialog() {
  const { request } = useKbDialogs()
  return <output data-testid="dialog">{request?.kind ?? ''}</output>
}

let restore: () => void
beforeAll(() => {
  restore = installViewport({ height: 480 })
})
afterAll(async () => {
  await drainVirtualizer()
  restore()
})
const originalMatchMedia = window.matchMedia
beforeEach(() => {
  localStorage.clear()
  kbExpansion.collapseAll(['_company', 'ALY', '~me'])
  stubMediaMd(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  for (const fn of Object.values(svc)) (fn as ReturnType<typeof vi.fn>).mockReset()
  svc.spaces.mockResolvedValue(makeKbSpaceSet())
  svc.restorePage.mockResolvedValue({ id: 'p1', restored_count: 1, delete_batch_id: 'b1' } as never)
})
afterEach(() => {
  window.matchMedia = originalMatchMedia
  vi.clearAllMocks()
})

describe('pane (kb.space.trash-link; templates live in the create dialog)', () => {
  it.each(SETS)('%s: the footer Trash entry follows write, New page is always offered and the pane has no Templates entry', async (name, caps) => {
    svc.spaces.mockResolvedValue(spacesFor(caps))
    svc.tree.mockImplementation(() => Promise.resolve(makeKbTree([makeKbTreeNode('a')], caps)))
    const Wrapper = kbWrapper('/kb/ALY')
    render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey: 'ALY' }}>
              <KbPane />
            </KbShellContext.Provider>
            <Dialog />
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
    await screen.findByRole('treeitem', { name: t.personal })
    const listed = v1Passes(name, 'kb.space.listed')
    if (listed) await screen.findByRole('treeitem', { name: 'A' })
    else await waitFor(() => expect(svc.tree).toHaveBeenCalled())
    // The Trash entry of the SELECTED space (Personal when the addressed one is not listed) is a write gate.
    await waitFor(() => expect(!!paneFooter().queryByRole('link', { name: paneStrings.footer.trash })).toBe(v1Passes(name, 'kb.space.trash-link')))
    expect(screen.queryByRole('button', { name: kbStrings.create.templatesLabel })).toBeNull()
    expect(!!screen.queryByRole('treeitem', { name: 'Allye' })).toBe(listed)
    if (!listed) expect(screen.queryByRole('treeitem', { name: 'A' })).toBeNull()
    expect(screen.getByRole('button', { name: paneStrings.tree.newPage })).toBeInTheDocument()
  })
})

describe('pane space rows (kb.space.listed)', () => {
  it.each(SETS)('%s: the space is a root row only when it is readable; an unreadable one is absent', async (name, caps) => {
    svc.spaces.mockResolvedValue(spacesFor(caps))
    svc.tree.mockImplementation(() => Promise.resolve(makeKbTree([makeKbTreeNode('a')], caps)))
    const Wrapper = kbWrapper('/kb')
    render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbPane />
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
    await screen.findByRole('treeitem', { name: t.personal })
    const listed = v1Passes(name, 'kb.space.listed')
    await waitFor(() => expect(spaceRows()).toEqual(listed ? ['Allye', t.personal] : [t.personal]))
    // Nothing selected: the footer Trash entry is Personal's and follows the write gate its tree grants.
    await waitFor(() => expect(svc.tree).toHaveBeenCalled())
    await waitFor(() =>
      expect(!!paneFooter().queryByRole('link', { name: paneStrings.footer.trash })).toBe(v1Passes(name, 'kb.space.trash-link')),
    )
  })
})

describe('overview entries (kb.space.empty.create, kb.page.create-child; ALY-253 AC-21, F26)', () => {
  const mountAt = (path: string, element: React.ReactNode) => {
    const Wrapper = kbWrapper(path)
    return render(
      <Wrapper>
        <KbDialogProvider>
          {element}
          <Dialog />
        </KbDialogProvider>
      </Wrapper>,
    )
  }

  it.each(SETS)('%s: New page on the space overview needs kb.space.empty.create and on the folder overview kb.page.create-child; the root overview has none; the space card needs read', async (name, caps) => {
    svc.spaces.mockResolvedValue(spacesFor(caps))
    svc.tree.mockImplementation(() =>
      Promise.resolve(makeKbTree([makeKbTreeNode('f', { has_children: true }), makeKbTreeNode('g', { parent_id: 'f' })], caps)),
    )
    const listed = v1Passes(name, 'kb.space.listed')
    const root = mountAt('/kb', <KbHome spaceParam={null} />)
    const cards = await screen.findByRole('region', { name: kbHomeStrings.spaces })
    expect(!!within(cards).queryByRole('link', { name: kbHomeStrings.spaceCard('Allye') })).toBe(listed)
    expect(screen.queryByRole('button', { name: kbHomeStrings.overview.newPage })).toBeNull()
    root.unmount()

    const space = mountAt('/kb/ALY', <KbSpaceHome spaceKey="ALY" spaceParam={null} />)
    if (!listed) {
      await screen.findByText(kbStrings.shell.notFoundTitle)
      expect(screen.queryByRole('button', { name: kbHomeStrings.overview.newPage })).toBeNull()
      return
    }
    await screen.findByRole('region', { name: kbHomeStrings.overview.insideLabel('Allye') })
    expect(!!screen.queryByRole('button', { name: kbHomeStrings.overview.newPage })).toBe(v1Passes(name, 'kb.space.empty.create'))
    space.unmount()

    mountAt('/kb/ALY?level=fxxxxxxxxx', <KbSpaceHome spaceKey="ALY" spaceParam={null} level="fxxxxxxxxx" />)
    await screen.findByRole('region', { name: kbHomeStrings.overview.insideLabel('F') })
    expect(!!screen.queryByRole('button', { name: kbHomeStrings.overview.newPage })).toBe(v1Passes(name, 'kb.page.create-child'))
  })
})

describe('space home (kb.space.empty.create)', () => {
  it.each(SETS.filter(([name]) => v1Passes(name, 'kb.space.listed')))('%s: an empty space offers New note to writers and the read-only message otherwise', async (name, caps) => {
    svc.spaces.mockResolvedValue(spacesFor(caps))
    svc.tree.mockImplementation(() => Promise.resolve(makeKbTree([], caps)))
    const Wrapper = kbWrapper('/kb/ALY')
    render(
      <Wrapper>
        <KbDialogProvider>
          <KbSpaceHome spaceKey="ALY" spaceParam={null} />
        </KbDialogProvider>
      </Wrapper>,
    )
    const canCreate = v1Passes(name, 'kb.space.empty.create')
    await screen.findByText(canCreate ? kbStrings.create.emptySpaceTitle : kbStrings.create.emptySpaceReadOnly)
    expect(!!screen.queryByRole('button', { name: t.newNoteLabel })).toBe(canCreate)
    expect(!!screen.queryByText(kbStrings.create.emptySpaceReadOnly)).toBe(!canCreate)
  })
})

describe('tree rows (kb.page.create-child, kb.tree.reorder, kb.page.copy-to-space, kb.page.delete)', () => {
  it.each(SETS.filter(([name]) => name !== 'no access'))('%s: add subpage, drag handles, copy and delete follow v1', async (name, caps) => {
    svc.tree.mockImplementation(() => Promise.resolve(makeKbTree([makeKbTreeNode('a'), makeKbTreeNode('c')], caps)))
    const Wrapper = kbWrapper('/kb/ALY')
    render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey: 'ALY' }}>
              <KbPane />
            </KbShellContext.Provider>
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
    await screen.findByRole('treeitem', { name: 'C' })
    expect(!!screen.queryByRole('button', { name: t.addSubpage('C') })).toBe(v1Passes(name, 'kb.page.create-child'))
    expect(screen.queryAllByTestId('tree-handle').length > 0).toBe(v1Passes(name, 'kb.tree.reorder'))
    await userEvent.click(screen.getByRole('button', { name: t.nodeMenu('C') }))
    const labels = within(await screen.findByRole('menu')).getAllByRole('menuitem').map((el) => el.textContent)
    expect(labels.includes(kbStrings.personal.copyAction)).toBe(v1Passes(name, 'kb.page.copy-to-space'))
    expect(labels.includes(kbStrings.trash.deleteAction)).toBe(v1Passes(name, 'kb.page.delete'))
    expect(labels).toContain(t.favourite)
  })

  it('no access: a space tree the user cannot read shows the neutral unavailable line, no node row and no node action', async () => {
    svc.tree.mockImplementation(async (key: string) => {
      if (key === 'ALY') throw kbCodedError('no', 403, 'KB_FORBIDDEN')
      return makeKbTree([])
    })
    const Wrapper = kbWrapper('/kb/ALY')
    render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey: 'ALY' }}>
              <KbPane />
            </KbShellContext.Provider>
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
    await screen.findByText(paneStrings.tree.unavailable)
    const tree = within(screen.getByRole('tree', { name: 'Allye' }))
    expect(tree.getAllByRole('treeitem').map((el) => el.getAttribute('aria-label'))).toEqual(['Allye'])
    expect(screen.queryByRole('button', { name: /subpage/i })).toBeNull()
    expect(screen.queryByRole('button', { name: paneStrings.tree.newPageIn('Allye') })).toBeNull()
  })
})

const trashItem: KbTrashItem = {
  id: 'p1',
  short_id: 'k7Xp3mQ9ab',
  url_path: '/kb/ALY/a-k7Xp3mQ9ab',
  space_kind: 'project',
  title: 'Old plan',
  parent_id: null,
  deleted_at: '2026-10-01T10:00:00Z',
  deleted_by: 'u9',
  delete_batch_id: 'b1',
}

describe('trash Restore and Delete forever (kb.space.trash-link, kb.page.delete)', () => {
  const trashed = (caps: KbCapabilities) => {
    svc.tree.mockImplementation(treeAnswers({ ALY: makeKbTree([], caps) }))
    svc.trash.mockResolvedValue({ space_id: 'space-1', items: [trashItem] })
    const Wrapper = kbWrapper('/kb/trash/ALY')
    return render(
      <Wrapper>
        <ConfirmProvider>
          <KbTrash spaceKey="ALY" spaceParam={null} />
        </ConfirmProvider>
      </Wrapper>,
    )
  }

  // Delete forever follows kb.page.delete (the space `delete` capability); Restore is offered to everyone who reaches the trash.
  it.each(SETS)('%s: Restore on every row, Delete forever only where kb.page.delete passes', async (name, caps) => {
    trashed(caps)
    await screen.findByText('Old plan')
    await waitFor(() => expect(svc.tree).toHaveBeenCalled())
    await waitFor(() =>
      expect(!!screen.queryByRole('button', { name: kbHomeStrings.trash.purgeLabel('Old plan') })).toBe(v1Passes(name, 'kb.page.delete')),
    )
    expect(screen.getByRole('button', { name: kbStrings.trash.restoreLabel.replace('{title}', 'Old plan') })).toBeInTheDocument()
  })

  it('the trash entry and Delete forever agree per set: delete without write cannot reach the trash, the deleter can purge', async () => {
    const reach = (name: string) => v1Passes(name, 'kb.space.trash-link')
    const purge = (name: string) => v1Passes(name, 'kb.page.delete')
    expect(SETS.map(([name]) => [name, reach(name), purge(name)])).toEqual([
      ['no access', false, false],
      ['read-only', false, false],
      ['writer', true, false],
      ['deleter', true, true],
      ['delete without write', false, true],
    ])
  })
})

describe('trash route when the space is unreadable (AC-16: no access reaches no Restore and no Delete forever)', () => {
  it('no access: a forbidden trash and tree is the not-found view with no Restore and no Delete forever button', async () => {
    svc.tree.mockRejectedValue(kbCodedError('no', 403, 'KB_FORBIDDEN'))
    svc.trash.mockRejectedValue(kbCodedError('no', 403, 'KB_FORBIDDEN'))
    const Wrapper = kbWrapper('/kb/trash/ALY')
    render(
      <Wrapper>
        <ConfirmProvider>
          <KbTrash spaceKey="ALY" spaceParam={null} />
        </ConfirmProvider>
      </Wrapper>,
    )
    await screen.findByText(kbStrings.shell.notFoundTitle)
    await waitFor(() => expect(svc.trash).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: kbStrings.trash.restoreLabel.replace('{title}', 'Old plan') })).toBeNull()
    expect(screen.queryByRole('button', { name: kbHomeStrings.trash.purgeLabel('Old plan') })).toBeNull()
  })
})

describe('dialogs by space capability (kb.space.empty.create, kb.page.create-child, kb.tree.reorder, kb.copy.target)', () => {
  function Probe({ request }: { request: KbDialogRequest }) {
    const { show } = useKbDialogs()
    return <button onClick={() => show(request)}>probe-show</button>
  }
  async function showDialog(request: KbDialogRequest, caps: KbCapabilities) {
    svc.tree.mockImplementation(
      treeAnswers({ ALY: makeKbTree([makeKbTreeNode('a')], caps), _company: makeKbTree([], caps), '~me': makeKbTree([], caps) }),
    )
    const Wrapper = kbWrapper('/kb/ALY')
    render(
      <Wrapper>
        <ConfirmProvider>
          <KbDialogProvider>
            <Probe request={request} />
            <KbDialogHost />
          </KbDialogProvider>
        </ConfirmProvider>
      </Wrapper>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
  }

  it.each(SETS.filter(([name]) => name !== 'no access'))('%s: the create dialog is the Composer for writers and the access notice otherwise', async (name, caps) => {
    await showDialog({ kind: 'create', spaceKey: 'ALY', parentId: null }, caps)
    const writable = v1Passes(name, 'kb.space.empty.create')
    if (writable) expect(await screen.findByRole('textbox', { name: kbDialogStrings.create.titleLabel })).toBeInTheDocument()
    else {
      expect(await screen.findByText(kbDialogStrings.create.notAllowed)).toBeInTheDocument()
      expect(screen.queryByRole('textbox', { name: kbDialogStrings.create.titleLabel })).toBeNull()
    }
  })

  it.each(SETS.filter(([name]) => name !== 'no access'))('%s: the move dialog offers Move for writers and the access notice otherwise', async (name, caps) => {
    await showDialog({ kind: 'move', pageIds: ['a'], spaceKey: 'ALY' }, caps)
    const movable = v1Passes(name, 'kb.tree.reorder')
    if (movable) expect(await screen.findByRole('button', { name: /^Move here/ })).toBeInTheDocument()
    else {
      expect(await screen.findByText(kbDialogStrings.move.notAllowed)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^Move here/ })).toBeNull()
    }
  })

  it.each(SETS.filter(([name]) => name !== 'no access'))('%s: the copy dialog offers a target space only where the tree is writable', async (name, caps) => {
    await showDialog({ kind: 'copy', pageId: 'p1', title: 'Intro', personal: false }, caps)
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(svc.tree).toHaveBeenCalled())
    const writable = v1Passes(name, 'kb.copy.target')
    await waitFor(() => expect(within(dialog).queryAllByRole('radio').length > 0).toBe(writable))
    expect(!!within(dialog).queryByText(kbStrings.personal.noWritableSpaces)).toBe(!writable)
  })
})
