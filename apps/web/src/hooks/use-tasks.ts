/**
 * Tasks hooks (contract §6.4). Transitions are optimistic on every cached task list, with rollback.
 */

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { taskService } from '@/services/task.service'
import { queryKeys } from '@/lib/query-keys'
import { isTeamScoped, keepPreviousWithinTeam, scopeEnabled, withActiveTeam, type TeamScopeOptions } from '@/lib/team-scope'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { notifyProjectsError, notifyUnblocked } from '@/lib/projects/notify-error'
import { invalidateProjectsCascade, keepNewest, patchListsWith, primeDetail } from '@/lib/projects/invalidation'
import { patchListItem, restoreSnapshot, type CacheSnapshot } from '@/lib/projects/optimistic'
import { taskActionTarget } from '@/lib/projects/task-transitions'
import { FIRST_PAGE_LIMIT, SPEC_STATUS_CONFIG, TASK_STATUS_CONFIG } from '@/lib/projects/constants'
import { flattenPages, nextPageOffset } from '@/lib/projects/infinite'
import type { BulkUpdateTasksDto, CreateTaskDto, Task, TaskAction, TaskFilterDto, TaskStatus, UpdateTaskDto, UserRef } from '@/types/projects.types'

/** Mutation key of every task save, so a screen can tell that one is still pending (ALY-322 D-05). */
export const TASK_SAVE_KEY = ['tasks', 'save'] as const

/**
 * Scoped to the active team unless addressed by project / spec / epic, given a `team_id`, or `allTeams`
 * (ALY-156 D-03); a team-scoped list waits while the team is pending (D-16).
 */
export function useTasks(filters: TaskFilterDto, options: { enabled?: boolean; keepPrevious?: boolean } & TeamScopeOptions = {}) {
  const scope = useTeamScope()
  const scoped = withActiveTeam(filters, scope, options)
  return useQuery({
    queryKey: queryKeys.tasks.list(scoped as Record<string, unknown>),
    queryFn: () => taskService.list(scoped),
    enabled: (options.enabled ?? true) && (!isTeamScoped(filters, options) || scopeEnabled(scope)),
    // Lists keep showing the previous result while a new sort / filter loads (no spinner flash), never
    // across teams (D-04).
    placeholderData: options.keepPrevious ? keepPreviousWithinTeam(scoped.team_id) : undefined,
  })
}

/**
 * First page first (ALY-179): the first `FIRST_PAGE_LIMIT` rows render as soon as they arrive and the next pages
 * load on demand (`fetchNextPage`), never all before the first render. Same team scoping and key shape as
 * `useTasks` (the key adds a trailing `infinite`). `data` is `{ items, total }`.
 */
export function useTasksInfinite(filters: TaskFilterDto, options: { enabled?: boolean; keepPrevious?: boolean } & TeamScopeOptions = {}) {
  const scope = useTeamScope()
  const scoped = withActiveTeam(filters, scope, options)
  return useInfiniteQuery({
    queryKey: queryKeys.tasks.infinite(scoped as Record<string, unknown>),
    queryFn: ({ pageParam, signal }) => taskService.listPage({ ...scoped, limit: FIRST_PAGE_LIMIT, offset: pageParam as number }, { signal }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => nextPageOffset(last, pages, FIRST_PAGE_LIMIT),
    select: flattenPages<Task>,
    enabled: (options.enabled ?? true) && (!isTeamScoped(filters, options) || scopeEnabled(scope)),
    placeholderData: options.keepPrevious ? keepPreviousWithinTeam(scoped.team_id) : undefined,
  })
}

export function useTask(idOrKey: string | undefined) {
  return useQuery({
    queryKey: queryKeys.tasks.detail(idOrKey ?? ''),
    queryFn: () => taskService.get(idOrKey as string),
    enabled: !!idOrKey,
    retry: false,
    structuralSharing: keepNewest,
  })
}

export interface TaskTransitionVars {
  idOrKey: string
  action: TaskAction
  /** Current status, for the optimistic move. */
  from?: TaskStatus
  /**
   * Project / spec of the task (route / payload), for the links in toasts. Never derived from the task
   * key: migrated tasks keep their legacy keys (e.g. `OLD-12.3` inside project `APP`).
   */
  projectKey?: string
  specKey?: string
}

export function useTaskTransition() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: TASK_SAVE_KEY,
    mutationFn: ({ idOrKey, action }: TaskTransitionVars) => taskService.transition(idOrKey, action),
    onMutate: async ({ idOrKey, action, from }): Promise<{ snapshot?: CacheSnapshot }> => {
      const target = from ? taskActionTarget(from, action) : null
      if (!target) return {}
      const snapshot = await patchListItem<Task>(queryClient, queryKeys.tasks.lists(), idOrKey, { status: target })
      return { snapshot }
    },
    onError: (error, vars, context) => {
      restoreSnapshot(queryClient, context?.snapshot)
      // Guard errors (blocked, spec not startable, invalid transition) map to specific copy + links.
      notifyProjectsError(error, { operation: `task.${vars.action}`, entityKey: vars.idOrKey, projectKey: vars.projectKey, specKey: vars.specKey })
    },
    onSuccess: (result, vars) => {
      // The response carries the server-side effects (e.g. auto-assignee on start, D-30): show them now.
      if (result?.task) {
        primeDetail(queryClient, queryKeys.tasks.detail, result.task, vars.idOrKey)
        patchListsWith<Task>(queryClient, queryKeys.tasks.lists(), result.task)
      }
      if (result?.spec_transition) {
        const st = result.spec_transition
        toast.info(`Spec ${st.key} moved to ${SPEC_STATUS_CONFIG[st.to]?.label ?? st.to}`)
      }
      if (result?.epic_transition) {
        const et = result.epic_transition
        toast.info(`Epic ${et.key} is now ${et.to.replace('_', ' ')}`)
      }
      // D-29: coverage is informative only.
      const uncovered = result?.warnings?.uncovered_acs ?? []
      if (uncovered.length > 0) toast.info(`Uncovered acceptance criteria: ${uncovered.join(', ')}`)
      if (result?.task?.key && result?.transition) {
        toast.success(`${result.task.key} → ${TASK_STATUS_CONFIG[result.transition.to]?.label ?? result.transition.to}`)
      }
      notifyUnblocked(result?.unblocked, vars.projectKey)
    },
    onSettled: () => {
      invalidateProjectsCascade(queryClient)
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
  })
}

