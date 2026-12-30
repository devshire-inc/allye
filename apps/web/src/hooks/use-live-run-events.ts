import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { liveService } from '@/services/live.service'
import type { LiveEvent, LiveEventsPage, LiveSnapshot } from '@/types/live.types'

// Story of one Live run (ALY-259 D-50, BR-09): the events endpoint as an infinite query (newest page first,
// older pages through `nextBefore`) plus a per-run SSE tail that `use-live-realtime` appends `live.event` rows
// to. The two are merged by the pure `mergeTimeline` of the Live screen; pages are never refetched by an update.

/** Events per page (the endpoint default, ALY-257 D-08). */
export const LIVE_EVENTS_PAGE_SIZE = 50
/** Rows kept per run in the SSE tail; the oldest go first (the per-run server cap, ALY-257 D-09). */
export const LIVE_RUN_TAIL_MAX = 1000

const EMPTY_PAGES: readonly LiveEventsPage[] = []
const EMPTY_TAIL: readonly LiveEvent[] = []

export interface UseLiveRunEventsResult {
  /** Loaded pages, newest first. */
  pages: readonly LiveEventsPage[]
  /** `live.event` rows received since (any order; de-duplicated by the merge). */
  tail: readonly LiveEvent[]
  /** Status of the first page. */
  status: 'pending' | 'error' | 'success'
  error: unknown
  /** An older page exists (`nextBefore` of the last page). */
  hasOlder: boolean
  isFetchingOlder: boolean
  /** Error of the last older-page fetch; loaded pages stay. */
  olderError: unknown
  fetchOlder(): void
  /** Refetches after a first-page error. */
  retry(): void
  /** Fetches the older page again after it failed. */
  retryOlder(): void
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const e = error as { status?: unknown; response?: { status?: unknown } }
  const status = e.response?.status ?? e.status
  return typeof status === 'number' ? status : undefined
}

/** Client errors (404 RUN_NOT_FOUND, 400 INVALID_CURSOR, 429) and a refused request are final; others retry once. */
function shouldRetry(failureCount: number, error: unknown): boolean {
  const status = statusOf(error)
  if (status === undefined || (status >= 400 && status < 500)) return false
  return failureCount < 1
}

const fetchPage = (runId: string, before: string | null) => liveService.getRunEvents(runId, { before, limit: LIVE_EVENTS_PAGE_SIZE })

/**
 * Events of one run: the first page on mount, older pages on `fetchOlder()`. Never refetched on window focus or
 * staleness (live updates reach the tail instead); a session switch is a new key. A null run fetches nothing.
 */
export function useLiveRunEvents(runId: string | null): UseLiveRunEventsResult {
  const queryClient = useQueryClient()
  const enabled = runId !== null
  const id = runId ?? ''
  const events = useInfiniteQuery({
    queryKey: queryKeys.live.runEvents(id),
    queryFn: ({ pageParam }) => fetchPage(id, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last: LiveEventsPage) => last.nextBefore ?? undefined,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: shouldRetry,
    enabled,
  })
  const tail = useQuery({
    queryKey: queryKeys.live.runTail(id),
    // Cache only: rows are written by `appendLiveRunEvent`; a refetch keeps whatever is there.
    queryFn: () => queryClient.getQueryData<LiveEvent[]>(queryKeys.live.runTail(id)) ?? [],
    initialData: [] as LiveEvent[],
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    enabled,
  })

  // A failed older page puts the whole query in `error`; the loaded pages stay, so the first page is a success.
  const olderFailed = events.isFetchNextPageError
  const status = olderFailed && events.data !== undefined ? 'success' : events.status
  return {
    pages: events.data?.pages ?? EMPTY_PAGES,
    tail: tail.data ?? EMPTY_TAIL,
    status,
    error: status === 'error' ? events.error : null,
    hasOlder: events.hasNextPage,
    isFetchingOlder: events.isFetchingNextPage,
    olderError: olderFailed ? events.error : null,
    fetchOlder: () => {
      if (events.hasNextPage && !events.isFetchingNextPage) void events.fetchNextPage()
    },
    retry: () => void events.refetch(),
    retryOlder: () => {
      if (!events.isFetchingNextPage) void events.fetchNextPage()
    },
  }
}

const hasEventsQuery = (queryClient: QueryClient, runId: string) =>
  queryClient.getQueryCache().find({ queryKey: queryKeys.live.runEvents(runId), exact: true }) !== undefined

