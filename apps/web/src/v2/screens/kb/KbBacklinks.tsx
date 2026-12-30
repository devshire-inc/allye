import { useInfiniteQuery, useQueries } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, ErrorState, Skeleton } from '@v2/ui'
import { extractKbOutgoing, type KbPageLinkRef } from '@/components/kb/editor/page-links'
import { kbStrings } from '@/lib/kb-strings'
import { queryKeys } from '@/lib/query-keys'
import { specPath } from '@/lib/projects/routes'
import { kbService } from '@/services/kb.service'
import { specService } from '@/services/spec.service'
import type { KbPage } from '@/types/kb.types'
import { KB_BACKLINKS_LIMIT, KB_LINKS_PAGE_SIZE, kbPageLinkTo, kbResolvePathFor } from './kb-rail-state'

const r = kbStrings.rail

const SECTION_TITLE = 'mb-ay-6 font-mono text-ay-xs uppercase tracking-wider text-ay-m'
const EMPTY = 'text-ay-sm text-ay-m'
const ROW_LINK = 'block truncate text-ay-md text-ay-t hover:underline'

function SpecMentions({ keys }: { keys: string[] }) {
  const results = useQueries({
    queries: keys.map((key) => ({
      queryKey: queryKeys.specs.detail(key),
      queryFn: () => specService.get(key),
      retry: false,
      staleTime: 60_000,
    })),
  })
  if (keys.length === 0) return <p className={EMPTY}>{r.links.specsEmpty}</p>
  return (
    <ul aria-label={r.links.specsList} className="flex flex-col gap-ay-4">
      {keys.map((key, index) => {
        const spec = results[index]?.data
        // Unresolved (unknown, unreadable, still loading): the key as plain text, no link.
        if (!spec || spec.key !== key) {
          return (
            <li key={key} className="text-ay-md text-ay-t2">
              {key}
            </li>
          )
        }
        return (
          <li key={key} className="text-ay-md">
            <Link
              to={specPath(key.split('-')[0], key)}
              aria-label={r.links.openSpec(key)}
              className="inline-flex max-w-full items-center gap-ay-6 rounded-ay-8 border border-ay-b bg-ay-p px-ay-8 py-ay-2 hover:bg-ay-r"
            >
              <span className="font-mono text-ay-t">{key}</span>
              <span className="truncate text-ay-m">{spec.title}</span>
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

function LinkedPages({ refs }: { refs: KbPageLinkRef[] }) {
  const results = useQueries({
    queries: refs.map((ref) => ({
      queryKey: queryKeys.kb.resolved(kbResolvePathFor(ref.shortId)),
      queryFn: () => kbService.resolvePage(kbResolvePathFor(ref.shortId)),
      retry: false,
      staleTime: 60_000,
    })),
  })
  if (refs.length === 0) return <p className={EMPTY}>{r.links.pagesEmpty}</p>
  return (
    <ul aria-label={r.links.pagesList} className="flex flex-col gap-ay-4">
      {refs.map((ref, index) => {
        const page = results[index]?.data
        const target = page ? kbPageLinkTo(page.url_path, ref.fragment) : null
        const key = `${ref.shortId}#${ref.fragment ?? ''}`
        if (!page || !target) {
          // Unresolved, unreadable or hostile: non-revealing (the short id while loading, a notice after).
          return (
            <li key={key} className="text-ay-md text-ay-m">
              {results[index]?.isError ? r.links.unavailablePage : ref.shortId}
            </li>
          )
        }
        const title = page.title || kbStrings.shell.untitled
        return (
          <li key={key} className="text-ay-md">
            <Link to={target} aria-label={r.links.openPage(title)} className={ROW_LINK}>
              {title}
              {ref.fragment ? <span className="text-ay-m"> #{ref.fragment}</span> : null}
            </Link>
          </li>
        )
      })}
    </ul>
  )
}

/** Pages that link to this page, newest first by the API, 25 at a time (v1). */
function Backlinks({ pageId }: { pageId: string }) {
  const query = useInfiniteQuery({
    queryKey: [...queryKeys.kb.backlinks(pageId), 'list'],
    queryFn: ({ pageParam }) =>
      kbService.backlinks(pageId, { limit: KB_BACKLINKS_LIMIT, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    retry: false,
  })
  const items = query.data?.pages.flatMap((p) => p.items) ?? []
  if (query.isLoading) {
    return (
      <div role="status" aria-label={r.links.loading} className="flex flex-col gap-ay-8">
        <Skeleton shape="block" />
        <Skeleton shape="block" />
      </div>
    )
  }
  if (query.isError) {
    return <ErrorState variant="inline" error={query.error} onRetry={() => void query.refetch()} context={{ operation: 'kb.backlinks' }} />
  }
  if (items.length === 0) return <p className={EMPTY}>{r.links.backlinksEmpty}</p>
  return (
    <div className="flex flex-col gap-ay-8">
      <ul aria-label={r.links.backlinksList} className="flex flex-col gap-ay-8">
        {items.map((item) => {
          const target = kbPageLinkTo(item.url_path)
          const title = item.title || kbStrings.shell.untitled
          return (
            <li key={item.id} className="rounded-ay-12 border border-ay-b bg-ay-p p-ay-10">
              {target ? (
                <Link to={target} aria-label={r.links.openPage(title)} className={ROW_LINK}>
                  {title}
                </Link>
              ) : (
                <span className="block truncate text-ay-md text-ay-t">{title}</span>
              )}
              {item.snippet ? <p className="mt-ay-2 break-words text-ay-sm text-ay-m">{item.snippet}</p> : null}
            </li>
          )
        })}
      </ul>
      {query.hasNextPage ? (
        <Button variant="secondary" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {r.links.loadMore}
        </Button>
      ) : null}
    </div>
  )
}

function ShowMore({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  if (shown >= total) return null
  return (
    <Button variant="ghost" size="sm" onClick={onMore}>
      {r.links.showMore}
    </Button>
  )
}

/**
 * Links tab: specs and pages mentioned by this page (from its markdown, resolved lazily, first 10 each) and
 * the pages that link here. Link targets come only from `specPath` and `kbPageLinkTo` (`safeKbPath`);
 * titles and snippets are text.
 */
export function KbLinksPanel({ page }: { page: KbPage }) {
  const outgoing = useMemo(() => extractKbOutgoing(page.content_md), [page.content_md])
  const [specLimit, setSpecLimit] = useState(KB_LINKS_PAGE_SIZE)
  const [pageLimit, setPageLimit] = useState(KB_LINKS_PAGE_SIZE)
  return (
    <div className="flex flex-col gap-ay-16">
      <section aria-labelledby="kb-rail-specs">
        <h3 id="kb-rail-specs" className={SECTION_TITLE}>
          {r.links.specsTitle}
        </h3>
        <SpecMentions keys={outgoing.specKeys.slice(0, specLimit)} />
        <ShowMore shown={specLimit} total={outgoing.specKeys.length} onMore={() => setSpecLimit((n) => n + KB_LINKS_PAGE_SIZE)} />
      </section>
      <section aria-labelledby="kb-rail-pages">
        <h3 id="kb-rail-pages" className={SECTION_TITLE}>
          {r.links.pagesTitle}
        </h3>
        <LinkedPages refs={outgoing.pages.slice(0, pageLimit)} />
        <ShowMore shown={pageLimit} total={outgoing.pages.length} onMore={() => setPageLimit((n) => n + KB_LINKS_PAGE_SIZE)} />
      </section>
      <section aria-labelledby="kb-rail-backlinks">
        <h3 id="kb-rail-backlinks" className={SECTION_TITLE}>
          {r.links.backlinksTitle}
        </h3>
        <Backlinks pageId={page.id} />
      </section>
    </div>
  )
}
