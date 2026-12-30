import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { safeKbPath } from '@/components/kb/kb-tree-utils'
import { kbStrings } from '@/lib/kb-strings'
import type { KbIdListKind } from '@/lib/kb-local-prefs'
import { isDefinitiveNotFound } from './kb-home-state'
import { useKbForget, useKbPageEntry } from './kb-queries'
import { KB_ROW, KB_ROW_TOUCH } from './kb-sidebar-state'

const t = kbStrings.sidebar

/** A stored favourite or recent, resolved through the page API (K46 to K48, K81). `touch`: 52 px rows with a wrapping title (phone). */
export function KbPageEntry({ shortId, kind, touch = false }: { shortId: string; kind: KbIdListKind; touch?: boolean }) {
  const { data, error, isLoading } = useKbPageEntry(shortId)
  const forget = useKbForget()
  // Gone for good: a 404, or a page the cache still holds as trashed (deleted_at set): never listed (BR-02).
  const gone = isDefinitiveNotFound(error) || !!data?.deleted_at
  useEffect(() => {
    if (gone) forget(kind, shortId)
  }, [gone, forget, kind, shortId])

  // A page that is merely unreadable right now (403, 5xx) stays stored but is not shown.
  if (gone || (!data && !isLoading)) return null
  if (!data) return <li className="px-ay-8 text-ay-xs text-ay-m">{t.loadingEntry}</li>
  const href = safeKbPath(data.url_path)
  const title = data.title || t.untitled
  const rowClass = touch ? KB_ROW_TOUCH : KB_ROW
  return (
    <li>
      {href ? (
        <Link to={href} title={title} className={rowClass}>
          {title}
        </Link>
      ) : (
        <span className={rowClass}>{title}</span>
      )}
    </li>
  )
}
