import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { SkillPage } from '@/types/skills.types'

/**
 * ALY-156 integration proof (BR-04, AC-02, AC-12, AC-13): the REAL AuthProvider and its real switchTeam
 * (store write, cache wipe, removeQueries/invalidateQueries) above the real list hooks. Only the services
 * are mocked, as a fake server that answers per team and records every call together with the X-Team-Id
 * source (`allye_current_team_id`) at the moment of the call.
 */

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  tasks: vi.fn(),
  specs: vi.fn(),
  skills: vi.fn(),
}))

vi.mock('@/services/api', () => ({
  default: { get: mocks.get, post: mocks.post },
  setOnTokenRefreshCallback: vi.fn(),
}))
vi.mock('@/services/task.service', () => ({ taskService: { list: mocks.tasks } }))
vi.mock('@/services/spec.service', () => ({ specService: { list: mocks.specs } }))
vi.mock('@/services/skills.service', () => ({ skillsService: { listAuthorized: mocks.skills } }))
vi.mock('@/lib/sse-service', () => ({ sseService: { connect: vi.fn(), disconnect: vi.fn() } }))

import { AuthProvider, useAuth } from '@/contexts/auth.context'
import { setCache } from '@/lib/cache'
import { useTasks } from '@/hooks/use-tasks'
import { useSpecs } from '@/hooks/use-specs'
import { useAuthorizedSkills } from '@/hooks/use-skills'

const A = 'team-a'
const B = 'team-b'
const ONLY = 'only-team'
const PROFILE = '/api/auth/profile'
const DEFAULT_TEAM = '/api/user-settings/default-team'

// ── Fake server ─────────────────────────────────────────────────────────────────────────────────────

interface Call {
  op: string
  sent: unknown
  /** `allye_current_team_id` when the call was made: the X-Team-Id the real api would send. */
  header: string | null
}

let log: Call[] = []
/** The teams of the signed-in user, in profile order. */
let memberOf: string[] = [A, B]
let defaultTeam = A
const holds = new Map<string, Promise<void>>()

function record(op: string, sent: unknown) {
  log.push({ op, sent, header: localStorage.getItem('allye_current_team_id') })
}

/** Holds the next answer of `key` (`tasks:team-a`, `profile`, ...) until the returned release is called. */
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

/** Row ids carry their team; without `team_id` the server answers every team of the user. */
const rowsOf = (team: string) => [`${team}:row-1`, `${team}:row-2`]
const visible = (teamId: unknown) => (typeof teamId === 'string' ? [teamId] : memberOf).flatMap(rowsOf)
const teamOf = (filters: unknown) => (filters as { team_id?: string }).team_id

function profile() {
  return {
    user: { id: 'u1', name: 'User', email: 'user@example.com' },
    tenant: { id: 't1', name: 'Tenant', type: 'org' },
    teams: memberOf.map((id) => ({ id, name: id, role: 'member' })),
    team: { id: memberOf[0], name: memberOf[0] },
    permissions: ['projects:select', 'skills:select'],
  }
}

function serve() {
  mocks.get.mockImplementation(async (url: string) => {
    record(`GET ${url}`, undefined)
    if (url === PROFILE) {
      await gate('profile')
      return { data: { data: profile() } }
    }
    if (url === DEFAULT_TEAM) {
      await gate('default-team')
      return { data: { data: { team: { id: defaultTeam } } } }
    }
    throw new Error(`unexpected GET ${url}`)
  })
  mocks.post.mockImplementation(async (url: string, body: unknown) => {
    record(`POST ${url}`, body)
    return { data: {} }
  })
  const list = (op: string, svc: string) => async (filters: unknown) => {
    record(op, filters)
    await gate(`${svc}:${teamOf(filters) ?? '*'}`)
    return visible(teamOf(filters)).map((id) => ({ id }))
  }
  mocks.tasks.mockImplementation(list('tasks.list', 'tasks'))
  mocks.specs.mockImplementation(list('specs.list', 'specs'))
  mocks.skills.mockImplementation(async (filters: { team_id?: string; limit: number; offset: number }) => {
    record('skills.listAuthorized', filters)
    await gate(`skills:${filters.team_id ?? '*'}`)
    const data = visible(filters.team_id).map((id) => ({ id })) as SkillPage['data']
    return { data, total: data.length, limit: filters.limit, offset: filters.offset } satisfies SkillPage
  })
}

