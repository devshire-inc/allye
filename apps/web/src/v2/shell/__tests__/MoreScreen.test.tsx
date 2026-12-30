import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MATRIX_ROLES, V1_SIDEBAR, roleAuth } from '@v2/access/testing'
import { ConfirmProvider } from '@v2/ui'
import { connectStore } from '../connect-store'
import { paletteStore } from '../palette-store'
import type { InstallState } from '@/lib/pwa/install'
import { MoreScreen } from '../MoreScreen'
import { useShellNav } from '../nav-map'

const mockUseAuth = vi.fn()
const mockLogout = vi.fn()
const mockIsMobile = vi.fn(() => true)
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mockUseAuth() }))
vi.mock('@/contexts/sudo.context', () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => mockIsMobile() }))

// Install state (ALY-272.8): the hook reads lib/pwa/install; the tests drive the state and watch promptInstall.
const pwa = vi.hoisted(() => ({
  state: 'manual' as InstallState,
  listeners: new Set<() => void>(),
  promptInstall: vi.fn(),
}))
vi.mock('@/lib/pwa/install', async () => {
  const react = await import('react')
  return {
    useInstallState: () =>
      react.useSyncExternalStore(
        (listener) => {
          pwa.listeners.add(listener)
          return () => pwa.listeners.delete(listener)
        },
        () => pwa.state,
      ),
    promptInstall: pwa.promptInstall,
  }
})
const setInstallState = (state: InstallState) => {
  pwa.state = state
  act(() => pwa.listeners.forEach((listener) => listener()))
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>
}

function mount(onNavigate?: () => void) {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <ConfirmProvider>
        <MoreScreen onNavigate={onNavigate} />
        <Where />
      </ConfirmProvider>
    </MemoryRouter>,
  )
}

const auth = (role: (typeof MATRIX_ROLES)[number]) => ({
  ...roleAuth(role),
  user: { id: 'u1', name: 'Ada Lovelace', email: 'ada@example.com' },
  tenant: { id: 'tn', name: 'Acme Dev', type: 'org' },
  logout: mockLogout,
})

const links = () => within(screen.getByRole('region', { name: 'More' })).queryAllByRole('link').map((l) => l.textContent)

beforeEach(() => {
  pwa.state = 'manual'
  pwa.listeners.clear()
  pwa.promptInstall.mockReset()
  pwa.promptInstall.mockResolvedValue('accepted')
  paletteStore.reset()
  window.localStorage.clear()
  act(() => connectStore.reset())
  mockLogout.mockClear()
  mockIsMobile.mockReturnValue(true)
  mockUseAuth.mockReturnValue(auth('admin'))
})

