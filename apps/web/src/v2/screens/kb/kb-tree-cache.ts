import type { QueryClient, QueryKey } from '@tanstack/react-query'
import { applyMoveLocal, type KbMove } from '@/components/kb/kb-tree-utils'
import { queryKeys } from '@/lib/query-keys'
import type { KbTree, KbTreeNode } from '@/types/kb.types'

/**
 * The no-refetch tree cache of the v2 KB (ALY-253 BR-05, BR-06, D-03, D-14, NFR-01). The whole tree of every
 * listed space is fetched ONCE when the KB opens (`useKbSpaceTrees`, staleTime Infinity); after that, successful
 * create, rename, move and trash patch the cached tree of the affected space here and never invalidate a tree
 * query. A failed mutation restores its snapshot and refetches only that space's tree (`rollbackKbTree`).
 * Restore, purge, copy and the standard structure create nodes the client cannot build: they refetch only the
 * affected spaces (`refetchKbSpaceTrees`).
 *
 * The pure patches never mutate their input, return the SAME tree when nothing changes (memoized rows keep
 * their identity) and recompute `has_children` of every parent they touch: the folder rule (BR-02) reads it.
 */

// ── Pure patches ────────────────────────────────────────────────────────────────────────────────────

/** `has_children` of `parentIds` from the nodes themselves: a parent left without children is a page again. */
function recomputeParents(nodes: KbTreeNode[], parentIds: Iterable<string | null>): KbTreeNode[] {
  const wanted = new Set<string>()
  for (const id of parentIds) if (id) wanted.add(id)
  if (wanted.size === 0) return nodes
  const parents = new Set<string>()
  for (const node of nodes) if (node.parent_id && wanted.has(node.parent_id)) parents.add(node.parent_id)
  let changed = false
  const next = nodes.map((node) => {
    if (!wanted.has(node.id)) return node
    const has = parents.has(node.id)
    if (node.has_children === has) return node
    changed = true
    return { ...node, has_children: has }
  })
  return changed ? next : nodes
}

const withNodes = (tree: KbTree, nodes: KbTreeNode[]): KbTree => (nodes === tree.nodes ? tree : { ...tree, nodes })

/** Adds (or replaces, by id) `node`; its parent becomes a folder at once (AC-13). */
export function insertKbNode(tree: KbTree, node: KbTreeNode): KbTree {
  const at = tree.nodes.findIndex((n) => n.id === node.id)
  const nodes = at >= 0 ? tree.nodes.map((n, i) => (i === at ? node : n)) : [...tree.nodes, node]
  return withNodes(tree, recomputeParents(nodes, [node.parent_id]))
}

/** The title of node `id` (UUID); the same tree when the node is absent or already has it (AC-14). */
export function patchKbTitle(tree: KbTree, id: string, title: string): KbTree {
  const node = tree.nodes.find((n) => n.id === id)
  if (!node || node.title === title) return tree
  return { ...tree, nodes: tree.nodes.map((n) => (n === node ? { ...n, title } : n)) }
}

/** The local result of a move (parent and order, `applyMoveLocal`) with the old and new parent recomputed (AC-15). */
export function moveKbNodeLocal(tree: KbTree, move: KbMove): KbTree {
  const moved = tree.nodes.find((n) => n.id === move.page)
  if (!moved) return tree
  const nodes = applyMoveLocal(tree.nodes, move)
  return withNodes(tree, recomputeParents(nodes, [moved.parent_id, move.parent]))
}

/** Drops node `page` (UUID or short id) and its subtree; a parent left without children is a page again (AC-16). */
export function pruneKbSubtree(tree: KbTree, page: string): KbTree {
  const root = tree.nodes.find((n) => n.id === page || n.short_id === page)
  if (!root) return tree
  const doomed = new Set<string>([root.id])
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
  const nodes = tree.nodes.filter((n) => !doomed.has(n.id))
  return { ...tree, nodes: recomputeParents(nodes, [root.parent_id]) }
}

// ── Query cache ─────────────────────────────────────────────────────────────────────────────────────

