import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { roleAuth } from '@v2/access/testing'
import { queryKeys } from '@/lib/query-keys'
import { teamScopeStore } from '@/lib/team-scope-store'
import { makeProjectSummary, makeSpec } from '@/test/fixtures/projects'
import { CommandPalette } from '../CommandPalette'
import { paletteStore } from '../../palette-store'
import { PALETTE_DEBOUNCE_MS } from '../usePaletteItems'

// ALY-156 BR-01, AC-04, AC-06: the palette searches the selected team. The use-projects / use-specs hooks
// are real and only the services are mocked; the team comes from the team-scope store, the signed-in user
// from a mocked auth module (this file only).

const auth = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => auth.value }))

const svc = vi.hoisted(() => ({ projectList: vi.fn(), specList: vi.fn(), search: vi.fn(), getPage: vi.fn() }))
vi.mock('@/services/project.service', () => ({ projectService: { list: svc.projectList } }))
vi.mock('@/services/spec.service', () => ({ specService: { list: svc.specList } }))
vi.mock('@/services/kb.service', () => ({ kbService: { getPage: svc.getPage, search: svc.search } }))

type Filters = Record<string, unknown>

const TEAM_A = 'team-a'
const TEAM_B = 'team-b'
const SCOPE = { tenant: 't1', user: 'u1', team: TEAM_A }
const NOTES = { include_personal: true, limit: 10 }

const tag = (team: string) => (team === TEAM_A ? 'A' : 'B')
const project = (team: string) =>
  makeProjectSummary({ id: `p-${team}`, key: `SH${tag(team)}`, name: `Shell ${tag(team)}`, team: { id: team, name: tag(team) } })
const spec = (team: string) =>
  makeSpec({ id: `s-${team}`, key: `SH${tag(team)}-1`, title: `Shell spec ${tag(team)}`, status: 'approved', project_id: `p-${team}` })
const hit = (id: string, title: string, space_key: string) => ({
  id,
  title,
  url_path: `/kb/${space_key}/${id}-abcdefghij`,
  space_key,
  breadcrumb: `${space_key} > Docs`,
  stale: false,
  heading_path: [],
  snippet: '',
  rank: 1,
  mode: 'fts',
})

/** Rows of the team asked for; both teams' rows when no team is sent (or when `leaky`). */
function answerPerTeam(leaky = false) {
  const teamsOf = (f: Filters) => (!leaky && typeof f.team_id === 'string' ? [f.team_id] : [TEAM_A, TEAM_B])
  svc.projectList.mockImplementation(async (f: Filters) => teamsOf(f).map(project))
  svc.specList.mockImplementation(async (f: Filters) => teamsOf(f).map(spec))
}

function view() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>
        <CommandPalette />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  act(() => paletteStore.openPalette())
  return client
}

const type = (text: string) => userEvent.type(screen.getByRole('combobox'), text)
const groupLabels = (name: string) =>
  within(screen.getByRole('group', { name }))
    .getAllByRole('option')
    .map((o) => o.querySelector('span.truncate')?.textContent ?? '')
/** Params of every notes search in the cache (the idle empty-query one included). */
const searchParams = (client: QueryClient) =>
  client.getQueryCache().findAll({ queryKey: [...queryKeys.kb.all, 'search'] }).map((q) => q.queryKey[2] as Filters)
const callsOf = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((c) => c[0] as Filters)

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  paletteStore.reset()
  auth.value = { ...roleAuth('admin'), user: { id: 'u1' }, tenant: { id: 't1' }, currentTeamId: TEAM_A, team: { id: TEAM_A, name: 'A' } }
  teamScopeStore.setReady(TEAM_A, true)
  answerPerTeam()
  svc.search.mockResolvedValue([hit('n1', 'Shell notes', 'SHA')])
})

