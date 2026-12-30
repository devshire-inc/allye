import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useCan } from '@v2/access'
import { PixelIcon } from '@v2/assets'
import { Button, EmptyState, ErrorState, MonoTitle, notifyError, toast, useConfirm } from '@v2/ui'
import { cn } from '@v2/ui/cn'
import { FOCUS_RING } from '@v2/ui/focus'
import { MD_MEDIA_QUERY } from '@v2/tokens/scales'
import { safeKbPath } from '@/components/kb/kb-tree-utils'
import { useKbUserName } from '@/hooks/use-kb'
import { useMediaQuery } from '@/hooks/use-media-query'
import { isNotFoundShape } from '@/lib/kb-url'
import { kbStrings } from '@/lib/kb-strings'
import type { KbTrashItem } from '@/types/kb.types'
import type { KbTrashProps } from './KbGroupRouter'
import { KbHomeFrame, KbHomeLoading } from './KbHome'
import { KbNotFound } from './KbNotFound'
import { fillTemplate } from './kb-diff'
import { kbHomeStrings, kbSpacePath, sortTrashNewestFirst } from './kb-home-state'
import { useKbTreeData } from './kb-queries'
import { useKbPaneState } from './kb-pane-state'
import { KB_NO_CAPABILITIES } from './kb-shell-context'
import { useKbTrashList, usePurgeKbTrashed, useRestoreKbTrashed } from './kb-trash-queries'

/**
 * `/kb/trash/:spaceKey` (ALY-73.7; AC-05, AC-14, BR-05): the trashed batch roots of a space the caller may
 * restore, and the restore action. A missing or unreadable space (403/404 shapes) is the ONE `KbNotFound`
 * (v1 showed the empty state; the epic's hidden-space rule makes it the same view as an unknown page).
 * Restore refreshes the space tree and the trash, shows one success toast and links the restored page
 * (only through `safeKbPath`); a failure is ONE `notifyError` toast with the mapped KB copy and the server
 * detail. Restore has no UI gate in v1 (the Trash link is the writers' gate, `kb.space.trash-link`, and the
 * server lists only what the caller may restore). "Delete forever" (ALY-160.10, BR-08) is per batch root, only
 * with the space's server `delete` capability (`kb.page.delete`), behind a destructive confirmation; every
 * purge outcome yields exactly one user signal and a success says nothing. The composition (ALY-73.11) mounts this for the `trash` page of `KbGroupRouter`.
 */

const t = kbStrings.trash
/** v2-local copy (ALY-120.6, D-05): `kb-strings` is shared with v1 and stays untouched. */
const local = kbHomeStrings.trash
const ICON = 16
const EMPTY_ICON = 40

interface RestoredLink {
  id: string
  title: string
  path: string
}

interface PurgeButtonProps {
  item: KbTrashItem
  spaceKey: string
}

/** "Delete forever" of one batch root: confirm, purge with the batch id of the row AS LISTED NOW, one signal. */
function PurgeButton({ item, spaceKey }: PurgeButtonProps) {
  const confirm = useConfirm()
  const purge = usePurgeKbTrashed(spaceKey)
  const [busy, setBusy] = useState(false)
  // The confirmation is async: read the row as it is when the user confirms, never a stale batch id (AC-16).
  const latest = useRef(item)
  latest.current = item
  const title = item.title || t.untitled

  const onClick = async () => {
    if (busy) return
    const ok = await confirm({
      title: local.purgeConfirmTitle,
      description: local.purgeConfirmBody(title),
      confirmLabel: local.purgeAction,
      cancelLabel: local.purgeCancel,
      tone: 'danger',
    })
    if (!ok) return
    setBusy(true)
    try {
      const row = latest.current
      const outcome = await purge.mutateAsync({ page: row.id, batchId: row.delete_batch_id })
      if (outcome.status === 'partial') toast.info(local.purgePartial)
      else if (outcome.status === 'unavailable') toast.error(local.purgeUnavailable)
      else if (outcome.status === 'error') notifyError(outcome.error, { operation: 'kb.purge', entityKey: row.short_id })
    } catch (error) {
      notifyError(error, { operation: 'kb.purge', entityKey: item.short_id })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Button
      variant="ghost"
      size="sm"
      loading={busy}
      aria-label={local.purgeLabel(title)}
      leadingIcon={<PixelIcon name="trash" size={ICON} />}
      onClick={() => void onClick()}
    >
      {local.purgeAction}
    </Button>
  )
}

interface TrashRowProps {
  item: KbTrashItem
  spaceKey: string
  disabled: boolean
  canPurge: boolean
  onRestore: (item: KbTrashItem) => void
}

function TrashRow({ item, spaceKey, disabled, canPurge, onRestore }: TrashRowProps) {
  const name = useKbUserName(item.deleted_by)
  const title = item.title || t.untitled
  const when = new Date(item.deleted_at).toLocaleDateString()
  return (
    <li className="flex items-center justify-between gap-ay-12 rounded-ay-12 border border-ay-b bg-ay-p px-ay-16 py-ay-12">
      <div className="flex min-w-ay-0 flex-col gap-ay-2">
        <p className="m-ay-0 truncate font-mono text-ay-base font-medium text-ay-t">{title}</p>
        <p className="m-ay-0 text-ay-xs text-ay-m">{fillTemplate(t.deletedBy, { when, name })}</p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-ay-8">
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled}
          aria-label={fillTemplate(t.restoreLabel, { title })}
          leadingIcon={<PixelIcon name="refresh" size={ICON} />}
          onClick={() => onRestore(item)}
        >
          {t.restoreAction}
        </Button>
        {canPurge ? <PurgeButton item={item} spaceKey={spaceKey} /> : null}
      </div>
    </li>
  )
}

