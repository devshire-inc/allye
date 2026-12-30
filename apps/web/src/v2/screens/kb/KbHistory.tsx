import { useQueryClient } from '@tanstack/react-query'
import { formatDistanceToNow } from 'date-fns'
import { useRef, useState } from 'react'
import { useCan } from '@v2/access'
import { PixelIcon } from '@v2/assets'
import {
  Button,
  EmptyState,
  ErrorState,
  Pill,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Skeleton,
  toast,
  useConfirm,
} from '@v2/ui'
import { cn } from '@v2/ui/cn'
import { useKbUserName } from '@/hooks/use-kb'
import { kbStrings } from '@/lib/kb-strings'
import type { KbDiffItem, KbPage, KbVersionListItem } from '@/types/kb.types'
import { KB_DIFF_ITEM_CAP, KB_MAX_VERSION_PAGES, hasUnsavedEdits, loadRestoredPage, refreshRestoredPage, toggleVersion, useKbDiff, useKbVersions, useRestoreKbVersion } from './kb-history-state'
import { buildRawDiff, clipDiffText, fillTemplate, hasClippedText, isIdenticalDiff, KB_DIFF_TEXT_CAP } from './kb-diff'
import { useKbPageContext } from './kb-page-context'
import { useKbShell } from './kb-shell-context'

/**
 * The page history (ALY-73.7; AC-05, AC-14, BR-03, BR-09): a `Sheet` (right drawer at `md`, bottom sheet
 * below) opened by the page context (`historyOpen`; the dock action and the page menu call `openHistory`).
 * It lists the versions (cursor paging, as v1), compares any two through the server block diff (blocks or raw
 * Markdown, plain text only) and restores one. Restore is gated by `kb.page.history.restore` with the page's
 * own capabilities, asks through `useConfirm`, and a failure is ONE inline `ErrorState` in the sheet (the
 * mapped KB copy plus the server detail); success is one toast. The open editor session adopts the restored
 * copy through `session.adoptRemote` (it keeps unsaved edits); readers get the refreshed queries.
 *
 * The composition (ALY-73.11) mounts `<KbHistory />` once inside `KbPageContextProvider`.
 * Dropped from v1/prototype: nothing; the prototype History dock has no version list artboard, so the
 * sheet derives from the v2 Sheet and token scales.
 */

const h = kbStrings.history
const ICON = 16

const BLOCK_STYLE = {
  unchanged: 'border-ay-b text-ay-m',
  added: 'border-ay-g bg-ay-as',
  removed: 'border-ay-red bg-ay-rs',
  changed: 'border-ay-warn bg-ay-ws',
} as const satisfies Record<KbDiffItem['type'], string>

const PRE = 'm-ay-0 whitespace-pre-wrap break-words font-mono text-ay-sm text-ay-t'

function ClippedText({ text }: { text: string | null }) {
  const [full, setFull] = useState(false)
  const clipped = !full && (text ?? '').length > KB_DIFF_TEXT_CAP
  return (
    <>
      <pre className={PRE}>{clipDiffText(text, full)}</pre>
      {clipped ? (
        <Button variant="ghost" size="sm" onClick={() => setFull(true)}>
          {h.showFull}
        </Button>
      ) : null}
    </>
  )
}

function BlockDiff({ items }: { items: KbDiffItem[] }) {
  return (
    <section role="region" aria-label={h.diffRegion}>
      <ol className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
        {items.map((item, index) => (
          <li key={index} className={cn('flex flex-col gap-ay-4 rounded-ay-8 border p-ay-8 text-ay-sm', BLOCK_STYLE[item.type])}>
            <p className="m-ay-0 font-mono font-medium">{h.blockType[item.type]}</p>
            {item.type === 'unchanged' ? <p className="m-ay-0">{h.blockUnchangedBody}</p> : null}
            {item.type === 'changed' ? (
              <div className="grid gap-ay-8 md:grid-cols-2">
                <div>
                  <span className="text-ay-m">{h.blockBefore}</span>
                  <ClippedText text={item.from_text} />
                </div>
                <div>
                  <span className="text-ay-m">{h.blockAfter}</span>
                  <ClippedText text={item.text} />
                </div>
              </div>
            ) : null}
            {item.type === 'added' || item.type === 'removed' ? <ClippedText text={item.text} /> : null}
          </li>
        ))}
      </ol>
    </section>
  )
}

