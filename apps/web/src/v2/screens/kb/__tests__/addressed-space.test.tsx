import type { ReactNode } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import type { KbSpace } from '@/types/kb.types'
import { KbHome } from '../KbHome'
import { KbPane } from '../KbPane'
import { KbSpaceHome } from '../KbSpaceHome'
import { KbDialogProvider, useKbDialogs, type KbDialogRequest } from '../dialog-store'
import { KbDialogHost } from '../dialogs/KbDialogHost'
import { kbDialogStrings } from '../dialogs/strings'
import { kbHomeStrings } from '../kb-home-state'
import { KB_EMPTY_SHELL, KbShellContext } from '../kb-shell-context'
import { kbWrapper, makeKbSpace, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd, treeAnswers } from './harness'

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => auth.current,
  useOptionalAuth: () => auth.current,
}))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return {
    ...actual,
    kbService: {
      spaces: vi.fn(),
      tree: vi.fn(),
      getPage: vi.fn(),
      createPage: vi.fn(),
      capture: vi.fn(),
      copyPage: vi.fn(),
      movePage: vi.fn(),
      deletePage: vi.fn(),
    },
  }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar
const NOT_FOUND = kbStrings.shell.notFoundTitle
const TEAM_A = 'team-a'
const TEAM_B = 'team-b'
const originalMatchMedia = window.matchMedia

const COMPANY = makeKbSpace({ id: 's-co', space_kind: 'company', key: '_company', name: null, project_id: null, project_key: null })
const PERSONAL = makeKbSpace({ id: 's-me', space_kind: 'personal', key: '~me', name: null, project_id: null, project_key: null })
const ALLYE = makeKbSpace({ id: 's-aly', key: 'ALY', name: 'Allye' })
const SHOP_SPACE = makeKbSpace({ id: 's-bea', key: 'SHO', name: 'Shop', project_id: 'proj-bea', project_key: 'SHO' })
const SECRET = makeKbSpace({
  id: 's-sec',
  key: 'SEC',
  name: 'Hidden',
  project_id: 'proj-sec',
  project_key: 'SEC',
  capabilities: { read: false, write: false, delete: false },
})
/** Project spaces per team: the mocked API filters by `team_id`; without it, every space the caller may list. */
const PROJECTS: Record<string, KbSpace[]> = { [TEAM_A]: [ALLYE], [TEAM_B]: [SHOP_SPACE, SECRET] }
const answerSpaces = async (query?: { team_id?: string }): Promise<KbSpace[]> => [
  COMPANY,
  ...(query?.team_id ? (PROJECTS[query.team_id] ?? []) : [ALLYE, SHOP_SPACE, SECRET]),
  PERSONAL,
]
const TREES = {
  ALY: makeKbTree([makeKbTreeNode('aly', { title: 'Allye root', url_path: '/kb/ALY/aly-alyxxxxxxx' })]),
  SHO: makeKbTree([makeKbTreeNode('bea', { title: 'Shop root', url_path: '/kb/SHO/bea-beaxxxxxxx' })]),
  _company: makeKbTree([]),
  '~me': makeKbTree([]),
}

function Where() {
  return <output data-testid="path">{useLocation().pathname}</output>
}

function Show({ request }: { request: KbDialogRequest }) {
  const { show } = useKbDialogs()
  return <button onClick={() => show(request)}>probe-show</button>
}

/** The KB frame the screens read: shell value (open space), dialog store and host, confirm provider. */
function renderKb(path: string, spaceKey: string | null, children: ReactNode) {
  const client = makeQueryClient()
  const Wrapper = kbWrapper(path, client)
  render(
    <Wrapper>
      <ConfirmProvider>
        <KbDialogProvider>
          <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey }}>
            {children}
            <KbDialogHost />
          </KbShellContext.Provider>
        </KbDialogProvider>
        <Where />
      </ConfirmProvider>
    </Wrapper>,
  )
  return client
}

const spacesCalls = () => svc.spaces.mock.calls
const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
/** The space rows of the tree pane, in order (ALY-253: one depth-0 row per listed space). */
const spaceRows = () =>
  within(pane())
    .getAllByRole('treeitem')
    .filter((el) => el.getAttribute('aria-level') === '1')
    .map((el) => el.getAttribute('aria-label'))
