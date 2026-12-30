import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectStore } from '../connect-store'
import { paletteStore } from '../palette-store'
import { AppShell } from '../AppShell'

// Only the data edges are mocked: the shell (AppNav, ProjectTree, CommandPalette,
// MobileTabBar, UpdaterFlow, ContextMenu and the ConfirmProvider) is real.
const env = vi.hoisted(() => ({ mobile: false }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => env.mobile }))
// The push sync is a lazy chunk the shell starts at each open (ALY-275 D-08); its logic is tested in push-client.test.ts.
const push = vi.hoisted(() => ({ syncPush: vi.fn(), user: { id: 'u1', name: 'Ada', email: 'ada@example.com' } as { id: string; name: string; email: string } | null }))
vi.mock('@/lib/pwa/push-client', () => ({ syncPush: push.syncPush }))
vi.mock('@/hooks/use-projects', () => ({
  useProjects: () => ({ data: [], isLoading: false, isError: false }),
  useProject: () => ({ data: undefined }),
}))
vi.mock('@/hooks/use-specs', () => ({ useSpecs: () => ({ data: [], isLoading: false, isError: false }) }))
vi.mock('@/hooks/use-epics', () => ({ useEpics: () => ({ data: [], isLoading: false, isError: false }) }))
// The Mount reads the MCP grants on shell mount (ALY-254.3); a pending read keeps the connect dialog closed.
vi.mock('@/services/oauth.service', () => ({ oauthService: { listGrants: vi.fn(() => new Promise(() => {})) } }))
vi.mock('@/services/kb.service', () => ({ kbService: { getPage: vi.fn().mockResolvedValue(null), search: vi.fn().mockResolvedValue([]) } }))
vi.mock('@/contexts/auth.context', async () => {
  const { roleAuth: auth } = await import('@v2/access/testing')
  return {
    useAuth: () => ({
      ...auth('admin'),
      user: push.user,
      tenant: { id: 't1', name: 'Acme', type: 'org' },
      switchTeam: vi.fn(),
      logout: vi.fn(),
    }),
  }
})

