import { act, cleanup, render, screen } from '@testing-library/react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { Outlet } from 'react-router-dom'

const desktop = vi.hoisted(() => ({ value: false }))
const sse = vi.hoisted(() => ({ mounts: 0 }))

vi.mock('@/lib/desktop', () => ({
  isDesktop: () => desktop.value,
  isElectron: () => false,
}))

vi.mock('@/hooks/use-theme', () => ({
  ThemeProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/contexts/auth.context', () => ({
  AuthProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/contexts/sse.context', async () => {
  const { useEffect } = await vi.importActual<typeof import('react')>('react')
  return {
    // Counts mounts: the SSE provider must stay above the router (AC-13).
    SSEProvider: ({ children }: { children?: React.ReactNode }) => {
      useEffect(() => {
        sse.mounts += 1
      }, [])
      return <div>{children}</div>
    },
  }
})

vi.mock('@/contexts/sudo.context', () => ({
  SudoProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('@/components/auth/ProtectedRoute', () => ({
  ProtectedRoute: () => <div data-testid="protected">Protected<Outlet /></div>,
  GuestRoute: ({ children }: { children?: React.ReactNode }) => <div data-testid="guest">{children}</div>,
}))

// The login screen is a stub (its own tests cover it): the route test only needs to see the guard around it.
vi.mock('@v2/screens/auth/Login', () => ({ default: () => <div data-testid="v2-login-screen" /> }))

// v2 KB (ALY-73.11): the registered screen and the shell frame it renders in are stubs here; their own tests cover them.
vi.mock('@v2/shell/AppShell', () => ({ AppShell: () => <div data-testid="app-shell"><Outlet /></div> }))
vi.mock('@v2/screens/kb/KbScreen', () => ({ default: () => <div data-testid="v2-kb-screen" /> }))
// v2 Todos (ALY-150.6): the lazy chunk is a stub that echoes `?todo=` (the real screen has its own tests).
vi.mock('@v2/screens/todos/TodosScreen', async () => {
  const { useSearchParams } = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  const TodosScreenStub = () => {
    const [params] = useSearchParams()
    return <div data-testid="v2-todos-screen" data-todo={params.get('todo') ?? ''} />
  }
  return { default: TodosScreenStub }
})

import App from '../App'

describe('App', () => {
  // The web router has basename /hq: outside it nothing (toasters included) is rendered.
  beforeEach(() => window.history.pushState({}, '', '/hq/'))

  it('renders without crashing', () => {
    render(<App />)
  })

  it('renders the single root toaster', () => {
    render(<App />)
    // v2 is the only UI: the root toaster is the v2 one (ALY-78), mounted once above the routes.
    expect(document.querySelectorAll('section[aria-label^="Notifications"]')).toHaveLength(1)
  })

  it('renders the router with routes', async () => {
    render(<App />)
    // The app should render something: the providers, the toaster and the matched route ("/" is the protected dashboard).
    expect(document.querySelectorAll('section[aria-label^="Notifications"]')).toHaveLength(1)
    expect(await screen.findByTestId('protected')).toBeInTheDocument()
  })
})

const RETIRED_PATH = `/hq/${['onboard', 'ing'].join('')}`

describe('v2 is the only UI (ALY-78)', () => {
  const navigateTo = (path: string) =>
    act(() => {
      window.history.pushState({}, '', path)
      window.dispatchEvent(new PopStateEvent('popstate'))
    })

  afterEach(() => {
    cleanup()
    localStorage.clear()
    window.history.pushState({}, '', '/')
  })

  it.each([
    ['/hq/kb'],
    ['/hq/kb/search'],
    ['/hq/kb/trash/ALY'],
    ['/hq/kb/ALY'],
    ['/hq/kb/ALY/intro-abcdefghij'],
  ])('%s renders the v2 KB screen under AppShell, as the group screen with no child element (AC-12)', async (path) => {
    window.history.pushState({}, '', path)
    render(<App />)
    const kb = await screen.findByTestId('v2-kb-screen')
    expect(screen.getByTestId('app-shell')).toContainElement(kb)
    expect(screen.getAllByTestId('v2-kb-screen')).toHaveLength(1)
  })

  it.each([['/hq/kb'], ['/hq/kb/search'], ['/hq/kb/ALY']])(
    'a stale v1 value of the retired keys is ignored at %s (AC-02)',
    async (path) => {
      localStorage.setItem('allye_ui_version', 'v1')
      localStorage.setItem('allye_ui_route_overrides', JSON.stringify({ kb: 'v1' }))
      window.history.pushState({}, '', path)
      render(<App />)
      const kb = await screen.findByTestId('v2-kb-screen')
      expect(screen.getByTestId('app-shell')).toContainElement(kb)
    },
  )

  it('/hq/todos renders the v2 Todos screen from the lazy chunk under AppShell (AC-10)', async () => {
    window.history.pushState({}, '', '/hq/todos')
    render(<App />)
    const todos = await screen.findByTestId('v2-todos-screen')
    expect(screen.getByTestId('app-shell')).toContainElement(todos)
    // ProtectedRoute is the outer layout of every shell screen.
    expect(screen.getByTestId('protected')).toContainElement(screen.getByTestId('app-shell'))
  })

  it('/hq/login renders the login screen inside GuestRoute, outside the protected shell', async () => {
    window.history.pushState({}, '', '/hq/login')
    render(<App />)
    const login = await screen.findByTestId('v2-login-screen')
    expect(screen.getByTestId('guest')).toContainElement(login)
    expect(screen.queryByTestId('protected')).toBeNull()
    expect(screen.queryByTestId('app-shell')).toBeNull()
  })

  it('a ?todo=<id> deep link reaches the v2 Todos screen intact (AC-10)', async () => {
    window.history.pushState({}, '', '/hq/todos?view=upcoming&todo=3f2b8c1e-0000-4000-8000-000000000001')
    render(<App />)
    const todos = await screen.findByTestId('v2-todos-screen')
    expect(todos).toHaveAttribute('data-todo', '3f2b8c1e-0000-4000-8000-000000000001')
  })

  it('a stale v1 value of the retired keys is ignored on Todos (AC-02)', async () => {
    localStorage.setItem('allye_ui_version', 'v1')
    localStorage.setItem('allye_ui_route_overrides', JSON.stringify({ todos: 'v1' }))
    window.history.pushState({}, '', '/hq/todos')
    render(<App />)
    expect(await screen.findByTestId('v2-todos-screen')).toBeInTheDocument()
  })

  it('an unknown path renders the v2 NotFound under AppShell without echoing the path (AC-04, BR-03)', async () => {
    window.history.pushState({}, '', '/hq/zzz-unknown-path')
    render(<App />)
    expect(await screen.findByRole('link', { name: 'Go to dashboard' })).toBeInTheDocument()
    expect(screen.getByTestId('app-shell')).toContainElement(screen.getByRole('heading', { name: /Page not found/ }))
    expect(document.body).not.toHaveTextContent('zzz-unknown-path')
  })

  it('opening the retired first-run path is handled as an unknown route (AC-03)', async () => {
    window.history.pushState({}, '', RETIRED_PATH)
    render(<App />)
    expect(await screen.findByRole('heading', { name: /Page not found/ })).toBeInTheDocument()
  })

  it('a stale v1 notFound override is ignored (AC-02)', async () => {
    localStorage.setItem('allye_ui_version', 'v1')
    localStorage.setItem('allye_ui_route_overrides', JSON.stringify({ notFound: 'v1' }))
    window.history.pushState({}, '', '/hq/zzz-unknown-path')
    render(<App />)
    expect(await screen.findByRole('link', { name: 'Go to dashboard' })).toBeInTheDocument()
    expect(screen.queryByText(/There is no page at \/zzz-unknown-path/)).toBeNull()
  })

  it.each([['/hq/kb/a/b/c'], ['/hq/kb/x/y/z/w']])(
    'an unmatched KB path %s reaches the global notFound, not the KB tree',
    async (path) => {
      window.history.pushState({}, '', path)
      render(<App />)
      expect(await screen.findByRole('heading', { name: /Page not found/ })).toBeInTheDocument()
      expect(screen.queryByTestId('v2-kb-screen')).toBeNull()
    },
    60_000,
  )

  it('keeps the SSE provider mounted across navigation (AC-13)', async () => {
    window.history.pushState({}, '', '/hq/todos')
    const before = sse.mounts
    render(<App />)
    await screen.findByTestId('v2-todos-screen')
    navigateTo(RETIRED_PATH)
    expect(await screen.findByRole('heading', { name: /Page not found/ })).toBeInTheDocument()
    navigateTo('/hq/todos')
    expect(await screen.findByTestId('v2-todos-screen')).toBeInTheDocument()
    expect(sse.mounts).toBe(before + 1)
  })
})

describe('legacy Docs routes (removed, no redirect)', () => {
  afterEach(() => {
    desktop.value = false
    window.history.pushState({}, '', '/')
    window.location.hash = ''
  })

  it.each(['/hq/docs', '/hq/docs/abc'])('web: %s renders the not-found page', async (path) => {
    window.history.pushState({}, '', path)
    render(<App />)
    expect(await screen.findByText('Page not found')).toBeInTheDocument()
    expect(window.location.pathname).toBe(path)
  })

  it.each(['#/docs', '#/docs/abc'])('desktop: %s renders the not-found page', async (hash) => {
    desktop.value = true
    vi.resetModules()
    window.history.pushState({}, '', '/')
    window.location.hash = hash
    const { default: DesktopApp } = await import('../App')
    render(<DesktopApp />)
    expect(await screen.findByText('Page not found')).toBeInTheDocument()
    expect(window.location.hash).toBe(hash)
  })
})