interface ComparePanelProps {
  pageId: string
  from: number
  to: number
  onClear: () => void
}

function ComparePanel({ pageId, from, to, onClear }: ComparePanelProps) {
  const [raw, setRaw] = useState(false)
  const [visible, setVisible] = useState(KB_DIFF_ITEM_CAP)
  const [rawFull, setRawFull] = useState(false)
  const diff = useKbDiff(pageId, from, to)
  const allItems = diff.data?.items ?? []
  const items = allItems.slice(0, visible)
  const hidden = allItems.length - items.length
  const identical = !!diff.data && isIdenticalDiff(allItems)
  const title = fillTemplate(h.compareTitle, { from, to })
  return (
    <section aria-label={title} className="flex flex-col gap-ay-8 border-t border-ay-b pt-ay-12">
      <div className="flex flex-wrap items-center justify-between gap-ay-8">
        <h3 className="m-ay-0 font-mono text-ay-base font-medium text-ay-t">{title}</h3>
        <div className="flex items-center gap-ay-8">
          <div role="group" aria-label={h.viewLabel} className="flex gap-ay-4">
            <Button variant={raw ? 'secondary' : 'primary'} size="sm" aria-pressed={!raw} onClick={() => setRaw(false)}>
              {h.viewBlocks}
            </Button>
            <Button variant={raw ? 'primary' : 'secondary'} size="sm" aria-pressed={raw} onClick={() => setRaw(true)}>
              {h.viewRaw}
            </Button>
          </div>
          <Button variant="ghost" size="sm" onClick={onClear}>
            {h.compareClear}
          </Button>
        </div>
      </div>
      {diff.isPending ? <p className="m-ay-0 text-ay-sm text-ay-m">{h.diffLoading}</p> : null}
      {diff.isError ? (
        <ErrorState variant="inline" error={diff.error} onRetry={() => void diff.refetch()} context={{ operation: 'kb.diff' }} />
      ) : null}
      {diff.data && identical ? <p className="m-ay-0 text-ay-sm text-ay-m">{h.diffNoChanges}</p> : null}
      {diff.data && !identical && !raw ? <BlockDiff items={items} /> : null}
      {diff.data && !identical && raw ? (
        <section role="region" aria-label={h.rawRegion} className="flex flex-col gap-ay-4">
          <pre className={cn(PRE, 'overflow-auto rounded-ay-8 bg-ay-r p-ay-8')}>{buildRawDiff(items, rawFull)}</pre>
          {!rawFull && hasClippedText(allItems) ? (
            <Button variant="ghost" size="sm" onClick={() => setRawFull(true)}>
              {h.showFull}
            </Button>
          ) : null}
        </section>
      ) : null}
      {diff.data && !identical && hidden > 0 ? (
        <Button variant="secondary" size="sm" onClick={() => setVisible((v) => v + KB_DIFF_ITEM_CAP)}>
          {fillTemplate(h.showMore, { n: hidden })}
        </Button>
      ) : null}
    </section>
  )
}

interface VersionRowProps {
  item: KbVersionListItem
  isCurrent: boolean
  selected: boolean
  canRestore: boolean
  busy: boolean
  onToggle: (version: number) => void
  onRestore: (item: KbVersionListItem) => void
}

