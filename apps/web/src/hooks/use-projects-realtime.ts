import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { sseService } from '@/lib/sse-service'
import { queryKeys } from '@/lib/query-keys'
import { PROJECTS_SSE_EVENTS, type ProjectsSseEvent, type ProjectsSsePayload } from '@/types/projects.types'

/** Cache prefixes affected by each event family (task → spec → epic → project cascade). */
export function keysForProjectsEvent(event: ProjectsSseEvent): readonly (readonly string[])[] {
  if (event.startsWith('task.')) {
    return [queryKeys.tasks.all, queryKeys.specs.all, queryKeys.epics.all, queryKeys.projects.all]
  }
  if (event.startsWith('spec.')) {
    return [queryKeys.specs.all, queryKeys.tasks.all, queryKeys.epics.all, queryKeys.projects.all]
  }
  if (event.startsWith('epic.')) {
    return [queryKeys.epics.all, queryKeys.specs.all, queryKeys.projects.all]
  }
  // project.* and project_app.changed
  return [queryKeys.projects.all, queryKeys.specs.all]
}

/** Burst window: invalidations of the same query key are coalesced and delivered once, trailing. */
export const REALTIME_INVALIDATION_WINDOW_MS = 300

/**
 * Real-time cache invalidation for the Projects module (SSE names from contract §6.6).
 * With `projectId` (UUID) only events of that project are handled; without it, all of them.
 * Mutations made by the current user already invalidate locally; this covers other users / MCP.
 */
export function useProjectsRealtime(projectId?: string | null) {
  const queryClient = useQueryClient()
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId

  useEffect(() => {
    // One timer per distinct query key (never a global one): the first event of a window
    // schedules the delivery at the window end; later events in that window ride on it.
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const schedule = (queryKey: readonly string[]) => {
      const id = queryKey.join('/')
      if (timers.has(id)) return
      timers.set(
        id,
        setTimeout(() => {
          timers.delete(id)
          queryClient.invalidateQueries({ queryKey })
        }, REALTIME_INVALIDATION_WINDOW_MS),
      )
    }
    const handlers = PROJECTS_SSE_EVENTS.map((event) => {
      const handler = (payload: ProjectsSsePayload) => {
        const scoped = projectIdRef.current
        if (scoped && payload?.project_id && payload.project_id !== scoped) return
        keysForProjectsEvent(event).forEach(schedule)
      }
      sseService.on(event, handler)
      return [event, handler] as const
    })
    return () => {
      timers.forEach((timer) => clearTimeout(timer))
      timers.clear()
      handlers.forEach(([event, handler]) => sseService.off(event, handler))
    }
  }, [queryClient])
}
