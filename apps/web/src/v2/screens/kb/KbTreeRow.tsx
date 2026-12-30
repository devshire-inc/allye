import { useCallback, useMemo, type ReactNode } from 'react'
import { useHref } from 'react-router-dom'
import type { UseQueryResult } from '@tanstack/react-query'
import { useCan } from '@v2/access'
import { PixelIcon } from '@v2/assets'
import { Tree, type TreeLabels, type TreeMove, type TreeNode, type TreeVariant } from '@v2/patterns'
import { ErrorState, Skeleton, notifyError } from '@v2/ui'
import { cn } from '@v2/ui/cn'
import { computeMove } from '@/components/kb/kb-tree-utils'
import { isNotFoundShape } from '@/lib/kb-url'
import type { KbTree, KbTreeNode } from '@/types/kb.types'
import { KbRowActions, KbSpaceRowActions } from './KbRowActions'
import { useKbFavourites, useMoveKbNode } from './kb-queries'
import { useKbBulkCapabilities } from './kb-selection'
import { KB_NO_CAPABILITIES } from './kb-shell-context'
import { canDropKbNode } from './kb-sidebar-state'
import { KB_TILE_TONE_CLASSES, type KbNodeRowRef, type KbSpaceTile as KbSpaceTileModel, type KbTreeRow } from './kb-tree-model'
import { paneStrings } from './pane-strings'

const t = paneStrings.tree
const MARKER_ICON = 12
const NO_NODES: readonly KbTreeNode[] = []

const TREE_LABELS: Partial<TreeLabels> = {
  dragHandle: paneStrings.list.dragHandle,
  dragInstructions: paneStrings.list.dragInstructions,
  failed: () => paneStrings.list.moveRejected,
  selected: paneStrings.bulk.count,
  untitled: paneStrings.list.untitled,
}

/**
 * Space tile (ALY-253 BR-12, F9): 20 px (touch 24) with the tone pair of the space; mono bold 10 px scaled to the
 * board's 9 px, and to 7.5 px for a 4-character project key (`scale-90` / `scale-75` of the 10 px step).
 */
export function KbSpaceTile({ tile, touch = false }: { tile: KbSpaceTileModel; touch?: boolean }) {
  const tone = KB_TILE_TONE_CLASSES[tile.tone]
  return (
    <span
      data-kb-tile={tile.tone}
      className={cn(
        'flex shrink-0 items-center justify-center overflow-hidden rounded-ay-4 border border-ay-b2 font-mono font-bold',
        touch ? 'size-ay-24' : 'size-ay-20',
        tone.text,
        tone.bg,
      )}
    >
      <span className={cn('text-ay-2xs leading-none tracking-tight', tile.text.length > 3 ? 'scale-75' : 'scale-90')}>
        {tile.text}
      </span>
    </span>
  )
}

/** Always-visible trailing glyphs (BR-10, F16) with their text for screen readers (the row's description). */
function rowMarkers(readOnly: boolean, personal: boolean): Pick<TreeNode, 'markers' | 'markersLabel'> {
  if (!readOnly && !personal) return {}
  return {
    markers: (
      <>
        {readOnly ? (
          <span data-kb-marker="lock" title={t.readOnly} className="flex text-ay-m">
            <PixelIcon name="lock" size={MARKER_ICON} />
          </span>
        ) : null}
        {personal ? (
          <span data-kb-marker="private" title={t.private} className="flex text-ay-red">
            <PixelIcon name="eyeoff" size={MARKER_ICON} />
          </span>
        ) : null}
      </>
    ),
    markersLabel: [readOnly ? t.readOnly : '', personal ? t.private : ''].filter(Boolean).join(', '),
  }
}

