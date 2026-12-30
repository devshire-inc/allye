import { useEffect, useMemo, useRef } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import { Link, useLocation } from 'react-router-dom'
import { PixelIcon } from '@v2/assets'
import { DotGrid, ErrorState, MonoTitle, Skeleton } from '@v2/ui'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'
import { safeKbPath } from '@/components/kb/kb-tree-utils'
import type { KbIdListKind } from '@/lib/kb-local-prefs'
import { kbStrings } from '@/lib/kb-strings'
import type { KbTree } from '@/types/kb.types'
import type { KbHomeProps } from './KbGroupRouter'
import { KB_OVERVIEW_GRID, KB_OVERVIEW_LABEL, KbOverviewCard, KbOverviewFrame, KbOverviewMarkers } from './KbFolderOverview'
import { KbNotFound } from './KbNotFound'
import type { KbHomeFocus } from './KbPaneFooter'
import { KbSpaceTile } from './KbTreeRow'
import {
  KB_HOME_LIST_LIMIT,
  isDefinitiveNotFound,
  kbHomeStrings,
  kbOverviewChildren,
  kbOverviewEyebrow,
  kbPageSpaceSegment,
  kbSpacePath,
} from './kb-home-state'
import { kbExpansion } from './kb-pane-state'
import { useKbForget, useKbFavourites, useKbPageEntry, useKbRecents, useKbSpaceList, useKbSpaceTrees } from './kb-queries'
import { buildKbSpaceEntries, resolveKbCurrentSpace, type KbSpaceEntries, type KbSpaceEntry } from './kb-sidebar-state'
import { kbSpaceRowId, kbSpaceSummary, kbSpaceTile } from './kb-tree-model'

const t = kbStrings.sidebar
const o = kbHomeStrings.overview
const MARK_ICON = 10

const SECTION_TITLE = 'm-ay-0 font-mono text-ay-md font-medium uppercase tracking-wide text-ay-m'

// ── Space cards (AC-24, AC-29, F22, F27) ─────────────────────────────────────────────────────────────

function KbSpaceCard({ space, query }: { space: KbSpaceEntry; query: UseQueryResult<KbTree> | undefined }) {
  const tree = query?.data
  const capabilities = tree?.capabilities ?? null
  const top = useMemo(() => kbOverviewChildren(tree?.nodes, null).length, [tree?.nodes])
  const summary = kbSpaceSummary(space.kind, capabilities)
  return (
    <KbOverviewCard
      to={kbSpacePath(space.key)}
      onOpen={() => kbExpansion.expand(space.key, [kbSpaceRowId(space.key)])}
      label={kbHomeStrings.spaceCard(space.name)}
      lead={<KbSpaceTile tile={kbSpaceTile(space)} touch />}
      title={space.name}
      trailing={
        <>
          <KbOverviewMarkers readOnly={!!capabilities && !capabilities.write} personal={space.kind === 'personal'} />
          {top > 0 ? <span>{top}</span> : null}
          <span className="flex text-ay-t2">
            <PixelIcon name="chevronright" size={MARK_ICON} />
          </span>
        </>
      }
      sub={tree ? `${summary} · ${o.pageCount(tree.nodes.length)}` : summary}
    />
  )
}

/** "SPACES · n": one card per listed space in group order (Company, projects, Personal); a click opens its overview. */
export function KbSpaceCards({ entries, trees }: { entries: KbSpaceEntries; trees: Record<string, UseQueryResult<KbTree>> }) {
  return (
    <section aria-label={kbHomeStrings.spaces} className="flex flex-col gap-ay-12">
      <h2 className={KB_OVERVIEW_LABEL}>{o.spacesCount(entries.all.length)}</h2>
      <ul className={KB_OVERVIEW_GRID}>
        {entries.all.map((space) => (
          <KbSpaceCard key={space.key} space={space} query={trees[space.key]} />
        ))}
      </ul>
    </section>
  )
}

// ── Pick up where you left off (recents, favourites) ─────────────────────────────────────────────────

