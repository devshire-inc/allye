/**
 * Skills Hooks - TanStack Query integration
 */

import { useEffect, useState } from 'react'
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { skillsService } from '@/services/skills.service'
import { queryKeys } from '@/lib/query-keys'
import { isTeamScoped, scopeEnabled, withActiveTeam } from '@/lib/team-scope'
import { useTeamScope } from '@/hooks/use-active-team-id'
import type { InternalSkillFilters, TSkillFilter, TSkillCreate, TSkillUpdate, TSkillFork, TSkillImport, ExportFormat, TGithubFileList, TSkillRevision, PersonalSkillFileInput, ForkPersonalInput, SubmitSkillInput, SkillSubmissionView, DecideSkillSubmissionInput, LifecycleTransition, SkillGrant, CreateReleaseInput, PublishReleaseInput, ReleaseLifecycleInput, ReleaseHistoryFilters, ReleasePageView, DistributionUpdateInput, RollbackInput } from '@/types/skills.types'
import type { SkillResolution } from '@/types/skill'

export const SKILLS_PAGE_SIZE = 20
const SEARCH_DEBOUNCE_MS = 300

function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay)
    return () => clearTimeout(timer)
  }, [value, delay])
  return debounced
}

export function useSkills(filters: Partial<TSkillFilter> = {}) {
  return useQuery({
    queryKey: queryKeys.skills.list(filters as Record<string, unknown>),
    queryFn: () => skillsService.list(filters),
  })
}

/**
 * Scoped to the selected team (ALY-156 AC-08) unless given a `team_id`; waits while the team is pending
 * (D-16). No placeholder, so a team switch never shows the previous team's rows (AC-13).
 */
export function useAuthorizedSkills(filters: Partial<InternalSkillFilters> = {}) {
  const scope = useTeamScope()
  const query = useDebouncedValue(filters.query, SEARCH_DEBOUNCE_MS)
  const effectiveFilters = { ...withActiveTeam(filters, scope), query }
  return useInfiniteQuery({
    queryKey: queryKeys.skills.list(effectiveFilters as Record<string, unknown>),
    enabled: !isTeamScoped(filters) || scopeEnabled(scope),
    queryFn: ({ pageParam = 0, signal }) => skillsService.listAuthorized({
      ...effectiveFilters,
      limit: effectiveFilters.limit ?? SKILLS_PAGE_SIZE,
      offset: pageParam,
      orderBy: effectiveFilters.orderBy ?? 'updated_at',
    }, signal),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => {
      const nextOffset = lastPage.offset + lastPage.data.length;
      return nextOffset < lastPage.total ? nextOffset : undefined;
    },
  })
}

/** Compatibility name retained for callers migrating to the unified authorized library. */
export function usePersonalSkills(filters: Partial<TSkillFilter> = {}) {
  const { scope, category, ownerId, owner, lifecycle, runtime, query, limit, offset, orderBy, officialOnly } = filters
  return useAuthorizedSkills({ scope, category, ownerId, owner, lifecycle, runtime, query, limit, offset, orderBy, officialOnly })
}

export function useResolveSkill(slug: string | undefined) {
  return useQuery<SkillResolution>({
    queryKey: [...queryKeys.skills.all, 'resolve', slug] as const,
    queryFn: () => skillsService.resolve(slug!),
    enabled: !!slug,
  })
}

export function useSkill(id: string | undefined) {
  return useQuery({
    queryKey: queryKeys.skills.detail(id!),
    queryFn: () => skillsService.getById(id!),
    enabled: !!id,
  })
}

export function useSkillGrants(skillId: string | undefined, enabled = false) {
  return useQuery<SkillGrant[]>({
    queryKey: queryKeys.skills.grants(skillId ?? ''),
    queryFn: () => skillsService.listGrants(skillId!),
    // This is a presentation/capability gate only; the API is still authoritative.
    enabled: Boolean(skillId) && enabled,
  })
}

function invalidateSkillGrantCapabilities(queryClient: ReturnType<typeof useQueryClient>, skillId: string) {
  queryClient.invalidateQueries({ queryKey: queryKeys.skills.grants(skillId) })
  queryClient.invalidateQueries({ queryKey: queryKeys.skills.detail(skillId) })
  queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
  queryClient.invalidateQueries({ queryKey: queryKeys.auth.profile() })
}