const sent = (op: string, from = 0) => log.slice(from).filter((c) => c.op === op).map((c) => c.sent)
const tick = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))

// ── Hooks under test ────────────────────────────────────────────────────────────────────────────────

interface Seen {
  rows: string[] | undefined
  placeholder: boolean
  pending: boolean
}

const ids = (data: unknown) => (data as { id: string }[] | undefined)?.map((row) => row.id)
const pageIds = (data: { pages: SkillPage[] } | undefined) => data?.pages.flatMap((page) => page.data.map((s) => s.id))

interface ListCase {
  name: string
  op: string
  svc: string
  /** What the hook sends with the team unset, i.e. before ALY-156. */
  before: Record<string, unknown>
  use: (sort: string) => Seen
}

const TASKS: ListCase = {
  name: 'useTasks (keepPrevious)',
  op: 'tasks.list',
  svc: 'tasks',
  before: { mine: true, sort: 'key' },
  use: (sort) => {
    const q = useTasks({ mine: true, sort }, { keepPrevious: true })
    return { rows: ids(q.data), placeholder: q.isPlaceholderData, pending: q.isPending }
  },
}
const SPECS: ListCase = {
  name: 'useSpecs (keepPrevious)',
  op: 'specs.list',
  svc: 'specs',
  before: { status: 'draft', sort: 'key' },
  use: (sort) => {
    const q = useSpecs({ status: 'draft', sort }, { keepPrevious: true })
    return { rows: ids(q.data), placeholder: q.isPlaceholderData, pending: q.isPending }
  },
}
const SKILLS: ListCase = {
  name: 'useAuthorizedSkills (infinite)',
  op: 'skills.listAuthorized',
  svc: 'skills',
  before: { scope: 'team', limit: 20, offset: 0, query: undefined, orderBy: 'updated_at' },
  use: () => {
    const q = useAuthorizedSkills({ scope: 'team', limit: 20, offset: 0 })
    return { rows: pageIds(q.data), placeholder: q.isPlaceholderData, pending: q.isPending }
  },
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

/** The hook under the real provider; every render's view is kept in `seen`. */
function renderUnderAuth(use: ListCase['use'], client = makeClient()) {
  const seen: Seen[] = []
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  )
  const view = renderHook(
    ({ sort }: { sort: string }) => {
      const { switchTeam } = useAuth()
      const now = use(sort)
      seen.push(now)
      return { switchTeam, ...now }
    },
    { wrapper, initialProps: { sort: 'key' } },
  )
  return { client, seen, ...view }
}

/** Every cached entry holding a team's rows is keyed by that team, and by no other (AC-02). */
function expectRowsOnlyUnderTheirTeam(client: QueryClient) {
  for (const query of client.getQueryCache().getAll()) {
    const data = JSON.stringify(query.state.data ?? null)
    const teams = [A, B, ONLY].filter((team) => data.includes(`"${team}:`))
    if (teams.length === 0) continue
    const keyed = JSON.stringify(query.queryKey).match(/"team_id":"([^"]+)"/)?.[1]
    expect({ key: query.queryKey, teams }).toEqual({ key: query.queryKey, teams: [keyed] })
  }
}

/** No call made from `from` on names team A anywhere, and each went out with B as the X-Team-Id source. */
function expectNothingForASince(from: number) {
  const after = log.slice(from)
  expect(after.length).toBeGreaterThan(0)
  for (const call of after) {
    expect(JSON.stringify(call.sent ?? null), call.op).not.toContain(`"${A}"`)
    expect(call.header, call.op).toBe(B)
  }
}

function signIn(storedTeam: string | null) {
  localStorage.setItem('access_token', 'token-1')
  if (storedTeam) localStorage.setItem('allye_current_team_id', storedTeam)
}

