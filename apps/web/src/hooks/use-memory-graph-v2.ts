import { useQuery } from '@tanstack/react-query'
import { memoryGraphV2Service } from '@/services/memory-graph-v2.service'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { queryKeys } from '@/lib/query-keys'
import { scopeEnabled, withActiveTeam } from '@/lib/team-scope'

/**
 * The graph v2 of the selected team (ALY-156 AC-09): the API scopes it by X-Team-Id, the key carries the team and
 * the request waits while the team is pending (D-16). Unscoped, the key is exactly the one before teams.
 */
export function useMemoryGraphV2() {
  const scope = useTeamScope()
  return useQuery({
    queryKey: queryKeys.memoriesV2.graph(withActiveTeam({}, scope).team_id),
    queryFn: () => memoryGraphV2Service.getFullGraph(),
    enabled: scopeEnabled(scope),
  })
}

export function useMemoryContentV2(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.memoriesV2.content(id ?? ''),
    queryFn: () => memoryGraphV2Service.getMemoryContent(id!),
    enabled: !!id,
  })
}
