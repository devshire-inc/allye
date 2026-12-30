import type { QueryKey } from '@tanstack/react-query'
import { useCallback } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { KbApiError, kbService } from '@/services/kb.service'
import { runBulk, type BulkResult } from './kb-bulk'
import { useDeleteKbNode } from './kb-queries'
import { isRateLimited } from './kb-dialog-queries'
import { refetchKbSpaceTrees } from './kb-tree-cache'
import type { KbPage, KbTrashItem, KbTrashList } from '@/types/kb.types'

/**
 * Data hooks of the v2 KB trash (ALY-73.7). `kb-queries.ts` stays as it is; the trash reads and the
 * restore mutation live here. The mutation never toasts: the caller shows a failure ONCE (`notifyError`),
 * because `hooks/use-kb`'s `useRestoreKbPage` toasts through sonner and a second surface would double it.
 */

/** `GET /kb/spaces/:space/trash` (batch roots the caller may restore); disabled without a key. */
export function useKbTrashList(spaceKey: string) {
  return useQuery({
    queryKey: queryKeys.kb.trash(spaceKey),
    queryFn: () => kbService.trash(spaceKey),
    enabled: !!spaceKey,
    retry: false,
  })
}

/**
 * `POST /kb/pages/:id/restore`: the restored subtree is back in the space tree and gone from the trash, and
 * a page that resolved as missing resolves again. Rejects with the raw error.
 */
export function useRestoreKbTrashed(spaceKey: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (page: string) => kbService.restorePage(page),
    // Optimistic (ALY-118.3): the entry leaves the trash at once. Everything is addressed through keys
    // captured here, so a cache clear or team switch before the rejection makes the rollback write nothing.
    onMutate: async (page: string): Promise<RestoreContext> => {
      const trashKey = queryKeys.kb.trash(spaceKey)
      await queryClient.cancelQueries({ queryKey: trashKey })
      const ctx: RestoreContext = { trashKey, removed: null, cleared: [] }
      const list = queryClient.getQueryData<KbTrashList>(trashKey)
      const index = list ? list.items.findIndex((i) => i.id === page) : -1
      if (list && index >= 0) {
        ctx.removed = { item: list.items[index], index }
        queryClient.setQueryData<KbTrashList>(trashKey, { ...list, items: list.items.filter((i) => i.id !== page) })
      }
      // The page can be cached under its UUID and under its short id: clear every existing entry for it.
      for (const [key, cached] of queryClient.getQueriesData<KbPage>({ queryKey: queryKeys.kb.pages() })) {
        if (cached && cached.id === page && cached.deleted_at) {
          ctx.cleared.push({ key, deletedAt: cached.deleted_at })
          queryClient.setQueryData<KbPage>(key, { ...cached, deleted_at: null })
        }
      }
      return ctx
    },
    onError: (_error, page, ctx) => {
      if (!ctx) return
      const { trashKey, removed, cleared } = ctx
      if (removed) {
        const current = queryClient.getQueryData<KbTrashList>(trashKey)
        if (current && !current.items.some((i) => i.id === page)) {
          const items = current.items.slice()
          items.splice(Math.min(removed.index, items.length), 0, removed.item)
          queryClient.setQueryData<KbTrashList>(trashKey, { ...current, items })
        }
      }
      for (const { key, deletedAt } of cleared) {
        const current = queryClient.getQueryData<KbPage>(key)
        if (current && current.deleted_at === null) queryClient.setQueryData<KbPage>(key, { ...current, deleted_at: deletedAt })
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(spaceKey) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.trash(spaceKey) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.resolvedAll() })
    },
  })
}

interface RestoreContext {
  trashKey: ReturnType<typeof queryKeys.kb.trash>
  removed: { item: KbTrashItem; index: number } | null
  cleared: Array<{ key: QueryKey; deletedAt: string }>
}

/** Hard cap of purge calls per confirmation (BR-08): four slices each, so 200 slices at most. */
export const KB_PURGE_MAX_CALLS = 50

/**
 * How a "Delete forever" run ended (resolved, never thrown, for every classified case):
 * `done` the batch is gone; `partial` some slices went and the rest stays (cap, a zero slice, a 404 after a
 * slice): refresh and say so neutrally; `gone` the batch was already restored, purged or replaced
 * (coded `KB_NOT_FOUND` on the first call): refresh, no error; `unavailable` an uncoded 404 on the first
 * call (route absent in an older deploy); `error` 403, 429 or anything else: the caller shows `error` ONCE
 * and the row stays; `busy` the same batch is already being purged, nothing was called.
 */
export interface KbPurgeOutcome {
  status: 'done' | 'partial' | 'gone' | 'unavailable' | 'error' | 'busy'
  purged: number
  error?: unknown
}

export interface KbPurgeInput {
  /** Id or short id of the trash row. */
  page: string
  /** `delete_batch_id` of the row as listed NOW; never reuse one across a refresh. */
  batchId: string
}

