import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmProvider } from '@v2/ui'
import { MATRIX_ROLES, V1_SIDEBAR, roleAuth } from '@v2/access/testing'
import { AppNav, NAV_COLLAPSED_KEY } from '../AppNav'
import { connectStore } from '../connect-store'
import { paletteStore } from '../palette-store'

const mockUseAuth = vi.fn()
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mockUseAuth() }))
// The tree has its own tests (ProjectTree.test.tsx); AppNav tests cover only the nav.
vi.mock('../ProjectTree', () => ({ ProjectTree: () => null }))

function mount(path = '/') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ConfirmProvider>
        <AppNav />
      </ConfirmProvider>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  window.localStorage.clear()
  act(() => paletteStore.reset())
  act(() => connectStore.reset())
  mockUseAuth.mockReturnValue(roleAuth('admin'))
})

describe('AppNav (AC-02)', () => {
  it('renders the three sections in order with their items', () => {
    mount()
    const nav = screen.getByRole('navigation', { name: 'Allye' })
    const sections = within(nav).getAllByRole('region')
    expect(sections.map((s) => s.getAttribute('aria-label'))).toEqual(['work', 'knowledge', 'workspace'])
    expect(within(sections[0]).getAllByRole('link').map((l) => l.textContent)).toEqual([
      'Home',
      'Live',
      'Projects',
      'Todos',
    ])
    expect(within(sections[2]).getAllByRole('link').map((l) => l.textContent)).toEqual(['Team', 'API Catalog'])
  })

  it('marks the current destination, keeping Projects current on a project page', () => {
    mount('/projects/ALY/specs')
    expect(screen.getByRole('link', { name: 'Projects' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('link', { name: 'Projects' })).toHaveClass('border-ay-b', 'bg-ay-as', 'text-ay-a')
    expect(screen.getByRole('link', { name: 'Home' })).toHaveClass('border-transparent', 'hover:bg-ay-r')
  })

  it.each(MATRIX_ROLES)('shows the v1 items for %s', (role) => {
    mockUseAuth.mockReturnValue(roleAuth(role))
    mount()
    const names = within(screen.getByRole('navigation', { name: 'Allye' }))
      .getAllByRole('link')
      .map((l) => l.getAttribute('aria-label'))
    const v1 = V1_SIDEBAR[role].desktop
    const primary = v1.primary.filter((t) => t !== 'My Work').flatMap((t) => (t === 'Dashboard' ? ['Home', 'Live'] : [t])) // ALY-185, ALY-205
    expect([...names].sort()).toEqual([...primary, ...v1.secondary].sort())
  })

  it('collapses to the rail, persists it and restores after remount', () => {
    const first = mount()
    expect(screen.getByRole('navigation', { name: 'Allye' })).toHaveAttribute('data-collapsed', 'false')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(screen.getByRole('navigation', { name: 'Allye' })).toHaveAttribute('data-collapsed', 'true')
    expect(window.localStorage.getItem(NAV_COLLAPSED_KEY)).toBe('1')
    expect(screen.queryByText('// WORK')).toBeNull()
    expect(screen.getByRole('link', { name: 'Home' })).toBeInTheDocument()
    first.unmount()
    mount()
    expect(screen.getByRole('navigation', { name: 'Allye' })).toHaveAttribute('data-collapsed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Expand sidebar' }))
    expect(window.localStorage.getItem(NAV_COLLAPSED_KEY)).toBe('0')
  })

  it('animates the sidebar logo like the prototype (motion idle, expanded and collapsed)', () => {
    const { container } = mount()
    const logo = () => container.querySelector('[data-motion]')
    // matchMedia is absent or not reduced in jsdom, so the requested idle motion is the effective one
    expect(logo()).toHaveAttribute('data-motion', 'idle')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(logo()).toHaveAttribute('data-motion', 'idle')
  })

  it('survives unavailable storage', () => {
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    expect(screen.getByRole('navigation', { name: 'Allye' })).toHaveAttribute('data-collapsed', 'true')
    spy.mockRestore()
    set.mockRestore()
  })

  it('opens the palette from the search control, expanded and collapsed', () => {
    mount()
    fireEvent.click(screen.getByRole('textbox', { name: 'Search' }))
    expect(paletteStore.getState().open).toBe(true)
    act(() => paletteStore.reset())
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    expect(paletteStore.getState().open).toBe(true)
  })

  // ALY-254.4 (AC-01, AC-02, AC-05, AC-06, D-14): the connect entry is a button in the bottom block above the search.
  describe('connect entry', () => {
    const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)

    it('sits in the bottom block above the search control and is not a nav link', () => {
      act(() => connectStore.setGrants({ status: 'success', count: 0 }))
      mount()
      const entry = screen.getByRole('button', { name: /connect agent/i })
      expect(before(entry, screen.getByRole('textbox', { name: 'Search' }))).toBe(true)
      expect(within(screen.getByRole('navigation', { name: 'Allye' })).queryAllByRole('link', { name: /agent/i })).toEqual([])
    })

    it('opens the connect dialog', () => {
      act(() => connectStore.setGrants({ status: 'success', count: 0 }))
      mount()
      fireEvent.click(screen.getByRole('button', { name: /connect agent/i }))
      expect(connectStore.getState().open).toBe(true)
    })

    it('shows Agents with the count when connected, and the icon-only rail form when collapsed', () => {
      act(() => connectStore.setGrants({ status: 'success', count: 2 }))
      mount()
      expect(screen.getByRole('button', { name: /agents/i })).toHaveTextContent('Agents2')
      fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
      const rail = screen.getByRole('button', { name: 'Agents, 2 connected' })
      expect(rail).toHaveAttribute('title', 'Agents, 2 connected')
      expect(before(rail, screen.getByRole('button', { name: 'Search' }))).toBe(true)
    })

    it('is a plain Connect agent while the grants are unknown', () => {
      mount()
      expect(screen.getByRole('button', { name: 'Connect agent' })).toHaveTextContent(/^Connect agent$/)
    })
  })
})
