/**
 * Projects hooks — projects, apps, overview (contract §6.1).
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { projectService } from '@/services/project.service'
import { queryKeys } from '@/lib/query-keys'
import { isTeamScoped, scopeEnabled, withActiveTeam, type TeamScopeOptions } from '@/lib/team-scope'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { notifyProjectsError } from '@/lib/projects/notify-error'
import type {
  CreateProjectAppDto,
  CreateProjectDto,
  Project,
  ProjectFilterDto,
  TaskGraphFilterDto,
  UpdateProjectAppDto,
  UpdateProjectDto,
} from '@/types/projects.types'

/**
 * Scoped to the active team unless given a `team_id` or `allTeams` (ALY-156 D-03); a team-scoped list
 * waits while the team is pending (D-16).
 */
export function useProjects(filters: ProjectFilterDto = {}, options: { enabled?: boolean } & TeamScopeOptions = {}) {
  const scope = useTeamScope()
  const scoped = withActiveTeam(filters, scope, options)
  return useQuery({
    queryKey: queryKeys.projects.list(scoped as Record<string, unknown>),
    queryFn: () => projectService.list(scoped),
    enabled: (options.enabled ?? true) && (!isTeamScoped(filters, options) || scopeEnabled(scope)),
  })
}

export function useProject(idOrKey: string | undefined) {
  return useQuery({
    queryKey: queryKeys.projects.detail(idOrKey ?? ''),
    queryFn: () => projectService.get(idOrKey as string),
    enabled: !!idOrKey,
    retry: false,
  })
}

export function useProjectOverview(idOrKey: string | undefined) {
  return useQuery({
    queryKey: queryKeys.projects.overview(idOrKey ?? ''),
    queryFn: () => projectService.overview(idOrKey as string),
    enabled: !!idOrKey,
    retry: false,
  })
}

export function useProjectApps(idOrKey: string | undefined, includeArchived = false) {
  return useQuery({
    queryKey: queryKeys.projects.apps(idOrKey ?? '', { include_archived: includeArchived }),
    queryFn: () => projectService.listApps(idOrKey as string, { include_archived: includeArchived }),
    enabled: !!idOrKey,
  })
}

/** Errors are left to the caller (the dialog maps 409 key/name conflicts to fields). */
export function useCreateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (dto: CreateProjectDto) => projectService.create(dto),
    onSuccess: (project) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
      toast.success(`Project ${project?.key ?? ''} created`)
    },
  })
}

export function useUpdateProject(idOrKey: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (dto: UpdateProjectDto) => projectService.update(idOrKey, dto),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
      toast.success('Project updated')
    },
    onError: (error) => notifyProjectsError(error, { operation: 'project.mutation' }),
  })
}

function useProjectStatusMutation(action: 'archive' | 'unarchive') {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (idOrKey: string) =>
      action === 'archive' ? projectService.archive(idOrKey) : projectService.unarchive(idOrKey),
    onSuccess: (project: Project) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
      toast.success(`Project ${project?.key ?? ''} ${action === 'archive' ? 'archived' : 'unarchived'}`)
    },
    onError: (error) => notifyProjectsError(error, { operation: 'project.mutation' }),
  })
}

export function useArchiveProject() {
  return useProjectStatusMutation('archive')
}

export function useUnarchiveProject() {
  return useProjectStatusMutation('unarchive')
}

export function useTaskGraph(idOrKey: string | undefined, filters: TaskGraphFilterDto = {}, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: queryKeys.projects.taskGraph(idOrKey ?? '', filters as Record<string, unknown>),
    queryFn: () => projectService.taskGraph(idOrKey as string, filters),
    enabled: !!idOrKey && (options.enabled ?? true),
  })
}

/** Apps changes refresh the project (apps[]), the apps lists and the specs (app chips). */
function invalidateApps(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
  queryClient.invalidateQueries({ queryKey: queryKeys.specs.all })
}

/** Errors are left to the dialog (409 `PROJECT_APP_NAME_TAKEN` → name field). */
export function useSaveProjectApp(projectIdOrKey: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ appId, dto }: { appId?: string; dto: CreateProjectAppDto | UpdateProjectAppDto }) =>
      appId
        ? projectService.updateApp(projectIdOrKey, appId, dto)
        : projectService.createApp(projectIdOrKey, dto as CreateProjectAppDto),
    onSuccess: (app, vars) => {
      invalidateApps(queryClient)
      toast.success(`App ${app?.name ?? ''} ${vars.appId ? 'updated' : 'created'}`)
    },
  })
}

/** Archive / unarchive an app (D-32): links with specs are kept. No delete (D-21). */
export function useSetProjectAppArchived(projectIdOrKey: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ appId, archived }: { appId: string; archived: boolean }) =>
      archived ? projectService.archiveApp(projectIdOrKey, appId) : projectService.unarchiveApp(projectIdOrKey, appId),
    onSuccess: (app, vars) => {
      invalidateApps(queryClient)
      toast.success(`App ${app?.name ?? ''} ${vars.archived ? 'archived' : 'unarchived'}`)
    },
    onError: (error) => notifyProjectsError(error, { operation: 'project.mutation' }),
  })
}
