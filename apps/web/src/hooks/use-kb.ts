/**
 * Knowledge base hooks (ALY-44). Server state only; editor state lives in the KB components.
 * Keys come from `queryKeys.kb`. Tree mutations are optimistic with rollback.
 */

import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { toast } from 'sonner'
import { kbService } from '@/services/kb.service'
import { Logger } from '@/services/logger.service'
import { useSearchMembers } from '@/hooks/use-users'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { queryKeys } from '@/lib/query-keys'
import { kbStrings } from '@/lib/kb-strings'
import { isTeamScoped, scopeEnabled, withActiveTeam, type TeamScopeOptions } from '@/lib/team-scope'
import type { KbCreatePageRequest, KbSpace, KbTree, KbTreeNode } from '@/types/kb.types'

// ── Queries ────────────────────────────────────────────────────────────────

/**
 * `GET /kb/spaces` of the selected team (ALY-156 AC-05): company, personal and that team's project spaces.
 * `allTeams` asks without a team (the addressed-space query below); a team-scoped list waits while the
 * team is pending (D-16). Unscoped, the key and the call are exactly the ones before teams.
 */
export function useKbSpaces(options: { enabled?: boolean } & TeamScopeOptions = {}) {
  const scope = useTeamScope()
  const teamId = withActiveTeam({}, scope, options).team_id
  return useQuery({
    queryKey: queryKeys.kb.spaces(teamId),
    queryFn: () => (teamId ? kbService.spaces({ team_id: teamId }) : kbService.spaces()),
    enabled: (options.enabled ?? true) && (!isTeamScoped({}, options) || scopeEnabled(scope)),
  })
}

/** Company and personal spaces are not team data (D-10): a scoped list already has them when they exist. */
const KB_TENANT_SPACE_KEYS: readonly string[] = ['_company', '~me']

export interface KbSpacesWithAddressed {
  data: KbSpace[] | undefined
  /** Until the scoped list and, when it runs, the addressed-space query have answered. */
  isPending: boolean
  isSuccess: boolean
  isError: boolean
  error: Error | null
  refetch: () => Promise<unknown>
}

/**
 * The selected team's spaces plus the addressed one (ALY-156 BR-06, AC-18, D-06), for v1 and v2 alike: a
 * space of another team opened by link, or kept open after a switch, is missing from the scoped list.
 * Only then, with a ready team, ONE unscoped query runs (the `kb.spaces()` key every reader shares) and
 * the space it actually returns, if readable, is appended with its real capabilities; an unknown or
 * unreadable key is never merged. While the store is unset the scoped query is that same unscoped one.
 */
export function useKbSpacesWithAddressed(
  addressedKey: string | null | undefined,
  options: { enabled?: boolean } = {},
): KbSpacesWithAddressed {
  const scope = useTeamScope()
  const scoped = useKbSpaces(options)
  const merging =
    (options.enabled ?? true) &&
    scope.status === 'ready' &&
    !!scope.teamId &&
    !!addressedKey &&
    !KB_TENANT_SPACE_KEYS.includes(addressedKey) &&
    scoped.isSuccess &&
    !scoped.data.some((space) => space.key === addressedKey)
  const unscoped = useKbSpaces({ enabled: merging, allTeams: true })

  const extra = merging
    ? unscoped.data?.find((space) => space.key === addressedKey && space.capabilities?.read !== false)
    : undefined
  const data = useMemo(() => (extra && scoped.data ? [...scoped.data, extra] : scoped.data), [scoped.data, extra])
  const error = scoped.error ?? (merging ? unscoped.error : null)
  const isSuccess = scoped.isSuccess && (!merging || unscoped.isSuccess)
  return {
    data,
    isPending: !isSuccess && !error,
    isSuccess,
    isError: !!error,
    error,
    refetch: () => Promise.all([scoped.refetch(), ...(merging ? [unscoped.refetch()] : [])]),
  }
}

/** Whole tree of a space (flat nodes plus the caller's capabilities). `space` is a key, `~me` or UUID. */
export function useKbTree(space: string | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: queryKeys.kb.tree(space ?? ''),
    queryFn: () => kbService.tree(space as string, {}),
    enabled: !!space && (options.enabled ?? true),
  })
}

/** A page by UUID or short id. */
export function useKbPage(page: string | undefined, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: queryKeys.kb.page(page ?? ''),
    queryFn: () => kbService.getPage(page as string),
    enabled: !!page && (options.enabled ?? true),
    retry: false,
  })
}

