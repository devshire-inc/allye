import type { ReactNode } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes, useLocation } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { drainVirtualizer, installViewport } from '@v2/ui/__tests__/virtual-viewport'
import { AuthProvider, useAuth } from '@/contexts/auth.context'
import { kbService } from '@/services/kb.service'
import { kbStrings } from '@/lib/kb-strings'
import type { KbSearchHit, KbSearchQuery, KbSpace } from '@/types/kb.types'
import { KbSearch } from '../KbSearch'
import { KbPane } from '../KbPane'
import { KbSpaceHome } from '../KbSpaceHome'
import { KbDialogProvider } from '../dialog-store'
import { KB_EMPTY_SHELL, KbShellContext } from '../kb-shell-context'
import { kbWrapper, makeKbSpace, makeKbTree, makeKbTreeNode, makeQueryClient, stubMediaMd } from './harness'

/**
 * ALY-156 v2 KB proof under the REAL AuthProvider and its real switchTeam (store write, cache wipe,
 * removeQueries/invalidateQueries): BR-06, AC-18 and D-11 for an addressed space, AC-13 for search. Only
 * the services are mocked, as a fake server that answers per team and records every call together with
 * the X-Team-Id source (`allye_current_team_id`) at the moment of the call.
 */

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/services/api', () => ({
  default: { get: mocks.get, post: mocks.post },
  setOnTokenRefreshCallback: vi.fn(),
}))
vi.mock('@/lib/sse-service', () => ({ sseService: { connect: vi.fn(), disconnect: vi.fn() } }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }))
vi.mock('@/services/kb.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/kb.service')>()
  return { ...actual, kbService: { spaces: vi.fn(), tree: vi.fn(), getPage: vi.fn(), search: vi.fn() } }
})

const svc = vi.mocked(kbService)
const t = kbStrings.sidebar
const NOT_FOUND = kbStrings.shell.notFoundTitle
const A = 'team-a'
const B = 'team-b'
const originalMatchMedia = window.matchMedia

// ── Fake server ─────────────────────────────────────────────────────────────────────────────────────

interface Call {
  op: string
  sent: unknown
  /** `allye_current_team_id` when the call was made: the X-Team-Id the real api would send. */
  header: string | null
}

let log: Call[] = []
const holds = new Map<string, Promise<void>>()

function record(op: string, sent: unknown) {
  log.push({ op, sent, header: localStorage.getItem('allye_current_team_id') })
}

/** Holds the next answer of `key` (`spaces:team-b`, `spaces:*`, `search:team-a`) until released. */
function hold(key: string): () => void {
  let release!: () => void
  holds.set(key, new Promise<void>((resolve) => (release = resolve)))
  return release
}

async function gate(key: string) {
  const held = holds.get(key)
  if (!held) return
  holds.delete(key)
  await held
}

const COMPANY = makeKbSpace({ id: 's-co', space_kind: 'company', key: '_company', name: null, project_id: null, project_key: null })
const PERSONAL = makeKbSpace({ id: 's-me', space_kind: 'personal', key: '~me', name: null, project_id: null, project_key: null })
const ALLYE = makeKbSpace({ id: 's-aly', key: 'ALY', name: 'Allye' })
const SHOP_SPACE = makeKbSpace({ id: 's-bea', key: 'SHO', name: 'Shop', project_id: 'proj-bea', project_key: 'SHO' })
/** Project spaces per team; without `team_id`, every space the user may list. */
const PROJECTS: Record<string, KbSpace[]> = { [A]: [ALLYE], [B]: [SHOP_SPACE] }
const TREES = {
  ALY: makeKbTree([makeKbTreeNode('aly', { title: 'Allye root', url_path: '/kb/ALY/aly-alyxxxxxxx' })]),
  SHO: makeKbTree([makeKbTreeNode('bea', { title: 'Shop root', url_path: '/kb/SHO/bea-beaxxxxxxx' })]),
  _company: makeKbTree([]),
  '~me': makeKbTree([]),
}

function hit(team: string, overrides: Partial<KbSearchHit>): KbSearchHit {
  return {
    id: `hit-${team}`,
    short_id: 'abcdefghij',
    url_path: '/kb/ALY/release-abcdefghij',
    space_kind: 'project',
    space_key: 'ALY',
    title: 'Release',
    stale: false,
    breadcrumb: 'Release',
    heading_path: [],
    snippet: 'Release notes',
    rank: 1,
    mode: 'fts',
    ...overrides,
  } as KbSearchHit
}
const HITS: Record<string, KbSearchHit[]> = {
  [A]: [hit(A, { title: 'Release notes of team A' })],
  [B]: [hit(B, { title: 'Release notes of team B', short_id: 'bcdefghijk', url_path: '/kb/SHO/release-bcdefghijk', space_key: 'SHO' })],
}

