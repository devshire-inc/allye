import { act, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { BrowserRouter, HashRouter, MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll } from 'vitest'
import {
  ROUTE_IDS,
  UiRoute,
  VersionedLayout,
  type RouteId,
} from '@v2/switch'
import { registerV2Screen, v2RegistryInternals } from '@v2/switch/registry'
import { UI_ROUTE_OVERRIDES_KEY, UI_VERSION_KEY } from '@v2/switch/store'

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

/** Fake v2 screens; a group screen owns its tabs, so it never renders the router Outlet. */
const v2Screen = (name: string) => () => <p>v2 {name}</p>
const SCREENS: Partial<Record<RouteId, () => ReactNode>> = {
  todos: v2Screen('todos'),
  memories: v2Screen('memories'),
  login: v2Screen('login'),
}
/** Registers the fake screens of these ids through one discovered area module (the only legal path). */
const v2Ready = (...ids: RouteId[]) =>
  v2RegistryInternals.setAreaModules({
    '../screens/test/routes.ts': {
      v2Registrations: () => ids.forEach((id) => registerV2Screen(id, SCREENS[id] as () => ReactNode)),
    },
  })

let navigate: NavigateFunction
function CaptureNavigate() {
  navigate = useNavigate()
  return null
}
const go = (to: string) => act(async () => { navigate(to) })

/** A route table shaped like App.tsx: public route, layout route, leaves, an Outlet group, `*`. */
function AppRoutes() {
  return (
    <>
      <CaptureNavigate />
      <Routes>
        <Route path="/login" element={<UiRoute id={ROUTE_IDS.login} />} />
        <Route element={<VersionedLayout />}>
          <Route path="/todos" element={<UiRoute id={ROUTE_IDS.todos} />} />
          <Route path="/team" element={<UiRoute id={ROUTE_IDS.team} />} />
          <Route path="/memories" element={<UiRoute id={ROUTE_IDS.memories} />}>
            <Route path="browse" element={<p>child tab element</p>} />
          </Route>
          <Route path="*" element={<UiRoute id={ROUTE_IDS.notFound} />} />
        </Route>
      </Routes>
    </>
  )
}

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
    </MemoryRouter>,
  )

/** v2 screens render inside AppShell (its <main>). */
const inShell = (text: string) => {
  expect(screen.getByRole('main')).toContainElement(screen.getByText(text))
}

/** The reload state shown by UiRoute when a route id has no registered screen. */
const expectReloadState = () => {
  const alert = screen.getByRole('alert')
  expect(alert).toHaveTextContent('This screen could not be loaded.')
  expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
}

beforeEach(() => {
  localStorage.clear()
  v2RegistryInternals.reset()
})

afterEach(() => window.history.replaceState(null, '', '/'))

describe('UiRoute and VersionedLayout (v2 is the only UI, ALY-78)', () => {
  it('render the registered v2 screen inside AppShell, and the reload state for a route id without one (AC-01)', async () => {
    v2Ready(ROUTE_IDS.todos)
    renderAt('/todos')
    expect(await screen.findByRole('main')).toBeInTheDocument()
    inShell('v2 todos')

    await go('/team')
    expectReloadState()
    expect(screen.getByRole('main')).toContainElement(screen.getByRole('alert'))
    await go('/todos')
    inShell('v2 todos')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('render v2 regardless of a stale value of the retired keys (AC-02)', async () => {
    localStorage.setItem(UI_VERSION_KEY, 'v1')
    localStorage.setItem(UI_ROUTE_OVERRIDES_KEY, JSON.stringify({ todos: 'v1', memories: 'v1', login: 'v1' }))
    v2Ready(ROUTE_IDS.todos, ROUTE_IDS.memories, ROUTE_IDS.login)
    renderAt('/todos')
    inShell('v2 todos')
    await go('/memories/browse')
    inShell('v2 memories')
    await go('/login')
    expect(screen.getByText('v2 login')).toBeInTheDocument()
  })

  it('render v2 for a corrupt stored toggle too', async () => {
    localStorage.setItem(UI_VERSION_KEY, '{"v":"v2"}')
    v2Ready(ROUTE_IDS.login, ROUTE_IDS.todos)
    renderAt('/login')
    expect(screen.getByText('v2 login')).toBeInTheDocument()
    await go('/todos')
    inShell('v2 todos')
  })

  it('render a route group all-or-nothing: the v2 group screen owns its tabs and never renders the child route elements (BR-10)', async () => {
    v2Ready(ROUTE_IDS.todos, ROUTE_IDS.memories)
    renderAt('/memories/browse')
    inShell('v2 memories')
    expect(screen.queryByText('child tab element')).toBeNull()
  })

  it('render the reload state, never a blank page, for a route id without a registered screen (AC-04)', async () => {
    v2Ready(ROUTE_IDS.todos)
    renderAt('/team')
    expectReloadState()
    await go('/somewhere/else')
    expectReloadState()
  })

  it('render the reload state on a public route outside the layout too', () => {
    v2Ready(ROUTE_IDS.todos)
    renderAt('/login')
    expectReloadState()
  })

  it('switch a group tab under BrowserRouter with basename /hq (web, D-11)', async () => {
    v2Ready(ROUTE_IDS.memories)
    window.history.replaceState(null, '', '/hq/memories/browse')
    render(
      <BrowserRouter basename="/hq">
        <AppRoutes />
      </BrowserRouter>,
    )
    inShell('v2 memories')
    expect(screen.queryByText('child tab element')).toBeNull()
  })

  it('mark <html> as v2 (ay-v2, 16px root) while a v2 layout or v2 screen is mounted and clear it on unmount (ALY-70.10)', async () => {
    const isV2Root = () => document.documentElement.classList.contains('ay-v2')
    v2Ready(ROUTE_IDS.todos, ROUTE_IDS.login)
    const { unmount } = renderAt('/todos')
    inShell('v2 todos')
    expect(isV2Root()).toBe(true)

    // A v2 screen outside any layout (auth routes) is v2 too.
    await go('/login')
    expect(screen.getByText('v2 login')).toBeInTheDocument()
    expect(isV2Root()).toBe(true)
    unmount()
    expect(isV2Root()).toBe(false)
  })

  it('mark <html> as v2 from the v2 layout alone, without a v2 leaf (ALY-70.10)', async () => {
    const isV2Root = () => document.documentElement.classList.contains('ay-v2')
    const { unmount } = render(
      <MemoryRouter initialEntries={['/todos']}>
        <CaptureNavigate />
        <Routes>
          <Route element={<VersionedLayout />}>
            <Route path="/todos" element={<p>plain todos leaf</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByRole('main')).toHaveTextContent('plain todos leaf')
    expect(isV2Root()).toBe(true)
    unmount()
    expect(isV2Root()).toBe(false)
  })

  it('switch a group tab under HashRouter (desktop, D-11)', async () => {
    v2Ready(ROUTE_IDS.memories)
    window.history.replaceState(null, '', '/#/memories/browse')
    render(
      <HashRouter>
        <AppRoutes />
      </HashRouter>,
    )
    inShell('v2 memories')
    expect(screen.queryByText('child tab element')).toBeNull()
    await go('/team')
    expectReloadState()
  })
})