/**
 * Display name of a user id from the app's members data. Never returns the raw id: unknown ids and
 * the loading state fall back to `kbStrings.shell.unknownUser`.
 */
export function useKbUserName(userId: string | null | undefined): string {
  const { users } = useSearchMembers({})
  return useMemo(() => {
    const found = userId ? users.find((u) => u.id === userId) : undefined
    return found?.name || kbStrings.shell.unknownUser
  }, [users, userId])
}

// ── Optimistic helpers (pure, exported for tests and later tasks) ──────────

/** Re-parents a node in a tree snapshot and marks the new parent as having children. */
export function applyKbTreeMove(tree: KbTree, id: string, parentId: string | null): KbTree {
  return {
    ...tree,
    nodes: tree.nodes.map((node): KbTreeNode => {
      if (node.id === id) return { ...node, parent_id: parentId }
      if (parentId && node.id === parentId) return { ...node, has_children: true }
      return node
    }),
  }
}

/** Drops a node and all its descendants from a tree snapshot. */
export function removeKbTreeSubtree(tree: KbTree, id: string): KbTree {
  const doomed = new Set<string>([id])
  let grew = true
  while (grew) {
    grew = false
    for (const node of tree.nodes) {
      if (node.parent_id && doomed.has(node.parent_id) && !doomed.has(node.id)) {
        doomed.add(node.id)
        grew = true
      }
    }
  }
  return { ...tree, nodes: tree.nodes.filter((n) => !doomed.has(n.id)) }
}

type TreeSnapshot = [QueryKey, KbTree | undefined][]

async function patchTree(
  queryClient: QueryClient,
  space: string,
  patch: (tree: KbTree) => KbTree,
): Promise<TreeSnapshot> {
  const prefix = queryKeys.kb.tree(space)
  await queryClient.cancelQueries({ queryKey: prefix })
  const snapshot = queryClient.getQueriesData<KbTree>({ queryKey: prefix })
  for (const [key, data] of snapshot) {
    if (data) queryClient.setQueryData<KbTree>(key, patch(data))
  }
  return snapshot
}

function rollback(queryClient: QueryClient, snapshot?: TreeSnapshot) {
  snapshot?.forEach(([key, data]) => queryClient.setQueryData<KbTree>(key, data))
}

/** Toast copy by error code (kb-strings); the server message goes to the debug log only. */
export function kbErrorMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const errors = kbStrings.shell.errors as Record<string, string>
  return typeof code === 'string' && Object.hasOwn(errors, code) && code !== 'generic' ? errors[code] : errors.generic
}

function notifyKbError(error: unknown) {
  if (error instanceof Error && error.message) Logger.debug('kb request failed', { message: error.message })
  toast.error(kbErrorMessage(error))
}

// ── Mutations ──────────────────────────────────────────────────────────────

export function useCreateKbPage(space: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (dto: KbCreatePageRequest) => kbService.createPage(dto),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(space) })
    },
    onError: notifyKbError,
  })
}

export interface MoveKbPageVars {
  page: string
  parent: string | null
  before?: string
  after?: string
}

export function useMoveKbPage(space: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ page, parent, before, after }: MoveKbPageVars) =>
      kbService.movePage(page, { parent, ...(before ? { before } : {}), ...(after ? { after } : {}) }),
    onMutate: async ({ page, parent }) => ({
      snapshot: await patchTree(queryClient, space, (tree) => applyKbTreeMove(tree, page, parent)),
    }),
    onError: (error, _vars, context) => {
      rollback(queryClient, context?.snapshot)
      notifyKbError(error)
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(space) })
    },
  })
}

export function useDeleteKbPage(space: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (page: string) => kbService.deletePage(page),
    onMutate: async (page) => ({
      snapshot: await patchTree(queryClient, space, (tree) => removeKbTreeSubtree(tree, page)),
    }),
    onError: (error, _page, context) => {
      rollback(queryClient, context?.snapshot)
      notifyKbError(error)
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(space) })
      queryClient.invalidateQueries({ queryKey: queryKeys.kb.trash(space) })
    },
  })
}

export function useRestoreKbPage(space: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (page: string) => kbService.restorePage(page),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(space) })
      queryClient.invalidateQueries({ queryKey: queryKeys.kb.trash(space) })
    },
    onError: notifyKbError,
  })
}
