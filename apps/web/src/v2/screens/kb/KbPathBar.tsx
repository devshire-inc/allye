import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'
import { kbStrings } from '@/lib/kb-strings'
import type { KbTreeNode } from '@/types/kb.types'
import { kbSpacePath } from './kb-home-state'
import { kbLevelTo } from './kb-location'
import { paneStrings } from './pane-strings'

const t = paneStrings.pathBar

/** One crumb (board: padding 2/4, radius 5 -> 4): muted, the page in `t`; one line with an ellipsis (F29). */
const CRUMB = 'block min-w-ay-0 truncate rounded-ay-4 px-ay-4 py-ay-2'
const LINK = cn(FOCUS_RING, CRUMB, 'text-ay-m hover:text-ay-t')

export interface KbPathBarProps {
  page: { id: string; title: string }
  spaceKey: string
  spaceName: string
  /** The page's folders, root first (never the page itself), from the cached tree. */
  ancestors: readonly KbTreeNode[]
}

function Separator() {
  return (
    <span aria-hidden="true" data-kb-crumb-separator className="shrink-0 text-ay-b2">
      /
    </span>
  )
}

/**
 * The crumbs of the open page (ALY-253 F29): `kb / <space> / <folders…> / <page>`, mono 12 lowercased (CSS, so the
 * accessible names keep the real titles), "/" in b2. `kb` opens the root overview, the space its overview and each
 * folder its folder overview (`kbLevelTo`, a short id from node data); the page is the current item, not a link.
 * Titles are text with a full-title tooltip. The bar is one line (F29): the nav fills the space left by the bar's
 * actions and the page crumb takes what the others leave, with an ellipsis; the space and folder crumbs keep their
 * width and ellipsize only when they alone overflow; `kb` and the separators never shrink.
 */
export function KbPathBar({ page, spaceKey, spaceName, ancestors }: KbPathBarProps) {
  const pageTitle = page.title || kbStrings.shell.untitled
  const items: Array<{ id: string; node: ReactNode }> = [
    {
      id: 'kb',
      node: (
        <Link to="/kb" title={kbStrings.shell.pageTitle} className={LINK}>
          {t.root}
        </Link>
      ),
    },
    {
      id: 'space',
      node: (
        <Link to={kbSpacePath(spaceKey)} dir="auto" title={spaceName} className={LINK}>
          {spaceName}
        </Link>
      ),
    },
    ...ancestors.map((node) => {
      const title = node.title || kbStrings.shell.untitled
      return {
        id: node.id,
        node: (
          <Link to={kbLevelTo(kbSpacePath(spaceKey), node.short_id)} dir="auto" title={title} className={LINK}>
            {title}
          </Link>
        ),
      }
    }),
    {
      id: 'page',
      node: (
        <span aria-current="page" dir="auto" title={pageTitle} className={cn(CRUMB, 'text-ay-t')}>
          {pageTitle}
        </span>
      ),
    },
  ]
  return (
    <nav aria-label={t.label} className="flex min-w-ay-0 flex-1 items-center font-mono text-ay-sm lowercase">
      <ol className="m-ay-0 flex min-w-ay-0 flex-1 list-none flex-nowrap items-center gap-ay-4 p-ay-0">
        {items.map((item, index) => (
          <li
            key={item.id}
            className={cn(
              'flex items-center gap-ay-4',
              index === 0 ? 'shrink-0' : 'min-w-ay-0',
              index === items.length - 1 && 'flex-1',
            )}
          >
            {index > 0 ? <Separator /> : null}
            {item.node}
          </li>
        ))}
      </ol>
    </nav>
  )
}
