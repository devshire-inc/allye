/**
 * Canonical routes for project entities (specs, tasks, epics).
 *
 * The project of an entity always comes from its payload (`project_id`), never from its key: items
 * migrated from Work Items keep their legacy keys (spec `OLD-12` lives in project `APP`, its tasks are
 * `OLD-12.3`), and the API also resolves legacy keys that now point to a different entity. When the URL
 * doesn't match the entity the API answered (other key, other project), the page replaces the URL with the
 * canonical one so breadcrumbs, links and previous / next work.
 */

import { useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { useProject } from '@/hooks/use-projects'

/**
 * Key of the project an entity belongs to. Uses the route's project when it is the same one (already
 * cached), otherwise looks the project up by the entity's `project_id`.
 */
export function useEntityProjectKey(
  projectId: string | undefined,
  routeProjectKey: string | undefined,
): { projectKey: string | undefined; isResolving: boolean } {
  const { data: routeProject, isLoading: routeLoading } = useProject(projectId ? routeProjectKey : undefined)
  const matches = !!projectId && !!routeProject && routeProject.id === projectId
  const needsLookup = !!projectId && !routeLoading && !matches
  const { data: owner, isLoading: ownerLoading } = useProject(needsLookup ? projectId : undefined)
  const projectKey = matches ? routeProject.key : owner?.key
  return { projectKey, isResolving: !!projectId && (routeLoading || (needsLookup && ownerLoading)) }
}

export interface CanonicalEntityRouteOptions<T extends { id: string; key: string; project_id: string }> {
  /** Entity answered by the API for the route key (undefined while loading / not found). */
  entity: T | undefined
  /** Entity key in the URL (may be a legacy key, or differ in case). */
  routeKey: string
  /** Project key in the URL. */
  routeProjectKey: string
  /** Builds the canonical path for (project key, entity key). */
  buildPath: (projectKey: string, entityKey: string) => string
  /** Detail query key: the canonical key is primed with the entity so the new URL renders without a refetch. */
  detailKey?: (idOrKey: string) => readonly unknown[]
}

/**
 * Redirects (replace) to the canonical URL when the entity's key or project differs from the URL.
 * Search and hash are kept (`?task=`, `?edit=1`, `#AC-03`). Returns `redirecting` so the page can hold
 * its render until the URL is canonical.
 */
export function useCanonicalEntityRoute<T extends { id: string; key: string; project_id: string }>({
  entity,
  routeKey,
  routeProjectKey,
  buildPath,
  detailKey,
}: CanonicalEntityRouteOptions<T>): { redirecting: boolean; projectKey: string | undefined } {
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const { projectKey } = useEntityProjectKey(entity?.project_id, routeProjectKey)
  const target =
    entity && projectKey && (entity.key !== routeKey || projectKey !== routeProjectKey) ? buildPath(projectKey, entity.key) : null

  useEffect(() => {
    if (!target || !entity) return
    if (detailKey && queryClient.getQueryData(detailKey(entity.key)) === undefined) {
      queryClient.setQueryData(detailKey(entity.key), entity)
    }
    navigate(`${target}${location.search}${location.hash}`, { replace: true })
    // Only the target matters: the entity / location of the same target don't need a second redirect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target])

  return { redirecting: !!target, projectKey }
}
