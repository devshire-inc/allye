import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router-dom'
import { runGuarded } from '@v2/patterns/document/leave-registry'
import { ErrorState, Skeleton, toUserError, toast, useConfirm } from '@v2/ui'
import { useMediaQuery } from '@/hooks/use-media-query'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import { descendantIds } from '@/components/kb/kb-tree-utils'
import type { KbTreeNode } from '@/types/kb.types'
import { KbApiError } from '@/services/kb.service'
import { KbBulkBar } from './KbBulkBar'
import { KbPaneFooter } from './KbPaneFooter'
import { KbPaneHeader, KbPaneSearch } from './KbPaneHeader'
import { KbSpaceTree } from './KbTreeRow'
import { useKbDialogs } from './dialog-store'
import type { BulkResult } from './kb-bulk'
import { parseKbLocation } from './kb-location'
import { useKbExpansion, useKbPaneState } from './kb-pane-state'
import { useKbSpaceList, useKbSpaceTrees } from './kb-queries'
import { MAX_KB_SELECTION, topmostIds, useKbBulkCapabilities, useKbTreeSelection } from './kb-selection'
import { useKbShell } from './kb-shell-context'
import { KB_PERSONAL_KEY, buildKbSpaceEntries, kbSpaceLink } from './kb-sidebar-state'
import { useKbBulkTrash } from './kb-trash-queries'
import {
  buildKbTreeGroups,
  kbRevealPath,
  kbScopeToken,
  kbSelectedRowId,
  kbSpaceRowId,
  type KbNodeRowRef,
  type KbTreeGroup,
  type KbTreeRow,
} from './kb-tree-model'
import { paneStrings } from './pane-strings'
import { useKbPaneKeys } from './useKbPaneKeys'

const NO_NODES: readonly KbTreeNode[] = []
/** How long the bulk Trash toast keeps its Undo. */
const UNDO_MS = 10_000
/** A coarse pointer at md and above gets the touch rows (44, 52 when virtualized) instead of 30 / 32. */
const COARSE_QUERY = '(pointer: coarse)'
const GROUP_LABEL: Record<KbTreeGroup['id'], string> = {
  company: kbStrings.sidebar.company,
  projects: kbStrings.sidebar.projects,
  personal: kbStrings.sidebar.personal,
}

/** The URL-selected node and its space (the row itself may be hidden under a collapsed folder). */
interface SelectedRef {
  spaceKey: string
  node: KbTreeNode | null
}

function rowElement(root: HTMLElement | null, id: string): HTMLElement | undefined {
  if (!root) return undefined
  return Array.from(root.querySelectorAll<HTMLElement>('[role="treeitem"]')).find((el) => el.dataset.nodeId === id)
}

/** Rows of one group split per space, in order (the space row first). */
function spacesOf(group: KbTreeGroup): KbTreeRow[][] {
  const out: KbTreeRow[][] = []
  for (const row of group.rows) {
    if (row.kind === 'space') out.push([row])
    else out.at(-1)?.push(row)
  }
  return out
}

/**
 * The KB spaces tree pane at md and above (ALY-253, option A `spaces_` minus Teams; BR-01, BR-03, BR-04, BR-10,
 * BR-11, BR-13, BR-15). Header ("kb_" to the root overview, collapse-all, "+"), the search box with the scope chip,
 * the groups COMPANY / PROJECTS / PERSONAL with one `Tree` per space (`KbSpaceTree`), the bulk bar and the footer
 * (Pinned, Recent, Trash), at the 320 px `kb-pane` width.
 *
 * - Selection is the URL's only (`kbSelectedRowId`): a page, a `?level=` folder or a space; on search and trash the
 *   last one stays. A space or folder title, a chevron, Enter or Space ONLY toggle the row (no route change); a page
 *   row opens its page. Overviews and a folder's own page are row menu actions.
 * - A URL target (page, `?level=` folder, addressed space) expands its space and ancestors once per target and
 *   scrolls it into view without moving focus; the reveal channel (search Alt+Enter, trash Restore, move) expands,
 *   scrolls and focuses the node and leaves the URL selection as is.
 * - Expansion is `kbExpansion` (per space key, on the device); expanding or selecting fetches nothing.
 * - Keys are bound on the pane region only (`useKbPaneKeys`); a team switch drops every cached tree.
 */