beforeEach(() => {
  localStorage.clear()
  log = []
  memberOf = [A, B]
  defaultTeam = A
  holds.clear()
  vi.clearAllMocks()
  serve()
})
afterEach(() => {
  localStorage.clear()
})

// ── (1) First request ───────────────────────────────────────────────────────────────────────────────

describe.each([TASKS, SPECS, SKILLS])('first $name request: the session team, none while pending (BR-04, D-16)', (list) => {
  it.each([
    {
      path: 'fresh profile, stored team',
      expected: A,
      arrange: () => {
        signIn(A)
        return hold('profile')
      },
    },
    {
      path: 'cached profile, stored team',
      expected: B,
      arrange: () => {
        signIn(B)
        setCache('profile_cache', profile())
        return null
      },
    },
    {
      path: 'stale stored id, default team pending',
      expected: B,
      arrange: () => {
        signIn('team-gone')
        defaultTeam = B
        return hold('default-team')
      },
    },
  ])('$path', async ({ expected, arrange }) => {
    const release = arrange()
    const { result, seen } = renderUnderAuth(list.use)

    if (release) {
      await tick()
      expect(log.filter((c) => !c.op.startsWith('GET /api/'))).toEqual([])
      expect(result.current.pending).toBe(true)
      act(() => release())
    }

    await waitFor(() => expect(result.current.rows).toEqual(rowsOf(expected)))
    // Every list request, the first included, carried the session team in the params and as X-Team-Id.
    const requests = log.filter((c) => c.op === list.op)
    expect(requests.map((c) => c.sent)).toEqual([{ ...list.before, team_id: expected }])
    expect(requests.map((c) => c.header)).toEqual([expected])
    // No render ever showed rows of another team (an unscoped answer would carry both).
    for (const view of seen) expect([undefined, rowsOf(expected)]).toContainEqual(view.rows)
  })
})

// ── (2) Late response across a switch ───────────────────────────────────────────────────────────────

describe.each([TASKS, SPECS, SKILLS])("switchTeam(A→B) with A's $name request in flight (AC-02, BR-04)", (list) => {
  it.each(['before B answers', 'after B answers'] as const)('A answers %s', async (when) => {
    signIn(A)
    const releaseA = hold(`${list.svc}:${A}`)
    const { result, seen, client } = renderUnderAuth(list.use)
    await waitFor(() => expect(sent(list.op)).toEqual([{ ...list.before, team_id: A }]))
    expect(result.current.rows).toBeUndefined()

    const releaseB = when === 'before B answers' ? hold(`${list.svc}:${B}`) : null
    const from = log.length
    const fromRender = seen.length
    await act(async () => result.current.switchTeam(B))

    // B is requested with B, once.
    await waitFor(() => expect(sent(list.op, from)).toEqual([{ ...list.before, team_id: B }]))
    if (releaseB) {
      await act(async () => releaseA())
      await tick()
      expect(result.current.rows).toBeUndefined()
      expect(result.current.pending).toBe(true)
      await act(async () => releaseB())
    } else {
      await waitFor(() => expect(result.current.rows).toEqual(rowsOf(B)))
      await act(async () => releaseA())
      await tick()
    }

    await waitFor(() => expect(result.current.rows).toEqual(rowsOf(B)))
    expect(result.current.placeholder).toBe(false)
    // Only B's rows were ever shown after the switch (nothing of A, not even as a placeholder).
    for (const view of seen.slice(fromRender)) expect([undefined, rowsOf(B)]).toContainEqual(view.rows)
    // The late A answer never reached B's key: whatever holds A's rows is keyed by A. (switchTeam's
    // removeQueries cancels A's fetch, so today the late answer is dropped and A's key stays empty.)
    expectRowsOnlyUnderTheirTeam(client)
    expect(sent(list.op, from)).toEqual([{ ...list.before, team_id: B }])
    // Nothing after switchTeam carries team A: the list request, the switch-team notice, nothing else.
    expect(log.slice(from).map((c) => c.op)).toEqual(['POST /api/auth/switch-team', list.op])
    expectNothingForASince(from)
  })
})

