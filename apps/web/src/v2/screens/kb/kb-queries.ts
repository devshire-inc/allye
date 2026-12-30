import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { queryOptions, useMutation, useQueries, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useOptionalAuth } from '@/contexts/auth.context'
import { useTeamScope } from '@/hooks/use-active-team-id'
import { useKbPage, useKbSpacesWithAddressed } from '@/hooks/use-kb'
import type { KbMove } from '@/components/kb/kb-tree-utils'
import {
  addKbRecent,
  getKbIds,
  getKbPrefsVersion,
  kbPrefsTeamId,
  removeKbId,
  subscribeKbPrefs,
  toggleKbFavourite,
  type KbIdListKind,
  type KbPrefsScope,
} from '@/lib/kb-local-prefs'
import { queryKeys } from '@/lib/query-keys'
import { kbService } from '@/services/kb.service'
import type { KbPage, KbTree } from '@/types/kb.types'
import type { KbSpaceEntries, KbSpaceEntry } from './kb-sidebar-state'
import { moveKbNodeLocal, patchKbTree, pruneKbSubtree, restoreKbTree, rollbackKbTree, settleKbTree } from './kb-tree-cache'

/**
 * Data hooks of the v2 KB screens: the ONE file other KB slices import their server state from
 * (ALY-73.3). Reads reuse the side-effect-free hooks of `hooks/use-kb`; mutations are v2-owned and never
 * toast: the caller shows a failure ONCE (`notifyError` or an `ErrorState`), because `hooks/use-kb`'s
 * mutations toast through sonner and a second surface would double the message.
 */

// ── Reads ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * `GET /kb/spaces` of the selected team, plus `addressedKey` (the open or requested space) when it belongs
 * to another team (ALY-156 BR-06, AC-18): the shared `useKbSpacesWithAddressed`.
 */
export function useKbSpaceList(addressedKey?: string | null) {
  return useKbSpacesWithAddressed(addressedKey)
}

/**
 * The one tree query of a space: the whole space (`kbService.tree(key, {})`, no parent or depth) under
 * `queryKeys.kb.tree(key)`, never stale (ALY-253 BR-05): after the first answer only a mutation's rollback,
 * restore, purge, copy, standard structure or a team switch (all trees removed) fetches it again.
 */
export function kbTreeQueryOptions(spaceKey: string) {
  return queryOptions({
    queryKey: queryKeys.kb.tree(spaceKey),
    queryFn: () => kbService.tree(spaceKey, {}),
    staleTime: Infinity,
  })
}

/** Whole tree of a space (`key`, `~me`, `_company`); disabled without a key. */
export function useKbTreeData(spaceKey: string | undefined) {
  return useQuery({ ...kbTreeQueryOptions(spaceKey ?? ''), enabled: !!spaceKey })
}

/**
 * The trees of every listed space, in parallel, once (ALY-253 D-13, AC-02): one whole-space request per space
 * key, the same query as `useKbTreeData`, so a later mount of either reads the cache. Keyed by space key.
 */
export function useKbSpaceTrees(
  entries: KbSpaceEntries | readonly Pick<KbSpaceEntry, 'key'>[],
): Record<string, UseQueryResult<KbTree>> {
  const list = Array.isArray(entries) ? (entries as readonly Pick<KbSpaceEntry, 'key'>[]) : (entries as KbSpaceEntries).all
  const keys = useMemo(() => [...new Set(list.map((entry) => entry.key))], [list])
  const combine = useCallback(
    (results: UseQueryResult<KbTree>[]) => Object.fromEntries(keys.map((key, i) => [key, results[i]])),
    [keys],
  )
  return useQueries({ queries: keys.map((key) => kbTreeQueryOptions(key)), combine })
}

/** A page by short id or UUID (favourite and recent entries). */
export function useKbPageEntry(page: string | undefined) {
  return useKbPage(page)
}

// ── Device-local preferences (favourites, recents) ─────────────────────────────────────────────────

