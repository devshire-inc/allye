import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'

vi.mock('@/contexts/auth.context', () => ({
  useAuth: vi.fn(),
}))

import { useAuth } from '@/contexts/auth.context'
import { usePermissions } from '@/hooks/use-permissions'

const mockPermissions = [
  'projects:select',
  'projects:insert',
  'projects:update',
  'projects:delete',
  'skills:select',
  'skills:manage',
  'docs:select',
  'docs:export',
  'docs:import',
]

describe('use-permissions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(useAuth).mockReturnValue({
      permissions: mockPermissions,
    } as unknown as ReturnType<typeof useAuth>)
  })

  it('can returns true for existing permission', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.can('projects', 'select')).toBe(true)
  })

  it('can returns false for non-existing permission', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.can('projects', 'manage')).toBe(false)
  })

  it('canRead checks select action', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.canRead('projects')).toBe(true)
    expect(result.current.canRead('analytics')).toBe(false)
  })

  it('canCreate checks insert action', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.canCreate('projects')).toBe(true)
    expect(result.current.canCreate('skills')).toBe(false)
  })

  it('canUpdate checks update action', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.canUpdate('projects')).toBe(true)
    expect(result.current.canUpdate('skills')).toBe(false)
  })

  it('canDelete checks delete action', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.canDelete('projects')).toBe(true)
    expect(result.current.canDelete('skills')).toBe(false)
  })

  it('canExport checks export action', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.canExport('docs')).toBe(true)
    expect(result.current.canExport('projects')).toBe(false)
  })

  it('canImport checks import action', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.canImport('docs')).toBe(true)
    expect(result.current.canImport('projects')).toBe(false)
  })

  it('canManage checks manage action', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.canManage('skills')).toBe(true)
    expect(result.current.canManage('projects')).toBe(false)
  })

  it('hasAnyPermission returns true when module has any permission', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.hasAnyPermission('projects')).toBe(true)
    expect(result.current.hasAnyPermission('skills')).toBe(true)
  })

  it('hasAnyPermission returns false when module has no permissions', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.hasAnyPermission('analytics')).toBe(false)
  })

  it('getActionsForModule returns list of actions', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.getActionsForModule('projects')).toEqual([
      'select',
      'insert',
      'update',
      'delete',
    ])
    expect(result.current.getActionsForModule('skills')).toEqual(['select', 'manage'])
  })

  it('returns the raw permissions array', () => {
    const { result } = renderHook(() => usePermissions())
    expect(result.current.permissions).toEqual(mockPermissions)
  })
})