function renderShell(entry = '/projects') {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="*" element={<p>screen body</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('AppShell, unmocked slots', () => {
  beforeEach(() => {
    env.mobile = false
    push.syncPush.mockReset().mockResolvedValue(undefined)
    push.user = { id: 'u1', name: 'Ada', email: 'ada@example.com' }
    paletteStore.reset()
    connectStore.reset()
  })
  afterEach(() => {
    paletteStore.reset()
    delete window.electronAPI
  })

  it('desktop: nav sections, no banner, no contentinfo, no bar below, Ctrl+K palette (AC-01, AC-02, AC-05)', async () => {
    renderShell()
    expect(screen.getByRole('main')).toHaveTextContent('screen body')
    const nav = screen.getByRole('navigation', { name: 'Allye' })
    for (const section of ['work', 'knowledge', 'workspace']) {
      expect(within(nav).getByRole('region', { name: section })).toBeInTheDocument()
    }
    expect(screen.queryByRole('banner')).toBeNull()
    expect(screen.queryByRole('contentinfo')).toBeNull()
    expect(screen.queryByRole('toolbar')).toBeNull()
    expect(screen.queryByRole('navigation', { name: 'Tabs' })).toBeNull()
    // One search entry on desktop: the sidebar command bar, which opens the same palette.
    expect(screen.getAllByRole('textbox', { name: 'Search' })).toHaveLength(1)
    // The main sits directly in the right column: nothing before it in that column.
    expect(screen.getByRole('main').previousElementSibling).toBeNull()

    await userEvent.keyboard('{Control>}k{/Control}')
    expect(await screen.findByRole('combobox', { name: 'Search Allye' })).toBeInTheDocument()
  })

  it('Electron: the TitleBar is the only banner (AC-01)', async () => {
    window.electronAPI = {
      isMaximized: vi.fn().mockResolvedValue(false),
      onMaximizedChange: vi.fn(() => vi.fn()),
      minimize: vi.fn(),
      maximize: vi.fn(),
      close: vi.fn(),
      platform: 'linux',
      onUpdateAvailable: vi.fn(() => vi.fn()),
      onUpdateProgress: vi.fn(() => vi.fn()),
      onUpdateDownloaded: vi.fn(() => vi.fn()),
    } as never
    renderShell()
    expect(await screen.findAllByRole('banner')).toHaveLength(1)
    expect(screen.getByRole('banner')).toBe(screen.getByTestId('v2-titlebar'))
    expect(screen.queryByRole('contentinfo')).toBeNull()
    expect(screen.getAllByRole('main')).toHaveLength(1)
  })

  it('has exactly one main, and the skip link is the first Tab stop and focuses it (BR-01, AC-01, AC-02)', async () => {
    renderShell()
    expect(screen.getAllByRole('main')).toHaveLength(1)
    const main = screen.getByRole('main')
    expect(main).toHaveAttribute('id', 'main-content')
    expect(main).toHaveAttribute('tabindex', '-1')

    await userEvent.tab()
    const skip = screen.getByRole('link', { name: 'Skip to main content' })
    expect(skip).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(main).toHaveFocus()
  })

  it('sets a static title per route and never one from an entity key (BR-02, AC-03)', () => {
    renderShell('/projects/SECRET-KEY')
    expect(document.title).toBe('Projects · Allye')
    expect(document.title).not.toContain('SECRET')
  })

  it('uses the plain Allye title for an unmapped route and restores it on unmount (AC-03)', () => {
    document.title = 'Elsewhere'
    const { unmount } = renderShell('/login')
    expect(document.title).toBe('Allye')
    unmount()
    expect(document.title).toBe('Allye')
  })

  it('updates the title when the route changes (AC-03)', async () => {
    renderShell('/zzz')
    expect(document.title).toBe('Page not found · Allye')
    await userEvent.click(screen.getByRole('link', { name: /projects/i }))
    expect(document.title).toBe('Projects · Allye')
  })

  it('desktop: the sidebar search opens the palette, also with the sidebar collapsed (AC-06)', async () => {
    renderShell()
    await userEvent.click(screen.getByRole('textbox', { name: 'Search' }))
    expect(await screen.findByRole('combobox', { name: 'Search Allye' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Search Allye' })).toBeNull())

    await userEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(screen.queryByRole('textbox', { name: 'Search' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(await screen.findByRole('combobox', { name: 'Search Allye' })).toBeInTheDocument()
  })

  it('mobile: tab bar is the only bar, and More has Search (AC-02)', async () => {
    env.mobile = true
    renderShell()
    const tabs = screen.getByRole('navigation', { name: 'Tabs' })
    expect(within(tabs).getByRole('link', { name: /home/i })).toBeInTheDocument()
    expect(screen.queryByRole('banner')).toBeNull()
    expect(screen.queryByRole('contentinfo')).toBeNull()
    expect(screen.queryByRole('navigation', { name: 'Allye' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull()
    await userEvent.click(within(tabs).getByRole('button', { name: /more/i }))
    expect(within(tabs).getByRole('button', { name: /more/i })).toHaveAttribute('aria-expanded', 'true')
    expect(within(screen.getByRole('group', { name: 'Account' })).getByRole('button', { name: /settings/i })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(await screen.findByRole('combobox', { name: 'Search Allye' })).toBeInTheDocument()
  })
  it('ALY-275 AC-13: the push sync starts once per shell mount for the signed-in user, and not again on a re-render', async () => {
    const view = renderShell()
    await waitFor(() => expect(push.syncPush).toHaveBeenCalledTimes(1))
    expect(push.syncPush).toHaveBeenCalledWith('u1')

    view.rerender(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={['/projects']}>
          <Routes>
            <Route element={<AppShell />}>
              <Route path="*" element={<p>screen body</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await userEvent.click(screen.getByRole('link', { name: /projects/i }))
    expect(push.syncPush).toHaveBeenCalledTimes(1)
  })

  it('ALY-275 AC-16, BR-05: in Electron the push sync is never started', async () => {
    window.electronAPI = {
      isMaximized: vi.fn().mockResolvedValue(false),
      onMaximizedChange: vi.fn(() => vi.fn()),
      minimize: vi.fn(),
      maximize: vi.fn(),
      close: vi.fn(),
      platform: 'linux',
      onUpdateAvailable: vi.fn(() => vi.fn()),
      onUpdateProgress: vi.fn(() => vi.fn()),
      onUpdateDownloaded: vi.fn(() => vi.fn()),
    } as never
    renderShell()
    await screen.findAllByRole('banner')
    expect(push.syncPush).not.toHaveBeenCalled()
  })

  it('ALY-275 AC-13: without a user the push sync is not started', async () => {
    push.user = null
    renderShell()
    expect(await screen.findByRole('main')).toBeInTheDocument()
    expect(push.syncPush).not.toHaveBeenCalled()
  })

  it('ALY-275 AC-13: a sync that rejects is swallowed and the shell renders', async () => {
    push.syncPush.mockRejectedValue(new Error('boom'))
    renderShell()
    await waitFor(() => expect(push.syncPush).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('main')).toHaveTextContent('screen body')
  })
})