/**
 * Scope of the stored lists; without an `AuthProvider` nothing is persisted. Recents and favourites are
 * per team, read from the team-scope store (ALY-156 BR-08, D-05); the rail key ignores the team.
 */
export function useKbPrefsScope(): KbPrefsScope {
  const auth = useOptionalAuth()
  const tenantId = auth?.tenant?.id
  const userId = auth?.user?.id
  const teamId = kbPrefsTeamId(useTeamScope())
  return useMemo(() => ({ tenantId, userId, teamId }), [tenantId, userId, teamId])
}

/** Re-renders when a stored preference of this tab (or another tab) changes. */
function usePrefsVersion(): number {
  return useSyncExternalStore(subscribeKbPrefs, getKbPrefsVersion, getKbPrefsVersion)
}

export interface KbFavourites {
  /** Short ids, newest first. */
  ids: string[]
  isFavourite: (shortId: string) => boolean
  toggle: (shortId: string) => void
}

export function useKbFavourites(): KbFavourites {
  const scope = useKbPrefsScope()
  const version = usePrefsVersion()
  // `version` keys the read: the stored list changed.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const ids = useMemo(() => getKbIds(scope, 'favourites'), [scope, version])
  const isFavourite = useCallback((shortId: string) => ids.includes(shortId), [ids])
  const toggle = useCallback((shortId: string) => void toggleKbFavourite(scope, shortId), [scope])
  return useMemo(() => ({ ids, isFavourite, toggle }), [ids, isFavourite, toggle])
}

/** Short ids of the last opened pages, newest first. */
export function useKbRecents(): string[] {
  const scope = useKbPrefsScope()
  const version = usePrefsVersion()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => getKbIds(scope, 'recent'), [scope, version])
}

/** Records the open page as recent (idempotent). Mount it where it is always mounted, not in a drawer. */
export function useRecordKbRecent(shortId: string | null | undefined): void {
  const scope = useKbPrefsScope()
  useEffect(() => {
    if (shortId) addKbRecent(scope, shortId)
  }, [shortId, scope])
}

/** Drops a stored favourite/recent whose page is definitively gone. */
export function useKbForget(): (kind: KbIdListKind, shortId: string) => void {
  const scope = useKbPrefsScope()
  return useCallback((kind, shortId) => removeKbId(scope, kind, shortId), [scope])
}

// ── Mutations (no toast: see the header) ────────────────────────────────────────────────────────────

export interface KbMoveOptions {
  /** A bulk run: a failure rolls back its own page but does not refetch (the caller refetches once if any failed). */
  deferInvalidate?: boolean
}

/**
 * `POST /kb/pages/:id/move` with the optimistic result (parent AND order, both parents' `has_children`) written
 * into the cached tree and KEPT on success: no refetch (ALY-253 AC-15). A failure restores the snapshot and
 * refetches only this space's tree. Rejects with the raw error.
 */
export function useMoveKbNode(spaceKey: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ page, parent, before, after }: KbMove & KbMoveOptions) =>
      kbService.movePage(page, { parent, ...(before ? { before } : {}), ...(after ? { after } : {}) }),
    onMutate: async (move) => ({
      snapshot: await patchKbTree(queryClient, spaceKey, (tree) => moveKbNodeLocal(tree, move)),
    }),
    onSuccess: (_result, _move, context) => settleKbTree(queryClient, context?.snapshot),
    onError: (_error, move, context) => {
      if (move.deferInvalidate) restoreKbTree(queryClient, context?.snapshot)
      else rollbackKbTree(queryClient, context?.snapshot, spaceKey)
    },
  })
}

/** Refetches the tree of `spaceKey` ONCE: what a bulk move calls after its loop when a page failed (rollback). */
export function useInvalidateKbTree(spaceKey: string): () => Promise<void> {
  const queryClient = useQueryClient()
  return useCallback(() => queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(spaceKey) }), [queryClient, spaceKey])
}

/**
 * Ids (UUID and short id) of `page` and its descendants in the cached trees of `spaceKey`, read BEFORE the
 * optimistic prune. The argument itself is always included (it may be either form).
 */
