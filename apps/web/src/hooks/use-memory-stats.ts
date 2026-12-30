import { useQuery } from '@tanstack/react-query'
import { memoryService } from '@/services/memory.service'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { queryKeys } from '@/lib/query-keys'
import { scopeEnabled, withActiveTeam } from '@/lib/team-scope'

/**
 * Memory stats of the selected team (ALY-156 AC-09): the API scopes them by X-Team-Id, the key carries the team and
 * the request waits while the team is pending (D-16).
 */
export function useMemoryStats() {
  const scope = useTeamScope()
  return useQuery({
    queryKey: queryKeys.memories.stats(withActiveTeam({}, scope).team_id),
    queryFn: () => memoryService.getStats(),
    enabled: scopeEnabled(scope),
  })
}