export function KbTrash({ spaceKey }: KbTrashProps) {
  const compact = !useMediaQuery(MD_MEDIA_QUERY)
  const list = useKbTrashList(spaceKey)
  const restore = useRestoreKbTrashed(spaceKey)
  const pane = useKbPaneState()
  const tree = useKbTreeData(spaceKey)
  const canPurge = useCan('kb.page.delete', { kbCapabilities: tree.data?.capabilities ?? KB_NO_CAPABILITIES })
  const [restored, setRestored] = useState<RestoredLink[]>([])

  if (list.isError && isNotFoundShape(list.error)) return <KbNotFound />

  const onRestore = async (item: KbTrashItem) => {
    try {
      await restore.mutateAsync(item.id)
      toast.success(t.restoredNotice)
      // Show the restored page's level in the pane (ALY-160.8, AC-13); the pane waits for the refreshed tree.
      pane.requestReveal(spaceKey, item.id)
      const path = safeKbPath(item.url_path)
      if (path) setRestored((prev) => [...prev.filter((r) => r.id !== item.id), { id: item.id, title: item.title || t.untitled, path }])
    } catch (error) {
      notifyError(error, { operation: 'kb.restore', entityKey: item.short_id })
    }
  }

  const items = sortTrashNewestFirst(list.data?.items ?? [])
  let body
  if (list.isPending) {
    body = <KbHomeLoading />
  } else if (list.isError) {
    body = <ErrorState error={list.error} onRetry={() => void list.refetch()} context={{ operation: 'kb.trash' }} />
  } else if (items.length === 0) {
    body = (
      <EmptyState
        icon={<PixelIcon name="trash" size={EMPTY_ICON} />}
        title={t.emptyTitle}
        description={t.emptyBody}
      />
    )
  } else {
    body = (
      <ul aria-label={t.viewLabel} className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
        {items.map((item) => (
          <TrashRow key={item.delete_batch_id + item.id} item={item} spaceKey={spaceKey} canPurge={canPurge} disabled={restore.isPending} onRestore={(row) => void onRestore(row)} />
        ))}
      </ul>
    )
  }

  return (
    <KbHomeFrame compact={compact}>
      <section aria-label={local.regionLabel} className="flex flex-col gap-ay-16">
        {/* `spaceKey` comes from the decoded URL and `generatePath` does not encode: encode once. */}
        <Link
          to={kbSpacePath(encodeURIComponent(spaceKey))}
          className={cn(FOCUS_RING, 'inline-flex w-fit items-center gap-ay-4 rounded-ay-4 text-ay-sm text-ay-m hover:text-ay-t')}
        >
          <PixelIcon name="arrowleft" size={ICON} />
          {local.back}
        </Link>
        <MonoTitle size="2xl" cursor>
          {local.heading}
        </MonoTitle>
        {restored.length > 0 ? (
          <div role="status" className="flex flex-col gap-ay-4 text-ay-sm text-ay-m">
            {restored.map((r) => (
              <Link key={r.id} to={r.path} className={cn(FOCUS_RING, 'rounded-ay-4 text-ay-a underline')}>
                {r.title}
              </Link>
            ))}
          </div>
        ) : null}
        {body}
      </section>
    </KbHomeFrame>
  )
}

export default KbTrash
