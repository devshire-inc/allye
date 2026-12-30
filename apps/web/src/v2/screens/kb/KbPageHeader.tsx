import { useCallback } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useCan } from '@v2/access'
import { PixelIcon } from '@v2/assets'
import { SaveStatus, type SaveState } from '@v2/patterns'
import { MD_MEDIA_QUERY } from '@v2/tokens/scales'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'
import { Pill, RowMenu, notifyError, toast, useConfirm, type RowMenuEntry } from '@v2/ui'
import { useKbUserName } from '@/hooks/use-kb'
import { useMediaQuery } from '@/hooks/use-media-query'
import { copyKbLink, type KbSaveState } from '@/components/kb/editor/page-context'
import { kbStrings } from '@/lib/kb-strings'
import type { KbPage } from '@/types/kb.types'
import { useKbDialogs } from './dialog-store'
import { kbDialogStrings } from './dialogs/strings'
import { kbCardAge, kbSpacePath } from './kb-home-state'
import { kbLevelTo } from './kb-location'
import { useDeleteKbNode } from './kb-queries'
import { kbSpaceLink, KB_PERSONAL_KEY } from './kb-sidebar-state'
import { useKbPageContext } from './kb-page-context'
import { paneStrings } from './pane-strings'
import { KbPathBar } from './KbPathBar'
import { kbPlacePath, useKbPagePlace } from './KbPlaceCard'
import { KbPresence } from './KbPresence'
import { KbRailToggle } from './KbRightRail'

/**
 * Bars of the open page (ALY-73.4; ALY-253.5 F29-F32, F37, F39, D-23), rendered by `KbPage` above its Document.
 * Desktop (md and up): the 52 px crumbs bar `kb / space / folders / page` (`KbPathBar`), then the private label,
 * presence, the rail toggle, the page menu and, at the right end, the save status. Phone: the top bar
 * `‹ <parent title>` (the parent folder, else the space) back to that level of the list, and the page menu as the
 * kebab; no crumbs and no save status. `KbPagePathLine` (phone, in the Document cover) and `KbPageMeta` (both, above
 * the body) complete the page head. Data from the cached spaces list and tree (`useKbPagePlace`): no new request.
 *
 * Every control is gated through `@v2/access` with the page's own capabilities (BR-04): presence
 * `kb.page.presence`, history `kb.page.read`, copy to space `kb.page.copy-to-space`, capture
 * `kb.page.capture` (personal pages), move to trash `kb.page.delete`. Failures: trashing goes through
 * `notifyError` (one toast); copying a link shows its own v1 toasts (`copyKbLink`).
 * Dropped from the prototype: Share (no API), the drawer button ("notes": `KbLayout` owns the drawer), the agent span
 * of the meta line (no data, ALY-253 D-07).
 */

const copy = {
  pageActions: 'Page actions',
  newNote: kbStrings.sidebar.newNote,
}

/**
 * The quiet indicator (AC-31) is the shared chip (ALY-135.4, AC-04, D-05): `KbPageSession` keeps its own states
 * and this table only says which chip state draws each one. The chip's texts equal the KB labels
 * (`kbStrings.editor.saveState`, pinned by KbPage.test.tsx); dirty keeps showing "Saving…" (the session saves on
 * its own), idle and read-only show nothing. Reserved width and the minimum "Saving…" time come from the chip.
 */
const KB_SAVE_CHIP: Readonly<Record<KbSaveState, SaveState>> = {
  idle: 'idle',
  dirty: 'saving',
  saving: 'saving',
  saved: 'saved',
  offline: 'offline',
  conflict: 'conflict',
  failed: 'failed',
  'read-only': 'read-only',
}

const ICON = 16
const LOCK_ICON = 12
const BACK_ICON = 12

interface KbPageMenuProps {
  page: KbPage
  spaceKey: string
  /** Desktop: the bordered page-header trigger; phone: the plain kebab of the top bar. */
  triggerVariant?: 'ghost' | 'outline'
}

