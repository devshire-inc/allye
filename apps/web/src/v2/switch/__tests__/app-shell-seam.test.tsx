import { act, cleanup, render, screen } from '@testing-library/react'
import { BrowserRouter, HashRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from 'vitest'
import { ROUTE_IDS, RootToaster, UiRoute, VersionedLayout } from '@v2/switch'
import { registerV2Screen, v2RegistryInternals } from '@v2/switch/registry'

// The shell is a lazy chunk (bundle budget): load it once so route swaps resolve inside act().
beforeAll(() => import('@v2/shell/AppShell'))

// The real v2 Header (breadcrumb) reads the auth team and the project; no providers are mounted here.
// The tree has its own tests; these seam tests cover only the layout swap.
vi.mock('@v2/shell/ProjectTree', () => ({ ProjectTree: () => null }))
vi.mock('@v2/shell/CommandPalette', () => ({ CommandPalette: () => null }))
vi.mock('@v2/shell/connect/ConnectAgentMount', () => ({ ConnectAgentMount: () => null }))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({
    team: { name: 'Acme' },
    teams: [],
    currentTeamId: null,
    permissions: [],
    user: { id: 'u1', email: 'a@example.com', name: 'A' },
    tenant: null,
    switchTeam: () => {},
    logout: () => {},
  }),
}))
vi.mock('@/hooks/use-projects', () => ({ useProject: () => ({ data: undefined }) }))

const handle: { go?: (to: string) => void } = {}
function Capture() {
  const navigate = useNavigate()
  handle.go = (to) => navigate(to)
  return null
}
const go = (to: string) => act(async () => { handle.go?.(to) })
const v2Toaster = () => document.querySelectorAll('section[aria-label^="Notifications"]')
const isV2Root = () => document.documentElement.classList.contains('ay-v2')

function Tree() {
  return (
    <>
      <Capture />
      <RootToaster />
      <Routes>
        <Route element={<VersionedLayout />}>
          <Route path="/team" element={<UiRoute id={ROUTE_IDS.team} />} />
          <Route path="/todos" element={<UiRoute id={ROUTE_IDS.todos} />} />
        </Route>
        <Route path="/login" element={<UiRoute id={ROUTE_IDS.login} />} />
      </Routes>
    </>
  )
}

beforeEach(() => {
  localStorage.clear()
  v2RegistryInternals.setAreaModules({
    '../screens/test/routes.ts': { v2Registrations: () => { registerV2Screen(ROUTE_IDS.todos, () => <p>v2 todos</p>); registerV2Screen(ROUTE_IDS.login, () => <p>v2 login</p>) } },
  })
})
afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
})

describe.each([
  ['BrowserRouter basename /hq', () => <BrowserRouter basename="/hq"><Tree /></BrowserRouter>, () => window.history.replaceState(null, '', '/hq/team')],
  ['HashRouter', () => <HashRouter><Tree /></HashRouter>, () => window.history.replaceState(null, '', '/#/team')],
])('AppShell on the layout seam under %s (AC-01, AC-14, BR-12)', (_name, harness, start) => {
  it('renders AppShell with one v2 toaster, and the reload state for a route id without a screen, without a reload', async () => {
    start()
    render(harness())
    expect(await screen.findByRole('alert')).toHaveTextContent('This screen could not be loaded.') // /team has no registered screen
    expect(screen.getByRole('main')).toContainElement(screen.getByRole('alert'))
    expect(v2Toaster()).toHaveLength(1)
    expect(isV2Root()).toBe(true)

    await go('/todos')
    expect(screen.getByRole('main')).toHaveTextContent('v2 todos')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(v2Toaster()).toHaveLength(1)
    expect(isV2Root()).toBe(true)

    await go('/team')
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(v2Toaster()).toHaveLength(1)
  })

  it('mounts the v2 toaster once on routes outside the layout', async () => {
    start()
    render(harness())
    await go('/login')
    expect(screen.getByText('v2 login')).toBeInTheDocument()
    expect(v2Toaster()).toHaveLength(1)
    expect(isV2Root()).toBe(true)
  })
})
