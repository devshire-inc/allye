import { useSyncExternalStore } from 'react'
import { teamScopeStore, type TeamScope } from '@/lib/team-scope-store'

/**
 * The team scope fed by AuthProvider (ALY-156 D-15). Reads only the store, never the auth context,
 * so suites that mock `@/contexts/auth.context` with only `useAuth` keep working (unset there).
 */
export function useTeamScope(): TeamScope {
  return useSyncExternalStore(teamScopeStore.subscribe, teamScopeStore.getState, teamScopeStore.getState)
}

/** The team to scope requests to: set only once the team is ready, otherwise `undefined`. */
export function useActiveTeamId(): string | undefined {
  const { status, teamId } = useTeamScope()
  return status === 'ready' && teamId ? teamId : undefined
}