function spaceLabel(segment: string | null): string {
  if (!segment) return ''
  if (segment === '_company') return kbStrings.shell.spaceCompany
  if (segment === '~me') return kbStrings.shell.spacePersonal
  return segment
}

function KbPickEntry({ shortId, kind }: { shortId: string; kind: KbIdListKind }) {
  const { data, error, isLoading } = useKbPageEntry(shortId)
  const forget = useKbForget()
  // Gone for good: a 404, or a page the cache still holds as trashed (deleted_at set): never listed.
  const gone = isDefinitiveNotFound(error) || !!data?.deleted_at
  useEffect(() => {
    if (gone) forget(kind, shortId)
  }, [gone, forget, kind, shortId])

  // A page that is merely unreadable right now (403, 5xx) stays stored but is not shown.
  if (gone || (!data && !isLoading)) return null
  // A skeleton card, never a "Loading..." line (ALY-179 BR-06): the list keeps its shape while the titles arrive.
  if (!data) {
    return (
      <li aria-busy="true">
        <Skeleton shape="block" className="h-ay-52" />
      </li>
    )
  }
  const href = safeKbPath(data.url_path)
  const title = data.title || t.untitled
  const meta = spaceLabel(kbPageSpaceSegment(data.url_path))
  const body = (
    <>
      <span className="font-mono text-ay-xs text-ay-m">{meta}</span>
      <span className="truncate text-ay-lg font-semibold text-ay-t">{title}</span>
    </>
  )
  const cls = cn(FOCUS_RING, 'flex flex-col gap-ay-8 rounded-ay-12 border border-ay-b bg-ay-p p-ay-16 hover:border-ay-b2')
  return (
    <li>
      {href ? (
        <Link to={href} title={title} className={cls}>
          {body}
        </Link>
      ) : (
        <span className={cls}>{body}</span>
      )}
    </li>
  )
}

function KbPickSection({
  title,
  empty,
  kind,
  ids,
  focused = false,
  focusKey,
}: {
  title: string
  empty: string | null
  kind: KbIdListKind
  ids: readonly string[]
  /** The pane footer asked for this section (AC-27): its heading takes the focus. */
  focused?: boolean
  /** Changes on every footer activation (the location key), so a repeated click focuses again. */
  focusKey?: string
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const shown = ids.length > 0 || !!empty
  useEffect(() => {
    if (focused && shown) heading.current?.focus()
  }, [focused, focusKey, shown])
  if (!shown) return null
  return (
    <section aria-label={title} className="flex flex-col gap-ay-12">
      <h2 ref={heading} tabIndex={-1} className={cn(SECTION_TITLE, FOCUS_RING, 'rounded-ay-4')}>
        {title}
      </h2>
      {ids.length === 0 ? (
        <p className="m-ay-0 text-ay-md text-ay-m">{empty}</p>
      ) : (
        <ul className="m-ay-0 grid list-none grid-cols-2 gap-ay-12 p-ay-0 xl:grid-cols-3">
          {ids.slice(0, KB_HOME_LIST_LIMIT).map((id) => (
            <KbPickEntry key={id} shortId={id} kind={kind} />
          ))}
        </ul>
      )}
    </section>
  )
}

interface KbPickUpProps {
  /** Section the pane footer asked for (`location.state.kbHomeFocus`, AC-27, D-21). */
  focus?: KbHomeFocus | null
  focusKey?: string
}

/**
 * Today's Recent ("pick up where you left off") and Pinned (favourites) sections. Favourites stay hidden while
 * none are starred, unless the footer's Pinned entry asked for them: then the section shows its empty hint.
 */
export function KbPickUp({ focus = null, focusKey }: KbPickUpProps = {}) {
  const recents = useKbRecents()
  const favourites = useKbFavourites()
  return (
    <>
      <KbPickSection
        title={kbHomeStrings.pickUp}
        empty={kbHomeStrings.pickUpEmpty}
        kind="recent"
        ids={recents}
        focused={focus === 'recent'}
        focusKey={focusKey}
      />
      <KbPickSection
        title={kbHomeStrings.favourites}
        empty={focus === 'pinned' ? o.pinnedEmpty : null}
        kind="favourites"
        ids={favourites.ids}
        focused={focus === 'pinned'}
        focusKey={focusKey}
      />
    </>
  )
}

// ── Shared frame ─────────────────────────────────────────────────────────────────────────────────────

interface KbHomeFrameProps {
  compact: boolean
  /** Draws the page dot grid behind the content on desktop (default off: trash keeps none). */
  grid?: boolean
  children: React.ReactNode
}

/** Frame of the trash screen (and of the former home): padding 40, or 16 compact. */
export function KbHomeFrame({ compact, grid = false, children }: KbHomeFrameProps) {
  const showGrid = grid && !compact
  return (
    <div className={cn('flex flex-col gap-ay-24', compact ? 'p-ay-16' : 'p-ay-40', showGrid && 'relative isolate')}>
      {showGrid ? <DotGrid page className="-z-10" /> : null}
      {children}
    </div>
  )
}

export function KbHomeLoading() {
  return (
    <div role="status" aria-label={kbStrings.shell.loading} className="flex flex-col gap-ay-16 p-ay-16 md:p-ay-40">
      {/* The shape of the home (title line, search entry, space cards), on screen at once (ALY-179 BR-06, AC-06). */}
      <Skeleton className="h-ay-16 w-ay-search" />
      <Skeleton shape="block" className="h-ay-52 max-w-ay-doc" />
      <div className="grid grid-cols-2 gap-ay-12 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} shape="block" className="h-ay-cover" />
        ))}
      </div>
    </div>
  )
}