function VersionRow({ item, isCurrent, selected, canRestore, busy, onToggle, onRestore }: VersionRowProps) {
  const name = useKbUserName(item.actor_id)
  const relative = formatDistanceToNow(new Date(item.last_save_at), { addSuffix: true })
  const absolute = new Date(item.last_save_at).toLocaleString()
  const redacted = !!item.redacted_at
  const mission = item.mission_ref ? fillTemplate(h.missionRef, { ref: item.mission_ref }) : null
  return (
    <li className="flex items-start gap-ay-12 rounded-ay-12 border border-ay-b bg-ay-p px-ay-12 py-ay-8">
      <input
        type="checkbox"
        className="mt-ay-4 h-ay-16 w-ay-16 shrink-0 accent-ay-a"
        checked={selected}
        aria-label={fillTemplate(h.selectLabel, { n: item.version })}
        onChange={() => onToggle(item.version)}
      />
      <div className="flex min-w-ay-0 flex-1 flex-col gap-ay-4">
        <div className="flex flex-wrap items-center gap-ay-8">
          <span className="font-mono text-ay-base font-medium text-ay-t">{fillTemplate(h.versionLabel, { n: item.version })}</span>
          {isCurrent ? (
            <Pill size="sm" tone="accent">
              {h.current}
            </Pill>
          ) : null}
          <Pill size="sm">{h.source[item.source]}</Pill>
          {mission ? (
            <span title={mission} className="min-w-ay-0 max-w-full truncate font-mono text-ay-xs text-ay-m">
              {mission}
            </span>
          ) : null}
          {redacted ? (
            <Pill size="sm" tone="red">
              {h.redacted}
            </Pill>
          ) : null}
        </div>
        <p className="m-ay-0 truncate text-ay-sm text-ay-t2">{item.title || h.untitled}</p>
        <p className="m-ay-0 break-words text-ay-xs text-ay-m">
          {fillTemplate(h.by, { name })}
          {item.actor_client ? (
            <span className="inline-block max-w-full truncate align-bottom" title={item.actor_client}>
              {` (${item.actor_client})`}
            </span>
          ) : null}
          {' · '}
          <time dateTime={item.last_save_at}>{relative}</time>
          {' · '}
          <span>{absolute}</span>
        </p>
        {item.restored_from !== null ? (
          <p className="m-ay-0 text-ay-xs text-ay-m">{fillTemplate(h.restoredFrom, { n: item.restored_from })}</p>
        ) : null}
      </div>
      {canRestore ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={redacted || busy}
          disabledReason={redacted ? fillTemplate(h.restoreRedactedLabel, { n: item.version }) : undefined}
          aria-label={fillTemplate(redacted ? h.restoreRedactedLabel : h.restoreLabel, { n: item.version })}
          leadingIcon={<PixelIcon name="refresh" size={ICON} />}
          onClick={() => onRestore(item)}
        >
          {h.restore}
        </Button>
      ) : null}
    </li>
  )
}

function VersionsLoading() {
  return (
    <div role="status" aria-label={h.loading} className="flex flex-col gap-ay-8">
      <Skeleton shape="block" />
      <Skeleton shape="block" />
      <Skeleton shape="block" />
    </div>
  )
}

interface KbHistorySheetProps {
  page: KbPage
}

