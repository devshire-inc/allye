import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { useKbUserName } from '@/hooks/use-kb'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import { kbService } from '@/services/kb.service'
import type { KbPage } from '@/types/kb.types'
import { kbPageLinkTo, kbResolvePathFor } from './kb-rail-state'

const r = kbStrings.rail

const ROW = 'flex gap-ay-12'
const DT = 'w-ay-panel-label shrink-0 text-ay-m'
const DD = 'min-w-0 flex-1 truncate'

const formatTime = (iso: string) => {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

function CopiedFromRow({ copiedFrom }: { copiedFrom: NonNullable<KbPage['copied_from']> }) {
  const path = kbResolvePathFor(copiedFrom.short_id)
  const { data } = useQuery({
    queryKey: queryKeys.kb.resolved(path),
    queryFn: () => kbService.resolvePage(path),
    retry: false,
  })
  // Only when readable: an unreadable or unknown source shows no row at all (non-revealing).
  if (!data) return null
  const target = kbPageLinkTo(data.url_path)
  const title = data.title || kbStrings.shell.untitled
  return (
    <div className={ROW}>
        <dt className={DT}>{r.info.copiedFrom}</dt>
        <dd className={DD}>
          {target ? (
            <Link to={target} className="hover:underline">
              {title}
            </Link>
          ) : (
            title
          )}
        </dd>
    </div>
  )
}

/**
 * Info tab: people, times, version, revision and the source of the latest version, plus where the page was
 * copied from when that page is readable. The source row is omitted when the versions list is
 * unavailable or names an unknown source (the failure is not worth a second surface).
 */
export function KbPageInfo({ page }: { page: KbPage }) {
  const createdBy = useKbUserName(page.created_by)
  const updatedBy = useKbUserName(page.updated_by)
  const latest = useQuery({
    queryKey: [...queryKeys.kb.versions(page.id), 'latest'],
    queryFn: () => kbService.versions(page.id, { limit: 1 }),
    retry: false,
  })
  // The list is newest first; the highest version is taken anyway so a different order cannot show the
  // wrong source.
  const newest = (latest.data?.items ?? []).reduce<{ version: number; source: string } | null>(
    (best, item) => (!best || item.version > best.version ? item : best),
    null,
  )
  const source = newest?.source
  const sourceLabel =
    source && Object.hasOwn(r.info.sourceName, source) ? r.info.sourceName[source as keyof typeof r.info.sourceName] : null
  return (
    <dl aria-label={r.info.label} className="flex flex-col gap-ay-8 text-ay-md text-ay-t">
      <div className={ROW}>
        <dt className={DT}>{r.info.createdBy}</dt>
        <dd className={DD}>{createdBy}</dd>
      </div>
      <div className={ROW}>
        <dt className={DT}>{r.info.created}</dt>
        <dd className={DD}>
          <time dateTime={page.created_at}>{formatTime(page.created_at)}</time>
        </dd>
      </div>
      <div className={ROW}>
        <dt className={DT}>{r.info.updatedBy}</dt>
        <dd className={DD}>{updatedBy}</dd>
      </div>
      <div className={ROW}>
        <dt className={DT}>{r.info.updated}</dt>
        <dd className={DD}>
          <time dateTime={page.updated_at}>{formatTime(page.updated_at)}</time>
        </dd>
      </div>
      <div className={ROW}>
        <dt className={DT}>{r.info.version}</dt>
        <dd className={DD}>{page.version}</dd>
      </div>
      <div className={ROW}>
        <dt className={DT}>{r.info.revision}</dt>
        <dd className={DD}>{page.revision}</dd>
      </div>
      {sourceLabel ? (
        <div className={ROW}>
          <dt className={DT}>{r.info.source}</dt>
            <dd className={DD}>{sourceLabel}</dd>
        </div>
      ) : null}
      {page.copied_from ? <CopiedFromRow copiedFrom={page.copied_from} /> : null}
    </dl>
  )
}