/** What `patchKbTree` replaced: what `rollbackKbTree` writes back. */
export interface KbTreeSnapshot {
  spaceKey: string
  entries: [QueryKey, KbTree | undefined][]
  /** A fetch of this space was in flight and got cancelled: `settleKbTree` refetches the space once. */
  interrupted: boolean
  /** Rollback generation of the space when the patch was applied (see `restoreKbTree`). */
  generation: number
}

/**
 * Rollbacks per space key. A snapshot holds the WHOLE space: restoring one also undoes the patch of any other
 * mutation of that space still in flight (a trash pending while a move fails), and the rollback's refetch can
 * answer before that mutation commits. Such a mutation sees the generation moved when it settles and refetches.
 */
const rollbacks = new Map<string, number>()
const generationOf = (spaceKey: string) => rollbacks.get(spaceKey) ?? 0

/**
 * Applies `patch` to every cached tree of `spaceKey` (no request) and returns the snapshot to roll back to. A
 * fetch in flight is cancelled first so its older answer cannot overwrite the patch.
 */
export async function patchKbTree(
  queryClient: QueryClient,
  spaceKey: string,
  patch: (tree: KbTree) => KbTree,
): Promise<KbTreeSnapshot> {
  const queryKey = queryKeys.kb.tree(spaceKey)
  const interrupted = queryClient.isFetching({ queryKey }) > 0
  if (interrupted) await queryClient.cancelQueries({ queryKey })
  const entries = queryClient.getQueriesData<KbTree>({ queryKey })
  for (const [key, data] of entries) {
    if (data) queryClient.setQueryData<KbTree>(key, patch(data))
  }
  return { spaceKey, entries, interrupted, generation: generationOf(spaceKey) }
}

/**
 * After a successful patch: no request, unless `patchKbTree` had to cancel a fetch of the space or another
 * mutation of the space rolled back while this one was pending (its patch may have been undone): then the space
 * is refetched once, now that the server holds this mutation.
 */
export function settleKbTree(queryClient: QueryClient, snapshot: KbTreeSnapshot | undefined): void {
  if (!snapshot) return
  if (snapshot.interrupted || generationOf(snapshot.spaceKey) !== snapshot.generation) {
    refetchKbSpaceTrees(queryClient, [snapshot.spaceKey])
  }
}

/** Writes the snapshot back without a request (one failed page of a bulk run: the run refetches once). */
export function restoreKbTree(queryClient: QueryClient, snapshot: KbTreeSnapshot | undefined): void {
  if (!snapshot) return
  snapshot.entries.forEach(([key, data]) => queryClient.setQueryData<KbTree>(key, data))
  rollbacks.set(snapshot.spaceKey, generationOf(snapshot.spaceKey) + 1)
}

/** A failed mutation: restores the snapshot and refetches ONLY the tree of `spaceKey` (BR-06). */
export function rollbackKbTree(queryClient: QueryClient, snapshot: KbTreeSnapshot | undefined, spaceKey: string): void {
  restoreKbTree(queryClient, snapshot)
  refetchKbSpaceTrees(queryClient, [spaceKey])
}

/** Refetches the trees of exactly these spaces (restore, purge, copy, standard structure: AC-17). */
export function refetchKbSpaceTrees(queryClient: QueryClient, spaceKeys: readonly string[]): void {
  for (const spaceKey of new Set(spaceKeys)) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.kb.tree(spaceKey) })
  }
}

/**
 * A confirmed title (autosave, version restore) written into the one cached tree that holds the page: other
 * spaces' trees keep their identity and nothing is refetched (AC-14).
 */
export function patchKbNodeTitle(queryClient: QueryClient, pageId: string, title: string): void {
  for (const [key, tree] of queryClient.getQueriesData<KbTree>({ queryKey: queryKeys.kb.trees() })) {
    if (!tree) continue
    const next = patchKbTitle(tree, pageId, title)
    if (next !== tree) queryClient.setQueryData<KbTree>(key, next)
  }
}
