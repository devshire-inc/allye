import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { useCan } from '@v2/access'
import { PixelIcon, type GlyphName } from '@v2/assets'
import { ErrorState, IconButton, Skeleton } from '@v2/ui'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING, FOCUS_WITHIN_RING } from '@v2/ui/focus'
import { kbStrings } from '@/lib/kb-strings'
import type { KbIdListKind } from '@/lib/kb-local-prefs'
import type { KbCapabilities, KbTreeNode } from '@/types/kb.types'
import { KbNotFound } from './KbNotFound'
import { KbSpaceTree } from './KbTreeRow'
import { useKbDialogs } from './dialog-store'
import { kbSpacePath } from './kb-home-state'
import { KbPageEntry } from './kb-page-entry'
import { parseKbLocation } from './kb-location'
import { useKbExpansion, useKbPaneState } from './kb-pane-state'
import { useKbFavourites, useKbRecents, useKbSpaceList, useKbSpaceTrees } from './kb-queries'
import { KB_SEARCH_MAX_QUERY } from './kb-search-state'
import { KB_NO_CAPABILITIES } from './kb-shell-context'
import { buildKbSpaceEntries, kbTrashPath, resolveKbCurrentSpace } from './kb-sidebar-state'
import {
  buildKbTreeGroups,
  kbRevealPath,
  kbScopeToken,
  kbSelectedRowId,
  kbSpaceRowId,
  type KbScopeToken,
  type KbTreeGroup,
  type KbTreeRow,
} from './kb-tree-model'
import { paneStrings } from './pane-strings'

const tt = paneStrings.tree
const s = paneStrings.search
const f = paneStrings.footer
const ICON = 16
const SHORTCUT_ICON = 14
/** The list's scroll offset lives in the pane state under this key (one list for every phone route; never a space key). */
const KB_PHONE_SCROLL_KEY = 'phone-list'

const GROUP_LABEL: Record<KbTreeGroup['id'], string> = {
  company: kbStrings.sidebar.company,
  projects: kbStrings.sidebar.projects,
  personal: kbStrings.sidebar.personal,
}

/** Group label (F7 on the phone board: padding 16/16/6, mono 10.5 snapped to 10, uppercase, muted). */
const GROUP_TITLE = 'm-ay-0 px-ay-16 pb-ay-6 pt-ay-16 font-mono text-ay-2xs font-normal uppercase tracking-widest text-ay-m'
/** A row of the last group: the touch row height of the tree (44), mono, muted glyph. */
const SHORTCUT_ROW = cn(
  FOCUS_RING,
  'flex min-h-ay-tree-row-touch w-full items-center gap-ay-8 px-ay-10 text-left text-ay-base text-ay-t hover:bg-ay-r',
)

