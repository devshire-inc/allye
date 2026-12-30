import { useMemo } from 'react'
import { useAuth } from '@/contexts/auth.context'
import { resolveProjectAccess, type ProjectAccess } from '@/lib/projects/permissions'

/**
 * Projects permissions for a project's team (D-12/D-14). No `canDelete`: entities are never deleted (D-21).
 * Pass the project's `team.id`; omit it for creation in the current team.
 */
export function useProjectPermissions(projectTeamId?: string | null): ProjectAccess {
  const { permissions, teams } = useAuth()
  return useMemo(
    () =>
      resolveProjectAccess({
        permissions: permissions ?? [],
        userTeamIds: (teams ?? []).map((t) => t.id),
        projectTeamId,
      }),
    [permissions, teams, projectTeamId],
  )
}
