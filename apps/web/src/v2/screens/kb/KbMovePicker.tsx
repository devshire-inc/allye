import { useCallback, useMemo, useState } from 'react'
import { Tree, type TreeLabels, type TreeNode } from '@v2/patterns'
import { MD_MEDIA_QUERY } from '@v2/tokens/scales'
import { Button, ErrorState, toast } from '@v2/ui'
import { ancestorIds, buildChildrenMap, descendantIds } from '@/components/kb/kb-tree-utils'
import { useMediaQuery } from '@/hooks/use-media-query'
import { kbStrings } from '@/lib/kb-strings'
import type { KbTree, KbTreeNode } from '@/types/kb.types'
import { kbDialogStrings } from './dialogs/strings'
import { runBulk, type BulkResult } from './kb-bulk'
import { useInvalidateKbTree, useMoveKbNode } from './kb-queries'
import { topmostIds } from './kb-selection'
import { KB_NO_CAPABILITIES } from './kb-shell-context'
import { KB_TREE_MAX_DEPTH, buildKbTreeGroups, kbSpaceRowId, type KbTreeRow } from './kb-tree-model'
import { paneStrings } from './pane-strings'
import { useKbPaneState } from './kb-pane-state'

const s = kbDialogStrings.move
const bulk = paneStrings.bulk
/** Moved pages listed in FROM before "and N more". */
const FROM_VISIBLE = 5
/** 44 px sheet buttons (AC-04). */
const TOUCH_BUTTON = 'min-h-ay-dock-item-mobile'
/** A coarse pointer gets the touch rows at every width, as in the pane. */
const COARSE_QUERY = '(pointer: coarse)'
const TREE_LABELS: Partial<TreeLabels> = { untitled: paneStrings.list.untitled }

export interface KbMovePickerProps {
  /** Space key, `~me` or `_company`: the picker never leaves this space (no cross-space move). */
  spaceKey: string
  /** Pages to move, in the order they are appended. Ids missing from `nodes` are ignored. */
  pageIds: readonly string[]
  /** The whole space tree (live: a target that disappears drops the picker to its nearest ancestor). */
  nodes: KbTreeNode[]
  /** All pages moved: the host closes the picker (the reveal has been requested). */
  onDone: () => void
  onCancel: () => void
}

/**
 * The Move picker (ALY-161.2, BR-01; ALY-253.7, AC-23): FROM (name and path of every page being moved) above TO,
 * the source space as the same expandable tree as the pane (the `kb-tree-model` rows of that one space on the `Tree`
 * pattern in mode `tree`, `kb` look or `kb-touch` below md and on a coarse pointer), and "Move here" naming the
 * target. The top level row is the space root; choosing a row (click, Enter, Space) makes it the target and opens it
 * when it is a closed folder, the chevron and Right/Left expand and collapse in place. The expansion is the
 * picker's own (never `kbExpansion`, never stored). The moved pages and their subtrees are disabled rows: never a
 * target, never expanded. Presentational about chrome: the host puts it in a Sheet (right panel at md, bottom sheet
 * below); it owns the move itself through the shared optimistic `useMoveKbNode` (the tree cache move, no refetch on
 * success, ALY-253 AC-15), one page at a time in list order, appended last (`runBulk`, ALY-161.4: a failure fails
 * only its page, only an HTTP 429 stops the loop, done pages are not rolled back and keep their local result; the
 * tree is refetched once at the end only when a page failed). When both a folder and one of its descendants are
 * given, only the topmost moves. Failures are the one inline `ErrorState` plus one result line when several pages
 * were involved, and the picker stays open (the pages that did not move are still the ones to move: Move here again
 * retries only them); success reveals the first moved page in the pane.
 */
