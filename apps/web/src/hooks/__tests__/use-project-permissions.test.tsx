import { describe, it, expect, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const mockUseAuth = vi.fn()
vi.mock('@/contexts/auth.context', () => ({ useAuth: () => mockUseAuth() }))

const { useProjectPermissions } = await import('@/hooks/use-project-permissions')

describe('useProjectPermissions', () => {
  it('own team with update', () => {
    mockUseAuth.mockReturnValue({
      permissions: ['projects:select', 'projects:insert', 'projects:update'],
      teams: [{ id: 't1' }],
    })
    const { result } = renderHook(() => useProjectPermissions('t1'))
    expect(result.current).toEqual({ canRead: true, canCreate: true, canUpdate: true, canManage: false })
  })

  it('another team without manage is read-only', () => {
    mockUseAuth.mockReturnValue({ permissions: ['projects:select', 'projects:update'], teams: [{ id: 't1' }] })
    const { result } = renderHook(() => useProjectPermissions('t2'))
    expect(result.current.canRead).toBe(true)
    expect(result.current.canUpdate).toBe(false)
  })

  it('handles a missing auth state', () => {
    mockUseAuth.mockReturnValue({ permissions: undefined, teams: undefined })
    const { result } = renderHook(() => useProjectPermissions())
    expect(result.current.canRead).toBe(false)
  })
})
