/**
 * The team that scopes list requests (ALY-156 D-15). AuthProvider is the only writer, from the same
 * decision that writes `allye_current_team_id` (the X-Team-Id source). A leaf module on purpose:
 * suites that mock `@/contexts/auth.context` with only `useAuth` never reach it, so it stays `unset`
 * there and requests behave as before the store existed (BR-11, AC-17).
 *
 * - `unset`: not fed (tests, no provider): unscoped and enabled.
 * - `pending`: the team is not known yet: team-scoped requests wait.
 * - `ready`: scoped to `teamId`, or unscoped and enabled when it is `null`.
 *
 * Ids are stored as given, never validated.
 */
export type TeamScopeStatus = 'unset' | 'pending' | 'ready'

export interface TeamScope {
  readonly status: TeamScopeStatus
  readonly teamId: string | null
  readonly hasTeams: boolean
}

export const UNSET_TEAM_SCOPE: TeamScope = { status: 'unset', teamId: null, hasTeams: false }

let state: TeamScope = UNSET_TEAM_SCOPE
const listeners = new Set<() => void>()

function set(next: TeamScope) {
  if (next.status === state.status && next.teamId === state.teamId && next.hasTeams === state.hasTeams) return
  state = next
  listeners.forEach((l) => l())
}

export const teamScopeStore = {
  /** Same reference until the value changes (`useSyncExternalStore` snapshot). */
  getState: (): TeamScope => state,
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  setPending: () => set({ status: 'pending', teamId: null, hasTeams: true }),
  setReady: (teamId: string | null, hasTeams: boolean) => set({ status: 'ready', teamId, hasTeams }),
  reset: () => set(UNSET_TEAM_SCOPE),
}