export function KbMovePicker({ spaceKey, pageIds, nodes, onDone, onCancel }: KbMovePickerProps) {
  const move = useMoveKbNode(spaceKey)
  const invalidateTree = useInvalidateKbTree(spaceKey)
  const pane = useKbPaneState()
  const wide = useMediaQuery(MD_MEDIA_QUERY)
  const coarse = useMediaQuery(COARSE_QUERY)
  const rootId = kbSpaceRowId(spaceKey)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set([rootId]))
  /** The chosen target with its ancestors, root first (`[]`: the top level). */
  const [wanted, setWanted] = useState<string[]>([])
  const [error, setError] = useState<unknown>(null)
  const [outcome, setOutcome] = useState<BulkResult | null>(null)
  const [busy, setBusy] = useState(false)

  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes])
  // A page whose ancestor is also selected moves with it: moving both would pull the child out of its parent.
  const moving = useMemo(
    () =>
      topmostIds(
        pageIds.filter((id) => byId.has(id)),
        (id) => byId.get(id)?.parent_id ?? null,
      ),
    [pageIds, byId],
  )
  // Never a target: the moved pages and everything below them.
  const blocked = useMemo(() => {
    const ids = new Set<string>(moving)
    for (const id of moving) for (const below of descendantIds(nodes, id)) ids.add(below)
    return ids
  }, [nodes, moving])

  // The nearest still offered row of the chosen path (a target that disappears drops to its ancestor, AC-20).
  const target = [...wanted].reverse().find((id) => byId.has(id) && !blocked.has(id)) ?? null
  const targetName = target === null ? s.root : byId.get(target)?.title || kbStrings.shell.untitled
  const dropped = wanted.length > 0 && wanted[wanted.length - 1] !== target
  const pending = moving.filter((id) => (byId.get(id)?.parent_id ?? null) !== target)

  // The pane's row model for this one space (the source space): same folders, order and depth (ALY-253 BR-02).
  const tree = useMemo<KbTree>(
    () => ({ space_id: null, parent_id: null, depth: KB_TREE_MAX_DEPTH, capabilities: KB_NO_CAPABILITIES, nodes }),
    [nodes],
  )
  const rows = useMemo(() => {
    const entry = { key: spaceKey, name: s.root, kind: 'project' as const }
    const groups = buildKbTreeGroups({
      entries: { projects: [], personal: entry, all: [entry] },
      trees: { [spaceKey]: { status: 'success', data: tree } },
      expandedFor: () => expanded,
      selectedId: target ?? rootId,
    })
    return groups.flatMap((group) => group.rows)
  }, [spaceKey, tree, expanded, target, rootId])
  const rowsById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows])
  const treeNodes = useMemo<TreeNode[]>(
    () =>
      rows.map((row: KbTreeRow) => {
        const disabled = blocked.has(row.id)
        return {
          id: row.id,
          parentId: row.parentId,
          depth: row.depth,
          label: row.title || paneStrings.list.untitled,
          badge: row.kind === 'page' ? undefined : row.childCount,
          hasChildren: row.hasChildren,
          expanded: row.expanded && !disabled,
          selected: row.selected,
          disabled,
        }
      }),
    [rows, blocked],
  )

  const toggle = useCallback((id: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])
  const choose = useCallback(
    (id: string) => {
      const row = rowsById.get(id)
      if (!row || blocked.has(id)) return
      setWanted(row.kind === 'space' ? [] : [...ancestorIds(nodes, id).reverse(), id])
      if (row.hasChildren && !row.expanded) toggle(id)
      setError(null)
      setOutcome(null)
    },
    [rowsById, blocked, nodes, toggle],
  )

  const submit = async () => {
    if (busy || pending.length === 0) return
    setBusy(true)
    setError(null)
    setOutcome(null)
    // Appended last: after the target's current last child (moved pages aside), then after each page just moved.
    const children = buildChildrenMap(nodes.filter((node) => !blocked.has(node.id))).get(target) ?? []
    let last = children.at(-1)?.id
    const many = pending.length > 1
    const result = await runBulk(pending, async (page) => {
      await move.mutateAsync({ page, parent: target, ...(last ? { after: last } : {}), deferInvalidate: many })
      last = page
    })
    // Successful pages keep their local result (ALY-253 AC-15); a failed page was rolled back: refetch once.
    if (many && result.failed.length > 0) void invalidateTree()
    setBusy(false)
    if (result.failed.length > 0) {
      setError(result.failed[0].error)
      if (many) setOutcome(result)
      return
    }
    toast.success(s.moved(pending.length))
    pane.requestReveal(spaceKey, moving[0])
    onDone()
  }

  const shown = moving.slice(0, FROM_VISIBLE)
  const pathOf = (id: string) =>
    ancestorIds(nodes, id)
      .reverse()
      .map((ancestor) => byId.get(ancestor)?.title || kbStrings.shell.untitled)
      .join(' / ') || s.root

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-ay-12">
      <section aria-label={s.fromLabel} className="flex flex-col gap-ay-6">
        <h3 className="font-mono text-ay-sm text-ay-t3">{s.fromLabel}</h3>
        <ul className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0">
          {shown.map((id) => (
            <li key={id} className="flex min-w-ay-0 flex-col rounded-ay-8 border border-ay-b bg-ay-p px-ay-12 py-ay-6">
              <span dir="auto" className="line-clamp-2 break-words text-ay-md text-ay-t">
                {byId.get(id)?.title || kbStrings.shell.untitled}
              </span>
              <span dir="auto" className="line-clamp-2 break-words text-ay-sm text-ay-t3">
                {pathOf(id)}
              </span>
            </li>
          ))}
        </ul>
        {moving.length > shown.length ? <p className="m-ay-0 text-ay-sm text-ay-t3">{s.more(moving.length - shown.length)}</p> : null}
      </section>

      <section aria-label={s.toLabel} className="flex min-h-0 flex-1 flex-col gap-ay-6">
        <h3 className="font-mono text-ay-sm text-ay-t3">{s.toLabel}</h3>
        {dropped ? (
          <p role="status" className="m-ay-0 px-ay-12 text-ay-sm text-ay-t2">
            {s.targetGone(targetName)}
          </p>
        ) : null}
        <Tree
          aria-label={s.toLabel}
          className="min-h-0 flex-1"
          variant={wide && !coarse ? 'kb' : 'kb-touch'}
          nodes={treeNodes}
          onToggle={toggle}
          onSelect={choose}
          labels={TREE_LABELS}
        />
      </section>

      {outcome ? (
        <p role="status" data-testid="kb-move-result" className="m-ay-0 text-ay-sm text-ay-t2">
          {bulk.result(outcome.done.length, 'moved', outcome.failed.length, outcome.notRun.length, outcome.stoppedByRateLimit)}
        </p>
      ) : null}
      {error ? <ErrorState variant="inline" error={error} context={{ operation: 'kb.move' }} /> : null}
      <div className="flex justify-end gap-ay-8">
        <Button variant="ghost" className={TOUCH_BUTTON} disabled={busy} onClick={onCancel}>
          {s.cancel}
        </Button>
        <Button className={TOUCH_BUTTON} disabled={pending.length === 0} loading={busy} onClick={() => void submit()}>
          {busy ? s.moving : s.hereTo(targetName)}
        </Button>
      </div>
    </div>
  )
}