/** The page's `...` menu: copy link, history, copy to space, new note (personal), shortcuts, trash. */
function KbPageMenu({ page, spaceKey, triggerVariant = 'outline' }: KbPageMenuProps) {
  const dialogs = useKbDialogs()
  const confirm = useConfirm()
  const navigate = useNavigate()
  const { openHistory } = useKbPageContext()
  const remove = useDeleteKbNode(spaceKey)
  const kbCapabilities = page.capabilities
  const canHistory = useCan('kb.page.read', { kbCapabilities })
  const canCopy = useCan('kb.page.copy-to-space', { kbCapabilities })
  const canCapture = useCan('kb.page.capture', { kbCapabilities })
  const canMove = useCan('kb.tree.reorder', { kbCapabilities })
  const canDelete = useCan('kb.page.delete', { kbCapabilities })
  const personal = page.space_kind === 'personal' || spaceKey === KB_PERSONAL_KEY

  const trash = useCallback(async () => {
    const ok = await confirm({
      title: kbStrings.trash.deleteTitle,
      description: kbStrings.trash.deleteBody,
      confirmLabel: kbStrings.trash.deleteConfirm,
      cancelLabel: kbStrings.trash.deleteCancel,
      tone: 'danger',
    })
    if (!ok) return
    try {
      await remove.mutateAsync(page.id)
      toast.success(kbStrings.trash.deletedNotice)
      navigate(kbSpaceLink(spaceKey))
    } catch (error) {
      notifyError(error, { operation: 'kb.delete' })
    }
  }, [confirm, remove, page.id, navigate, spaceKey])

  const items: RowMenuEntry[] = [
    {
      id: 'copy-link',
      label: kbStrings.editor.copyLink,
      icon: <PixelIcon name="link" size={ICON} />,
      onSelect: () => void copyKbLink(page.url_path),
    },
  ]
  if (canHistory) {
    items.push({
      id: 'history',
      label: kbStrings.history.title,
      icon: <PixelIcon name="history" size={ICON} />,
      onSelect: openHistory,
    })
  }
  if (canCopy) {
    items.push({
      id: 'copy-to-space',
      label: kbStrings.personal.copyAction,
      icon: <PixelIcon name="copy" size={ICON} />,
      onSelect: () => dialogs.show({ kind: 'copy', pageId: page.id, title: page.title, personal }),
    })
  }
  if (canMove) {
    items.push({
      id: 'move',
      label: kbDialogStrings.move.title,
      icon: <PixelIcon name="move" size={ICON} />,
      onSelect: () => dialogs.show({ kind: 'move', pageIds: [page.id], spaceKey }),
    })
  }
  if (canCapture && personal) {
    items.push({
      id: 'capture',
      label: copy.newNote,
      icon: <PixelIcon name="plus" size={ICON} />,
      onSelect: () => dialogs.show({ kind: 'capture' }),
    })
  }
  items.push({
    id: 'shortcuts',
    label: kbStrings.menus.shortcuts.title,
    icon: <PixelIcon name="command" size={ICON} />,
    onSelect: () => dialogs.show({ kind: 'shortcuts' }),
  })
  if (canDelete) {
    items.push({ type: 'separator' })
    items.push({
      id: 'trash',
      label: kbStrings.trash.deleteAction,
      icon: <PixelIcon name="trash" size={ICON} />,
      danger: true,
      onSelect: () => void trash(),
    })
  }
  return <RowMenu items={items} label={copy.pageActions} triggerVariant={triggerVariant} align="end" />
}

interface KbPageHeaderProps {
  page: KbPage
  saveState: KbSaveState
}

/**
 * Phone top bar (F37): `‹ <parent title>` in mono 13 accent, a pushed `kbLevelTo` link to the parent's level of the list
 * (the space root for a top-level page; a short id from node data), named "Back to <parent>"; the kebab on the right.
 * The link carries `kbBack` so the list treats it as a return: it keeps its scroll offset (ALY-253.6, AC-28).
 */