/** Section the pane footer asked for, from `location.state` (untrusted shape: only the two known values). */
function readHomeFocus(state: unknown): KbHomeFocus | null {
  if (!state || typeof state !== 'object') return null
  const focus = (state as { kbHomeFocus?: unknown }).kbHomeFocus
  return focus === 'pinned' || focus === 'recent' ? focus : null
}

/**
 * `/kb`, the root overview (ALY-253 AC-24, F22, F27, D-21): the `$ kb /` eyebrow, the "kb_" heading, the
 * "SPACES · n" cards (one per listed space, group order, BR-12 tiles) and below them today's Recent and Pinned
 * sections; the pane footer's Pinned / Recent entries focus their section (AC-27). No team name, no New page
 * (F26). Counts come from the cached space trees (`useKbSpaceTrees`, the pane's own queries): no new request.
 * An unknown or unreadable `?space=` is today's not-found. Rendered from `md` up only: below it `KbScreen` shows
 * the phone screen.
 */
export function KbHome({ spaceParam }: KbHomeProps) {
  const spaces = useKbSpaceList(spaceParam)
  const entries = useMemo(() => buildKbSpaceEntries(spaces.data), [spaces.data])
  const current = resolveKbCurrentSpace(spaceParam, entries, spaces.isSuccess)
  const trees = useKbSpaceTrees(entries)
  const location = useLocation()
  const focus = readHomeFocus(location.state)

  if (spaces.isError) {
    return (
      <KbOverviewFrame>
        <ErrorState error={spaces.error} onRetry={() => void spaces.refetch()} context={{ operation: 'kb.spaces' }} />
      </KbOverviewFrame>
    )
  }
  if (spaces.isPending) return <KbHomeLoading />
  if (current.status === 'not-found') return <KbNotFound />

  return (
    <KbOverviewFrame>
      <header className="flex flex-col gap-ay-8">
        <span className="font-mono text-ay-sm text-ay-a">{kbOverviewEyebrow([])}</span>
        <MonoTitle size="4xl" cursor>
          {o.rootTitle}
        </MonoTitle>
        <p className="m-ay-0 max-w-ay-doc text-ay-base text-ay-t2">{o.rootDescription}</p>
      </header>
      <KbSpaceCards entries={entries} trees={trees} />
      <KbPickUp focus={focus} focusKey={location.key} />
    </KbOverviewFrame>
  )
}