function KbHistorySheet({ page }: KbHistorySheetProps) {
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const { spaceKey } = useKbShell()
  const { historyOpen, setHistoryOpen, saveState, session } = useKbPageContext()
  const canRestore = useCan('kb.page.history.restore', { kbCapabilities: page.capabilities })
  // Read at success time, not at click: the editor may have changed while the request ran.
  const saveStateRef = useRef(saveState)
  saveStateRef.current = saveState
  const sessionRef = useRef(session)
  sessionRef.current = session
  const [selected, setSelected] = useState<number[]>([])
  const [restoreError, setRestoreError] = useState<unknown>(null)
  const restore = useRestoreKbVersion(page.id)

  const versions = useKbVersions(page.id, historyOpen)
  const items = versions.data?.pages.flatMap((p) => p.items) ?? []
  const atLimit = (versions.data?.pages.length ?? 0) >= KB_MAX_VERSION_PAGES
  const newest = items[0]?.version
  const [from, to] = [...selected].sort((a, b) => a - b)

  const onRestore = async (item: KbVersionListItem) => {
    // The revision the user saw when the dialog opened, not a later one.
    const baseRevision = page.revision
    const unsaved = hasUnsavedEdits(saveStateRef.current)
    const body = fillTemplate(h.restoreBody, { n: item.version })
    const ok = await confirm({
      title: fillTemplate(h.restoreTitle, { n: item.version }),
      description: unsaved ? `${body} ${fillTemplate(h.restoreUnsavedWarning, { n: item.version })}` : body,
      confirmLabel: h.restoreConfirm,
      cancelLabel: h.restoreCancel,
    })
    if (!ok) return
    setRestoreError(null)
    try {
      const result = await restore.mutateAsync({ version: item.version, baseRevision })
      if (!result.created) toast.success(h.restoredNoChange)
      else toast.success(hasUnsavedEdits(saveStateRef.current) ? h.restoredWithUnsaved : h.restoredNotice)
      refreshRestoredPage(queryClient, page.id, spaceKey, item.title !== page.title)
      const fresh = await loadRestoredPage(queryClient, page.id)
      if (fresh) sessionRef.current?.adoptRemote({ revision: fresh.revision, content_md: fresh.content_md, title: fresh.title })
    } catch (error) {
      setRestoreError(error)
      // A stale revision means the page moved on: show the refusal and refresh the copies.
      if ((error as { code?: unknown } | null)?.code === 'KB_STALE_REVISION') refreshRestoredPage(queryClient, page.id, spaceKey, false)
    }
  }

  return (
    <Sheet open={historyOpen} onOpenChange={setHistoryOpen}>
      <SheetContent padded className="gap-ay-12">
        <SheetHeader>
          <SheetTitle>{h.title}</SheetTitle>
          <SheetDescription>{h.description}</SheetDescription>
        </SheetHeader>
        {restoreError ? (
          <ErrorState variant="inline" error={restoreError} context={{ operation: 'kb.restore', entityKey: page.short_id }} />
        ) : null}
        {versions.isPending ? <VersionsLoading /> : null}
        {versions.isError ? (
          <ErrorState variant="inline" error={versions.error} onRetry={() => void versions.refetch()} context={{ operation: 'kb.versions' }} />
        ) : null}
        {versions.isSuccess && items.length === 0 ? (
          <EmptyState icon={<PixelIcon name="history" size={ICON} />} title={h.empty} />
        ) : null}
        {items.length > 0 ? (
          <>
            <p className="m-ay-0 text-ay-xs text-ay-m">{h.compareHint}</p>
            <ul aria-label={h.listLabel} className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
              {items.map((item) => (
                <VersionRow
                  key={item.version}
                  item={item}
                  isCurrent={item.version === newest}
                  selected={selected.includes(item.version)}
                  canRestore={canRestore}
                  busy={restore.isPending}
                  onToggle={(version) => setSelected((prev) => toggleVersion(prev, version))}
                  onRestore={(row) => void onRestore(row)}
                />
              ))}
            </ul>
            {versions.hasNextPage && !atLimit ? (
              <Button variant="secondary" size="sm" loading={versions.isFetchingNextPage} onClick={() => void versions.fetchNextPage()}>
                {versions.isFetchingNextPage ? h.loadingMore : h.loadMore}
              </Button>
            ) : null}
            {versions.hasNextPage && atLimit ? (
              <p className="m-ay-0 text-ay-xs text-ay-m">{fillTemplate(h.versionsLimit, { n: items.length })}</p>
            ) : null}
          </>
        ) : null}
        {selected.length === 2 ? <ComparePanel pageId={page.id} from={from} to={to} onClear={() => setSelected([])} /> : null}
      </SheetContent>
    </Sheet>
  )
}

/** The history sheet of the open page; renders nothing without a readable page. */
export function KbHistory() {
  const { page } = useKbPageContext()
  const canRead = useCan('kb.page.read', { kbCapabilities: page?.capabilities })
  if (!page || !canRead) return null
  return <KbHistorySheet key={page.id} page={page} />
}