function KbPhoneBar({ page }: { page: KbPage }) {
  const place = useKbPagePlace(page)
  const parentTitle = place.parent ? place.parent.title || kbStrings.shell.untitled : place.space.name
  return (
    <div data-kb-phone-bar className="flex shrink-0 items-center gap-ay-8 border-b border-ay-b px-ay-14 pb-ay-8 pt-ay-6">
      <Link
        to={kbLevelTo(kbSpacePath(place.spaceKey), place.parent?.short_id)}
        state={{ kbBack: true }}
        aria-label={paneStrings.header.backTo(parentTitle)}
        title={parentTitle}
        data-testid="kb-phone-back"
        className={cn(FOCUS_RING, 'flex min-h-ay-40 min-w-ay-0 items-center gap-ay-6 rounded-ay-8 font-mono text-ay-md text-ay-a')}
      >
        <PixelIcon name="chevronleft" size={BACK_ICON} className="shrink-0" />
        <span dir="auto" className="min-w-ay-0 truncate">
          {parentTitle}
        </span>
      </Link>
      <span className="flex-1" />
      <span className="shrink-0 text-ay-m">
        <KbPageMenu page={page} spaceKey={place.spaceKey} triggerVariant="ghost" />
      </span>
    </div>
  )
}

/**
 * Desktop crumbs bar (F29, F30, D-23): 52 px, bottom border b, one line; the crumbs fill what is left (`KbPathBar`
 * ellipsizes them), the page actions, then the save status on the right.
 */
function KbCrumbsBar({ page, saveState }: KbPageHeaderProps) {
  const place = useKbPagePlace(page)
  const personal = page.space_kind === 'personal' || place.spaceKey === KB_PERSONAL_KEY
  return (
    <div data-kb-crumbs-bar className="flex min-h-ay-52 shrink-0 items-center gap-ay-8 border-b border-ay-b px-ay-16 py-ay-8">
      <KbPathBar page={page} spaceKey={place.spaceKey} spaceName={place.space.name} ancestors={place.ancestors} />
      {personal ? (
        <Pill
          size="sm"
          title={kbStrings.personal.privateHint}
          icon={<PixelIcon name="lock" size={LOCK_ICON} />}
          data-testid="kb-private-label"
        >
          {kbStrings.personal.privateLabel}
        </Pill>
      ) : null}
      <KbPresence page={page} />
      <KbRailToggle />
      <KbPageMenu page={page} spaceKey={place.spaceKey} />
      <span className="flex shrink-0">
        <SaveStatus state={KB_SAVE_CHIP[saveState]} className="font-mono lowercase" />
      </span>
    </div>
  )
}

export function KbPageHeader({ page, saveState }: KbPageHeaderProps) {
  const wide = useMediaQuery(MD_MEDIA_QUERY)
  return wide ? <KbCrumbsBar page={page} saveState={saveState} /> : <KbPhoneBar page={page} />
}

/** Phone path line (F39): `Space / Folder / …` in mono 11 muted, above the title (the Document cover bar). */
export function KbPagePathLine({ page }: { page: KbPage }) {
  const place = useKbPagePlace(page)
  return (
    <span data-testid="kb-page-path" dir="auto" className="block min-w-ay-0 truncate font-mono text-ay-xs text-ay-m">
      {kbPlacePath(place)}
    </span>
  )
}

/**
 * Meta line (F32): `<by> · edited <ago> ago` from the fields the page view reads (`updated_by` through the members
 * list, `updated_at`); an unknown editor or an unreadable time is left out. Mono 12 (11.5 -> sm) desktop, 11 phone.
 */
export function KbPageMeta({ page }: { page: KbPage }) {
  const wide = useMediaQuery(MD_MEDIA_QUERY)
  const name = useKbUserName(page.updated_by)
  const by = name === kbStrings.shell.unknownUser ? null : name
  const age = kbCardAge(page.updated_at)
  const text = paneStrings.place.meta(by, age.label || null)
  if (!text) return null
  return (
    <p
      data-testid="kb-page-meta"
      title={age.title || undefined}
      className={cn('m-ay-0 font-mono text-ay-m', wide ? 'text-ay-sm' : 'text-ay-xs')}
    >
      {text}
    </p>
  )
}