function profile() {
  return {
    user: { id: 'u1', name: 'User', email: 'user@example.com' },
    tenant: { id: 't1', name: 'Tenant', type: 'org' },
    teams: [A, B].map((id) => ({ id, name: id, role: 'member' })),
    team: { id: A, name: A },
    permissions: roleAuth('member').permissions,
  }
}

function serve() {
  mocks.get.mockImplementation(async (url: string) => {
    record(`GET ${url}`, undefined)
    if (url === '/api/auth/profile') return { data: { data: profile() } }
    throw new Error(`unexpected GET ${url}`)
  })
  mocks.post.mockImplementation(async (url: string, body: unknown) => {
    record(`POST ${url}`, body)
    return { data: {} }
  })
  svc.spaces.mockImplementation(async (query?: { team_id?: string }) => {
    record('kb.spaces', query)
    await gate(`spaces:${query?.team_id ?? '*'}`)
    const projects = query?.team_id ? (PROJECTS[query.team_id] ?? []) : [ALLYE, SHOP_SPACE]
    return [COMPANY, ...projects, PERSONAL]
  })
  svc.tree.mockImplementation(async (key: string) => {
    record('kb.tree', key)
    const tree = TREES[key as keyof typeof TREES]
    if (!tree) throw new Error(`no tree ${key}`)
    return tree
  })
  svc.search.mockImplementation(async (query: KbSearchQuery) => {
    record('kb.search', query)
    await gate(`search:${query.team_id ?? '*'}`)
    return query.team_id ? (HITS[query.team_id] ?? []) : [...HITS[A], ...HITS[B]]
  })
}

const sent = (op: string, from = 0) => log.slice(from).filter((c) => c.op === op).map((c) => c.sent)
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)))

/** No call made from `from` on names `other` anywhere, and each went out with `team` as the X-Team-Id source. */
function expectOnlyTeamSince(from: number, team: string, other: string) {
  const after = log.slice(from)
  expect(after.length).toBeGreaterThan(0)
  for (const call of after) {
    expect(JSON.stringify(call.sent ?? null), call.op).not.toContain(`"${other}"`)
    expect(call.header, call.op).toBe(team)
  }
}

/** Whether `text` is ever rendered from now on, even for a single commit (added nodes keep their text once removed). */
function watchFor(text: string) {
  let seen = false
  const check = (value: string | null | undefined) => {
    if (value?.includes(text)) seen = true
  }
  const scan = (records: MutationRecord[]) => {
    for (const r of records) {
      // A text node's previous value covers a text that flashed and was replaced before this scan.
      if (r.type === 'characterData') {
        check(r.oldValue)
        check(r.target.textContent)
      }
      r.addedNodes.forEach((node) => check(node.textContent))
    }
  }
  const observer = new MutationObserver(scan)
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, characterDataOldValue: true })
  return {
    seen: () => {
      scan(observer.takeRecords())
      return seen
    },
    stop: () => observer.disconnect(),
  }
}

// ── Harness ─────────────────────────────────────────────────────────────────────────────────────────

const handles: { switchTeam?: (teamId: string) => void } = {}
const paths: string[] = []

function Capture() {
  handles.switchTeam = useAuth().switchTeam
  paths.push(useLocation().pathname)
  return null
}

const switchTeam = (teamId: string) => act(async () => handles.switchTeam?.(teamId))

/** The KB frame under the real provider: shell value (open space), dialog store, confirm provider. */
function renderUnderAuth(path: string, spaceKey: string | null, children: ReactNode) {
  const Wrapper = kbWrapper(path, makeQueryClient())
  render(
    <Wrapper>
      <AuthProvider>
        <ConfirmProvider>
          <KbDialogProvider>
            <KbShellContext.Provider value={{ ...KB_EMPTY_SHELL, spaceKey }}>{children}</KbShellContext.Provider>
          </KbDialogProvider>
        </ConfirmProvider>
        <Capture />
      </AuthProvider>
    </Wrapper>,
  )
}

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
  localStorage.setItem('access_token', 'token-1')
  localStorage.setItem('allye_current_team_id', A)
  stubMediaMd(true)
  log = []
  paths.length = 0
  holds.clear()
  vi.clearAllMocks()
  serve()
})
afterEach(() => {
  localStorage.clear()
})

// ── (6) Addressed space ─────────────────────────────────────────────────────────────────────────────

