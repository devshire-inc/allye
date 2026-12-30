import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Button,
  ErrorState,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  toast,
} from '@v2/ui'
import { safeKbPath } from '@/components/kb/kb-tree-utils'
import { kbStrings } from '@/lib/kb-strings'
import { useKbDialogs, type KbDialogRequest } from '../dialog-store'
import { runBulk, type BulkResult } from '../kb-bulk'
import { useCopyKbPage, useInvalidateKbSpace } from '../kb-dialog-queries'
import { useKbSpaceList } from '../kb-queries'
import { useKbShell } from '../kb-shell-context'
import { KB_COMPANY_KEY, KB_PERSONAL_KEY } from '../kb-sidebar-state'
import { kbCopyDialogError } from './errors'
import { KbNoticeSheet } from './KbNoticeSheet'
import { KbRadioList } from './KbRadioList'
import { kbDialogStrings } from './strings'
import { paneStrings } from '../pane-strings'
import { useKbWritableSpaces, type KbSpaceTarget } from './writable-spaces'

const t = kbStrings.personal
const s = kbDialogStrings.copy
/** Same bound as the quick switcher: never fan out an unbounded number of tree requests. */
const MAX_TARGETS = 30

interface CopyTarget {
  /** Key of the tree lookup. */
  key: string
  /** What the copy route receives: the space UUID, or `~me`. */
  space: string
  name: string
}

/**
 * "Copy to space..." (AC-04, v1 `KbCopyToSpaceDialog`): a copy at the top level of a space the caller can
 * write (`kb.copy.target`, the target's own tree capabilities); Personal is always a candidate. Nothing is
 * preselected, and copying a personal page to a shared space shows the sharing notice first (BR-08).
 */
export function KbCopyDialog({ request }: { request: Extract<KbDialogRequest, { kind: 'copy' }> }) {
  const { close, markCopied } = useKbDialogs()
  const navigate = useNavigate()
  // The open page's space stays a candidate when it belongs to another team (ALY-156 AC-18).
  const spaces = useKbSpaceList(useKbShell().spaceKey)
  const copy = useCopyKbPage()
  const invalidateSpace = useInvalidateKbSpace()
  const [selected, setSelected] = useState<string | null>(null)
  // Bulk Copy (ALY-161.5): several pages copy one by one; what is done stays done and a retry copies the rest.
  const pageIds = request.pageIds ?? [request.pageId]
  const many = pageIds.length > 1
  const [copiedIds, setCopiedIds] = useState<string[]>([])
  const [outcome, setOutcome] = useState<BulkResult | null>(null)
  const [running, setRunning] = useState(false)

  const candidates = useMemo<CopyTarget[]>(() => {
    const list: CopyTarget[] = []
    for (const space of spaces.data ?? []) {
      if (space.archived || space.capabilities?.read === false || space.space_kind === 'personal') continue
      list.push({
        key: space.key,
        space: space.id,
        name:
          space.space_kind === 'company' || space.key === KB_COMPANY_KEY
            ? kbStrings.sidebar.company
            : space.name || space.project_key || space.key,
      })
    }
    list.sort((a, b) => Number(b.key === KB_COMPANY_KEY) - Number(a.key === KB_COMPANY_KEY))
    list.splice(MAX_TARGETS - 1)
    list.push({ key: KB_PERSONAL_KEY, space: KB_PERSONAL_KEY, name: kbStrings.sidebar.personal })
    return list
  }, [spaces.data])
  const targets = useMemo<KbSpaceTarget[]>(
    () => (spaces.isSuccess ? candidates.map((target) => ({ key: target.key, gate: 'kb.copy.target' })) : []),
    [spaces.isSuccess, candidates],
  )
  const { probes, writable, loading } = useKbWritableSpaces(targets)
  const writableTargets = candidates.filter((target) => writable.includes(target.key))
  const chosen = writableTargets.find((target) => target.key === selected) ?? null
  const shares = request.personal && !!chosen && chosen.key !== KB_PERSONAL_KEY
  const singleError = useMemo(() => (copy.isError ? kbCopyDialogError(copy.error) : null), [copy.isError, copy.error])
  const bulkError = useMemo(() => (outcome?.failed[0] ? kbCopyDialogError(outcome.failed[0].error) : null), [outcome])
  const error = many ? bulkError : singleError
  const pending = many ? running : copy.isPending

  const submitMany = async () => {
    if (!chosen || running) return
    const rest = pageIds.filter((id) => !copiedIds.includes(id))
    setRunning(true)
    setOutcome(null)
    const result = await runBulk(rest, (page) =>
      copy.mutateAsync({ page, space: chosen.space, spaceKey: chosen.key, deferInvalidate: true }),
    )
    invalidateSpace(chosen.key)
    setRunning(false)
    const total = [...copiedIds, ...result.done]
    setCopiedIds(total)
    if (result.done.length > 0) markCopied(result.done)
    if (result.failed.length > 0) {
      setOutcome(result)
      return
    }
    toast.success(s.copied(total.length))
    close()
  }

  const submit = () => {
    if (many) return void submitMany()
    if (!chosen || copy.isPending) return
    copy.mutate(
      { page: request.pageId, space: chosen.space, spaceKey: chosen.key },
      {
        onSuccess: (result) => {
          markCopied([request.pageId])
          toast.success(t.copied)
          close()
          const path = safeKbPath(result.url_path)
          if (path) navigate(path)
        },
      },
    )
  }

  if (spaces.isError) {
    return <KbNoticeSheet title={t.dialogTitle} message={kbCopyDialogError(spaces.error).title} role="alert" onClose={close} />
  }
  const busy = spaces.isPending || loading

  return (
    <>
      {probes}
      <Sheet open onOpenChange={(open) => !open && !pending && close()}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{t.dialogTitle}</SheetTitle>
            <SheetDescription>{many ? s.description(pageIds.length) : t.dialogBody}</SheetDescription>
          </SheetHeader>
          {busy ? (
            <p role="status" className="text-ay-md text-ay-m">
              {t.loadingSpaces}
            </p>
          ) : writableTargets.length === 0 ? (
            <p role="status" className="text-ay-md text-ay-m">
              {t.noWritableSpaces}
            </p>
          ) : (
            <KbRadioList
              legend={t.targetLegend}
              options={writableTargets.map((target) => ({ value: target.key, label: target.name }))}
              value={chosen?.key ?? null}
              onChange={setSelected}
              disabled={pending}
            />
          )}
          {shares && chosen ? (
            <p role="status" className="rounded-ay-8 border border-ay-warn bg-ay-ws p-ay-8 text-ay-md text-ay-t">
              {t.sharedWarning(chosen.name)}
            </p>
          ) : null}
          {outcome ? (
            <p role="status" data-testid="kb-copy-result" className="m-ay-0 text-ay-sm text-ay-t2">
              {paneStrings.bulk.result(copiedIds.length, 'copied', outcome.failed.length, outcome.notRun.length, outcome.stoppedByRateLimit)}
            </p>
          ) : null}
          {error ? <ErrorState variant="inline" error={error} /> : null}
          <SheetFooter>
            <SheetClose asChild>
              <Button variant="ghost" disabled={pending}>
                {t.cancel}
              </Button>
            </SheetClose>
            <Button disabled={!chosen || busy} loading={pending} onClick={submit}>
              {pending ? t.copying : chosen ? t.confirmTo(chosen.name) : t.confirm}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </>
  )
}