function collectKbSubtreeIds(queryClient: QueryClient, spaceKey: string, page: string): Set<string> {
  const found = new Set<string>([page])
  // Pages read by short id (Continue, Pinned, Recent) resolve the argument even when no tree is cached (QA-024).
  const cachedPages = queryClient
    .getQueriesData<KbPage>({ queryKey: queryKeys.kb.pages() })
    .map(([, data]) => data)
    .filter((data): data is KbPage => !!data)
  const doomedPages = new Set<string>(cachedPages.filter((p) => p.id === page || p.short_id === page).map((p) => p.id))
  let pagesGrew = doomedPages.size > 0
  while (pagesGrew) {
    pagesGrew = false
    for (const p of cachedPages) {
      if (p.parent_id && doomedPages.has(p.parent_id) && !doomedPages.has(p.id)) {
        doomedPages.add(p.id)
        pagesGrew = true
      }
    }
  }
  for (const p of cachedPages) {
    if (doomedPages.has(p.id)) {
      found.add(p.id)
      found.add(p.short_id)
    }
  }
  for (const [, tree] of queryClient.getQueriesData<KbTree>({ queryKey: queryKeys.kb.tree(spaceKey) })) {
    const nodes = tree?.nodes ?? []
    const doomed = new Set<string>(nodes.filter((n) => n.id === page || n.short_id === page).map((n) => n.id))
    let grew = doomed.size > 0
    while (grew) {
      grew = false
      for (const node of nodes) {
        if (node.parent_id && doomed.has(node.parent_id) && !doomed.has(node.id)) {
          doomed.add(node.id)
          grew = true
        }
      }
    }
    for (const node of nodes) {
      if (doomed.has(node.id)) {
        found.add(node.id)
        found.add(node.short_id)
      }
    }
  }
  return found
}

export interface KbDeleteOptions {
  /**
   * A bulk Trash: no trash refresh per page and a failure rolls back without refetching; the caller refreshes
   * the trash ONCE and refetches the tree only if a page failed (ALY-161.5, ALY-253 AC-16).
   */
  deferInvalidate?: boolean
}

/**
 * `DELETE /kb/pages/:id` (to the trash): drops the subtree from the cached tree (its parent becomes a page when
 * left empty) and keeps it on success, refreshing only the trash (ALY-253 AC-16); a failure restores the
 * snapshot and refetches only this space's tree.
 */
export function useDeleteKbNode(spaceKey: string, options: KbDeleteOptions = {}) {
  const queryClient = useQueryClient()
  const scope = useKbPrefsScope()
  return useMutation({
    mutationFn: (page: string) => kbService.deletePage(page),
    onMutate: async (page) => {
      // Ids first: the patch below removes the nodes they come from.
      const purge = collectKbSubtreeIds(queryClient, spaceKey, page)
      return { purge, snapshot: await patchKbTree(queryClient, spaceKey, (tree) => pruneKbSubtree(tree, page)) }
    },
    // Only once the server confirmed: a failed DELETE leaves the page queries and the stored ids alone.
    onSuccess: (_data, _page, context) => {
      settleKbTree(queryClient, context?.snapshot)
      for (const id of context?.purge ?? []) {
        queryClient.removeQueries({ queryKey: queryKeys.kb.page(id), exact: true })
        // Current scope only (D-05); ids that are not short ids are ignored by the store.
        removeKbId(scope, 'recent', id)
        removeKbId(scope, 'favourites', id)
      }
    },
    onError: (_error, _page, context) => {
      if (options.deferInvalidate) restoreKbTree(queryClient, context?.snapshot)
      else rollbackKbTree(queryClient, context?.snapshot, spaceKey)
    },
    // The trash changes on success (and may on a failure the server half-applied); never the tree (AC-16).
    onSettled: () => {
      if (!options.deferInvalidate) void queryClient.invalidateQueries({ queryKey: queryKeys.kb.trash(spaceKey) })
    },
  })
}