export interface KbSpaceTreeProps {
  /** The space row first, then its visible nodes (`buildKbTreeGroups`). */
  rows: readonly KbTreeRow[]
  /** The space's tree query (`useKbSpaceTrees`). */
  query: UseQueryResult<KbTree> | undefined
  variant?: Extract<TreeVariant, 'kb' | 'kb-touch'>
  /** A chevron, or a click / Enter / Space on a space or folder title: toggle in place, nothing else (BR-03). */
  onToggle: (row: KbTreeRow) => void
  /** A page row was chosen: open its page (BR-03, AC-08). */
  onOpen: (row: KbTreeRow) => void
  /** Checked node ids of this space (bulk, ALY-161.4); passed only when the space permits a bulk action. */
  selection?: readonly string[]
  onSelectionChange?: (spaceKey: string, ids: string[]) => void
  /** The open page (row trash leaves it when its subtree goes). */
  activePageId?: string
  /** A node row went to the trash: the caller moves focus. */
  onAfterDelete?: (row: KbNodeRowRef) => void
  /** The pane's bounded scroll container: the tree virtualizes against it above 100 rows (NFR-03). */
  scrollParent?: HTMLElement | null
}

/**
 * One space of the KB tree pane (ALY-253 BR-02, BR-03, BR-10, BR-13, BR-15, AC-01, AC-05..AC-08, AC-20..AC-22): a
 * `Tree` in mode `tree` with the KB look, the space row at depth 0 and its expanded nodes below it. A space or folder
 * title only toggles (no link, no navigation); a page row is a real link that opens the page. Drag, selection and
 * the row actions follow the space's own capabilities, so they never cross spaces. Loading and failures show under
 * the space row only; a not-found shaped failure says the same neutral line for missing and forbidden.
 *
 * Fidelity (KfA boards): the row controls are quiet (`quietControls`), so a row at rest is the board's row; empty
 * spaces and folders show no count. The touch look has no drag (Move to… moves) and one trailing ⋯ per row.
 */