function errorFacts(error: unknown): { status: number | null; code: string | null } {
  if (typeof error !== 'object' || error === null) return { status: null, code: null }
  const { status, code } = error as { status?: unknown; code?: unknown }
  return { status: typeof status === 'number' ? status : null, code: typeof code === 'string' ? code : null }
}

/** Batches being purged right now (`space:batch`), so a double click cannot run the loop twice. */
const purging = new Set<string>()

/**
 * `POST /kb/pages/:page/purge` repeated while `remaining` (at most {@link KB_PURGE_MAX_CALLS} calls), see
 * {@link KbPurgeOutcome}. Never toasts and never bulk-purges. On a changed state (done, partial, gone, or an
 * error after a purged slice) it refreshes this space's trash, tree and resolved paths only.
 */
export function usePurgeKbTrashed(spaceKey: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ page, batchId }: KbPurgeInput): Promise<KbPurgeOutcome> => {
      const guard = `${spaceKey}:${batchId}`
      if (purging.has(guard)) return { status: 'busy', purged: 0 }
      purging.add(guard)
      try {
        let purged = 0
        for (let calls = 0; calls < KB_PURGE_MAX_CALLS; calls++) {
          let result
          try {
            result = await kbService.purgePage(page, { delete_batch_id: batchId })
          } catch (error) {
            const { status, code } = errorFacts(error)
            if (code === 'KB_NOT_FOUND') return { status: purged > 0 ? 'partial' : 'gone', purged }
            if (status === 404 && code === null) return { status: purged > 0 ? 'partial' : 'unavailable', purged }
            return { status: 'error', purged, error }
          }
          purged += result.purged_count
          if (!result.remaining) return { status: 'done', purged }
          if (result.purged_count === 0) return { status: 'partial', purged }
        }
        return { status: 'partial', purged }
      } finally {
        purging.delete(guard)
      }
    },
    onSuccess: (outcome) => {
      const changed = outcome.status === 'done' || outcome.status === 'partial' || outcome.status === 'gone' || (outcome.status === 'error' && outcome.purged > 0)
      if (!changed) return
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(spaceKey) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.trash(spaceKey) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.resolvedAll() })
    },
  })
}

// ── Bulk Trash and its one Undo (ALY-161.5, BR-05, AC-08, AC-09, D-04) ──────────────────────────────

export interface KbBulkTrashRun {
  /** The loop's own result: done, failed (with their errors), stopped by a 429, not tried. */
  result: BulkResult
  /** Page ids the server trashed, in run order: what the one Undo restores. */
  trashed: string[]
}

export interface KbUndoRun {
  restored: number
  /** Could not be restored, including the pages never tried after a 429. */
  failed: number
  /** The plan refusal if there is one, else the first error, for the one error surface (`null` when everything came back). */
  error: unknown
  rateLimited: boolean
}

/**
 * Bulk Trash for one space: the existing optimistic delete one page at a time (`runBulk`: a failure fails only
 * its page, an HTTP 429 stops the loop, done pages stay trashed), then ONE trash refresh; the tree is refetched
 * once only when a page failed (its prune was rolled back), never after a clean run (ALY-253 AC-16). `undo`
 * restores the pages it trashed by page id in REVERSE order (a nested page comes back after its parent is
 * back, a page already restored or purged, `KB_NOT_FOUND`, only counts as not restored) and refetches once.
 * Neither toasts: the caller reports once.
 */
export function useKbBulkTrash(spaceKey: string) {
  const queryClient = useQueryClient()
  const remove = useDeleteKbNode(spaceKey, { deferInvalidate: true })
  const { mutateAsync } = remove

  const trash = useCallback(
    async (ids: readonly string[]): Promise<KbBulkTrashRun> => {
      const trashed: string[] = []
      const result = await runBulk(ids, async (page) => {
        const deleted = await mutateAsync(page)
        trashed.push(deleted?.id ?? page)
      })
      // The pruned pages stay pruned (AC-16): only a failed page (rolled back) makes the tree refetch, once.
      if (result.failed.length > 0) refetchKbSpaceTrees(queryClient, [spaceKey])
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.trash(spaceKey) })
      return { result, trashed }
    },
    [mutateAsync, queryClient, spaceKey],
  )

  const undo = useCallback(
    async (trashed: readonly string[]): Promise<KbUndoRun> => {
      const result = await runBulk([...trashed].reverse(), (page) => kbService.restorePage(page))
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(spaceKey) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.trash(spaceKey) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.resolvedAll() })
      // A plan refusal is the failure worth explaining, wherever it came in the run (ALY-343).
      const refusal = result.failed.find((f) => f.error instanceof KbApiError && f.error.serverCode === 'PLAN_LIMIT_REACHED')
      const first = (refusal ?? result.failed[0])?.error ?? null
      return {
        restored: result.done.length,
        failed: result.failed.length + result.notRun.length,
        error: first,
        rateLimited: result.failed.some((f) => isRateLimited(f.error)),
      }
    },
    [queryClient, spaceKey],
  )

  return { trash, undo }
}
