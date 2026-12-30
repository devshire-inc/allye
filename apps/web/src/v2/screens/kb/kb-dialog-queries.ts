import { useCallback } from 'react'
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { KB_STANDARD_STRUCTURE } from '@/lib/kb-templates'
import { kbService } from '@/services/kb.service'
import type { KbCreateResult, KbTree } from '@/types/kb.types'
import { kbExpansion } from './kb-pane-state'
import { insertKbNode, patchKbTree, pruneKbSubtree, refetchKbSpaceTrees, settleKbTree } from './kb-tree-cache'
import { kbSpaceRowId } from './kb-tree-model'

/**
 * Mutations of the v2 KB dialogs (ALY-73.6). Like `kb-queries.ts` they never toast: the dialog that calls
 * them shows a failure ONCE (inline `ErrorState` or `notifyError`), because `hooks/use-kb`'s mutations toast
 * through sonner and a second surface would double the message. They reject with the raw error.
 */

/**
 * Server-built nodes (copy, capture, standard structure: ALY-253 AC-17): refetch the trees of that space only
 * (subtree keys included) and the space list.
 */
function invalidateSpace(queryClient: QueryClient, spaceKey: string): void {
  void queryClient.invalidateQueries({
    queryKey: queryKeys.kb.trees(),
    predicate: (query) => query.queryKey[2] === spaceKey,
  })
  void queryClient.invalidateQueries({ queryKey: queryKeys.kb.spaces() })
}

// ── Create ──────────────────────────────────────────────────────────────────────────────────────────

export interface CreateKbPageInput {
  /** Space key (`key`, `~me`, `_company`) the tree is cached under and the API accepts. */
  space: string
  parent: string | null
  title: string
  content_md?: string
}

let tempCounter = 0

/**
 * `POST /kb/pages` with an optimistic node in the space's cached tree (its parent becomes a folder at once). On
 * success the server node replaces it and the parent (and the space row) is expanded; no tree is refetched, only
 * the space list (ALY-253 AC-13). On failure the node goes and only this space's tree is refetched (BR-06).
 */
export function useCreateKbPageNode() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ space, parent, title, content_md }: CreateKbPageInput) =>
      kbService.createPage({ space, parent, title, ...(content_md ? { content_md } : {}) }),
    onMutate: async (input) => {
      const tempId = `kb-temp-${(tempCounter += 1)}`
      const snapshot = await patchKbTree(queryClient, input.space, (tree) => {
        const last = tree.nodes
          .filter((node) => node.parent_id === input.parent)
          .reduce((max, node) => (node.position > max ? node.position : max), '')
        return insertKbNode(tree, {
          id: tempId,
          short_id: tempId,
          url_path: '',
          space_kind: tree.nodes[0]?.space_kind ?? 'project',
          parent_id: input.parent,
          title: input.title,
          position: `${last}~`,
          has_children: false,
          version: 1,
          revision: 1,
          updated_at: new Date().toISOString(),
        })
      })
      return { snapshot, tempId }
    },
    onSuccess: (result: KbCreateResult, input, context) => {
      if (!context) return
      const replace = (tree: KbTree): KbTree => {
        const temp = tree.nodes.find((n) => n.id === context.tempId)
        if (!temp) return tree
        const rest = { ...tree, nodes: tree.nodes.filter((n) => n.id !== context.tempId) }
        return insertKbNode(rest, {
          ...temp,
          id: result.id,
          short_id: result.short_id,
          url_path: result.url_path,
          space_kind: result.space_kind,
          revision: result.revision,
          version: result.version,
          updated_at: result.updated_at,
        })
      }
      for (const [key, tree] of queryClient.getQueriesData<KbTree>({ queryKey: queryKeys.kb.tree(input.space) })) {
        if (tree) queryClient.setQueryData<KbTree>(key, replace(tree))
      }
      kbExpansion.expand(input.space, [kbSpaceRowId(input.space), ...(input.parent ? [input.parent] : [])])
      settleKbTree(queryClient, context.snapshot)
      void queryClient.invalidateQueries({ queryKey: queryKeys.kb.spaces() })
    },
    onError: (_error, input, context) => {
      if (!context) return
      for (const [key, tree] of queryClient.getQueriesData<KbTree>({ queryKey: queryKeys.kb.tree(input.space) })) {
        if (tree) queryClient.setQueryData<KbTree>(key, pruneKbSubtree(tree, context.tempId))
      }
      refetchKbSpaceTrees(queryClient, [input.space])
    },
  })
}