export function useGrantSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, subjectId }: { skillId: string; subjectId: string }) =>
      skillsService.grant(skillId, subjectId),
    onSuccess: (_grant, variables) => invalidateSkillGrantCapabilities(queryClient, variables.skillId),
  })
}

export function useRevokeSkillGrant() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, subjectId }: { skillId: string; subjectId: string }) =>
      skillsService.revokeGrant(skillId, subjectId),
    onSuccess: (_grant, variables) => invalidateSkillGrantCapabilities(queryClient, variables.skillId),
  })
}

function invalidateReleaseViews(queryClient: ReturnType<typeof useQueryClient>, skillId: string) {
  queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
  queryClient.invalidateQueries({ queryKey: queryKeys.skills.detail(skillId) })
  queryClient.invalidateQueries({ queryKey: queryKeys.skills.revisions(skillId) })
  queryClient.invalidateQueries({ queryKey: queryKeys.skills.releases(skillId) })
}

export function useCreateSkillRelease() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, input }: { skillId: string; input: CreateReleaseInput }) => skillsService.createRelease(skillId, input),
    onSuccess: (_release, variables) => invalidateReleaseViews(queryClient, variables.skillId),
  })
}

export function usePublishSkillRelease() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, input }: { skillId: string; input: PublishReleaseInput }) => skillsService.publishRelease(skillId, input),
    onSuccess: (_release, variables) => invalidateReleaseViews(queryClient, variables.skillId),
  })
}

export function useDeprecateSkillRelease() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, input }: { skillId: string; input: ReleaseLifecycleInput }) => skillsService.deprecateRelease(skillId, input),
    onSuccess: (_release, variables) => invalidateReleaseViews(queryClient, variables.skillId),
  })
}

export function useRevokeSkillRelease() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, input }: { skillId: string; input: ReleaseLifecycleInput }) => skillsService.revokeRelease(skillId, input),
    onSuccess: (_release, variables) => invalidateReleaseViews(queryClient, variables.skillId),
  })
}

export function useSkillReleases(skillId: string | undefined, filters: ReleaseHistoryFilters = {}, enabled = true) {
  return useQuery<ReleasePageView>({
    queryKey: queryKeys.skills.releases(skillId ?? '', filters),
    queryFn: () => skillsService.listReleases(skillId!, filters),
    enabled: Boolean(skillId) && enabled,
  })
}

export function useSkillRevisions(skillId: string | undefined, enabled = true) {
  return useQuery<TSkillRevision[]>({
    queryKey: queryKeys.skills.revisions(skillId ?? ''),
    queryFn: () => skillsService.listRevisions(skillId!),
    enabled: Boolean(skillId) && enabled,
  })
}

export function useSkillSubmission(skillId: string | undefined, submissionId: string | undefined) {
  return useQuery<SkillSubmissionView>({
    queryKey: [...queryKeys.skills.detail(skillId ?? ''), 'submission', submissionId] as const,
    queryFn: () => skillsService.getSubmission(skillId!, submissionId!),
    enabled: !!skillId && !!submissionId,
  })
}

export function useSubmitSkillForReview() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, input }: { skillId: string; input: SubmitSkillInput }) =>
      skillsService.submitForReview(skillId, input),
    onSuccess: (_submission, variables) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.detail(variables.skillId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.revisions(variables.skillId) })
    },
  })
}

export function useSkillSubmissionDecision(skillId: string | undefined, submissionId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: [...queryKeys.skills.detail(skillId ?? ''), 'submission', submissionId, 'decision'] as const,
    queryFn: () => skillsService.getSubmissionDecision(skillId!, submissionId!),
    enabled: Boolean(skillId) && Boolean(submissionId) && enabled,
    // A pending submission legitimately has no recorded decision (API 404);
    // retrying cannot change that and must not surface as an error loop.
    retry: false,
  })
}

export function useDecideSkillSubmission() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ submissionId, input }: { submissionId: string; input: DecideSkillSubmissionInput }) =>
      skillsService.decideSubmission(submissionId, input),
    onSuccess: (decision) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.detail(decision.skill_id) })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.revisions(decision.skill_id) })
    },
  })
}

