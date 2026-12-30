import type { QueryClient } from '@tanstack/react-query'
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query'
import type { KbSaveState } from '@/components/kb/editor/page-context'
import { queryKeys } from '@/lib/query-keys'
import { kbService } from '@/services/kb.service'
import type { KbPage } from '@/types/kb.types'
import { patchKbNodeTitle } from './kb-tree-cache'

/**
 * Data and state of the v2 KB history sheet (ALY-73.7). Same requests, paging and keys as v1's inline
 * queries. The restore mutation never toasts: the caller shows a failure ONCE (an inline `ErrorState` in
 * the sheet), because `hooks/use-kb`'s mutations toast through sonner and would double the message.
 */

export const KB_VERSIONS_PAGE_SIZE = 20
export const KB_MAX_VERSION_PAGES = 10
/** Blocks shown before "Show more changes". */
export const KB_DIFF_ITEM_CAP = 200
/** Save states with edits the restore would not include. */
export const KB_UNSAVED_STATES: readonly KbSaveState[] = ['dirty', 'saving', 'conflict', 'offline', 'failed']

export function hasUnsavedEdits(state: KbSaveState): boolean {
  return KB_UNSAVED_STATES.includes(state)
}

/** Tick a version: at most two stay selected, the oldest tick drops. */
export function toggleVersion(selected: readonly number[], version: number): number[] {
  return selected.includes(version) ? selected.filter((v) => v !== version) : [...selected, version].slice(-2)
}

export function useKbVersions(pageId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: queryKeys.kb.versions(pageId),
    queryFn: ({ pageParam }) =>
      kbService.versions(pageId, { limit: KB_VERSIONS_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled,
    retry: false,
  })
}

export function useKbDiff(pageId: string, from: number, to: number) {
  return useQuery({
    queryKey: queryKeys.kb.diff(pageId, from, to),
    queryFn: () => kbService.diff(pageId, from, to),
    retry: false,
  })
}

/** `POST /kb/pages/:id/versions/:n/restore`; rejects with the raw error, no toast. */
export function useRestoreKbVersion(pageId: string) {
  return useMutation({
    mutationFn: (vars: { version: number; baseRevision: number }) =>
      kbService.restoreVersion(pageId, vars.version, { base_revision: vars.baseRevision }),
  })
}

/**
 * Refreshes every copy of the page a restore (or a stale refusal) can have changed. The space trees are not
 * refetched (ALY-253 AC-14): once the open page has refetched, its title is patched into the tree that holds it
 * (`loadRestoredPage` does the same with the copy it loads). `_spaceKey` and `_titleChanged` are kept for the
 * callers' signature.
 */
export function refreshRestoredPage(
  queryClient: QueryClient,
  pageId: string,
  _spaceKey: string | null,
  _titleChanged: boolean,
): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.kb.page(pageId) }).then(() => {
    const page = queryClient.getQueryData<KbPage>(queryKeys.kb.page(pageId))
    if (page) patchKbNodeTitle(queryClient, page.id, page.title)
  })
  void queryClient.invalidateQueries({ queryKey: queryKeys.kb.versions(pageId) })
  void queryClient.invalidateQueries({ queryKey: queryKeys.kb.resolvedAll() })
  void queryClient.invalidateQueries({ queryKey: queryKeys.kb.outline(pageId) })
  void queryClient.invalidateQueries({ queryKey: queryKeys.kb.backlinks(pageId) })
  void queryClient.invalidateQueries({
    predicate: (query) => query.queryKey[0] === queryKeys.kb.all[0] && query.queryKey[1] === 'spec-pages',
  })
}

/**
 * Fetches the freshly restored page so an open editor session can adopt it (`adoptRemote` ignores a dirty
 * or conflicted session, so unsaved edits stay), and writes its title into the cached tree node. Best effort: the
 * invalidations above refresh the page anyway.
 */
export async function loadRestoredPage(queryClient: QueryClient, pageId: string) {
  try {
    const page = await queryClient.fetchQuery({
      queryKey: queryKeys.kb.page(pageId),
      queryFn: () => kbService.getPage(pageId),
      staleTime: 0,
    })
    patchKbNodeTitle(queryClient, page.id, page.title)
    return page
  } catch {
    return null
  }
}

