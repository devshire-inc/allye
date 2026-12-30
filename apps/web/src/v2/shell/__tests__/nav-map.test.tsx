import { renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MATRIX_ROLES, V1_SIDEBAR, roleAuth } from '@v2/access/testing'
import { ROUTE_IDS, ROUTE_PATTERNS } from '@v2/switch/route-ids'
import { NAV_GROUPS, useShellNav } from '../nav-map'

const mockUseAuth = vi.fn()
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mockUseAuth() }))

beforeEach(() => vi.clearAllMocks())

describe('nav map (BR-01, D-04)', () => {
  it('groups by id: WORK, KNOWLEDGE, WORKSPACE', () => {
    expect(NAV_GROUPS.map((g) => [g.label, g.entries.map((e) => e.id)])).toEqual([
      ['// WORK', ['dashboard', 'live', 'projects', 'todos']],
      ['// KNOWLEDGE', ['kb', 'memories', 'skills']],
      ['// WORKSPACE', ['team', 'api-catalog']],
    ])
  })

  it('routes every item from ROUTE_PATTERNS, Todos to its v1 path', () => {
    mockUseAuth.mockReturnValue(roleAuth('admin'))
    const { result } = renderHook(() => useShellNav(), { wrapper: MemoryRouter })
    const paths = Object.fromEntries(result.current.flatMap((g) => g.items.map((i) => [i.id, i.path])))
    expect(paths.todos).toBe(ROUTE_PATTERNS[ROUTE_IDS.todos][0])
    expect(paths.todos).toBe('/todos')
    expect(paths['api-catalog']).toBe('/api-catalog')
  })

  it.each(MATRIX_ROLES)('shows the v1 sidebar items for %s', (role) => {
    mockUseAuth.mockReturnValue(roleAuth(role))
    const { result } = renderHook(() => useShellNav(), { wrapper: MemoryRouter })
    const titles = result.current.flatMap((g) => g.items.map((i) => i.title))
    const v1 = V1_SIDEBAR[role].desktop
    const primary = v1.primary.filter((t) => t !== 'My Work').flatMap((t) => (t === 'Dashboard' ? ['Home', 'Live'] : [t])) // ALY-185, ALY-205
    expect([...titles].sort()).toEqual([...primary, ...v1.secondary].sort())
  })

  it('omits a group with no visible item', () => {
    mockUseAuth.mockReturnValue({ ...roleAuth('viewer'), permissions: [] })
    const { result } = renderHook(() => useShellNav(), { wrapper: MemoryRouter })
    expect(result.current.map((g) => g.id)).toEqual(['work', 'knowledge'])
  })

  it('hides the Team entry on the free plan, keeps it otherwise (ALY-239)', () => {
    const ids = (tenant: unknown) => {
      mockUseAuth.mockReturnValue({ ...roleAuth('admin'), tenant })
      const { result } = renderHook(() => useShellNav(), { wrapper: MemoryRouter })
      return result.current.flatMap((g) => g.items.map((i) => i.id))
    }
    expect(ids({ plan: { id: '1', name: 'Free', type: 'free' } })).not.toContain('team')
    expect(ids({ plan: { id: '1', name: 'Free', type: 'free' } })).toContain('api-catalog')
    expect(ids({ plan: { id: '2', name: 'Owner', type: 'owner' } })).toContain('team')
    expect(ids(undefined)).toContain('team')
  })
})