describe('Command palette team scope (ALY-156 AC-04)', () => {
  it('requests specs and notes with the selected team and keys both by it', async () => {
    const client = view()
    await type('shell')
    expect(await screen.findByRole('option', { name: /Shell spec A/ })).toBeInTheDocument()
    expect(await screen.findByRole('option', { name: /Shell notes/ })).toBeInTheDocument()

    expect(svc.specList).toHaveBeenCalledWith({ q: 'shell', limit: 20, team_id: TEAM_A })
    for (const filters of callsOf(svc.specList)) expect(filters).toMatchObject({ team_id: TEAM_A })
    expect(client.getQueryCache().find({ queryKey: queryKeys.specs.list({ q: 'shell', limit: 20, team_id: TEAM_A }), exact: true })).toBeDefined()

    expect(svc.search).toHaveBeenCalledTimes(1)
    expect(svc.search).toHaveBeenCalledWith({ q: 'shell', ...NOTES, team_id: TEAM_A })
    for (const params of searchParams(client)) expect(params).toMatchObject({ team_id: TEAM_A, scope: SCOPE })
    expect(client.getQueryData(queryKeys.kb.search({ q: 'shell', ...NOTES, team_id: TEAM_A, scope: SCOPE }))).toStrictEqual([
      hit('n1', 'Shell notes', 'SHA'),
    ])

    expect(svc.projectList).toHaveBeenCalledWith({ team_id: TEAM_A, status: 'active' })
  })

  it("lists only the selected team's projects and specs, even when an answer holds both teams' rows", async () => {
    answerPerTeam(true)
    view()
    await type('shell')
    expect(await screen.findByRole('option', { name: /Shell spec A/ })).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('option', { name: /Shell spec B/ })).toBeNull())
    expect(groupLabels('PROJECTS')).toStrictEqual(['Shell A'])
    expect(groupLabels('SPECS')).toStrictEqual(['Shell spec A'])
  })

  it('still lists company and personal notes from the scoped search', async () => {
    svc.search.mockResolvedValue([
      hit('c1', 'Shell company handbook', '_company'),
      hit('m1', 'Shell personal draft', '~me'),
      hit('a1', 'Shell project notes', 'SHA'),
    ])
    view()
    await type('shell')
    await waitFor(() => expect(groupLabels('NOTES')).toHaveLength(3))
    expect(groupLabels('NOTES')).toStrictEqual(['Shell company handbook', 'Shell personal draft', 'Shell project notes'])
    expect(svc.search).toHaveBeenCalledWith({ q: 'shell', include_personal: true, limit: 10, team_id: TEAM_A })
  })

  it("does not list a late notes answer of team A once the team moved to B; it lands only in A's key", async () => {
    let resolveA: (hits: unknown) => void = () => undefined
    svc.search.mockImplementation((p: Filters) =>
      p.team_id === TEAM_A
        ? new Promise((r) => (resolveA = r))
        : Promise.resolve([hit('b1', 'Release B', 'SHB')]),
    )
    const client = view()
    await type('release')
    await waitFor(() => expect(svc.search).toHaveBeenCalledWith({ q: 'release', ...NOTES, team_id: TEAM_A }))

    // The store moves first (AuthProvider writes it before its own state), so the auth scope still reads A.
    act(() => teamScopeStore.setReady(TEAM_B, true))
    await waitFor(() => expect(svc.search).toHaveBeenCalledWith({ q: 'release', ...NOTES, team_id: TEAM_B }))
    await waitFor(() => expect(groupLabels('NOTES')).toStrictEqual(['Release B']))

    await act(async () => resolveA([hit('a1', 'Release A', 'SHA')]))
    expect(screen.queryByText('Release A')).toBeNull()
    expect(groupLabels('NOTES')).toStrictEqual(['Release B'])
    const keyOf = (team: string) => queryKeys.kb.search({ q: 'release', ...NOTES, team_id: team, scope: SCOPE })
    expect(client.getQueryData(keyOf(TEAM_A))).toStrictEqual([hit('a1', 'Release A', 'SHA')])
    expect(client.getQueryData(keyOf(TEAM_B))).toStrictEqual([hit('b1', 'Release B', 'SHB')])
  })

  it('sends no specs or notes request while the team is pending, then requests the ready team', async () => {
    teamScopeStore.setPending()
    view()
    await type('shell')
    await act(() => new Promise((r) => setTimeout(r, PALETTE_DEBOUNCE_MS + 100)))
    expect(svc.specList).not.toHaveBeenCalled()
    expect(svc.search).not.toHaveBeenCalled()

    act(() => teamScopeStore.setReady(TEAM_A, true))
    await waitFor(() => expect(svc.search).toHaveBeenCalledWith({ q: 'shell', ...NOTES, team_id: TEAM_A }))
    await waitFor(() => expect(svc.specList).toHaveBeenCalledWith({ q: 'shell', limit: 20, team_id: TEAM_A }))
    expect(await screen.findByRole('option', { name: /Shell notes/ })).toBeInTheDocument()
    for (const filters of [...callsOf(svc.specList), ...callsOf(svc.search)]) expect(filters).toMatchObject({ team_id: TEAM_A })
  })
})
