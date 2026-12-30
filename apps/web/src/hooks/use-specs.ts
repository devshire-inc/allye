/**
 * Specs hooks (contract §6.3).
 */

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { specService, type SpecTransitionBody } from '@/services/spec.service'
import { queryKeys } from '@/lib/query-keys'
import { isTeamScoped, keepPreviousWithinTeam, scopeEnabled, withActiveTeam, type TeamScopeOptions } from '@/lib/team-scope'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { notifyProjectsError } from '@/lib/projects/notify-error'
import { invalidateAfterSpecChange, keepNewest, primeDetail } from '@/lib/projects/invalidation'
import { patchListItem, restoreSnapshot, type CacheSnapshot } from '@/lib/projects/optimistic'
import { FIRST_PAGE_LIMIT, SPEC_STATUS_CONFIG } from '@/lib/projects/constants'
import { flattenPages, nextPageOffset } from '@/lib/projects/infinite'
import type { CreateSpecDto, SpecAction, SpecCoverage, SpecFilterDto, SpecStatus, SpecSummary, UpdateSpecDto } from '@/types/projects.types'
import { optimisticCoverage } from '@/lib/projects/anchors'

/**
 * Scoped to the active team unless addressed by project / epic, given a `team_id`, or `allTeams`
 * (ALY-156 D-03); a team-scoped list waits while the team is pending (D-16).
 */
export function useSpecs(filters: SpecFilterDto, options: { enabled?: boolean; keepPrevious?: boolean } & TeamScopeOptions = {}) {
  const scope = useTeamScope()
  const scoped = withActiveTeam(filters, scope, options)
  return useQuery({
    queryKey: queryKeys.specs.list(scoped as Record<string, unknown>),
    queryFn: () => specService.list(scoped),
    enabled: (options.enabled ?? true) && (!isTeamScoped(filters, options) || scopeEnabled(scope)),
    // Lists keep showing the previous result while a new sort / filter loads (no spinner flash), never
    // across teams (D-04).
    placeholderData: options.keepPrevious ? keepPreviousWithinTeam(scoped.team_id) : undefined,
  })
}

/** First page first (ALY-179): see `useTasksInfinite`. `data` is `{ items, total }`. */
export function useSpecsInfinite(filters: SpecFilterDto, options: { enabled?: boolean; keepPrevious?: boolean } & TeamScopeOptions = {}) {
  const scope = useTeamScope()
  const scoped = withActiveTeam(filters, scope, options)
  return useInfiniteQuery({
    queryKey: queryKeys.specs.infinite(scoped as Record<string, unknown>),
    queryFn: ({ pageParam, signal }) => specService.listPage({ ...scoped, limit: FIRST_PAGE_LIMIT, offset: pageParam as number }, { signal }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => nextPageOffset(last, pages, FIRST_PAGE_LIMIT),
    select: flattenPages<SpecSummary>,
    enabled: (options.enabled ?? true) && (!isTeamScoped(filters, options) || scopeEnabled(scope)),
    placeholderData: options.keepPrevious ? keepPreviousWithinTeam(scoped.team_id) : undefined,
  })
}

export function useSpec(idOrKey: string | undefined) {
  return useQuery({
    queryKey: queryKeys.specs.detail(idOrKey ?? ''),
    queryFn: () => specService.get(idOrKey as string),
    enabled: !!idOrKey,
    retry: false,
    structuralSharing: keepNewest,
  })
}

export function useCreateSpec() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (dto: CreateSpecDto) => specService.create(dto),
    onSuccess: (spec) => {
      primeDetail(queryClient, queryKeys.specs.detail, spec)
      invalidateAfterSpecChange(queryClient)
      toast.success(`Spec ${spec?.key ?? ''} created`)
    },
    onError: (error) => notifyProjectsError(error, { operation: 'spec.create' }),
  })
}

export function useUpdateSpec() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ idOrKey, dto }: { idOrKey: string; dto: UpdateSpecDto; projectKey?: string }) => specService.update(idOrKey, dto),
    onSuccess: (spec, vars) => {
      // The PATCH answers the new SpecDetail: show it right away (content, version, coverage refetch).
      primeDetail(queryClient, queryKeys.specs.detail, spec, vars.idOrKey)
      if (vars.dto.content !== undefined) {
        // Side panel coverage / anchors follow the saved content immediately (optimistic), then the
        // server's answer replaces it (refetched first, before the rest of the cascade).
        const keys = new Set([vars.idOrKey, spec?.key, spec?.id].filter((k): k is string => !!k))
        keys.forEach((k) => {
          queryClient.setQueryData<SpecCoverage>(queryKeys.specs.coverage(k), (old) => optimisticCoverage(old, vars.dto.content ?? ''))
          queryClient.invalidateQueries({ queryKey: queryKeys.specs.coverage(k) })
          queryClient.invalidateQueries({ queryKey: queryKeys.specs.anchors(k) })
        })
      }
      invalidateAfterSpecChange(queryClient)
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
    onError: (error, vars) => notifyProjectsError(error, { operation: 'spec.update', entityKey: vars.idOrKey, projectKey: vars.projectKey }),
  })
}

/** Status reached right away by actions that always move the spec (used for the optimistic board move). */
export function optimisticSpecTarget(from: SpecStatus, action: SpecAction): SpecStatus | null {
  switch (action) {
    case 'submit':
      return from === 'draft' ? 'in_review' : null
    case 'back-to-draft':
      return from === 'in_review' ? 'draft' : null
    case 'cancel':
      return from === 'done' || from === 'cancelled' ? null : 'cancelled'
    case 'reopen':
      if (from === 'done') return 'in_progress'
      if (from === 'cancelled') return 'draft'
      return null
    default:
      // approve / remove-approval: the status change (if any) is automatic → wait for the API.
      return null
  }
}