describe('MoreScreen (AC-13)', () => {

  it('lists the organizations of a person with two, and nothing with one (ALY-331 AC-08)', () => {
    const mine = { id: 'tn', name: 'Acme Dev' }
    mockUseAuth.mockReturnValue({ ...auth('admin'), organizations: [mine] })
    const { unmount } = mount()
    expect(screen.queryByRole('group', { name: 'Organizations' })).toBeNull()
    unmount()
    mockUseAuth.mockReturnValue({ ...auth('admin'), organizations: [mine, { id: 't2', name: 'Bravo' }] })
    mount()
    const list = within(screen.getByRole('group', { name: 'Organizations' }))
    expect(list.getByRole('button', { name: 'Acme Dev' })).toHaveAttribute('aria-pressed', 'true')
    expect(list.getByRole('button', { name: 'Bravo' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('shows the more_ title', () => {
    mount()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('more_')
  })

  it.each(MATRIX_ROLES)('lists the v1 mobile tools and admin destinations for %s', (role) => {
    mockUseAuth.mockReturnValue(auth(role))
    mount()
    const v1 = V1_SIDEBAR[role].mobile
    // Live (ALY-205) is the first More entry; Todos is a tab now (ALY-188.3), so More lists the other v1 tools and the admin entries.
    expect(links()).toEqual(['Live', ...v1.tools.filter((n) => n !== 'Todos'), ...v1.admin])
  })

  it.each(MATRIX_ROLES)('lists the same destinations as the desktop nav minus the tabs for %s', (role) => {
    mockUseAuth.mockReturnValue(auth(role))
    function Probe() {
      const ids = useShellNav().flatMap((g) => g.items.map((i) => i.id))
      return <span data-testid="ids">{ids.join(',')}</span>
    }
    render(
      <MemoryRouter>
        <ConfirmProvider>
          <Probe />
          <MoreScreen />
        </ConfirmProvider>
      </MemoryRouter>,
    )
    const desktop = screen.getByTestId('ids').textContent!.split(',')
    expect(desktop.filter((id) => !['dashboard', 'todos', 'projects', 'kb'].includes(id)).length).toBe(links().length)
  })

  it.each(MATRIX_ROLES)('lists Organization in the account group only when route.organization allows it (%s)', async (role) => {
    mockUseAuth.mockReturnValue(auth(role))
    mount()
    const account = within(screen.getByRole('group', { name: 'Account' }))
    const entry = account.queryByRole('button', { name: 'Organization' })
    if (role === 'admin') {
      expect(entry).toBeInTheDocument()
      await userEvent.click(entry!)
      expect(screen.getByTestId('where')).toHaveTextContent('/organization')
    } else {
      expect(entry).not.toBeInTheDocument()
    }
  })

  it('renders a close control only when onClose is given and calls it', async () => {
    const onClose = vi.fn()
    const { unmount } = render(
      <MemoryRouter>
        <ConfirmProvider>
          <MoreScreen onClose={onClose} />
        </ConfirmProvider>
      </MemoryRouter>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Close More' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    unmount()
    mount()
    expect(screen.queryByRole('button', { name: 'Close More' })).not.toBeInTheDocument()
  })

  it('opens settings and notifies the caller', async () => {
    const onNavigate = vi.fn()
    mount(onNavigate)
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/settings')
    expect(onNavigate).toHaveBeenCalled()
  })

  it('navigates to a destination', async () => {
    mount()
    await userEvent.click(screen.getByRole('link', { name: 'Memories' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/memories')
    expect(screen.queryByRole('link', { name: 'Todos' })).not.toBeInTheDocument()
  })

  it('signs out only after the confirmation', async () => {
    mount()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(mockLogout).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(mockLogout).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    const confirmButtons = await screen.findAllByRole('button', { name: 'Sign out' })
    await userEvent.click(confirmButtons[confirmButtons.length - 1])
    expect(mockLogout).toHaveBeenCalledTimes(1)
  })

  it('puts the Search row right after the connect card, before the team switcher and every destination', () => {
    mount()
    const region = screen.getByRole('region', { name: 'More' })
    const search = within(region).getByRole('button', { name: 'Search' })
    const all = [...region.querySelectorAll('a, button')]
    // ALY-254.4 (AC-26): the connect card sits directly below the title, so it is the first control and Search the second.
    expect(all.indexOf(within(region).getByRole('button', { name: /connect agent/i }))).toBe(0)
    expect(all.indexOf(search)).toBe(1)
  })

  it('Search closes More and opens the command palette', async () => {
    const onNavigate = vi.fn()
    mount(onNavigate)
    await userEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(onNavigate).toHaveBeenCalled()
    expect(paletteStore.getState().open).toBe(true)
  })

  it('Search uses onSearch when given', async () => {
    const onSearch = vi.fn()
    render(
      <MemoryRouter>
        <ConfirmProvider>
          <MoreScreen onSearch={onSearch} />
        </ConfirmProvider>
      </MemoryRouter>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(onSearch).toHaveBeenCalledTimes(1)
  })

  it('has no classic view row, nor any New UI or override control (retired by ALY-78)', () => {
    mount()
    const account = screen.getByRole('group', { name: 'Account' })
    expect(within(account).queryByRole('button', { name: /classic view/i })).toBeNull()
    expect(screen.queryByText(/classic view/i)).toBeNull()
    expect(screen.queryByText(/New UI \(beta\)/)).toBeNull()
    expect(screen.queryByText(/Reset per-screen overrides/)).toBeNull()
  })

  // ALY-254.4 (AC-26, D-15): the connect card directly below the more_ title.
  describe('connect card', () => {
    const card = () => screen.getByRole('button', { name: /connect agent|agents/i })

    it('is a button directly below the title row, with the setup tag', () => {
      act(() => connectStore.setGrants({ status: 'success', count: 0 }))
      mount()
      const titleRow = screen.getByRole('heading', { level: 1 }).parentElement!
      expect(titleRow.nextElementSibling).toBe(card())
      expect(card().tagName).toBe('BUTTON')
      expect(card()).toHaveTextContent('Connect agent')
      expect(within(card()).getByText('setup')).toBeInTheDocument()
      expect(card().className).toEqual(expect.stringContaining('p-ay-14'))
      expect(card().className).toEqual(expect.stringContaining('rounded-ay-16'))
    })

    it('shows the waiting tag, then Agents with the Badge count when connected', () => {
      act(() => connectStore.setGrants({ status: 'success', count: 0 }))
      act(() => connectStore.markWaiting())
      mount()
      expect(within(card()).getByText('waiting')).toBeInTheDocument()
      act(() => connectStore.setGrants({ status: 'success', count: 3 }))
      expect(card()).toHaveTextContent('Agents3')
      expect(within(card()).queryByText('setup')).toBeNull()
      expect(within(card()).queryByText('waiting')).toBeNull()
    })

    it('shows a plain Connect agent while the grants are unknown', () => {
      mount()
      expect(card()).toHaveTextContent(/^Connect agent$/)
    })

    it('opens the dialog on the last harness without closing More, with itself as the opener', async () => {
      window.localStorage.setItem('allye:connect:harness', 'codex')
      const onNavigate = vi.fn()
      act(() => connectStore.setGrants({ status: 'success', count: 0 }))
      mount(onNavigate)
      await userEvent.click(card())
      expect(connectStore.getState().open).toBe(true)
      expect(connectStore.getState().harness).toBe('codex')
      expect(onNavigate).not.toHaveBeenCalled()
      act(() => connectStore.close())
      await new Promise((r) => setTimeout(r, 5))
      expect(card()).toHaveFocus()
    })
  })
})

describe('MoreScreen Install app row (ALY-272 AC-18, AC-21)', () => {
  const account = () => within(screen.getByRole('group', { name: 'Account' }))
  const row = () => account().queryByRole('button', { name: 'Install app' })

  it.each(['installed', 'manual', 'hidden'] as const)('is hidden in state %s', (state) => {
    pwa.state = state
    mount()
    expect(row()).toBeNull()
    expect(screen.queryByText('Install app')).toBeNull()
  })

  it.each(['prompt', 'ios'] as const)('is the Account group row after Settings in state %s', (state) => {
    pwa.state = state
    mount()
    const buttons = account().getAllByRole('button').map((b) => b.textContent)
    expect(buttons.slice(0, 2)).toEqual(['Settings', 'Install app'])
    expect(row()).toBeInTheDocument()
  })

  it('appears and disappears with the state', () => {
    mount()
    expect(row()).toBeNull()
    setInstallState('prompt')
    expect(row()).toBeInTheDocument()
    setInstallState('installed')
    expect(row()).toBeNull()
  })

  it('does not prompt on render, mount or a state change (AC-19)', () => {
    mount()
    setInstallState('prompt')
    setInstallState('ios')
    expect(pwa.promptInstall).not.toHaveBeenCalled()
  })

  it('prompt: a press calls promptInstall once, a double press does not repeat it, and More stays open', () => {
    pwa.state = 'prompt'
    let resolve: (value: string) => void = () => {}
    pwa.promptInstall.mockReturnValue(new Promise((r) => (resolve = r)))
    const onNavigate = vi.fn()
    mount(onNavigate)
    fireEvent.click(row()!)
    fireEvent.click(row()!)
    expect(pwa.promptInstall).toHaveBeenCalledTimes(1)
    expect(onNavigate).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    act(() => resolve('dismissed'))
  })

  it('ios: a press opens the instructions sheet over More without closing it, and Done returns focus to the row', async () => {
    pwa.state = 'ios'
    const onNavigate = vi.fn()
    mount(onNavigate)
    const opener = row()!
    await userEvent.click(opener)
    const dialog = await screen.findByRole('dialog', { name: 'Install Allye' })
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Tap Share in the browser toolbar.',
      'Choose Add to Home Screen.',
      'Keep Open as Web App on, if you see it.',
      'Open Allye from your Home Screen and sign in.',
    ])
    expect(pwa.promptInstall).not.toHaveBeenCalled()
    expect(onNavigate).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(opener).toHaveFocus())
  })
})