// ── Standard structure (D-95) ───────────────────────────────────────────────────────────────────────

/** Backoff before retrying a rate-limited create (429 / KB_LIMIT_EXCEEDED); a hard stop after the last. */
export const KB_DIALOG_BACKOFF_MS = [1000, 2000, 4000] as const

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Rate limit answer (HTTP 429 or `KB_LIMIT_EXCEEDED`): a retry loop or a bulk run stops. */
export function isRateLimited(error: unknown): boolean {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown }
  return status === 429 || code === 'KB_LIMIT_EXCEEDED'
}

export interface KbStandardStructureOutcome {
  created: string[]
  skipped: string[]
  /** Titles not created because the run stopped on `error`. */
  failed: string[]
  /** `denied`: the fresh tree is read-only for the caller, nothing was sent. */
  status: 'done' | 'partial' | 'denied'
  /** The raw error that stopped the run (`partial`). */
  error: unknown
}

/**
 * Creates the missing top-level pages of the standard structure one at a time, as the user. Titles that
 * already exist at the root are skipped (case-insensitive); a rate limit waits and retries. Rights are
 * re-read from the fresh tree. Never throws: the outcome says what exists.
 */
export function useKbStandardStructure() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (space: string): Promise<KbStandardStructureOutcome> => {
      const outcome: KbStandardStructureOutcome = { created: [], skipped: [], failed: [], status: 'done', error: null }
      try {
        const tree = await kbService.tree(space, {})
        if (!tree.capabilities.write) return { ...outcome, status: 'denied' }
        const existing = new Set(
          tree.nodes.filter((node) => node.parent_id === null).map((node) => node.title.trim().toLowerCase()),
        )
        outcome.skipped = KB_STANDARD_STRUCTURE.filter((title) => existing.has(title.toLowerCase()))
        const missing = KB_STANDARD_STRUCTURE.filter((title) => !existing.has(title.toLowerCase()))
        for (let index = 0; index < missing.length; index += 1) {
          const title = missing[index]
          let attempt = 0
          for (;;) {
            try {
              await kbService.createPage({ space, parent: null, title })
              outcome.created.push(title)
              break
            } catch (error) {
              if (!isRateLimited(error) || attempt >= KB_DIALOG_BACKOFF_MS.length) {
                return { ...outcome, failed: missing.slice(index), status: 'partial', error }
              }
              await sleep(KB_DIALOG_BACKOFF_MS[attempt])
              attempt += 1
            }
          }
        }
        return outcome
      } finally {
        invalidateSpace(queryClient, space)
      }
    },
  })
}

// ── Capture, copy ───────────────────────────────────────────────────────────────────────────────────

/** `POST /kb/personal/capture`: an empty note in the caller's personal Inbox. */
export function useCaptureKbNote() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => kbService.capture({ content_md: '' }),
    onSuccess: () => invalidateSpace(queryClient, '~me'),
  })
}

export interface CopyKbPageInput {
  /** Skip the refetch of the target space (a bulk Copy refetches once after its loop, ALY-161.5). */
  deferInvalidate?: boolean
  page: string
  /** What the copy route receives: the space UUID, or `~me`. */
  space: string
  /** Key the target's tree is cached under. */
  spaceKey: string
}

/** `POST /kb/pages/:id/copy` to the top level of a space. */
export function useCopyKbPage() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ page, space }: CopyKbPageInput) => kbService.copyPage(page, { space }),
    onSuccess: (_result, input) => {
      if (!input.deferInvalidate) invalidateSpace(queryClient, input.spaceKey)
    },
  })
}

/** Refetches a space's trees and the space list ONCE: what a bulk Copy that deferred its refetches calls after the loop. */
export function useInvalidateKbSpace(): (spaceKey: string) => void {
  const queryClient = useQueryClient()
  return useCallback((spaceKey: string) => invalidateSpace(queryClient, spaceKey), [queryClient])
}
