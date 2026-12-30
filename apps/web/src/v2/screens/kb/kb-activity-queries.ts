import { useQuery } from '@tanstack/react-query'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { queryKeys } from '@/lib/query-keys'
import { scopeEnabled, withActiveTeam } from '@/lib/team-scope'
import { kbService } from '@/services/kb.service'

/** Items asked of the activity route: enough to name the sections and the latest actors. */
export const KB_ACTIVITY_LIMIT = 20
const STALE_MS = 60_000

/**
 * Agent activity of the last 24 hours of a space (ALY-160.5). The line that reads it hides on ANY failure
 * (including a routing 404 of an older deploy), so there is no retry and nothing here ever toasts.
 * The key carries the selected team (ALY-156) and the query waits while the team is pending.
 */
export function useKbSpaceActivity(spaceKey: string | undefined) {
  const scope = useTeamScope()
  const teamId = withActiveTeam({}, scope).team_id
  return useQuery({
    queryKey: queryKeys.kb.activity(spaceKey ?? '', teamId),
    queryFn: () => kbService.spaceActivity(spaceKey as string, { limit: KB_ACTIVITY_LIMIT }),
    enabled: !!spaceKey && scopeEnabled(scope),
    retry: false,
    staleTime: STALE_MS,
  })
}