export function KbPane() {
  const shell = useKbShell()
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  const location = useMemo(() => parseKbLocation(pathname, search), [pathname, search])
  const dialogs = useKbDialogs()
  const confirm = useConfirm()
  const pane = useKbPaneState()
  const expansion = useKbExpansion()
  const { expand, toggle, collapseAll } = expansion
  const coarse = useMediaQuery(COARSE_QUERY)
  const variant = coarse ? 'kb-touch' : 'kb'

  // The addressed space (open page's, `/kb/:space`, `?space=`) is merged into the list when it is another team's.
  const requested = shell.spaceKey ?? location.spaceParam
  const spaces = useKbSpaceList(requested)
  const entries = useMemo(() => buildKbSpaceEntries(spaces.data), [spaces.data])
  const trees = useKbSpaceTrees(entries)

  // The tree key does not carry the team: drop every cached tree on a switch so a late response of the previous
  // team lands in a removed query, never in a row (AC-30), with or without the provider's wipe.
  const queryClient = useQueryClient()
  const teamRef = useRef(pane.teamId)
  useEffect(() => {
    if (teamRef.current !== null && teamRef.current !== pane.teamId) {
      queryClient.removeQueries({ queryKey: queryKeys.kb.trees() })
    }
    teamRef.current = pane.teamId
  }, [pane.teamId, queryClient])

  // ── Selection from the URL (BR-11) ──────────────────────────────────────────────────────────────────
  const followsUrl = location.kind === 'home' || location.kind === 'space' || location.kind === 'page'
  const urlSelected = useMemo(() => kbSelectedRowId(location, trees), [location, trees])
  const [kept, setKept] = useState<string | null>(urlSelected)
  if (followsUrl && kept !== urlSelected) setKept(urlSelected)
  const selectedId = followsUrl ? urlSelected : kept

  // The URL's space is searched first: node ids are unique per space, the URL names the space.
  const urlSpace = location.kind === 'page' || location.kind === 'space' ? location.spaceKey : null
  const selectedRef = useMemo<SelectedRef | null>(() => {
    if (!selectedId) return null
    const ordered = [...entries.all].sort((a, b) => Number(b.key === urlSpace) - Number(a.key === urlSpace))
    for (const entry of ordered) {
      if (kbSpaceRowId(entry.key) === selectedId) return { spaceKey: entry.key, node: null }
      const node = trees[entry.key]?.data?.nodes.find((n) => n.id === selectedId)
      if (node) return { spaceKey: entry.key, node }
    }
    return null
  }, [selectedId, entries, trees, urlSpace])

  const groups = useMemo(
    () => buildKbTreeGroups({ entries, trees, expandedFor: expansion.expandedFor, selectedId }),
    // `expansion` changes identity on every expansion change (its `version`), which is what re-derives the rows.
    [entries, trees, expansion, selectedId],
  )
  const visibleRows = useMemo(() => new Map(groups.flatMap((g) => g.rows).map((row) => [row.id, row])), [groups])

  // Search scope chip (BR-09, AC-18): from the selected row, visible or not.
  const scope = useMemo(() => {
    if (!selectedRef) return kbScopeToken(null)
    const { spaceKey, node } = selectedRef
    const row: KbTreeRow = {
      id: node?.id ?? kbSpaceRowId(spaceKey),
      kind: node ? (node.has_children ? 'folder' : 'page') : 'space',
      spaceKey,
      parentId: null,
      depth: 0,
      title: node?.title ?? '',
      href: null,
      childCount: 0,
      hasChildren: node?.has_children ?? false,
      expanded: false,
      selected: true,
      node,
    }
    return kbScopeToken(row, trees[spaceKey]?.data?.nodes)
  }, [selectedRef, trees])

  const paneRef = useRef<HTMLElement | null>(null)
  // The one bounded scroll container of the groups: every space tree virtualizes against it (NFR-03).
  const [groupsEl, setGroupsEl] = useState<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  // ── Scroll and focus after a render (the rows exist once the expansion is applied) ───────────────────────
  const [scrollTarget, setScrollTarget] = useState<string | null>(null)
  const [focusTarget, setFocusTarget] = useState<string | null>(null)
  useEffect(() => {
    if (!scrollTarget) return
    rowElement(paneRef.current, scrollTarget)?.scrollIntoView?.({ block: 'nearest' })
    setScrollTarget(null)
  }, [scrollTarget, groups])
  useEffect(() => {
    if (!focusTarget) return
    const el = rowElement(paneRef.current, focusTarget)
    if (el) {
      el.focus()
      el.scrollIntoView?.({ block: 'nearest' })
    }
    setFocusTarget(null)
  }, [focusTarget, groups])

  // ── URL target (AC-10, BR-07): expand its space and ancestors once per target, scroll, never move focus ──
  const targetSpace = location.kind === 'page' || location.kind === 'space' ? location.spaceKey : followsUrl ? requested : null
  const targetKey = targetSpace ? `${targetSpace}|${selectedId ?? ''}` : null
  const revealedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!targetSpace || !targetKey || revealedRef.current === targetKey) return
    const source = trees[targetSpace]
    if (!source?.data) {
      // Not listed (unknown, unreadable) or failed: nothing to reveal for this target.
      if (spaces.isSuccess && (!source || source.isError)) revealedRef.current = targetKey
      return
    }
    revealedRef.current = targetKey
    const node = selectedRef?.spaceKey === targetSpace ? selectedRef.node : null
    expand(targetSpace, node ? kbRevealPath(source.data.nodes, targetSpace, node.id) : [kbSpaceRowId(targetSpace)])
    if (selectedId) setScrollTarget(selectedId)
  }, [targetSpace, targetKey, trees, spaces.isSuccess, selectedRef, selectedId, expand])

  // ── Reveal channel (ALY-160.7: search Alt+Enter, trash Restore, Move to…): expand, scroll and focus ──────────
  const revealRequest = pane.reveal
  const { consumeReveal } = pane
  useEffect(() => {
    if (!revealRequest || !spaces.isSuccess) return
    const { spaceKey, pageId, seq } = revealRequest
    const source = trees[spaceKey]
    if (!source || source.isError) {
      consumeReveal(seq)
      return
    }
    // A refetch in flight (Restore refreshed the tree) may still lack the page: wait for it.
    if (!source.data || source.isFetching) return
    if (source.data.nodes.some((n) => n.id === pageId)) {
      expand(spaceKey, kbRevealPath(source.data.nodes, spaceKey, pageId))
      setFocusTarget(pageId)
    }
    consumeReveal(seq)
  }, [revealRequest, spaces.isSuccess, trees, consumeReveal, expand])

  // ── Row intents (BR-03) ────────────────────────────────────────────────────────────────────────────
  const onToggle = useCallback((row: KbTreeRow) => toggle(row.spaceKey, row.id), [toggle])
  const onOpen = useCallback(
    (row: KbTreeRow) => {
      if (row.href) navigate(row.href)
    },
    [navigate],
  )
  const afterDelete = useCallback(
    (row: KbNodeRowRef) => {
      const spaceKey = visibleRows.get(row.id)?.spaceKey
      const parent = row.node.parent_id ?? (spaceKey ? kbSpaceRowId(spaceKey) : null)
      if (parent) setFocusTarget(parent)
    },
    [visibleRows],
  )
  const onCollapseAll = useCallback(() => collapseAll(entries.all.map((entry) => entry.key)), [collapseAll, entries])

  // Header "+" (D-10): under the selected folder or space, or the selected page's parent; Personal otherwise.
  const createHere = () => {
    if (!selectedRef) {
      dialogs.show({ kind: 'create', spaceKey: entries.personal.key, parentId: null })
      return
    }
    const { spaceKey, node } = selectedRef
    dialogs.show({ kind: 'create', spaceKey, parentId: node ? (node.has_children ? node.id : node.parent_id) : null })
  }

  // ── Bulk selection (ALY-161.4; one space at a time) ─────────────────────────────────────────────────
  const nodesOf = useCallback((spaceKey: string) => trees[spaceKey]?.data?.nodes, [trees])
  const selection = useKbTreeSelection(pane.teamId, nodesOf)
  const selSpace = selection.spaceKey
  const selNodes = (selSpace ? trees[selSpace]?.data?.nodes : undefined) ?? NO_NODES
  const bulk = useKbBulkCapabilities(selSpace ? trees[selSpace]?.data?.capabilities : undefined)
  const selectedCount = bulk.selectable ? selection.ids.length : 0
  const clearSelection = selection.clear
  // Focus goes back to the rows when the bar closes under a button that had it (Clear, Esc, a finished action).
  const refocusRows = useCallback(() => {
    const first = selection.ids[0]
    if (first) setFocusTarget(first)
  }, [selection.ids])
  const clearFromBar = useCallback(() => {
    refocusRows()
    clearSelection()
  }, [refocusRows, clearSelection])

  const moveSelected = useCallback(() => {
    if (selSpace) dialogs.show({ kind: 'move', pageIds: selection.ids, spaceKey: selSpace })
  }, [dialogs, selSpace, selection.ids])

  // Bulk Copy (ALY-161.5, AC-07): the existing Copy to space dialog for every selected page; copied pages leave the selection.
  const copySelected = useCallback(() => {
    const first = selNodes.find((n) => n.id === selection.ids[0])
    if (!first) return
    dialogs.show({
      kind: 'copy',
      pageId: first.id,
      title: first.title,
      personal: first.space_kind === 'personal' || selSpace === KB_PERSONAL_KEY,
      pageIds: selection.ids,
    })
  }, [dialogs, selNodes, selSpace, selection.ids])
  const copied = dialogs.copied
  const seenCopied = useRef(copied)
  useEffect(() => {
    if (!copied || copied === seenCopied.current) return
    seenCopied.current = copied
    if (!selSpace) return
    const done = new Set(copied.ids)
    selection.request(
      selSpace,
      selection.ids.filter((id) => !done.has(id)),
    )
  }, [copied, selection, selSpace])

  // Bulk Trash (ALY-161.5, AC-08, AC-09): ask once, trash one by one, one Undo for the whole run.
  const bulkTrash = useKbBulkTrash(selSpace ?? '')
  const [running, setRunning] = useState(false)
  const [trashOutcome, setTrashOutcome] = useState<BulkResult | null>(null)
  const undoTrash = useCallback(
    async (trashedIds: string[]) => {
      const run = await bulkTrash.undo(trashedIds)
      if (run.failed === 0) return void toast.success(paneStrings.bulk.restored(run.restored))
      const title = paneStrings.bulk.undoResult(run.restored, run.failed, run.rateLimited)
      // A plan refusal also says which limit is full, with the way to it (ALY-343, AC-08).
      const refused = run.error instanceof KbApiError && run.error.serverCode === 'PLAN_LIMIT_REACHED'
      const user = refused ? toUserError(run.error, { operation: 'kb.restore' }) : null
      if (!user?.action) return void toast.error(title)
      const { label, path } = user.action
      toast.error(title, { description: user.message, action: { label, onClick: () => void runGuarded(() => navigate(path)) } })
    },
    [bulkTrash, navigate],
  )
  const pageId = shell.page?.id ?? null
  const trashSelected = useCallback(async () => {
    if (!selSpace || running) return
    const byId = new Map(selNodes.map((n) => [n.id, n]))
    const ids = topmostIds(selection.ids, (id) => byId.get(id)?.parent_id ?? null)
    if (ids.length === 0) return
    const fromBar = !!paneRef.current?.querySelector('[role="toolbar"]')?.contains(document.activeElement)
    const ok = await confirm({
      title: paneStrings.bulk.trashTitle(ids.length),
      description: paneStrings.bulk.trashBody,
      confirmLabel: paneStrings.bulk.trashConfirm,
      cancelLabel: paneStrings.bulk.trashCancel,
      tone: 'danger',
    })
    if (!ok) return
    setRunning(true)
    setTrashOutcome(null)
    const { result, trashed } = await bulkTrash.trash(ids)
    setRunning(false)
    if (result.failed.length > 0) setTrashOutcome(result)
    if (trashed.length > 0) {
      toast.success(paneStrings.bulk.trashed(trashed.length), {
        duration: UNDO_MS,
        action: { label: paneStrings.bulk.undo, onClick: () => void undoTrash(trashed) },
      })
      // The open page (or one of its ancestors) went to the trash: leave it for the space, as a row's own trash does.
      const doomed = new Set<string>()
      for (const id of trashed) {
        doomed.add(id)
        for (const below of descendantIds(selNodes as KbTreeNode[], id)) doomed.add(below)
      }
      if (pageId && doomed.has(pageId)) navigate(kbSpaceLink(selSpace))
    }
    if (fromBar) {
      const first = paneRef.current?.querySelector<HTMLElement>('[role="treeitem"]')
      first?.focus()
    }
  }, [selSpace, running, selNodes, selection.ids, confirm, bulkTrash, undoTrash, pageId, navigate])

  // ── Pane keys (AC-19): bound on the pane region only ─────────────────────────────────────────────────
  const onRoot = useCallback(
    (from: HTMLElement | null) => {
      const root = paneRef.current
      if (!root) return
      // The focused node's space; from a non-row control, the selection's space, else the first space.
      const fromTree = from?.closest<HTMLElement>('[role="tree"]') ? from.closest<HTMLElement>('[data-kb-space]') : null
      const key = fromTree?.dataset.kbSpace ?? selectedRef?.spaceKey ?? entries.all[0]?.key
      if (key) rowElement(root, kbSpaceRowId(key))?.focus()
    },
    [selectedRef, entries],
  )
  const focusSearch = useCallback(() => searchRef.current?.focus(), [])
  // Move to… needs `kb.tree.reorder` on the row's space: `KbSpaceTree` marks its container when the gate passes.
  const canMoveRow = useCallback(
    (id: string) => {
      const row = visibleRows.get(id)
      if (!row || row.kind === 'space') return false
      return !!rowElement(paneRef.current, id)?.closest('[data-kb-space]')?.hasAttribute('data-kb-can-move')
    },
    [visibleRows],
  )
  const moveRow = useCallback(
    (id: string) => {
      const spaceKey = visibleRows.get(id)?.spaceKey
      if (!spaceKey) return
      const pageIds = selSpace === spaceKey && selection.ids.includes(id) ? selection.ids : [id]
      dialogs.show({ kind: 'move', pageIds, spaceKey })
    },
    [visibleRows, selSpace, selection.ids, dialogs],
  )
  const paneKeys = useKbPaneKeys({ onRoot, onSearch: focusSearch, onMove: moveRow, canMove: canMoveRow })
  const onPaneKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      // Esc clears the selection: the Tree does it for a focused row, this for the bar's own buttons.
      if (
        event.key === 'Escape' &&
        selectedCount > 0 &&
        event.target instanceof Element &&
        event.target.closest('[role="toolbar"]')
      ) {
        clearFromBar()
        return
      }
      paneKeys.onKeyDown(event)
    },
    [selectedCount, clearFromBar, paneKeys],
  )

  // ── Body ──────────────────────────────────────────────────────────────────────────────────────────
  let body
  if (spaces.isError) {
    body = <ErrorState error={spaces.error} onRetry={() => void spaces.refetch()} context={{ operation: 'kb.spaces' }} />
  } else if (spaces.isPending) {
    body = (
      <div role="status" aria-label={kbStrings.shell.loading} className="flex flex-col gap-ay-8 px-ay-8 pt-ay-12">
        <Skeleton />
        <Skeleton />
        <Skeleton />
      </div>
    )
  } else {
    body = groups.map((group) => {
      return (
        <section key={group.id} aria-label={GROUP_LABEL[group.id]} data-kb-group={group.id} className="flex flex-col">
          <h2
            aria-hidden="true"
            className="m-ay-0 px-ay-8 pb-ay-4 pt-ay-12 font-mono text-ay-2xs font-normal uppercase tracking-widest text-ay-m"
          >
            {GROUP_LABEL[group.id]}
          </h2>
          {spacesOf(group).map((rows) => {
            const spaceKey = rows[0].spaceKey
            return (
              <KbSpaceTree
                key={spaceKey}
                rows={rows}
                query={trees[spaceKey]}
                variant={variant}
                onToggle={onToggle}
                onOpen={onOpen}
                selection={selSpace === spaceKey ? selection.ids : undefined}
                onSelectionChange={selection.request}
                activePageId={pageId ?? undefined}
                onAfterDelete={afterDelete}
                scrollParent={groupsEl}
              />
            )
          })}
        </section>
      )
    })
  }

  const trashSpaceKey = selectedRef?.spaceKey ?? entries.personal.key
  return (
    <aside
      ref={paneRef}
      onKeyDown={onPaneKeyDown}
      aria-label={kbStrings.shell.sidebarLabel}
      className="flex h-full min-h-0 w-ay-kb-pane shrink-0 flex-col gap-ay-6 border-r border-ay-b bg-ay-p px-ay-10 pb-ay-12 pt-ay-14"
    >
      <KbPaneHeader onCollapseAll={onCollapseAll} onCreate={createHere} createDisabled={spaces.isPending} />
      <KbPaneSearch ref={searchRef} scope={scope} />
      <div ref={setGroupsEl} data-kb-groups="" className="relative flex min-h-0 flex-1 flex-col overflow-y-auto">
        {body}
      </div>
      <p role="status" className="m-ay-0 px-ay-8 text-ay-sm text-ay-t2 empty:hidden">
        {selection.refused ? paneStrings.bulk.limit(MAX_KB_SELECTION) : ''}
      </p>
      {trashOutcome && selection.ids.includes(trashOutcome.failed[0].id) ? (
        <div className="flex flex-col gap-ay-6 px-ay-8">
          <p role="status" data-testid="kb-bulk-result" className="m-ay-0 text-ay-sm text-ay-t2">
            {paneStrings.bulk.result(
              trashOutcome.done.length,
              'trashed',
              trashOutcome.failed.length,
              trashOutcome.notRun.length,
              trashOutcome.stoppedByRateLimit,
            )}
          </p>
          <ErrorState variant="inline" error={trashOutcome.failed[0].error} context={{ operation: 'kb.delete' }} />
        </div>
      ) : null}
      <KbBulkBar
        count={selectedCount}
        onMove={bulk.move ? moveSelected : undefined}
        onCopy={bulk.copy ? copySelected : undefined}
        onTrash={bulk.trash ? () => void trashSelected() : undefined}
        onClear={clearFromBar}
        busy={running}
      />
      <KbPaneFooter
        trashSpaceKey={trashSpaceKey}
        trashCapabilities={trees[trashSpaceKey]?.data?.capabilities}
        trashCurrent={location.kind === 'trash' && location.spaceKey === trashSpaceKey}
      />
    </aside>
  )
}
