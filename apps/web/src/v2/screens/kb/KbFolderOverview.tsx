import { useMemo, type ReactNode } from 'react'
import { Link, type To } from 'react-router-dom'
import { useCan } from '@v2/access'
import { PixelIcon } from '@v2/assets'
import { Button, DotGrid, MonoTitle, Pill } from '@v2/ui'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'
import { buildHierarchy, safeKbPath } from '@/components/kb/kb-tree-utils'
import type { KbTree, KbTreeNode } from '@/types/kb.types'
import { useKbDialogs } from './dialog-store'
import { kbCardAge, kbFolderPath, kbHomeStrings, kbOverviewEyebrow, kbSpacePath } from './kb-home-state'
import { kbLevelTo } from './kb-location'
import { kbExpansion } from './kb-pane-state'
import type { KbSpaceEntry } from './kb-sidebar-state'
import { kbRevealPath, kbSpaceVisibility } from './kb-tree-model'

const o = kbHomeStrings.overview
const CARD_ICON = 14
const MARK_ICON = 10
const PLUS_ICON = 12

// ── Shared pieces of the root, space and folder overviews (ALY-253 F22-F28) ──────────────────────────

/** The main-region frame of an overview: board padding 34/44 and gap 18 on the page dot grid. */
export function KbOverviewFrame({ children }: { children: ReactNode }) {
  return (
    <div className="relative isolate flex flex-col gap-ay-16 px-ay-40 py-ay-32">
      <DotGrid page className="-z-10" />
      {children}
    </div>
  )
}

/** Mono label of a card list ("SPACES · n", "INSIDE · n"), F26. */
export const KB_OVERVIEW_LABEL = 'm-ay-0 flex-1 font-mono text-ay-xs font-normal uppercase tracking-widest text-ay-m'

/** The 3-column card grid (F27). */
export const KB_OVERVIEW_GRID = 'm-ay-0 grid list-none grid-cols-3 gap-ay-12 p-ay-0'

/** Card markers: lock (read only) and the red `eyeoff` (Personal), with their accessible names. */
export function KbOverviewMarkers({ readOnly, personal }: { readOnly: boolean; personal: boolean }) {
  return (
    <>
      {readOnly ? (
        <span className="flex text-ay-m">
          <PixelIcon name="lock" size={MARK_ICON} title={o.readOnly} />
        </span>
      ) : null}
      {personal ? (
        <span className="flex text-ay-red">
          <PixelIcon name="eyeoff" size={MARK_ICON} title={o.private} />
        </span>
      ) : null}
    </>
  )
}

export interface KbOverviewCardProps {
  /** Router target; `null` renders the card as text (a stored path that is not a KB path). */
  to: To | null
  /** Runs on activation before the navigation (expands the target's ancestors, F28). */
  onOpen?: () => void
  /** Accessible name; the card's text otherwise. */
  label?: string
  /** Tile or glyph before the title. */
  lead: ReactNode
  title: string
  /** Markers, count or age, chevron. */
  trailing: ReactNode
  sub: string
}

/** One overview card (F27): min 84 high, padding 14, radius 12, title clamped to two lines, sub line. */
export function KbOverviewCard({ to, onOpen, label, lead, title, trailing, sub }: KbOverviewCardProps) {
  const body = (
    <>
      <span className="flex items-start gap-ay-8">
        {lead}
        <span className="line-clamp-2 min-w-ay-0 flex-1 text-ay-md font-semibold text-ay-t">{title}</span>
        <span className="flex shrink-0 items-center gap-ay-6 font-mono text-ay-2xs text-ay-m">{trailing}</span>
      </span>
      <span className="line-clamp-2 text-ay-sm text-ay-m">{sub}</span>
    </>
  )
  const cls = 'flex h-full min-h-ay-kb-card flex-col gap-ay-8 rounded-ay-12 border border-ay-b2 bg-ay-p p-ay-14'
  return (
    <li>
      {to ? (
        <Link to={to} onClick={onOpen} aria-label={label} title={title} className={cn(FOCUS_RING, cls, 'hover:border-ay-a')}>
          {body}
        </Link>
      ) : (
        <span title={title} className={cls}>
          {body}
        </span>
      )}
    </li>
  )
}

// ── Space and folder overview (F23-F28, AC-25, D-12, D-22) ───────────────────────────────────────────

export interface KbFolderOverviewProps {
  space: KbSpaceEntry
  tree: KbTree
  /** The folder of `?level=`; `null` is the space overview. */
  folder: KbTreeNode | null
  /** Space overview only: today's agent activity line (D-22). */
  activity?: ReactNode
  /** Space overview only: shown instead of the cards when the space has no page (today's templates, D-22). */
  empty?: ReactNode
}

/**
 * The overview of a space (`/kb/:space`) or of a folder (`/kb/:space?level=<short id>`), one layout (D-22): the
 * `$ kb / <space> / <folders…>` eyebrow, the h1 with "_", the visibility pill (D-18), "Open page" on folders only
 * (D-12), "INSIDE · n" with New page behind the create gates (hidden read only, AC-21), Templates on the space
 * overview only (`kb.page.empty.templates`: the template dialog holds the standard structure, D-06) and the 3-column cards: a
 * folder card shows its direct-children count and opens its overview, a page card its age and opens the page; a
 * click expands the target's ancestors in the pane (F28). Data from the cached tree only: no request.
 */