export interface SpecTransitionVars {
  idOrKey: string
  action: SpecAction
  from?: SpecStatus
  body?: SpecTransitionBody
  /** Project of the spec (route / payload), for the links in error toasts. */
  projectKey?: string
}

export function useSpecTransition() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ idOrKey, action, body }: SpecTransitionVars) => specService.transition(idOrKey, action, body),
    onMutate: async ({ idOrKey, action, from }): Promise<{ snapshot?: CacheSnapshot }> => {
      const target = from ? optimisticSpecTarget(from, action) : null
      if (!target) return {}
      const snapshot = await patchListItem<SpecSummary>(queryClient, queryKeys.specs.lists(), idOrKey, { status: target })
      return { snapshot }
    },
    onError: (error, vars, context) => {
      restoreSnapshot(queryClient, context?.snapshot)
      notifyProjectsError(error, { operation: `spec.${vars.action}`, entityKey: vars.idOrKey, projectKey: vars.projectKey })
    },
    onSuccess: (result, vars) => {
      primeDetail(queryClient, queryKeys.specs.detail, result?.spec, vars.idOrKey)
      const to = result?.transition?.to
      if (result?.spec?.key && to && result.transition.from !== to) {
        toast.success(`${result.spec.key} moved to ${SPEC_STATUS_CONFIG[to]?.label ?? to}`)
      }
      const uncovered = result?.warnings?.uncovered_acs ?? []
      if (uncovered.length > 0) toast.info(`Uncovered acceptance criteria: ${uncovered.join(', ')}`)
    },
    onSettled: () => {
      invalidateAfterSpecChange(queryClient)
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
  })
}

// ---------------------------------------------------------------------------
// Versions, diff, revert (History tab, WEB-F6-07)
// ---------------------------------------------------------------------------

export function useSpecVersions(idOrKey: string | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: queryKeys.specs.versions(idOrKey ?? ''),
    queryFn: () => specService.versions(idOrKey as string),
    enabled: !!idOrKey && (options.enabled ?? true),
  })
}

export function useSpecVersion(idOrKey: string | undefined, version: number | null | undefined) {
  return useQuery({
    queryKey: queryKeys.specs.version(idOrKey ?? '', version ?? 0),
    queryFn: () => specService.version(idOrKey as string, version as number),
    enabled: !!idOrKey && !!version,
    retry: false,
  })
}

export function useSpecDiff(idOrKey: string | undefined, from: number | null | undefined, to: number | null | undefined) {
  return useQuery({
    queryKey: queryKeys.specs.diff(idOrKey ?? '', from ?? 0, to ?? 0),
    queryFn: () => specService.diff(idOrKey as string, from as number, to as number),
    enabled: !!idOrKey && !!from && !!to && from !== to,
    retry: false,
  })
}

export function useRevertSpec() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ idOrKey, version, changeNote }: { idOrKey: string; version: number; changeNote?: string }) =>
      specService.revert(idOrKey, version, changeNote),
    onSuccess: (spec, vars) => {
      primeDetail(queryClient, queryKeys.specs.detail, spec, vars.idOrKey)
      invalidateAfterSpecChange(queryClient)
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
      toast.success(`Reverted to v${vars.version}${spec?.current_version ? ` (now v${spec.current_version})` : ''}`)
    },
    onError: (error, vars) => notifyProjectsError(error, { operation: 'spec.revert', entityKey: vars.idOrKey }),
  })
}

// ---------------------------------------------------------------------------
// Reviewers (header, WEB-F6-03)
// ---------------------------------------------------------------------------

export function useSpecReviewersMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ idOrKey, add = [], remove = [] }: { idOrKey: string; add?: string[]; remove?: string[] }) => {
      const ops: Promise<unknown>[] = []
      if (add.length > 0) ops.push(specService.addReviewers(idOrKey, add))
      remove.forEach((userId) => ops.push(specService.removeReviewer(idOrKey, userId)))
      return Promise.all(ops)
    },
    onSuccess: (_r, vars) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.specs.detail(vars.idOrKey) })
      queryClient.invalidateQueries({ queryKey: queryKeys.specs.reviewers(vars.idOrKey) })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
    onError: (error, vars) => notifyProjectsError(error, { operation: 'spec.reviewers', entityKey: vars.idOrKey }),
  })
}

// ---------------------------------------------------------------------------
// Anchors and coverage (content view, coverage panel, task refs)
// ---------------------------------------------------------------------------

export function useSpecAnchors(idOrKey: string | undefined, includeDeprecated = true) {
  return useQuery({
    queryKey: [...queryKeys.specs.anchors(idOrKey ?? ''), { includeDeprecated }],
    queryFn: () => specService.anchors(idOrKey as string, includeDeprecated),
    enabled: !!idOrKey,
  })
}

export function useSpecCoverage(idOrKey: string | undefined) {
  return useQuery({
    queryKey: queryKeys.specs.coverage(idOrKey ?? ''),
    queryFn: () => specService.coverage(idOrKey as string),
    enabled: !!idOrKey,
    retry: false,
  })
}

// ---------------------------------------------------------------------------
// Spec dependencies (side panel, WEB-F6-08)
// ---------------------------------------------------------------------------

export function useSpecDependencyMutation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ idOrKey, dependsOn, remove }: { idOrKey: string; dependsOn: string; remove?: boolean }) =>
      remove ? specService.removeDependency(idOrKey, dependsOn) : specService.addDependency(idOrKey, dependsOn),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.specs.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.activityEvents.all })
    },
    onError: (error, vars) => notifyProjectsError(error, { operation: 'spec.dependency', entityKey: vars.idOrKey }),
  })
}
