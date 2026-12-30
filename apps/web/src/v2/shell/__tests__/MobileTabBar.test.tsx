import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MATRIX_ROLES, V1_SIDEBAR, roleAuth } from '@v2/access/testing'
import { ConfirmProvider, Dialog, DialogContent, DialogDescription, DialogTitle } from '@v2/ui'
import { connectStore } from '../connect-store'
import { paletteStore, usePaletteStore } from '../palette-store'
import { MobileTabBar } from '../MobileTabBar'

const mockUseAuth = vi.fn()
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mockUseAuth() }))
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => true }))

function mount(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ConfirmProvider>
        <MobileTabBar />
      </ConfirmProvider>
    </MemoryRouter>,
  )
}

function Where() {
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  return (
    <>
      <span data-testid="where">{pathname + search}</span>
      <button type="button" onClick={() => navigate(-1)}>
        history back
      </button>
    </>
  )
}

const tabs = () => within(screen.getByRole('navigation', { name: 'Tabs' }))

beforeEach(() => {
  act(() => connectStore.reset())
  mockUseAuth.mockReturnValue({ ...roleAuth('admin'), user: { name: 'Ada' }, tenant: null, logout: vi.fn() })
})

describe('MobileTabBar (AC-13)', () => {
  it('renders Home, Todos, Projects, KB and More in order (AC-03)', () => {
    mount()
    const nav = screen.getByRole('navigation', { name: 'Tabs' })
    const labels = [...nav.querySelectorAll('a, button')].map((e) => e.textContent)
    expect(labels).toEqual(['Home', 'Todos', 'Projects', 'KB', 'More'])
  })

  it('marks the current tab, keeping Projects current on a project page', () => {
    mount('/projects/ALY/specs')
    expect(tabs().getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page')
    expect(tabs().getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current')
  })

  it('links the tabs to the nav-map destinations', () => {
    mount()
    expect(tabs().queryByRole('link', { name: 'My Work' })).not.toBeInTheDocument()
    expect(tabs().getByRole('link', { name: 'KB' })).toHaveAttribute('href', '/kb')
    expect(tabs().getByRole('link', { name: 'Todos' })).toHaveAttribute('href', '/todos')
  })

  it('marks Todos current on the todos route and no other tab (AC-03)', () => {
    mount('/todos')
    expect(tabs().getByRole('link', { name: 'Todos' })).toHaveAttribute('aria-current', 'page')
    expect(tabs().getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current')
    expect(tabs().getByRole('button', { name: 'More' })).not.toHaveAttribute('aria-current')
  })

  it('opens More with the remaining destinations and the account actions, then closes on a tab', () => {
    mount('/')
    fireEvent.click(tabs().getByRole('button', { name: 'More' }))
    const more = screen.getByRole('region', { name: 'More' })
    expect(tabs().getByRole('button', { name: 'More' })).toHaveAttribute('aria-current', 'page')
    expect(within(more).getByRole('link', { name: 'Memories' })).toBeInTheDocument()
    expect(within(more).queryByRole('link', { name: 'Todos' })).not.toBeInTheDocument()
    expect(within(more).getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
    fireEvent.click(tabs().getByRole('link', { name: 'Projects' }))
    expect(screen.queryByRole('region', { name: 'More' })).not.toBeInTheDocument()
  })

  it.each(MATRIX_ROLES)('shows the v1 mobile workspace tabs for %s', (role) => {
    mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { name: 'Ada' }, logout: vi.fn() })
    mount()
    const names = tabs().getAllByRole('link').map((l) => l.textContent)
    const v1 = V1_SIDEBAR[role].mobile.workspace.filter((n) => n !== 'My Work').map((n) => (n === 'Dashboard' ? 'Home' : n === 'Knowledge base' ? 'KB' : n))
    // Todos (a v1 Tools entry) takes the My Work slot right after Home (ALY-188.3).
    expect(names).toEqual(['Home', 'Todos', ...v1.slice(1)])
  })

  it('hides Projects without projects:select', () => {
    mockUseAuth.mockReturnValue({ ...roleAuth('viewer'), permissions: [], user: { name: 'Ada' }, logout: vi.fn() })
    mount()
    expect(tabs().queryByRole('link', { name: 'Projects' })).not.toBeInTheDocument()
    expect(tabs().getByRole('link', { name: 'Home' })).toBeInTheDocument()
  })

  it('moves focus into More on open, makes the page behind inert, and Escape closes with focus back on More', () => {
    render(
      <MemoryRouter>
        <ConfirmProvider>
          <div>
            <main data-testid="page">
              <button>behind</button>
            </main>
            <MobileTabBar />
          </div>
        </ConfirmProvider>
      </MemoryRouter>,
    )
    const more = tabs().getByRole('button', { name: 'More' })
    fireEvent.click(more)
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus()
    expect(screen.getByTestId('page')).toHaveAttribute('inert')
    expect(screen.getByRole('navigation', { name: 'Tabs' })).not.toHaveAttribute('inert')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'More' })).not.toBeInTheDocument()
    expect(more).toHaveFocus()
    expect(screen.getByTestId('page')).not.toHaveAttribute('inert')
  })

  it('Search closes More, clears inert, opens the palette and returns focus to the More tab when it closes', async () => {
    function Palette() {
      const { open, close } = usePaletteStore()
      return (
        <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
          <DialogContent>
            <DialogTitle>Search and commands</DialogTitle>
            <DialogDescription>palette</DialogDescription>
            <input aria-label="palette input" />
          </DialogContent>
        </Dialog>
      )
    }
    paletteStore.reset()
    render(
      <MemoryRouter>
        <ConfirmProvider>
          <div>
            <main data-testid="page">
              <button>behind</button>
            </main>
            <MobileTabBar />
            <Palette />
          </div>
        </ConfirmProvider>
      </MemoryRouter>,
    )
    const more = tabs().getByRole('button', { name: 'More' })
    fireEvent.click(more)
    expect(screen.getByTestId('page')).toHaveAttribute('inert')
    fireEvent.click(within(screen.getByRole('region', { name: 'More' })).getByRole('button', { name: 'Search' }))
    expect(screen.queryByRole('region', { name: 'More' })).not.toBeInTheDocument()
    expect(screen.getByTestId('page')).not.toHaveAttribute('inert')
    expect(paletteStore.getState().open).toBe(true)
    await screen.findByRole('dialog')
    fireEvent.keyDown(await screen.findByLabelText('palette input'), { key: 'Escape' })
    await waitFor(() => expect(paletteStore.getState().open).toBe(false))
    await waitFor(() => expect(more).toHaveFocus())
  })

  it('reflects More in history: Back dismisses it and the URL path and query are kept (AC-02)', () => {
    render(
      <MemoryRouter initialEntries={['/projects?view=list']}>
        <ConfirmProvider>
          <MobileTabBar />
          <Where />
        </ConfirmProvider>
      </MemoryRouter>,
    )
    fireEvent.click(tabs().getByRole('button', { name: 'More' }))
    expect(screen.getByRole('region', { name: 'More' })).toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/projects?view=list')
    fireEvent.click(screen.getByRole('button', { name: 'history back' }))
    expect(screen.queryByRole('region', { name: 'More' })).not.toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/projects?view=list')
  })

  it('the close control dismisses More and returns to the previous tab (AC-01)', () => {
    mount('/projects')
    fireEvent.click(tabs().getByRole('button', { name: 'More' }))
    fireEvent.click(within(screen.getByRole('region', { name: 'More' })).getByRole('button', { name: 'Close More' }))
    expect(screen.queryByRole('region', { name: 'More' })).not.toBeInTheDocument()
    expect(tabs().getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page')
    expect(tabs().getByRole('button', { name: 'More' })).not.toHaveAttribute('aria-current')
  })

  it('marks no tab on an unknown route, but keeps More current on a non-tab destination (AC-05)', () => {
    const unknown = mount('/no/such/page')
    expect(tabs().getAllByRole('link').some((l) => l.hasAttribute('aria-current'))).toBe(false)
    expect(tabs().getByRole('button', { name: 'More' })).not.toHaveAttribute('aria-current')
    unknown.unmount()
    mount('/memories')
    expect(tabs().getByRole('button', { name: 'More' })).toHaveAttribute('aria-current', 'page')
  })

  it('Sign out closes More behind its confirmation, so Cancel returns to the page', async () => {
    mount('/projects')
    fireEvent.click(tabs().getByRole('button', { name: 'More' }))
    fireEvent.click(within(screen.getByRole('region', { name: 'More' })).getByRole('button', { name: 'Sign out' }))
    expect(screen.queryByRole('region', { name: 'More' })).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(tabs().getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page')
  })

  it('after a destination and Back, More is open again and its close control returns to the original page', () => {
    render(
      <MemoryRouter initialEntries={['/projects']}>
        <ConfirmProvider>
          <MobileTabBar />
          <Where />
        </ConfirmProvider>
      </MemoryRouter>,
    )
    fireEvent.click(tabs().getByRole('button', { name: 'More' }))
    fireEvent.click(within(screen.getByRole('region', { name: 'More' })).getByRole('link', { name: 'Memories' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/memories')
    fireEvent.click(screen.getByRole('button', { name: 'history back' }))
    fireEvent.click(within(screen.getByRole('region', { name: 'More' })).getByRole('button', { name: 'Close More' }))
    expect(screen.queryByRole('region', { name: 'More' })).not.toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/projects')
  })

  // ALY-254.4 (AC-27): the not-connected dot on the More pill, exposed through aria-describedby.
  describe('connect state on the More tab (AC-27)', () => {
    const moreTab = () => tabs().getByRole('button', { name: 'More' })
    const dot = () => moreTab().querySelector('span[aria-hidden="true"]')

    it('shows no dot and no description while the grants are unknown or connected', () => {
      mount()
      expect(dot()).toBeNull()
      expect(moreTab()).not.toHaveAttribute('aria-describedby')
      act(() => connectStore.setGrants({ status: 'success', count: 1 }))
      expect(dot()).toBeNull()
      expect(moreTab()).not.toHaveAttribute('aria-describedby')
    })

    it('setup: a static dot inside the pill and the state text outside the button; tab text unchanged', () => {
      mount()
      act(() => connectStore.setGrants({ status: 'success', count: 0 }))
      const pill = moreTab().querySelector('span')!
      expect(pill.querySelector('span[aria-hidden="true"]')).not.toBeNull()
      expect(dot()!.className).toEqual(expect.stringContaining('bg-ay-warn'))
      expect(dot()!.className).not.toEqual(expect.stringContaining('animate-ay-pulse'))
      const described = document.getElementById(moreTab().getAttribute('aria-describedby')!)!
      expect(described).toHaveTextContent('Connect agent, setup needed')
      expect(moreTab().contains(described)).toBe(false)
      const nav = screen.getByRole('navigation', { name: 'Tabs' })
      expect([...nav.querySelectorAll('a, button')].map((e) => e.textContent)).toEqual(['Home', 'Todos', 'Projects', 'KB', 'More'])
      expect(moreTab()).toHaveAccessibleName('More')
    })

    it('waiting: the dot pulses and the description says so', () => {
      mount()
      act(() => connectStore.setGrants({ status: 'success', count: 0 }))
      act(() => connectStore.markWaiting())
      expect(dot()!.className).toEqual(expect.stringContaining('animate-ay-pulse'))
      expect(document.getElementById(moreTab().getAttribute('aria-describedby')!)).toHaveTextContent(
        'Connect agent, waiting for the first connection',
      )
    })

    it('Escape closes More, but not while the connect dialog is open or already handled it', () => {
      mount()
      fireEvent.click(moreTab())
      expect(screen.getByRole('region', { name: 'More' })).toBeInTheDocument()
      act(() => connectStore.openConnect())
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.getByRole('region', { name: 'More' })).toBeInTheDocument()
      act(() => connectStore.close())
      const handled = createEvent.keyDown(document, { key: 'Escape', cancelable: true })
      handled.preventDefault()
      fireEvent(document, handled)
      expect(screen.getByRole('region', { name: 'More' })).toBeInTheDocument()
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('region', { name: 'More' })).not.toBeInTheDocument()
    })
  })
})
