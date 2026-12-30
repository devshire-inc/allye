// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import {
  ADDRESSED_FILTER_KEYS,
  isAddressed,
  isTeamScoped,
  keepPreviousWithinTeam,
  scopeEnabled,
  withActiveTeam,
  type TeamScopeOptions,
} from '@/lib/team-scope'
import { UNSET_TEAM_SCOPE, type TeamScope } from '@/lib/team-scope-store'
import { queryKeys } from '@/lib/query-keys'
import type { SpecFilterDto, TaskFilterDto, TaskNextFilterDto } from '@/types/projects.types'

const PENDING: TeamScope = { status: 'pending', teamId: null, hasTeams: true }
const READY_NO_TEAM: TeamScope = { status: 'ready', teamId: null, hasTeams: false }
const ready = (teamId: string): TeamScope => ({ status: 'ready', teamId, hasTeams: true })

describe('isAddressed', () => {
  it('lists project_id, spec_id and epic_id as the addressing keys', () => {
    expect(ADDRESSED_FILTER_KEYS).toEqual(['project_id', 'spec_id', 'epic_id'])
  })

  it.each<[string, object, boolean]>([
    ['project_id', { project_id: 'p1' }, true],
    ['spec_id', { spec_id: 's1' }, true],
    ['epic_id', { epic_id: 'e1' }, true],
    ['an empty spec_id (spec still loading)', { spec_id: '' }, true],
    ['an empty project_id', { project_id: '' }, true],
    ['no filters', {}, false],
    ['an undefined spec_id', { spec_id: undefined }, false],
    ['a null project_id', { project_id: null }, false],
    ['other filters only', { status: 'todo', assignee_id: 'me' }, false],
    ['only a team_id', { team_id: 't1' }, false],
  ])('%s → %s', (_label, filters, expected) => {
    expect(isAddressed(filters)).toBe(expected)
  })
})

describe('isTeamScoped', () => {
  it.each<[string, object, TeamScopeOptions | undefined, boolean]>([
    ['plain filters', { status: 'todo' }, undefined, true],
    ['no filters', {}, undefined, true],
    ['allTeams: false', {}, { allTeams: false }, true],
    ['allTeams: true', { status: 'todo' }, { allTeams: true }, false],
    ['addressed by project', { project_id: 'p1' }, undefined, false],
    ['addressed by an empty spec_id', { spec_id: '' }, undefined, false],
    ['addressed by epic', { epic_id: 'e1' }, undefined, false],
    ['an explicit team_id', { team_id: 'team-b' }, undefined, false],
    ['an empty team_id', { team_id: '' }, undefined, true],
    ['an undefined team_id', { team_id: undefined }, undefined, true],
  ])('%s → %s', (_label, filters, options, expected) => {
    expect(isTeamScoped(filters, options)).toBe(expected)
  })
})

describe('withActiveTeam', () => {
  it.each<[string, TeamScope, string]>([
    ['a short id', ready('t1'), 't1'],
    ['a slug id', ready('team-a'), 'team-a'],
    ['a lowercase UUID', ready('0f8e3a2c-1b4d-4c6e-9a7b-2d5f8e1c3b6a'), '0f8e3a2c-1b4d-4c6e-9a7b-2d5f8e1c3b6a'],
    ['an uppercase UUID', ready('0F8E3A2C-1B4D-4C6E-9A7B-2D5F8E1C3B6A'), '0F8E3A2C-1B4D-4C6E-9A7B-2D5F8E1C3B6A'],
  ])('adds the ready team as given (%s, never validated)', (_label, scope, teamId) => {
    const filters: TaskFilterDto = { status: 'todo', assignee_id: 'me' }

    expect(withActiveTeam(filters, scope)).toEqual({ status: 'todo', assignee_id: 'me', team_id: teamId })
  })

  it('replaces an empty team_id with the ready team', () => {
    expect(withActiveTeam({ team_id: '' }, ready('t1'))).toEqual({ team_id: 't1' })
  })

  it('does not mutate the filters it is given', () => {
    const filters: SpecFilterDto = { status: 'in_review' }

    const scoped = withActiveTeam(filters, ready('t1'))

    expect(scoped).not.toBe(filters)
    expect(filters).toEqual({ status: 'in_review' })
  })

  it.each<[string, object, TeamScope, TeamScopeOptions | undefined]>([
    ['the store is unset', { status: 'todo' }, UNSET_TEAM_SCOPE, undefined],
    ['the team is pending', { status: 'todo' }, PENDING, undefined],
    ['the scope is ready without a team', { status: 'todo' }, READY_NO_TEAM, undefined],
    ['allTeams is set', { status: 'todo' }, ready('t1'), { allTeams: true }],
    ['addressed by project', { project_id: 'p1' }, ready('t1'), undefined],
    ['addressed by spec', { spec_id: 's1' }, ready('t1'), undefined],
    ['addressed by an empty spec_id', { spec_id: '' }, ready('t1'), undefined],
    ['addressed by epic', { epic_id: 'e1', status: 'todo' }, ready('t1'), undefined],
    ['no filters and unset', {}, UNSET_TEAM_SCOPE, undefined],
  ])('returns the same filters, with no team_id key, when %s', (_label, filters, scope, options) => {
    const result = withActiveTeam(filters, scope, options)

    expect(result).toBe(filters)
    expect('team_id' in result).toBe(false)
  })

  it.each<[string, TeamScope]>([
    ['ready with another team', ready('t1')],
    ['unset', UNSET_TEAM_SCOPE],
    ['pending', PENDING],
  ])('never overrides an explicit team_id (%s)', (_label, scope) => {
    const filters: TaskNextFilterDto = { assignee_id: 'me', team_id: 'team-b' }

    const result = withActiveTeam(filters, scope)

    expect(result).toBe(filters)
    expect(result.team_id).toBe('team-b')
  })
})

