import { PixelIcon } from '@v2/assets'
import { Button } from '@v2/ui'
import { paneStrings } from './pane-strings'

const t = paneStrings.bulk
const ICON = 12

export interface KbBulkBarProps {
  /** Selected pages; the bar renders nothing for 0. */
  count: number
  /**
   * One handler per PERMITTED action; a button exists only when its handler does (no dead or disabled
   * buttons). The caller derives them from the server tree capabilities: Move to… (`kb.tree.reorder`),
   * Copy (`kb.page.copy-to-space`), Trash (`kb.page.delete`).
   */
  onMove?: () => void
  onCopy?: () => void
  onTrash?: () => void
  /** Clear button (Esc does the same through the Tree and the pane). */
  onClear: () => void
  /** A bulk action is running: the actions wait. */
  busy?: boolean
}

/**
 * The bulk bar pinned at the bottom of a pane level (ALY-161.4, BR-04, AC-05): the count and the actions the
 * capability set permits. The count is plain text: the polite "N selected" announcement is the Tree's own live
 * region (once per change), a second one here would read it twice.
 */
export function KbBulkBar({ count, onMove, onCopy, onTrash, onClear, busy = false }: KbBulkBarProps) {
  if (count === 0) return null
  return (
    <div
      role="toolbar"
      aria-label={t.barLabel}
      className="flex shrink-0 flex-wrap items-center gap-ay-6 rounded-ay-12 border border-ay-b bg-ay-p px-ay-8 py-ay-6"
    >
      <span className="mr-auto px-ay-4 font-mono text-ay-sm text-ay-t">{t.count(count)}</span>
      {onMove ? (
        <Button variant="secondary" size="sm" disabled={busy} onClick={onMove}>
          <PixelIcon name="move" size={ICON} />
          {t.move}
        </Button>
      ) : null}
      {onCopy ? (
        <Button variant="secondary" size="sm" disabled={busy} onClick={onCopy}>
          <PixelIcon name="copy" size={ICON} />
          {t.copy}
        </Button>
      ) : null}
      {onTrash ? (
        <Button variant="secondary" size="sm" disabled={busy} onClick={onTrash}>
          <PixelIcon name="trash" size={ICON} />
          {t.trash}
        </Button>
      ) : null}
      <Button variant="ghost" size="sm" onClick={onClear}>
        {t.clear}
      </Button>
    </div>
  )
}
