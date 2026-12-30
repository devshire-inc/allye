import { describe, it, expect, vi } from 'vitest'
import { teamScopeStore, UNSET_TEAM_SCOPE } from '@/lib/team-scope-store'

describe('teamScopeStore', () => {
  it('starts unset (unscoped and enabled, as before the store existed)', () => {
    expect(teamScopeStore.getState()).toBe(UNSET_TEAM_SCOPE)
    expect(UNSET_TEAM_SCOPE).toEqual({ status: 'unset', teamId: null, hasTeams: false })
  })

  it('returns the same reference until the value changes', () => {
    const first = teamScopeStore.getState()
    expect(teamScopeStore.getState()).toBe(first)

    teamScopeStore.setReady('t1', true)
    const ready = teamScopeStore.getState()
    expect(ready).not.toBe(first)
    expect(teamScopeStore.getState()).toBe(ready)
  })

  it('setPending marks a team that is not known yet', () => {
    teamScopeStore.setPending()
    expect(teamScopeStore.getState()).toEqual({ status: 'pending', teamId: null, hasTeams: true })
  })

  it('setReady stores the team and whether the user has teams', () => {
    teamScopeStore.setReady('team-a', true)
    expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: 'team-a', hasTeams: true })

    teamScopeStore.setReady(null, false)
    expect(teamScopeStore.getState()).toEqual({ status: 'ready', teamId: null, hasTeams: false })
  })

  it('never validates the id format', () => {
    teamScopeStore.setReady('not-a-uuid', true)
    expect(teamScopeStore.getState().teamId).toBe('not-a-uuid')
  })

  it('notifies subscribers once per change and not when the value is unchanged', () => {
    const listener = vi.fn()
    const unsubscribe = teamScopeStore.subscribe(listener)

    teamScopeStore.setPending()
    teamScopeStore.setPending()
    expect(listener).toHaveBeenCalledTimes(1)

    teamScopeStore.setReady('t1', true)
    const ready = teamScopeStore.getState()
    teamScopeStore.setReady('t1', true)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(teamScopeStore.getState()).toBe(ready)

    teamScopeStore.setReady('t1', false)
    teamScopeStore.setReady('t2', false)
    expect(listener).toHaveBeenCalledTimes(4)

    unsubscribe()
    teamScopeStore.setReady('t3', true)
    expect(listener).toHaveBeenCalledTimes(4)
  })

  it('reset returns to the unset reference and notifies only when something changed', () => {
    const listener = vi.fn()
    const unsubscribe = teamScopeStore.subscribe(listener)

    teamScopeStore.reset()
    expect(listener).not.toHaveBeenCalled()

    teamScopeStore.setReady('t1', true)
    teamScopeStore.reset()
    expect(teamScopeStore.getState()).toBe(UNSET_TEAM_SCOPE)
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })
})
