/**
 * Activity Events Hooks - TanStack Query integration
 */

import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { activityEventService } from '@/services/activity-event.service'
import { queryKeys } from '@/lib/query-keys'
import { sseService } from '@/lib/sse-service'
import type { ActivityFilter } from '@/types/activity-event'
import { PROJECTS_SSE_EVENTS } from '@/types/projects.types'

/**
 * Hook to set up SSE listeners for real-time activity event updates
 * Automatically invalidates cache when new activity events arrive
 */
function useActivityEventsSSEListeners(entityType: string, entityId: string) {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!entityId) return

    const handleActivityEventCreated = () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    }

    // SSE listener for real-time updates from other users
    sseService.on('activity-event.created', handleActivityEventCreated)

    return () => {
      sseService.off('activity-event.created', handleActivityEventCreated)
    }
  }, [entityType, entityId, queryClient])
}

// Fetch activity events for an entity
export function useActivityEvents(
  entityType: string,
  entityId: string,
  filter?: ActivityFilter,
  limit?: number,
  options?: { enabled?: boolean },
) {
  // Set up SSE listeners for real-time updates
  useActivityEventsSSEListeners(entityType, entityId)

  return useQuery({
    queryKey: queryKeys.activityEvents.byEntity(entityType, entityId, filter),
    queryFn: () =>
      activityEventService.getActivityEvents({
        entity_type: entityType,
        entity_id: entityId,
        filter: filter && filter !== 'all' ? filter : undefined,
        limit,
      }),
    enabled: !!entityId && (options?.enabled ?? true),
  })
}

/** Events that can change the recent team activity feed (tasks / specs / epics). */
const RECENT_ACTIVITY_EVENTS = [
  'activity-event.created',
  ...PROJECTS_SSE_EVENTS.filter((event) => /^(task|spec|epic)\./.test(event)),
]

// Fetch recent team-wide task / spec / epic activity (lightweight, for the Dashboard)
export function useRecentTeamActivity(teamId?: string, limit = 8) {
  const queryClient = useQueryClient()
  const queryKey = queryKeys.activityEvents.recent(teamId, limit)

  useEffect(() => {
    if (!teamId) return

    const invalidate = () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.recent(teamId, limit) })
    }

    RECENT_ACTIVITY_EVENTS.forEach((event) => sseService.on(event, invalidate))
    return () => {
      RECENT_ACTIVITY_EVENTS.forEach((event) => sseService.off(event, invalidate))
    }
  }, [teamId, limit, queryClient])

  return useQuery({
    queryKey,
    queryFn: () => activityEventService.getRecentTeamActivity(teamId as string, limit),
    enabled: !!teamId,
  })
}
