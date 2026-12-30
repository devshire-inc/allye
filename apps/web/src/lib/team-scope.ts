import type { QueryKey } from '@tanstack/react-query'
import type { TeamScope } from '@/lib/team-scope-store'

/**
 * Team scoping of list filters (ALY-156 D-03, D-04, D-16). A leaf module on purpose: pure functions
 * over the filters and the scope from `@/lib/team-scope-store`, type imports only. Ids are used as
 * given, never validated.
 */

export interface TeamScopeOptions {
  /**
   * The only opt-out: the request is sent without `team_id` (My Work switch, Projects "All teams",
   * the addressed-space KB query).
   */
  allTeams?: boolean
}

/** Filters that address an entity: the entity already fixes the team (BR-09). */
export const ADDRESSED_FILTER_KEYS = ['project_id', 'spec_id', 'epic_id'] as const

function read(filters: object, key: string): unknown {
  return (filters as Record<string, unknown>)[key]
}

/** A key holds a string, `''` included (a spec still loading keeps the same key as its fallback). */
export function isAddressed(filters: object): boolean {
  return ADDRESSED_FILTER_KEYS.some((key) => typeof read(filters, key) === 'string')
}

/** Whether the request takes the active team: not opted out, not addressed, no explicit `team_id`. */
export function isTeamScoped(filters: object, options: TeamScopeOptions = {}): boolean {
  const teamId = read(filters, 'team_id')
  return !options.allTeams && !isAddressed(filters) && !(typeof teamId === 'string' && teamId !== '')
}

/**
 * Adds the ready team to team-scoped filters. Otherwise returns the same filters: never a
 * `team_id: undefined` key, never over an explicit `team_id`.
 */
export function withActiveTeam<F extends object>(
  filters: F,
  scope: TeamScope,
  options: TeamScopeOptions = {},
): F & { team_id?: string } {
  if (!isTeamScoped(filters, options) || scope.status !== 'ready' || !scope.teamId) return filters
  return { ...filters, team_id: scope.teamId }
}

/** Team-scoped requests wait only while the team of a multi-team user is pending (D-16). */
export function scopeEnabled(scope: TeamScope): boolean {
  return scope.status !== 'pending'
}

/**
 * `placeholderData` that keeps the previous list only within the same team (D-04): the previous
 * key's filters (`queryKey[2]`) must carry the same `team_id`, both absent included.
 */
export function keepPreviousWithinTeam(teamId: string | undefined) {
  return <T>(previousData: T | undefined, previousQuery?: { queryKey: QueryKey }): T | undefined => {
    const filters = previousQuery?.queryKey[2]
    const previousTeamId = typeof filters === 'object' && filters !== null ? read(filters, 'team_id') : undefined
    return previousQuery && previousTeamId === teamId ? previousData : undefined
  }
}