export function useSkillDistributionUpdate() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, input }: { skillId: string; input: DistributionUpdateInput }) =>
      skillsService.requestDistributionUpdate(skillId, input),
    // Do not optimistically write a release or append a history entry: only
    // the API response/evidence defines the logical distribution outcome.
    onSuccess: (_distribution, variables) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.detail(variables.skillId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.releases(variables.skillId) })
    },
  })
}

export function useRequestDistributionRollback() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, input }: { skillId: string; input: RollbackInput }) =>
      skillsService.requestDistributionRollback(skillId, input),
    onSuccess: (_distribution, variables) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.detail(variables.skillId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.releases(variables.skillId) })
    },
  })
}

export function useInfiniteSkills(filters: Partial<TSkillFilter> = {}) {
  return useInfiniteQuery({
    queryKey: [...queryKeys.skills.all, 'infinite', filters] as const,
    queryFn: ({ pageParam = 0 }) => skillsService.list({ ...filters, limit: SKILLS_PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, _allPages, lastPageParam) => {
      const skills = lastPage.data ?? []
      if (skills.length < SKILLS_PAGE_SIZE) return undefined
      return lastPageParam + SKILLS_PAGE_SIZE
    },
  })
}

export function useCreateSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: TSkillCreate) => skillsService.create(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
    },
  })
}

export function useCreatePersonalSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: Omit<TSkillCreate, 'scope'>) => skillsService.createPersonal(data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.skills.all }),
  })
}

export function useSkillLifecycle(id: string | undefined, enabled = true) {
  return useQuery({ queryKey: [...queryKeys.skills.detail(id ?? ''), 'lifecycle'] as const, queryFn: () => skillsService.getLifecycle(id!), enabled: Boolean(id) && enabled, retry: false })
}

export function useSkillLifecycleTransition() {  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, action, reason }: { id: string; action: 'archive' | 'revoke'; reason: string }) =>
      action === 'archive' ? skillsService.archive(id, reason) : skillsService.revoke(id, reason),
    onSuccess: (_transition: LifecycleTransition, variables) => {
      queryClient.removeQueries({ queryKey: queryKeys.skills.detail(variables.id) })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
    },
  })
}

export function useUpdateSkill() {  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: TSkillUpdate }) =>
      skillsService.update(id, data),
    onMutate: async ({ id, data }) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.skills.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.skills.all })
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.map((item: { id: string }) =>
          item.id === id ? { ...item, ...data } : item
        ))
      }
      return { prev }
    },
    onSuccess: (updated) => {
      if (updated) {
        queryClient.setQueryData(queryKeys.skills.detail(updated.id), updated)
      }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
    },
  })
}

export function useDeleteSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => skillsService.delete(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.skills.all })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.skills.all })
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd)) continue
        queryClient.setQueryData(qk, qd.filter((item: { id: string }) => item.id !== id))
      }
      return { prev }
    },
    onError: (_err, _vars, context) => {
      context?.prev?.forEach(([qk, qd]) => queryClient.setQueryData(qk, qd))
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
    },
  })
}

type IdItem = { id: string }
type ListPage = { data: IdItem[]; total: number }
type InfiniteListData = { pages: ListPage[]; pageParams: unknown[] }

function isInfiniteList(value: unknown): value is InfiniteListData {
  return (
    typeof value === 'object' && value !== null && Array.isArray((value as InfiniteListData).pages)
    && (value as InfiniteListData).pages.every((page) => page && Array.isArray(page.data))
  )
}

/** Removes `id` from a plain array list or an infinite list; returns the same reference when absent or unknown. */
function withoutId(data: unknown, id: string): unknown {
  if (Array.isArray(data)) return data.some((item) => item?.id === id) ? data.filter((item) => item?.id !== id) : data
  if (!isInfiniteList(data)) return data
  let found = false
  const pages = data.pages.map((page) => {
    if (!page.data.some((item) => item.id === id)) return page
    found = true
    return { ...page, data: page.data.filter((item) => item.id !== id), total: Math.max(0, page.total - 1) }
  })
  return found ? { ...data, pages } : data
}