// ── (3) keepPrevious lists and (4) the Skills infinite query ────────────────────────────────────────

describe("no previous-team rows while the new team's list loads (AC-13)", () => {
  it.each([TASKS, SPECS])(
    '$name keeps the rows on a sort change within A, never across the switch to B',
    async (list) => {
      signIn(A)
      const { result, seen, rerender } = renderUnderAuth(list.use)
      await waitFor(() => expect(result.current.rows).toEqual(rowsOf(A)))

      // Control: keepPrevious is live under the real provider (same team, new sort).
      const releaseSort = hold(`${list.svc}:${A}`)
      rerender({ sort: '-key' })
      expect(result.current.rows).toEqual(rowsOf(A))
      expect(result.current.placeholder).toBe(true)
      await act(async () => releaseSort())
      await waitFor(() => expect(result.current.placeholder).toBe(false))

      const releaseB = hold(`${list.svc}:${B}`)
      const from = log.length
      const fromRender = seen.length
      await act(async () => result.current.switchTeam(B))
      await waitFor(() => expect(sent(list.op, from)).toEqual([{ ...list.before, sort: '-key', team_id: B }]))
      await tick()
      expect(result.current.rows).toBeUndefined()
      expect(result.current.placeholder).toBe(false)
      expect(result.current.pending).toBe(true)

      await act(async () => releaseB())
      await waitFor(() => expect(result.current.rows).toEqual(rowsOf(B)))
      const after = seen.slice(fromRender)
      expect(after.length).toBeGreaterThan(1)
      for (const view of after) expect([undefined, rowsOf(B)]).toContainEqual(view.rows)
      expectNothingForASince(from)
    },
  )

  it("useAuthorizedSkills (infinite) shows no A page while B's first page loads", async () => {
    signIn(A)
    const { result, seen } = renderUnderAuth(SKILLS.use)
    await waitFor(() => expect(result.current.rows).toEqual(rowsOf(A)))

    const releaseB = hold(`skills:${B}`)
    const from = log.length
    const fromRender = seen.length
    await act(async () => result.current.switchTeam(B))
    await waitFor(() => expect(sent(SKILLS.op, from)).toEqual([{ ...SKILLS.before, team_id: B }]))
    await tick()
    expect(result.current.rows).toBeUndefined()
    expect(result.current.pending).toBe(true)

    await act(async () => releaseB())
    await waitFor(() => expect(result.current.rows).toEqual(rowsOf(B)))
    for (const view of seen.slice(fromRender)) expect([undefined, rowsOf(B)]).toContainEqual(view.rows)
    expectNothingForASince(from)
  })
})

// ── (5) Single-team user ────────────────────────────────────────────────────────────────────────────

describe('a single-team user gets the same requests and rows as before (AC-12)', () => {
  it.each([TASKS, SPECS, SKILLS])('$name', async (list) => {
    memberOf = [ONLY]
    localStorage.setItem('allye_current_team_id', ONLY)

    // Before ALY-156: no provider feeds the scope (unset), so the request goes out unscoped.
    const before = renderHook(() => list.use('key'), {
      wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={makeClient()}>{children}</QueryClientProvider>,
    })
    await waitFor(() => expect(before.result.current.rows).toBeDefined())
    const rowsBefore = before.result.current.rows
    expect(sent(list.op)).toEqual([list.before])
    before.unmount()

    // With the provider, from a sign-in with no stored team: the only team is used directly.
    log = []
    localStorage.removeItem('allye_current_team_id')
    signIn(null)
    const { result } = renderUnderAuth(list.use)
    await waitFor(() => expect(result.current.rows).toBeDefined())

    expect(result.current.rows).toEqual(rowsBefore)
    expect(rowsBefore).toEqual(rowsOf(ONLY))
    expect(log.map((c) => [c.op, c.sent, c.header])).toEqual([
      // No default-team request.
      [`GET ${PROFILE}`, undefined, null],
      [list.op, { ...list.before, team_id: ONLY }, ONLY],
    ])
  })
})
