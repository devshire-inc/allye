import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import { Route, Routes, MemoryRouter, useNavigate } from 'react-router-dom'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { AuthProvider, useAuth } from '@/contexts/auth.context'
import { SSEProvider } from '@/contexts/sse.context'
import { setCache } from '@/lib/cache'
import { sseService } from '@/lib/sse-service'
import { ROUTE_IDS, UiRoute, VersionedLayout } from '@v2/switch'
import { registerV2Screen, v2RegistryInternals } from '@v2/switch/registry'

// The shell is a lazy chunk (bundle budget): load it once so route swaps resolve inside act().
beforeAll(() => import('@v2/shell/AppShell'))

/**
 * AC-13: the real AuthProvider, SSEProvider and SSE service above one router (as in App.tsx), with
 * the real switch (VersionedLayout + UiRoute) below it. EventSource is spied: route navigation
 * never constructs one; the team switch (auth.context: "team switch reconnects SSE")
 * closes it and opens exactly one for the new team, so exactly one is open at any time.
 */

vi.mock('@/services/api', () => ({
  default: {
    get: vi.fn().mockRejectedValue(new Error('no network in tests')),
    post: vi.fn().mockResolvedValue({ data: {} }),
  },
  setOnTokenRefreshCallback: vi.fn(),
}))

class SpyEventSource {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  static instances: SpyEventSource[] = []
  readyState = SpyEventSource.OPEN
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly url: string) {
    SpyEventSource.instances.push(this)
  }
  addEventListener() {}
  removeEventListener() {}
  close() {
    this.readyState = SpyEventSource.CLOSED
  }
}

const constructed = () => SpyEventSource.instances.length
const open = () => SpyEventSource.instances.filter((es) => es.readyState !== SpyEventSource.CLOSED)

const TEAMS = [
  { id: 'team-a', name: 'Team A', role: 'owner' },
  { id: 'team-b', name: 'Team B', role: 'member' },
]

const handles: { navigate?: (to: string) => void; switchTeam?: (teamId: string) => void } = {}
function Capture() {
  const navigate = useNavigate()
  const { switchTeam } = useAuth()
  handles.navigate = navigate
  handles.switchTeam = switchTeam
  return null
}
const go = (to: string) => act(async () => { handles.navigate?.(to) })
const switchTeam = (teamId: string) => act(async () => { handles.switchTeam?.(teamId) })

const TodosV2 = () => <p>v2 todos</p>

function Harness() {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <AuthProvider>
        <SSEProvider>
          <MemoryRouter initialEntries={['/team']}>
            <Capture />
            <Routes>
              <Route element={<VersionedLayout />}>
                <Route path="/team" element={<UiRoute id={ROUTE_IDS.team} />} />
                <Route path="/todos" element={<UiRoute id={ROUTE_IDS.todos} />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </SSEProvider>
      </AuthProvider>
    </QueryClientProvider>
  )
}

/** Team (no registered screen: reload state) → todos (v2 screen) → team, checking what renders. */
async function roundTrip() {
  await go('/team')
  expect(screen.getByRole('alert')).toBeInTheDocument()
  await go('/todos')
  expect(screen.getByText('v2 todos')).toBeInTheDocument()
  await go('/team')
  expect(screen.getByRole('alert')).toBeInTheDocument()
}

beforeAll(() => {
  vi.stubGlobal('EventSource', SpyEventSource)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterAll(() => {
  sseService.disconnect()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('one SSE EventSource per session across route navigation in the shell (AC-13)', () => {
  it('constructs it once across route navigation, and once per team switch', async () => {
    localStorage.clear()
    localStorage.setItem('access_token', 'token-1')
    localStorage.setItem('allye_current_team_id', 'team-a')
    setCache('profile_cache', {
      user: { id: 'u1', name: 'User', email: 'user@example.com' },
      tenant: { id: 't1', name: 'Tenant', type: 'org' },
      teams: TEAMS,
      team: { id: 'team-a', name: 'Team A' },
      permissions: ['projects:select'],
    })
    v2RegistryInternals.setAreaModules({
      '../screens/test/routes.ts': { v2Registrations: () => registerV2Screen(ROUTE_IDS.todos, TodosV2) },
    })

    render(<Harness />)
    await waitFor(() => expect(constructed()).toBe(1))
    const first = SpyEventSource.instances[0]
    expect(first.url).toContain('teamId=team-a')

    await roundTrip()
    await roundTrip()
    expect(constructed()).toBe(1)
    expect(open()).toEqual([first])

    // Team switch: the old stream is closed and exactly one is opened for the new team.
    await switchTeam('team-b')
    expect(constructed()).toBe(2)
    expect(first.readyState).toBe(SpyEventSource.CLOSED)
    expect(open()).toHaveLength(1)
    expect(open()[0].url).toContain('teamId=team-b')
    await roundTrip()

    // A second team switch constructs exactly one more, and navigation after it constructs nothing.
    await switchTeam('team-a')
    expect(constructed()).toBe(3)
    expect(open()).toHaveLength(1)
    expect(open()[0].url).toContain('teamId=team-a')
    await roundTrip()
    expect(constructed()).toBe(3)
    expect(open()).toHaveLength(1)
  })
})
