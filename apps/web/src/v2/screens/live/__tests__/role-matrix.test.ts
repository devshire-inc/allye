import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { GATES } from '@v2/access'
import { MATRIX_ROLES, roleAuth } from '@v2/access/testing'
import { useShellNav } from '@v2/shell/nav-map'
import { ROUTE_IDS, ROUTE_PATTERNS, routeIdForPathname } from '@v2/switch/route-ids'

const h = vi.hoisted(() => ({ auth: { current: {} as Record<string, unknown> } }))
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => h.auth.current }))

/**
 * Live has no permission gate (AC-08, BR-01): /live is open to every signed-in user, like /todos, so
 * GATES carries no live entry and no route guard exists for it.
 */
describe('Live role matrix', () => {
  it('has no gate in the inventory', () => {
    expect(GATES.filter((g) => /^live\./.test(g.id))).toEqual([])
  })

  it.each(MATRIX_ROLES)('lets role %s open /live (no route-level permission)', (role) => {
    expect(role).toBeTruthy()
    expect(ROUTE_PATTERNS.live).toEqual(['/live'])
    expect(routeIdForPathname('/live')).toBe(ROUTE_IDS.live)
  })

  it.each(MATRIX_ROLES)('shows Live right after Home in // WORK for role %s', (role) => {
    h.auth.current = { user: { id: 'u1' }, ...roleAuth(role) }
    const { result } = renderHook(() => useShellNav())
    const work = result.current.find((g) => g.id === 'work')
    const ids = work?.items.map((i) => i.id) ?? []
    expect(ids.indexOf('live')).toBe(ids.indexOf('dashboard') + 1)
    const live = work?.items.find((i) => i.id === 'live')
    expect(live).toMatchObject({ title: 'Live', glyph: 'live', path: '/live' })
  })
})