export function KbFolderOverview({ space, tree, folder, activity, empty }: KbFolderOverviewProps) {
  const dialogs = useKbDialogs()
  const kbCapabilities = tree.capabilities
  const canCreate = useCan(folder ? 'kb.page.create-child' : 'kb.space.empty.create', { kbCapabilities })
  // Templates (and the standard structure inside that dialog) start at the space root only (D-06).
  const canTemplates = useCan('kb.page.empty.templates', { kbCapabilities }) && !folder
  const nodes = tree.nodes
  const children = useMemo(() => buildHierarchy([...nodes]).children, [nodes])
  const inside = children.get(folder?.id ?? null) ?? []
  const path = useMemo(() => (folder ? kbFolderPath(nodes, folder.id) : []), [nodes, folder])
  const titleOf = (node: KbTreeNode) => node.title || o.untitled
  const title = folder ? titleOf(folder) : space.name
  const personal = space.kind === 'personal'
  const readOnly = !kbCapabilities.write
  const pagePath = folder ? safeKbPath(folder.url_path) : null
  const showEmpty = !folder && inside.length === 0 && empty

  const card = (node: KbTreeNode) => {
    const isFolder = node.has_children
    const to = isFolder ? kbLevelTo(kbSpacePath(space.key), node.short_id) : safeKbPath(node.url_path)
    const age = isFolder ? null : kbCardAge(node.updated_at)
    return (
      <KbOverviewCard
        key={node.id}
        to={to}
        onOpen={() => kbExpansion.expand(space.key, kbRevealPath(nodes, space.key, node.id, isFolder))}
        lead={
          <span className="mt-ay-2 flex text-ay-t2">
            <PixelIcon name={isFolder ? 'folderopen' : 'docs'} size={CARD_ICON} />
          </span>
        }
        title={titleOf(node)}
        trailing={
          isFolder ? (
            <>
              <span>{(children.get(node.id) ?? []).length}</span>
              <span className="flex text-ay-t2">
                <PixelIcon name="chevronright" size={MARK_ICON} />
              </span>
            </>
          ) : age?.label ? (
            <span title={age.title}>{age.label}</span>
          ) : null
        }
        sub={kbSpaceVisibility(space)}
      />
    )
  }

  return (
    <KbOverviewFrame>
      <header className="flex flex-col gap-ay-8">
        <span className="font-mono text-ay-sm text-ay-a">
          {kbOverviewEyebrow([space.name, ...path.map(titleOf)])}
        </span>
        <div className="flex items-start gap-ay-12">
          <MonoTitle size="4xl" cursor className="min-w-ay-0 flex-1 break-words">
            {title}
          </MonoTitle>
          {pagePath ? (
            <Button asChild variant="secondary" size="sm" className="font-mono">
              <Link to={pagePath}>
                <PixelIcon name="docs" size={PLUS_ICON} />
                {o.openPage}
              </Link>
            </Button>
          ) : null}
        </div>
      </header>
      <div className="flex flex-wrap items-center gap-ay-8">
        <Pill
          size="sm"
          data-kb-visibility={personal ? 'private' : 'shared'}
          icon={<span aria-hidden="true">{personal ? '◌' : '◉'}</span>}
          className={cn('font-mono', personal ? 'border-ay-red text-ay-red' : 'border-ay-b2 text-ay-t2')}
        >
          {kbSpaceVisibility(space)}
        </Pill>
        {readOnly ? (
          <span className="flex text-ay-m">
            <PixelIcon name="lock" size={PLUS_ICON} title={o.readOnly} />
          </span>
        ) : null}
      </div>
      {activity !== undefined ? (
        <div data-testid="kb-agent-line-slot" className="contents">
          {activity}
        </div>
      ) : null}
      {showEmpty ? (
        empty
      ) : (
        <section aria-label={o.insideLabel(title)} className="flex flex-col gap-ay-12">
          <div className="mt-ay-4 flex items-center gap-ay-10">
            <h2 className={KB_OVERVIEW_LABEL}>{o.insideCount(inside.length)}</h2>
            {canTemplates ? (
              <Button
                variant="ghost"
                size="sm"
                className="font-mono"
                onClick={() => dialogs.show({ kind: 'template', spaceKey: space.key, parentId: null })}
              >
                {o.templates}
              </Button>
            ) : null}
            {canCreate ? (
              <Button
                variant="primary"
                size="sm"
                className="font-mono font-bold"
                onClick={() => dialogs.show({ kind: 'create', spaceKey: space.key, parentId: folder?.id ?? null })}
              >
                <PixelIcon name="plus" size={PLUS_ICON} />
                {o.newPage}
              </Button>
            ) : null}
          </div>
          <ul className={KB_OVERVIEW_GRID}>{inside.map(card)}</ul>
        </section>
      )}
    </KbOverviewFrame>
  )
}