const isCurrent = (name: string) => {
  const row = within(pane()).getByRole('treeitem', { name })
  return row.getAttribute('aria-current') === 'page' || row.getAttribute('aria-selected') === 'true'
}
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)))

let restoreViewport: () => void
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
  stubMediaMd(true)
  auth.current = { ...roleAuth('member'), user: { id: 'u1' }, tenant: { id: 't1' } }
  svc.spaces.mockReset().mockImplementation(answerSpaces)
  svc.tree.mockReset().mockImplementation(treeAnswers(TREES))
  svc.getPage.mockReset()
})
afterEach(() => vi.clearAllMocks())

describe("KB spaces list is the selected team's (ALY-156 AC-05)", () => {
  it("requests the selected team under a key that carries it: company and personal listed, never another team's project spaces; a switch refetches", async () => {
    teamScopeStore.setReady(TEAM_A, true)
    const client = renderKb('/kb', null, <KbPane />)
    await screen.findByRole('treeitem', { name: 'Allye' })
    expect(spaceRows()).toEqual([t.company, 'Allye', t.personal])
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }]])
    expect(client.getQueryData(queryKeys.kb.spaces(TEAM_A))).toBeDefined()
    expect(client.getQueryData(queryKeys.kb.spaces())).toBeUndefined()

    act(() => teamScopeStore.setReady(TEAM_B, true))
    await screen.findByRole('treeitem', { name: 'Shop' })
    expect(spaceRows()).toEqual([t.company, 'Shop', t.personal])
    expect(screen.queryByRole('treeitem', { name: 'Allye' })).toBeNull()
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }], [{ team_id: TEAM_B }]])
    expect(client.getQueryData(queryKeys.kb.spaces(TEAM_B))).toBeDefined()
  })
})