export interface UpdateTaskVars {
  idOrKey: string
  dto: UpdateTaskDto
  /** Optional optimistic assignee shown while the PATCH is in flight. */
  optimisticAssignee?: UserRef | null
  /** Project / spec of the task, for the links in error toasts. */
  projectKey?: string
  specKey?: string
}

export function useUpdateTask() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: TASK_SAVE_KEY,
    mutationFn: ({ idOrKey, dto }: UpdateTaskVars) => taskService.update(idOrKey, dto),
    onMutate: async ({ idOrKey, dto, optimisticAssignee }): Promise<{ snapshot?: CacheSnapshot }> => {
      const patch: Partial<Task> = {}
      if ('assignee_id' in dto && optimisticAssignee !== undefined) patch.assignee = optimisticAssignee
      if (dto.priority) patch.priority = dto.priority
      if (dto.title) patch.title = dto.title
      if (Object.keys(patch).length === 0) return {}
      const snapshot = await patchListItem<Task>(queryClient, queryKeys.tasks.lists(), idOrKey, patch)
      return { snapshot }
    },
    onError: (error, vars, context) => {
      restoreSnapshot(queryClient, context?.snapshot)
      notifyProjectsError(error, { operation: 'task.update', entityKey: vars.idOrKey, projectKey: vars.projectKey, specKey: vars.specKey })
    },
    onSuccess: (task, vars) => {
      if (task) primeDetail(queryClient, queryKeys.tasks.detail, task, vars.idOrKey)
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.tasks.all })
      // Refs changes affect the spec's coverage / anchors `referenced_by`.
      queryClient.invalidateQueries({ queryKey: queryKeys.specs.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
  })
}

/** `POST /tasks` (WEB-F6-12). Errors are left to the dialog (refs 422 → field error). */
export function useCreateTask() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: TASK_SAVE_KEY,
    mutationFn: (dto: CreateTaskDto) => taskService.create(dto),
    onSuccess: (task) => {
      invalidateProjectsCascade(queryClient)
      toast.success(`Task ${task?.key ?? ''} created`)
    },
  })
}

/** Add / remove a task dependency (links are editable even when the task is done/cancelled). */
export function useTaskDependencyMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: TASK_SAVE_KEY,
    mutationFn: ({ idOrKey, dependsOn, remove }: { idOrKey: string; dependsOn: string; remove?: boolean; projectKey?: string }) =>
      remove ? taskService.removeDependency(idOrKey, dependsOn) : taskService.addDependency(idOrKey, dependsOn),
    onSettled: () => {
      invalidateProjectsCascade(queryClient)
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
    onError: (error, vars) => notifyProjectsError(error, { operation: 'task.dependency', entityKey: vars.idOrKey, projectKey: vars.projectKey }),
  })
}

/**
 * `POST /tasks/bulk-update` (list bulk actions). Per-task failures are part of the result (not thrown):
 * the caller shows them next to the list. A request-level failure is notified here.
 */
export function useBulkUpdateTasks() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: TASK_SAVE_KEY,
    mutationFn: (dto: BulkUpdateTasksDto) => taskService.bulkUpdate(dto),
    onSuccess: (result) => {
      result.results.forEach((r) => {
        if (r.ok && r.task) patchListsWith<Task>(queryClient, queryKeys.tasks.lists(), r.task)
      })
    },
    onError: (error) => notifyProjectsError(error, { operation: 'task.bulk-update' }),
    onSettled: () => {
      invalidateProjectsCascade(queryClient)
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
  })
}