/** Adds rows to a run's tail: de-duplicated by id, the newest LIVE_RUN_TAIL_MAX kept. */
function appendToTail(queryClient: QueryClient, runId: string, rows: readonly LiveEvent[]): void {
  queryClient.setQueryData<LiveEvent[]>(queryKeys.live.runTail(runId), (old) => {
    const current = old ?? []
    const ids = new Set(current.map((e) => e.id))
    const fresh = rows.filter((e) => {
      if (ids.has(e.id)) return false
      ids.add(e.id)
      return true
    })
    if (fresh.length === 0 && old !== undefined) return old
    const next = [...current, ...fresh]
    return next.length > LIVE_RUN_TAIL_MAX ? next.slice(next.length - LIVE_RUN_TAIL_MAX) : next
  })
}

/**
 * Appends one `live.event` row to its run's tail, only when that run's events query exists in the cache (the
 * timeline of that run was opened); otherwise nothing is written.
 */
export function appendLiveRunEvent(queryClient: QueryClient, event: LiveEvent): void {
  if (typeof event.runId !== 'string' || !hasEventsQuery(queryClient, event.runId)) return
  appendToTail(queryClient, event.runId, [event])
}

/** Run ids of the events queries in the cache. */
function cachedRunIds(queryClient: QueryClient): string[] {
  const prefix = queryKeys.live.runEventsAll()
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: prefix })
    .map((q) => q.queryKey[prefix.length])
    .filter((id): id is string => typeof id === 'string' && id !== '')
}

/**
 * Puts the `steps[]`, run trail and run binding of a fresh head page on the newest loaded page (ALY-264 D-05: the step list is
 * the whole run's, so the latest read wins); its events, cursor and the older pages stay as they are. A head
 * without `steps` (an older API) changes nothing.
 */
function refreshSteps(queryClient: QueryClient, runId: string, head: LiveEventsPage): void {
  if (head.steps === undefined) return
  queryClient.setQueryData<InfiniteData<LiveEventsPage, string | null>>(queryKeys.live.runEvents(runId), (old) => {
    if (!old || old.pages.length === 0) return old
    const [newest, ...older] = old.pages
    const page: LiveEventsPage = { ...newest, steps: head.steps }
    if (head.runTrail !== undefined) page.runTrail = head.runTrail
    if (head.runBinding !== undefined) page.runBinding = head.runBinding
    return { ...old, pages: [page, ...older] }
  })
}

/**
 * Fetches the first page of a run (or of every run with an events query) into its tail: after `live.resync`, an
 * SSE reconnect, or a `live.spec.progress` without its task row. The loaded pages keep their events (only their
 * step list is refreshed, see `refreshSteps`); errors are swallowed (the next trigger retries). A run without an
 * events query is skipped.
 */
export async function refreshLiveRunEventsHead(queryClient: QueryClient, runId?: string): Promise<void> {
  const ids = runId === undefined ? cachedRunIds(queryClient) : hasEventsQuery(queryClient, runId) ? [runId] : []
  await Promise.all(
    ids.map(async (id) => {
      try {
        const head = await fetchPage(id, null)
        if (!hasEventsQuery(queryClient, id)) return
        appendToTail(queryClient, id, head.events)
        refreshSteps(queryClient, id, head)
      } catch {
        // Swallowed: the timeline keeps its rows.
      }
    }),
  )
}

/**
 * Drops every run's pages (and their `steps[]`) and tail and nulls the trails (`trail`, ALY-264 D-06, D-12: the
 * stored and pushed phrases) of every run and subagent in the snapshot (ALY-259 AC-26): called when Detailed Live is
 * toggled, so no text of the previous setting stays. `stateFlips` and `pr` are metadata and stay.
 */
export function resetLiveRunEvents(queryClient: QueryClient): void {
  queryClient.removeQueries({ queryKey: queryKeys.live.runEventsAll() })
  queryClient.removeQueries({ queryKey: queryKeys.live.runTailAll() })
  queryClient.setQueryData<LiveSnapshot>(queryKeys.live.snapshot(), (old) =>
    old
      ? {
          ...old,
          runs: old.runs.map((run) => ({
            ...run,
            ...(run.trail != null ? { trail: null } : {}),
            subagents: run.subagents.map((sub) => (sub.trail == null ? sub : { ...sub, trail: null })),
          })),
        }
      : old,
  )
}