/** Puts back only `id` (from the snapshot position) into the current data of the same shape; never creates data. */
function withIdRestored(cur: unknown, snapshot: unknown, id: string): unknown {
  if (Array.isArray(snapshot)) {
    const at = snapshot.findIndex((item) => item?.id === id)
    if (at < 0 || !Array.isArray(cur) || cur.some((item) => item?.id === id)) return cur
    const next = [...cur]
    next.splice(Math.min(at, next.length), 0, snapshot[at])
    return next
  }
  if (!isInfiniteList(snapshot) || !isInfiniteList(cur)) return cur
  if (cur.pages.some((page) => page.data.some((item) => item.id === id))) return cur
  const pi = snapshot.pages.findIndex((page) => page.data.some((item) => item.id === id))
  if (pi < 0 || !cur.pages[pi]) return cur
  const at = snapshot.pages[pi].data.findIndex((item) => item.id === id)
  const item = snapshot.pages[pi].data[at]
  const pages = cur.pages.map((page, i) => {
    if (i !== pi) return page
    const data = [...page.data]
    data.splice(Math.min(at, data.length), 0, item)
    return { ...page, data, total: page.total + 1 }
  })
  return { ...cur, pages }
}

export function useTrashSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => skillsService.trash(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.skills.lists() })
      const prev = queryClient.getQueriesData({ queryKey: queryKeys.skills.lists() })
      for (const [qk, qd] of prev) {
        if (!Array.isArray(qd) && !isInfiniteList(qd)) continue
        queryClient.setQueryData(qk, (cur: unknown) => withoutId(cur, id))
      }
      return { prev }
    },
    onError: (_err, id, context) => {
      // Restore only the trashed entry, so overlapping mutations keep their own removals.
      for (const [qk, qd] of context?.prev ?? []) {
        if (queryClient.getQueryData(qk) === undefined) continue
        queryClient.setQueryData(qk, (cur: unknown) => withIdRestored(cur, qd, id))
      }
    },
    onSuccess: (_result, id) => {
      queryClient.removeQueries({ queryKey: queryKeys.skills.detail(id) })
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.lists() })
    },
  })
}

export function useForkSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: TSkillFork }) =>
      skillsService.fork(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
    },
  })
}

type PersonalForkVariables = { skillId: string } & Omit<ForkPersonalInput, 'scope'>

export function useForkPersonalSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, sourceReleaseId, name }: PersonalForkVariables) =>
      skillsService.forkPersonal(skillId, sourceReleaseId, name),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
    },
  })
}

export function useExportSkill() {
  return useMutation({
    mutationFn: ({ id, format }: { id: string; format: ExportFormat }) =>
      skillsService.exportSkill(id, format),
  })
}

export function useExportMergedSkills() {
  return useMutation({
    mutationFn: (format: ExportFormat) => skillsService.exportMerged(format),
  })
}

export function useListGithubFiles() {
  return useMutation<TGithubFileList, Error, string>({
    mutationFn: (url: string) => skillsService.listGithubFiles(url),
  })
}

export function useReopenSkillRevision() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, revisionId }: { skillId: string; revisionId: string }) =>
      skillsService.reopenRevision(skillId, revisionId),
    onSuccess: (_revision, variables) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.detail(variables.skillId) })
    },
  })
}

export function useRestoreSkillRevision() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ skillId, revisionId }: { skillId: string; revisionId: string }) =>
      skillsService.restoreRevision(skillId, revisionId),
    onSuccess: (restored, variables) => {
      queryClient.setQueryData(queryKeys.skills.detail(variables.skillId), restored)
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.revisions(variables.skillId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.lists() })
    },
  })
}

export function useImportSkillFromGithub() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: TSkillImport) => skillsService.importFromGithub(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.skills.all })
    },
  })
}

export function useImportPersonalSkills() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (files: PersonalSkillFileInput[]) => skillsService.importPersonalFiles(files),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.skills.all }),
  })
}

export function useImportPersonalGithub() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: Omit<TSkillImport, 'scope'>) => skillsService.importPersonalGithub(data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.skills.all }),
  })
}

/** Reads the server aggregate so a partial runtime failure is never hidden in UI state. */
export function useMultiRuntimeDistributionResults(skillId: string | undefined, distributionIds: string[]) {
  return useQuery({
    queryKey: [...queryKeys.skills.all, 'distribution-results', skillId, distributionIds],
    queryFn: () => skillsService.getMultiRuntimeDistributionResults(skillId!, distributionIds),
    enabled: Boolean(skillId) && distributionIds.length > 0,
  })
}