export function KbSpaceTree({
  rows,
  query,
  variant = 'kb',
  onToggle,
  onOpen,
  selection,
  onSelectionChange,
  activePageId,
  onAfterDelete,
  scrollParent,
}: KbSpaceTreeProps) {
  const space = rows[0]
  const spaceKey = space.spaceKey
  const info = space.space
  const data = query?.data
  const nodes = data?.nodes ?? NO_NODES
  const capabilities = data?.capabilities
  const kbCapabilities = capabilities ?? KB_NO_CAPABILITIES
  const canReorder = useCan('kb.tree.reorder', { kbCapabilities })
  const bulk = useKbBulkCapabilities(capabilities)
  const favourites = useKbFavourites()
  const move = useMoveKbNode(spaceKey)
  const touch = variant === 'kb-touch'
  const personal = info?.kind === 'personal'
  const readOnly = !!capabilities && !capabilities.write

  const byId = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows])
  const treeNodes = useMemo<TreeNode[]>(
    () =>
      rows.map((row) => {
        const label = row.title || paneStrings.list.untitled
        if (row.kind === 'space') {
          const ready = info?.status === 'ready'
          return {
            id: row.id,
            parentId: null,
            depth: 0,
            label,
            icon: info ? <KbSpaceTile tile={info.tile} touch={touch} /> : undefined,
            description: info ? t.spaceDescription(info.summary, ready ? info.pageCount : null) : undefined,
            ...rowMarkers(readOnly, personal),
            // Blank for an empty space, as on the board (no "0").
            badge: ready && row.childCount > 0 ? row.childCount : undefined,
            hasChildren: row.hasChildren,
            expanded: row.expanded,
            selected: row.selected,
            draggable: false,
            selectable: false,
          }
        }
        return {
          id: row.id,
          parentId: row.parentId,
          depth: row.depth,
          label,
          ...rowMarkers(false, personal),
          badge: row.kind === 'folder' && row.childCount > 0 ? row.childCount : undefined,
          hasChildren: row.hasChildren,
          expanded: row.expanded,
          selected: row.selected,
          favourite: row.node ? favourites.isFavourite(row.node.short_id) : false,
        }
      }),
    [rows, info, touch, readOnly, personal, favourites],
  )

  const onSelect = useCallback(
    (id: string) => {
      const row = byId.get(id)
      if (!row) return
      if (row.kind === 'page') onOpen(row)
      else onToggle(row)
    },
    [byId, onOpen, onToggle],
  )
  const toggle = useCallback(
    (id: string) => {
      const row = byId.get(id)
      if (row && row.kind !== 'page') onToggle(row)
    },
    [byId, onToggle],
  )

  // Page rows are real links carrying the router prefix (basename /hq, `#` under the desktop hash router), so a
  // modified or middle click opens the right URL; a plain click navigates in-app through `onOpen`.
  const routerBase = useHref('/').replace(/\/$/, '')
  const getHref = useCallback(
    (node: TreeNode) => {
      const path = byId.get(node.id)?.href
      return path ? routerBase + path : null
    },
    [byId, routerBase],
  )

  const onMove = useCallback(
    ({ id, targetId, mode }: TreeMove): Promise<void> | void => {
      const plan = computeMove(nodes as KbTreeNode[], id, targetId, mode)
      if (!plan) return undefined
      return move.mutateAsync(plan).then(
        () => undefined,
        (failure: unknown) => {
          notifyError(failure, { operation: 'kb.move' })
          throw failure
        },
      )
    },
    [nodes, move],
  )
  const canDrop = useCallback(
    (dragId: string, targetId: string, mode: TreeMove['mode']) => canDropKbNode(nodes, dragId, targetId, mode),
    [nodes],
  )

  const renderActions = useCallback(
    (node: TreeNode): ReactNode => {
      const row = byId.get(node.id)
      if (!row) return null
      if (row.kind === 'space') {
        return <KbSpaceRowActions spaceKey={spaceKey} name={row.title} capabilities={capabilities} touch={touch} />
      }
      if (!row.node) return null
      return (
        <KbRowActions
          node={{ id: row.id, title: row.title, hasChildren: row.hasChildren, node: row.node }}
          spaceKey={spaceKey}
          capabilities={capabilities}
          allNodes={nodes}
          activePageId={activePageId}
          onAfterDelete={onAfterDelete}
          touch={touch}
        />
      )
    },
    [byId, spaceKey, capabilities, nodes, activePageId, onAfterDelete, touch],
  )

  const selectable = bulk.selectable && !!onSelectionChange
  const onTreeSelection = useCallback((ids: string[]) => onSelectionChange?.(spaceKey, ids), [onSelectionChange, spaceKey])

  const status = info?.status ?? (data ? 'ready' : query?.isError ? 'error' : 'pending')
  let below: ReactNode = null
  if (status === 'error' && query) {
    below = isNotFoundShape(query.error) ? (
      <p data-kb-space-unavailable="" className="m-ay-0 px-ay-8 py-ay-4 text-ay-sm text-ay-m">
        {t.unavailable}
      </p>
    ) : (
      <ErrorState
        variant="inline"
        error={query.error}
        onRetry={() => void query.refetch()}
        context={{ operation: 'kb.tree' }}
      />
    )
  } else if (status === 'pending' && space.expanded) {
    below = (
      <div role="status" aria-label={t.loading} className="flex flex-col gap-ay-6 px-ay-8 py-ay-4">
        <Skeleton />
        <Skeleton className="w-3/4" />
      </div>
    )
  }

  return (
    <div data-kb-space={spaceKey} data-kb-can-move={canReorder ? '' : undefined} className="flex flex-col">
      <Tree
        aria-label={space.title}
        className="overflow-visible"
        scrollParent={scrollParent}
        variant={variant}
        quietControls
        nodes={treeNodes}
        onToggle={toggle}
        onSelect={onSelect}
        getHref={getHref}
        onMove={canReorder && !touch ? onMove : undefined}
        canDrop={canDrop}
        renderActions={renderActions}
        selection={selectable ? (selection ?? []) : undefined}
        onSelectionChange={selectable ? onTreeSelection : undefined}
        labels={TREE_LABELS}
      />
      {below}
    </div>
  )
}