describe('scopeEnabled', () => {
  it.each<[string, TeamScope, boolean]>([
    ['unset', UNSET_TEAM_SCOPE, true],
    ['pending', PENDING, false],
    ['ready without a team', READY_NO_TEAM, true],
    ['ready with a team', ready('t1'), true],
  ])('%s → %s', (_label, scope, expected) => {
    expect(scopeEnabled(scope)).toBe(expected)
  })
})

describe('keepPreviousWithinTeam', () => {
  const previous = [{ id: 'row-a' }]
  const queryWith = (filters: Record<string, unknown>) => ({ queryKey: queryKeys.tasks.list(filters) })

  it.each<[string, string | undefined, Record<string, unknown>, boolean]>([
    ['the same team', 't1', { status: 'todo', team_id: 't1' }, true],
    ['the same slug team', 'team-a', { team_id: 'team-a' }, true],
    ['another team', 'team-b', { status: 'todo', team_id: 'team-a' }, false],
    ['an unscoped previous list, now scoped', 't1', { status: 'todo' }, false],
    ['a scoped previous list, now unscoped', undefined, { team_id: 't1' }, false],
    ['two unscoped lists (store unset, as before)', undefined, { status: 'todo' }, true],
  ])('%s → keeps the previous data: %s', (_label, teamId, previousFilters, kept) => {
    const result = keepPreviousWithinTeam(teamId)(previous, queryWith(previousFilters))

    expect(result).toBe(kept ? previous : undefined)
  })

  it.each<[string, string | undefined]>([
    ['scoped', 't1'],
    ['unscoped', undefined],
  ])('drops the previous data when there is no previous query (%s)', (_label, teamId) => {
    expect(keepPreviousWithinTeam(teamId)(previous, undefined)).toBeUndefined()
  })

  describe('as the placeholderData of a real QueryObserver', () => {
    function observe(teamId: string) {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const observer = new QueryObserver(client, {
        queryKey: queryKeys.tasks.list({ status: 'todo', team_id: teamId }),
        queryFn: async () => [`${teamId}-row`],
        placeholderData: keepPreviousWithinTeam(teamId),
      })
      const unsubscribe = observer.subscribe(() => {})
      const switchTo = (nextTeam: string, status: string) =>
        observer.setOptions({
          queryKey: queryKeys.tasks.list({ status, team_id: nextTeam }),
          queryFn: () => new Promise<string[]>(() => {}),
          placeholderData: keepPreviousWithinTeam(nextTeam),
        })
      const cleanup = () => {
        unsubscribe()
        client.clear()
      }
      return { observer, switchTo, cleanup }
    }

    it("keeps the team's rows while another filter of the same team loads", async () => {
      const { observer, switchTo, cleanup } = observe('team-a')
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(['team-a-row']))

      switchTo('team-a', 'done')

      const result = observer.getCurrentResult()
      expect(result.data).toEqual(['team-a-row'])
      expect(result.isPlaceholderData).toBe(true)
      cleanup()
    })

    it("never shows the previous team's rows while the new team loads", async () => {
      const { observer, switchTo, cleanup } = observe('team-a')
      await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(['team-a-row']))

      switchTo('team-b', 'todo')

      const result = observer.getCurrentResult()
      expect(result.data).toBeUndefined()
      expect(result.isPlaceholderData).toBe(false)
      expect(result.isPending).toBe(true)
      cleanup()
    })
  })
})