describe('a KB space of team B opened under team A stays rendered across switches (BR-06, AC-18, D-11)', () => {
  const pane = () => screen.getByRole('complementary', { name: kbStrings.shell.sidebarLabel })
  const current = () =>
    within(pane())
      .queryAllByRole('treeitem')
      .filter((el) => el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true')
      .map((el) => el.getAttribute('aria-label'))
  /** The tree pane keeps the addressed space selected and expanded across a switch: nothing to re-open (ALY-253). */
  const shopIsOpen = async () => {
    expect(await screen.findByRole('region', { name: t.sectionLabel('Shop') })).toBeInTheDocument()
    expect(await within(pane()).findByRole('treeitem', { name: /Shop root/ })).toBeInTheDocument()
    expect(current()).toEqual(['Shop'])
  }

  it('renders in the sidebar and space home, with no navigation, no not-found and no Personal fallback', async () => {
    const notFound = watchFor(NOT_FOUND)
    renderUnderAuth(
      '/kb/SHO',
      'SHO',
      <>
        <KbPane />
        <KbSpaceHome spaceKey="SHO" spaceParam={null} />
      </>,
    )

    // Opened by link under A: A's list lacks it, so one unscoped request merges it.
    await shopIsOpen()
    expect(sent('kb.spaces')).toEqual([{ team_id: A }, undefined])

    // A → B: the space is now the selected team's own; loading meanwhile, never not-found.
    const releaseB = hold(`spaces:${B}`)
    const toB = log.length
    await switchTeam(B)
    await waitFor(() => expect(sent('kb.spaces', toB)).toEqual([{ team_id: B }]))
    expect(screen.getAllByRole('status', { name: kbStrings.shell.loading }).length).toBeGreaterThan(0)
    await act(async () => releaseB())
    await shopIsOpen()
    await settle()
    expect(sent('kb.spaces', toB)).toEqual([{ team_id: B }])
    expectOnlyTeamSince(toB, B, A)

    // B → A while it is open: another team's space again, merged again; loading meanwhile, never not-found.
    const releaseMerge = hold('spaces:*')
    const toA = log.length
    await switchTeam(A)
    await waitFor(() => expect(sent('kb.spaces', toA)).toEqual([{ team_id: A }, undefined]))
    expect(screen.getAllByRole('status', { name: kbStrings.shell.loading }).length).toBeGreaterThan(0)
    await act(async () => releaseMerge())
    await shopIsOpen()
    await settle()
    expect(sent('kb.spaces', toA)).toEqual([{ team_id: A }, undefined])
    expectOnlyTeamSince(toA, A, B)

    expect(notFound.seen()).toBe(false)
    notFound.stop()
    expect(new Set(paths)).toEqual(new Set(['/kb/SHO']))
    // Every listed space's tree is loaded (ALY-253 AC-02); Personal is listed, never the current space.
    expect(new Set(sent('kb.tree'))).toEqual(new Set(['_company', 'ALY', 'SHO', '~me']))
    expect(current()).toEqual(['Shop'])
  })
})

// ── (7) Search ──────────────────────────────────────────────────────────────────────────────────────

describe("KB search shows no previous-team results while the new team's search loads (AC-13)", () => {
  const BASE = { q: 'release', include_personal: true, limit: 20 }
  const A_TITLE = 'Release notes of team A'
  const B_TITLE = 'Release notes of team B'

  function renderSearch() {
    renderUnderAuth(
      '/kb/search?q=release',
      null,
      <Routes>
        <Route path="/kb/search" element={<KbSearch spaceParam={null} />} />
      </Routes>,
    )
  }

  it.each(['settled', 'in flight'] as const)("with A's search %s at the switch", async (stage) => {
    const releaseA = stage === 'in flight' ? hold(`search:${A}`) : null
    const anyA = watchFor(A_TITLE)
    renderSearch()
    await waitFor(() => expect(sent('kb.search')).toEqual([{ ...BASE, team_id: A }]))
    if (stage === 'settled') expect(await screen.findByRole('link', { name: A_TITLE })).toBeInTheDocument()
    const fromSwitch = watchFor(A_TITLE)

    const releaseB = hold(`search:${B}`)
    const from = log.length
    await switchTeam(B)
    await waitFor(() => expect(sent('kb.search', from)).toEqual([{ ...BASE, team_id: B }]))
    if (releaseA) await act(async () => releaseA())
    await settle()
    expect(screen.queryByText(A_TITLE)).toBeNull()
    expect(screen.getByRole('status', { name: kbStrings.search.searching })).toBeInTheDocument()

    await act(async () => releaseB())
    expect(await screen.findByRole('link', { name: B_TITLE })).toBeInTheDocument()
    await settle()
    expect(screen.queryByText(A_TITLE)).toBeNull()
    expect(fromSwitch.seen()).toBe(false)
    // A late A answer never shows at all.
    expect(anyA.seen()).toBe(stage === 'settled')
    fromSwitch.stop()
    anyA.stop()

    expect(sent('kb.search', from)).toEqual([{ ...BASE, team_id: B }])
    expect(log.slice(from).map((c) => c.op)).toEqual(['POST /api/auth/switch-team', 'kb.search'])
    expectOnlyTeamSince(from, B, A)
    expect(new Set(paths)).toEqual(new Set(['/kb/search']))
  })
})
