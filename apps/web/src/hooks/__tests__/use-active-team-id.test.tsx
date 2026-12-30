import { describe, it, expect, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { teamScopeStore, UNSET_TEAM_SCOPE } from '@/lib/team-scope-store'
import { useActiveTeamId, useTeamScope } from '@/hooks/use-active-team-id'

// The shape ~190 suites use (AC-17, NFR-04): a factory that exports only useAuth. The hooks must keep
// working under it, so they never read the auth module.
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => {
    throw new Error('the team scope hooks must not read the auth context')
  },
}))

describe('useTeamScope', () => {
  it('is unset outside an AuthProvider, even with the auth module mocked with only useAuth', () => {
    const { result } = renderHook(() => useTeamScope())
    expect(result.current).toBe(UNSET_TEAM_SCOPE)
  })

  it('follows the store', () => {
    const { result } = renderHook(() => useTeamScope())

    act(() => teamScopeStore.setPending())
    expect(result.current).toEqual({ status: 'pending', teamId: null, hasTeams: true })

    act(() => teamScopeStore.setReady('team-a', true))
    expect(result.current).toEqual({ status: 'ready', teamId: 'team-a', hasTeams: true })

    act(() => teamScopeStore.reset())
    expect(result.current).toBe(UNSET_TEAM_SCOPE)
  })

  it('does not re-render when the store value is unchanged', () => {
    let renders = 0
    renderHook(() => {
      renders += 1
      return useTeamScope()
    })
    act(() => teamScopeStore.setReady('t1', true))
    const afterChange = renders

    act(() => teamScopeStore.setReady('t1', true))
    expect(renders).toBe(afterChange)
  })
})

describe('useActiveTeamId', () => {
  it('is undefined while unset, pending or ready without a team', () => {
    const { result } = renderHook(() => useActiveTeamId())
    expect(result.current).toBeUndefined()

    act(() => teamScopeStore.setPending())
    expect(result.current).toBeUndefined()

    act(() => teamScopeStore.setReady(null, false))
    expect(result.current).toBeUndefined()
  })

  it('is the team id once the team is ready, and follows a switch', () => {
    const { result } = renderHook(() => useActiveTeamId())

    act(() => teamScopeStore.setReady('t1', true))
    expect(result.current).toBe('t1')

    act(() => teamScopeStore.setReady('t2', true))
    expect(result.current).toBe('t2')
  })
})