/** `location.state` of the phone page's "‹ <parent>" link (untrusted shape: only `kbBack: true` counts). */
function isKbBack(state: unknown): boolean {
  return !!state && typeof state === 'object' && (state as { kbBack?: unknown }).kbBack === true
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

export interface KbPhoneTreeProps {
  /** `/kb/:spaceKey[?level=]`; null on `/kb`. */
  spaceKey: string | null
  /** `?space=<project key>` of `/kb` (ProjectHeader links, old bookmarks). */
  spaceParam?: string | null
}

/**
 * The KB list below md (ALY-253 AC-06..AC-10, AC-12, AC-28, NFR-04, D-24; KfA-Phone F35-F38): the "kb_" header with
 * "+", the 44 px search box with the scope chip, the groups COMPANY / PROJECTS / PERSONAL as `KbSpaceTree` in its
 * `kb-touch` look, and Pinned / Recent / Trash as the last group. It replaces the drill screens.
 *
 * - A tap, Enter or Space on a space or folder title only toggles it (no route change, no `?level=`); a page tap
 *   opens the full-screen page. Overviews and a folder's own page are row menu actions.
 * - `/kb/:space` expands that space; `/kb/:space?level=<short id>` reveals and expands that folder (once per
 *   target), keeping every other expanded row, and scrolls it into view. The reveal channel (search Alt+Enter,
 *   trash Restore, move) expands, scrolls and focuses its node.
 * - Expansion is `kbExpansion` (per space key, on the device) and the scroll offset is kept in the pane state, so
 *   coming back from a page shows the same list. `/kb?space=KEY` of a readable space replaces itself with `/kb/KEY`.
 */
export function KbPhoneTree({ spaceKey, spaceParam = null }: KbPhoneTreeProps) {
  const navigate = useNavigate()
  const { pathname, search, state: routeState } = useLocation()
  const location = useMemo(() => parseKbLocation(pathname, search), [pathname, search])
  const dialogs = useKbDialogs()
  const pane = useKbPaneState()
  const expansion = useKbExpansion()
  const { expand, toggle } = expansion

  const requested = spaceKey ?? spaceParam
  const spaces = useKbSpaceList(requested)
  const entries = useMemo(() => buildKbSpaceEntries(spaces.data), [spaces.data])
  const current = resolveKbCurrentSpace(requested, entries, spaces.isSuccess)
  const trees = useKbSpaceTrees(entries)

  // ── Selection from the URL (BR-11): `/kb` none, `/kb/:space` the space row, `?level=` that folder ─────────
  const selectedId = useMemo(() => kbSelectedRowId(location, trees), [location, trees])
  const urlSpace = location.kind === 'space' ? location.spaceKey : null
  const selectedNode = useMemo<KbTreeNode | null>(() => {
    if (!urlSpace || !selectedId || selectedId === kbSpaceRowId(urlSpace)) return null
    return trees[urlSpace]?.data?.nodes.find((n) => n.id === selectedId) ?? null
  }, [urlSpace, selectedId, trees])

  const groups = useMemo(
    () => buildKbTreeGroups({ entries, trees, expandedFor: expansion.expandedFor, selectedId }),
    // `expansion` changes identity on every expansion change, which is what re-derives the rows.
    [entries, trees, expansion, selectedId],
  )

  const scope = useMemo<KbScopeToken>(() => {
    if (!urlSpace || !selectedId) return kbScopeToken(null)
    const row: KbTreeRow = {
      id: selectedId,
      kind: selectedNode ? 'folder' : 'space',
      spaceKey: urlSpace,
      parentId: null,
      depth: 0,
      title: selectedNode?.title ?? '',
      href: null,
      childCount: 0,
      hasChildren: true,
      expanded: false,
      selected: true,
      node: selectedNode,
    }
    return kbScopeToken(row)
  }, [urlSpace, selectedId, selectedNode])

  const rootRef = useRef<HTMLDivElement | null>(null)
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)

  // ── Scroll offset kept across the page round trip (AC-28): restored once the cached rows are there ──────────
  const settled = spaces.isSuccess && entries.all.every((entry) => trees[entry.key]?.data || trees[entry.key]?.isError)
  const restoredRef = useRef(false)
  useEffect(() => {
    if (restoredRef.current || !settled || !scroller) return
    restoredRef.current = true
    const top = pane.getLevel(KB_PHONE_SCROLL_KEY, null)?.scrollTop
    if (top) scroller.scrollTop = top
  }, [settled, scroller, pane])
  const { setScroll } = pane
  const onScroll = useCallback(() => {
    if (scroller) setScroll(KB_PHONE_SCROLL_KEY, null, scroller.scrollTop)
  }, [scroller, setScroll])

  // ── Scroll and focus after a render (the rows exist once the expansion is applied) ───────────────────────
  const [scrollTarget, setScrollTarget] = useState<string | null>(null)
  const [focusTarget, setFocusTarget] = useState<string | null>(null)
  useEffect(() => {
    if (!scrollTarget) return
    rowElement(rootRef.current, scrollTarget)?.scrollIntoView?.({ block: 'nearest' })
    setScrollTarget(null)
  }, [scrollTarget, groups])
  useEffect(() => {
    if (!focusTarget) return
    const el = rowElement(rootRef.current, focusTarget)
    if (el) {
      el.focus()
      el.scrollIntoView?.({ block: 'nearest' })
    }
    setFocusTarget(null)
  }, [focusTarget, groups])

  // ── URL target (AC-10, D-24): the space, or the `?level=` folder with its ancestors, expanded once per target ──
  // The last revealed target lives in the pane state, not in the component: the list unmounts while a phone page is
  // open, and coming back to the same target must neither scroll a row into view (the kept offset stays) nor
  // re-expand rows the user collapsed (AC-12). A new target still reveals; `/kb` forgets the last one. The page's
  // "‹ <parent>" top bar is a pushed link marked as a return (`kbBack`): its target expands silently, never scrolled
  // into view, so the offset restored above stays even when the list was opened at `/kb`.
  const back = isKbBack(routeState)
  const level = location.kind === 'space' ? (location.level ?? '') : ''
  const targetKey = urlSpace ? `${urlSpace}|${level}` : null
  const { getRevealedTarget, setRevealedTarget } = pane
  useEffect(() => {
    if (!targetKey) {
      if (location.kind === 'home') setRevealedTarget(null)
      return
    }
    if (!urlSpace || getRevealedTarget() === targetKey) return
    const source = trees[urlSpace]
    if (!source?.data) {
      if (spaces.isSuccess && (!source || source.isError)) setRevealedTarget(targetKey)
      return
    }
    setRevealedTarget(targetKey)
    expand(urlSpace, selectedNode ? kbRevealPath(source.data.nodes, urlSpace, selectedNode.id, true) : [kbSpaceRowId(urlSpace)])
    if (selectedId && !back) setScrollTarget(selectedId)
  }, [location.kind, urlSpace, targetKey, trees, spaces.isSuccess, selectedNode, selectedId, back, expand, getRevealedTarget, setRevealedTarget])

  // ── Reveal channel (search Alt+Enter, trash Restore, Move to…): expand, scroll and focus ─────────────────────
  const revealRequest = pane.reveal
  const { consumeReveal } = pane
  useEffect(() => {
    if (!revealRequest || !spaces.isSuccess) return
    const { spaceKey: revealSpace, pageId, seq } = revealRequest
    const source = trees[revealSpace]
    if (!source || source.isError) {
      consumeReveal(seq)
      return
    }
    if (!source.data || source.isFetching) return
    if (source.data.nodes.some((n) => n.id === pageId)) {
      expand(revealSpace, kbRevealPath(source.data.nodes, revealSpace, pageId))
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

  // Header "+" (D-10): under the selected folder or space; Personal's root otherwise. Hidden without create.
  const createSpace = urlSpace && current.status === 'ready' ? urlSpace : entries.personal.key
  const canCreate = useCan('kb.page.create-child', {
    kbCapabilities: trees[createSpace]?.data?.capabilities ?? KB_NO_CAPABILITIES,
  })
  const createHere = () => dialogs.show({ kind: 'create', spaceKey: createSpace, parentId: selectedNode?.id ?? null })

  if (current.status === 'not-found') return <KbNotFound />
  // `/kb?space=KEY` names a space: the list shows it at `/kb/KEY` (ALY-177 AC-05), replacing the history entry.
  if (!spaceKey && spaceParam && current.status === 'ready') return <Navigate to={kbSpacePath(current.key)} replace />

  let body
  if (spaces.isError) {
    body = (
      <div className="px-ay-10 pt-ay-12">
        <ErrorState error={spaces.error} onRetry={() => void spaces.refetch()} context={{ operation: 'kb.spaces' }} />
      </div>
    )
  } else if (spaces.isPending) {
    body = (
      <div role="status" aria-label={kbStrings.shell.loading} className="flex flex-col gap-ay-8 px-ay-10 pt-ay-12">
        <Skeleton />
        <Skeleton />
        <Skeleton />
      </div>
    )
  } else {
    body = groups.map((group) => (
      <section key={group.id} aria-label={GROUP_LABEL[group.id]} data-kb-group={group.id} className="flex flex-col">
        <h2 aria-hidden="true" className={GROUP_TITLE}>
          {GROUP_LABEL[group.id]}
        </h2>
        {spacesOf(group).map((rows) => (
          <KbSpaceTree
            key={rows[0].spaceKey}
            rows={rows}
            query={trees[rows[0].spaceKey]}
            variant="kb-touch"
            onToggle={onToggle}
            onOpen={onOpen}
            scrollParent={scroller}
          />
        ))}
      </section>
    ))
  }

  const trashSpaceKey = urlSpace && current.status === 'ready' ? urlSpace : entries.personal.key
  return (
    <div ref={rootRef} data-testid="kb-phone-tree" className="flex h-full min-h-0 flex-col bg-ay-bg">
      <div className="flex shrink-0 items-end gap-ay-10 px-ay-16 pb-ay-10 pt-ay-6">
        <Link to="/kb" aria-label={tt.home} className={cn(FOCUS_RING, 'flex min-w-0 flex-1 flex-col rounded-ay-4')}>
          <span className="font-mono text-ay-3xl font-bold text-ay-t">
            kb<span className="text-ay-a">_</span>
          </span>
          <span className="truncate font-mono text-ay-2xs text-ay-m">{tt.subtitle}</span>
        </Link>
        {canCreate ? (
          <IconButton
            variant="primary"
            size="sm"
            className="h-ay-control w-ay-control rounded-ay-8 coarse:h-ay-control coarse:w-ay-control"
            label={tt.newPage}
            icon={<PixelIcon name="plus" size={ICON} />}
            onClick={createHere}
          />
        ) : null}
      </div>
      <KbPhoneSearch scope={scope} />
      <div
        ref={setScroller}
        data-testid="kb-phone-scroll"
        onScroll={onScroll}
        className="relative flex min-h-0 flex-1 flex-col overflow-y-auto px-ay-6 pb-ay-16"
      >
        {body}
        {spaces.isSuccess ? (
          <KbPhoneShortcuts trashSpaceKey={trashSpaceKey} trashCapabilities={trees[trashSpaceKey]?.data?.capabilities} />
        ) : null}
      </div>
    </div>
  )
}

/**
 * Phone search box (F35: 44 px, radius 12, no "/" key hint): ">" prompt, the scope chip and the field. Enter opens
 * `/kb/search` with the typed query and the scope's own parameters (never the chip text re-parsed).
 */
function KbPhoneSearch({ scope }: { scope: KbScopeToken }) {
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const q = query.trim()
    if (q === '') return
    const params = new URLSearchParams({ q })
    if (scope.params.space) params.set('space', scope.params.space)
    if (scope.params.under) params.set('under', scope.params.under)
    navigate({ pathname: '/kb/search', search: params.toString() })
  }
  return (
    <form
      role="search"
      aria-label={s.label}
      onSubmit={submit}
      className={cn(
        FOCUS_WITHIN_RING,
        'mx-ay-14 mb-ay-10 flex h-ay-kb-search-touch shrink-0 items-center gap-ay-6 overflow-hidden rounded-ay-12 border border-ay-b2 bg-ay-bg px-ay-10',
      )}
    >
      <span aria-hidden="true" className="font-mono text-ay-a">
        &gt;
      </span>
      <span
        aria-hidden="true"
        data-testid="kb-scope-chip"
        className="flex h-ay-kb-chip shrink-0 items-center whitespace-nowrap rounded-ay-4 border border-ay-b2 bg-ay-as px-ay-6 font-mono text-ay-sm text-ay-a"
      >
        {scope.chip}
      </span>
      <input
        type="search"
        aria-label={s.label}
        aria-description={`${s.scope} ${scope.chip}`}
        placeholder={s.placeholder}
        value={query}
        maxLength={KB_SEARCH_MAX_QUERY}
        onChange={(event) => setQuery(event.target.value)}
        className="min-w-0 flex-1 bg-transparent font-mono text-ay-sm text-ay-t outline-none placeholder:text-ay-m"
      />
    </form>
  )
}

interface KbPhoneShortcutsProps {
  /** The trash the Trash row opens: the selected space's, else Personal (D-21). */
  trashSpaceKey: string
  /** Capabilities of that space's tree; none until it loaded (the row is hidden). */
  trashCapabilities?: KbCapabilities
}

/**
 * The last group of the phone list (AC-28, D-24): Pinned and Recent expand in place to today's entries (resolved
 * through the page API, gone ones forgotten), Trash opens `/kb/trash/<space>` behind `kb.space.trash-link`.
 */
export function KbPhoneShortcuts({ trashSpaceKey, trashCapabilities }: KbPhoneShortcutsProps) {
  const favourites = useKbFavourites()
  const recents = useKbRecents()
  const canTrash = useCan('kb.space.trash-link', { kbCapabilities: trashCapabilities ?? KB_NO_CAPABILITIES })
  return (
    <section aria-label={f.label} data-kb-group="shortcuts" className="mt-ay-16 flex flex-col border-t border-ay-b pt-ay-6">
      <ShortcutList icon="star" label={f.pinned} kind="favourites" ids={favourites.ids} empty={kbStrings.sidebar.favouritesEmpty} />
      <ShortcutList icon="clock" label={f.recent} kind="recent" ids={recents} empty={kbStrings.sidebar.recentEmpty} />
      {canTrash ? (
        <Link to={kbTrashPath(trashSpaceKey)} className={SHORTCUT_ROW}>
          <span className="flex text-ay-m">
            <PixelIcon name="trash" size={SHORTCUT_ICON} />
          </span>
          {f.trash}
        </Link>
      ) : null}
    </section>
  )
}

interface ShortcutListProps {
  icon: GlyphName
  label: string
  kind: KbIdListKind
  ids: readonly string[]
  empty: string
}

function ShortcutList({ icon, label, kind, ids, empty }: ShortcutListProps) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((v) => !v)}
        className={SHORTCUT_ROW}
      >
        <span className="flex text-ay-m">
          <PixelIcon name={icon} size={SHORTCUT_ICON} />
        </span>
        <span className="min-w-0 flex-1">{label}</span>
        <span aria-hidden="true" className="flex text-ay-m">
          <PixelIcon name={open ? 'chevrondown' : 'chevronright'} size={SHORTCUT_ICON} />
        </span>
      </button>
      {open ? (
        ids.length === 0 ? (
          <p id={listId} className="m-ay-0 px-ay-10 pb-ay-8 text-ay-sm text-ay-m">
            {empty}
          </p>
        ) : (
          <ul id={listId} aria-label={label} className="m-ay-0 flex list-none flex-col gap-ay-2 p-ay-0 pl-ay-28">
            {ids.map((id) => (
              <KbPageEntry key={id} shortId={id} kind={kind} touch />
            ))}
          </ul>
        )
      ) : null}
    </>
  )
}
