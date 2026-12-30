import { Link } from 'react-router-dom'
import { useCan } from '@v2/access'
import { PixelIcon, type GlyphName } from '@v2/assets'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'
import type { KbCapabilities } from '@/types/kb.types'
import { KB_NO_CAPABILITIES } from './kb-shell-context'
import { kbTrashPath } from './kb-sidebar-state'
import { paneStrings } from './pane-strings'

const t = paneStrings.footer
const ICON = 12

/** Which section of the root overview the footer entry focuses (KbHome reads `location.state.kbHomeFocus`). */
export type KbHomeFocus = 'pinned' | 'recent'

const ENTRY = cn(FOCUS_RING, 'flex items-center gap-ay-4 rounded-ay-4 hover:text-ay-t')

export interface KbPaneFooterProps {
  /** The trash the Trash entry opens: the selected row's space, else Personal (D-21). */
  trashSpaceKey: string
  /** Capabilities of that space's tree; none until it loaded (the entry is hidden). */
  trashCapabilities?: KbCapabilities
  /** The trash route of that space is open. */
  trashCurrent?: boolean
}

function Entry({ icon, label }: { icon: GlyphName; label: string }) {
  return (
    <>
      <PixelIcon name={icon} size={ICON} />
      {label}
    </>
  )
}

/**
 * Pane footer (ALY-253 F34, AC-27, D-21): Pinned and Recent open the root overview focused on that section, Trash
 * opens `/kb/trash/<space>` behind `kb.space.trash-link`. Real links (new tab works); no "A · spaces_" label.
 */
export function KbPaneFooter({ trashSpaceKey, trashCapabilities, trashCurrent = false }: KbPaneFooterProps) {
  const canTrash = useCan('kb.space.trash-link', { kbCapabilities: trashCapabilities ?? KB_NO_CAPABILITIES })
  return (
    <nav
      aria-label={t.label}
      className="flex shrink-0 items-center gap-ay-12 border-t border-ay-b px-ay-6 pt-ay-10 font-mono text-ay-xs text-ay-m"
    >
      <Link to="/kb" state={{ kbHomeFocus: 'pinned' satisfies KbHomeFocus }} className={ENTRY}>
        <Entry icon="star" label={t.pinned} />
      </Link>
      <Link to="/kb" state={{ kbHomeFocus: 'recent' satisfies KbHomeFocus }} className={ENTRY}>
        <Entry icon="clock" label={t.recent} />
      </Link>
      {canTrash ? (
        <Link
          to={kbTrashPath(trashSpaceKey)}
          aria-current={trashCurrent ? 'page' : undefined}
          className={cn(ENTRY, trashCurrent && 'text-ay-t')}
        >
          <Entry icon="trash" label={t.trash} />
        </Link>
      ) : null}
    </nav>
  )
}