describe('a KB space of another team stays rendered (ALY-156 BR-06, AC-18, D-06, D-11)', () => {
  it('opened by link under team A, a team B space renders in the sidebar as the current space with its tree', async () => {
    teamScopeStore.setReady(TEAM_A, true)
    renderKb('/kb/SHO', 'SHO', <KbPane />)
    expect(await screen.findByRole('treeitem', { name: /Shop root/ })).toBeInTheDocument()
    expect(isCurrent('Shop')).toBe(true)
    expect(screen.queryByText(NOT_FOUND)).toBeNull()
    expect(svc.tree).toHaveBeenCalledWith('SHO', {})
    // Every listed space is loaded (ALY-253 AC-02); Personal is listed, never the current space.
    expect(isCurrent(t.personal)).toBe(false)
    // The scoped list, then ONE unscoped request for the missing space.
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }], []])
  })

  it('opened by link under team A, the space home of a team B space lists its pages', async () => {
    teamScopeStore.setReady(TEAM_A, true)
    renderKb('/kb/SHO', 'SHO', <KbSpaceHome spaceKey="SHO" spaceParam={null} />)
    const region = await screen.findByRole('region', { name: t.sectionLabel('Shop') })
    expect(within(region).getByRole('link', { name: /Shop root/ })).toHaveAttribute('href', '/kb/SHO/bea-beaxxxxxxx')
    expect(screen.queryByText(NOT_FOUND)).toBeNull()
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }], []])
  })

  it('the KB home with ?space= of a team B space renders it (its card included), not not-found', async () => {
    teamScopeStore.setReady(TEAM_A, true)
    renderKb('/kb?space=SHO', null, <KbHome spaceParam="SHO" />)
    const region = await screen.findByRole('region', { name: kbHomeStrings.spaces })
    expect(within(region).getByRole('link', { name: kbHomeStrings.spaceCard('Shop') })).toHaveAttribute('href', '/kb/SHO')
    expect(screen.queryByText(NOT_FOUND)).toBeNull()
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }], []])
  })

  it('switching team while it is open keeps it rendered: no navigation, no not-found while the merge loads, one merge for every reader', async () => {
    let releaseAll: (spaces: KbSpace[]) => void = () => undefined
    svc.spaces.mockImplementation((query) =>
      query?.team_id ? answerSpaces(query) : new Promise<KbSpace[]>((resolve) => (releaseAll = resolve)),
    )
    teamScopeStore.setReady(TEAM_B, true)
    renderKb(
      '/kb/SHO',
      'SHO',
      <>
        <KbPane />
        <KbSpaceHome spaceKey="SHO" spaceParam={null} />
      </>,
    )
    await screen.findByRole('region', { name: t.sectionLabel('Shop') })
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_B }]])

    act(() => teamScopeStore.setReady(TEAM_A, true))
    await waitFor(() => expect(spacesCalls()).toEqual([[{ team_id: TEAM_B }], [{ team_id: TEAM_A }], []]))
    expect(screen.queryByText(NOT_FOUND)).toBeNull()
    expect(screen.getAllByRole('status', { name: kbStrings.shell.loading }).length).toBeGreaterThan(0)

    await act(async () => releaseAll(await answerSpaces()))
    expect(await screen.findByRole('region', { name: t.sectionLabel('Shop') })).toBeInTheDocument()
    await waitFor(() => expect(isCurrent('Shop')).toBe(true))
    expect(screen.queryByText(NOT_FOUND)).toBeNull()
    expect(screen.getByTestId('path')).toHaveTextContent('/kb/SHO')
    expect(spacesCalls()).toHaveLength(3)
  })

  it('the create dialog offers the addressed team B space, checked', async () => {
    teamScopeStore.setReady(TEAM_A, true)
    renderKb('/kb/SHO', 'SHO', <Show request={{ kind: 'create', spaceKey: 'SHO', parentId: null }} />)
    await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
    const dialog = await screen.findByRole('dialog', { name: kbDialogStrings.create.prompt })
    const group = await within(dialog).findByRole('radiogroup', { name: kbDialogStrings.create.spaceLabel })
    expect(within(group).getByRole('radio', { name: 'Shop' })).toBeChecked()
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }], []])
  })

  it("the copy dialog of a page in a team B space offers that space among the targets", async () => {
    teamScopeStore.setReady(TEAM_A, true)
    renderKb('/kb/SHO/bea-beaxxxxxxx', 'SHO', <Show request={{ kind: 'copy', pageId: 'bea', title: 'Shop root', personal: false }} />)
    await userEvent.click(screen.getByRole('button', { name: 'probe-show' }))
    const dialog = await screen.findByRole('dialog', { name: kbStrings.personal.dialogTitle })
    const group = await within(dialog).findByRole('radiogroup', { name: kbStrings.personal.targetLegend })
    const names = within(group)
      .getAllByRole('radio')
      .map((radio) => radio.getAttribute('aria-label') ?? radio.textContent)
    expect(names).toEqual([t.company, 'Allye', 'Shop', t.personal])
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }], []])
  })

  it.each([
    ['an unknown', 'GHOST'],
    ['an unreadable', 'SEC'],
  ])('%s space is still not-found, after exactly one merge request', async (_label, key) => {
    teamScopeStore.setReady(TEAM_A, true)
    renderKb(
      `/kb/${key}`,
      key,
      <>
        <KbPane />
        <KbSpaceHome spaceKey={key} spaceParam={null} />
      </>,
    )
    // The main region is the not-found view; the pane lists the readable spaces only, with no row for it.
    expect(await screen.findAllByText(NOT_FOUND)).toHaveLength(1)
    await screen.findByRole('treeitem', { name: 'Allye' })
    expect(spaceRows()).toEqual([t.company, 'Allye', t.personal])
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }], []])
    expect(svc.tree).not.toHaveBeenCalledWith(key, expect.anything())
  })

  it('sends no merge request when the scoped list already has the addressed space', async () => {
    teamScopeStore.setReady(TEAM_A, true)
    renderKb(
      '/kb/ALY',
      'ALY',
      <>
        <KbPane />
        <KbSpaceHome spaceKey="ALY" spaceParam={null} />
      </>,
    )
    await screen.findByRole('region', { name: t.sectionLabel('Allye') })
    await settle()
    expect(spacesCalls()).toEqual([[{ team_id: TEAM_A }]])
  })
})
