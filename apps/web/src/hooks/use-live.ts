import { useRef } from 'react'
import { useQuery, useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { liveService } from '@/services/live.service'
import type { LiveLogRow, LiveRun, LiveSnapshot } from '@/types/live.types'

/** The one cache key of the Live snapshot (patched in place by use-live-realtime). */
export const liveSnapshotKey = () => queryKeys.live.snapshot()

/** Events list cap, shared by server rows and client rows (ALY-205 BR-09). */
export const LIVE_MAX_LOG_ROWS = 50
/** Safety-net refetch while the Live session body is visible (ALY-215 BR-08). */
export const LIVE_SAFETY_POLL_MS = 10_000
/** Consecutive failed fetches after which the safety net stops until the next successful fetch. */
export const LIVE_SAFETY_POLL_MAX_ERRORS = 3
/** Statuses that stop the safety net at once (auth lost, forbidden, rate limited). */
const BACKOFF_STATUSES: readonly number[] = [401, 403, 429]
/** Floor of the remaining-time interval, so an overdue tick never spins while the tab is unfocused. */
const MIN_TICK_MS = 1000

/**
 * Kinds that only client code puts in `events` (ALY-215 BR-09 b). A row is a client row by its
 * kind alone, never by its id: a server event with id `tool:1` or `local:1` stays a server row.
 * Only the provisional `tool` rows (`live.tool`, ALY-215 BR-10): task moves are server history rows of kind
 * `task` since ALY-257 D-07, so the client no longer creates them (ALY-259 plan decision a).
 */
export const LIVE_CLIENT_ROW_KINDS: ReadonlySet<string> = new Set(['tool'])

export const isLiveClientRow = (row: LiveLogRow): boolean => LIVE_CLIENT_ROW_KINDS.has(row.kind)

/**
 * Keeps the cached trail (with its pushed phrases, ALY-264 D-02) of a source that still runs in the fetched snapshot
 * when the fetch carries no trail fields at all (`trail` absent: an older API, or a snapshot that does not serve
 * trails), as a delta without them does (D-09). A fetched trail, a null one included (Detailed Live off, a purge),
 * always wins; an ended run or a stopped subagent keeps nothing.
 */
function keepTrail(run: LiveRun, prev: LiveRun | undefined): LiveRun {
  if (!prev || run.endedAt) return run
  const prevSubs = new Map(prev.subagents.map((s) => [s.id, s]))
  let changed = false
  const subagents = run.subagents.map((sub) => {
    const trail = prevSubs.get(sub.id)?.trail
    if (sub.state !== 'running' || sub.trail !== undefined || trail == null) return sub
    changed = true
    return { ...sub, trail }
  })
  const keepRun = run.trail === undefined && prev.trail != null
  if (!changed && !keepRun) return run
  return { ...run, subagents, ...(keepRun ? { trail: prev.trail } : {}) }
}

const ms = (iso: string) => {
  const t = Date.parse(iso)
  return Number.isNaN(t) ? -Infinity : t
}

/**
 * The [BR-09] merge of a fetched snapshot over the cached one (pure, idempotent):
 * (a) a cached run whose `lastEventAt` is newer than the fetched one is kept whole (no regress), except
 *     for an authoritative fetch (resync, reconnect, down-poll): its job is to repair missed deltas, so
 *     the server wins for every run (patches bump `lastEventAt` from client-visible times the server
 *     run may not include, which would otherwise shield a stale run forever);
 * (b) client rows come from the cache, recognized by kind; every fetched row is a server row;
 * (c) server rows keep the server order, client rows are inserted by `at`, 50 rows in total;
 * (d) `serverTime` is the fetched one, so a fetch stays distinguishable from a patch;
 * (e) a fetch without trail fields keeps the cached trail of a source that still runs (`keepTrail`, ALY-264 D-09).
 */
export interface LiveMergeOptions {
  /** Resync, reconnect, down-poll: the server wins for every run; client rows are still merged. */
  authoritative?: boolean
}

export function mergeLiveSnapshot(
  cached: LiveSnapshot | undefined,
  fetched: LiveSnapshot,
  { authoritative = false }: LiveMergeOptions = {},
): LiveSnapshot {
  if (!cached) return fetched
  const cachedRuns = new Map(cached.runs.map((r) => [r.id, r]))
  const runs = fetched.runs.map((run) => {
    const prev = cachedRuns.get(run.id)
    if (!authoritative && prev && ms(prev.lastEventAt) > ms(run.lastEventAt)) return prev
    return keepTrail(run, prev)
  })

  const serverIds = new Set(fetched.events.map((e) => e.id))
  const clientRows = cached.events
    .filter((row) => isLiveClientRow(row) && !serverIds.has(row.id))
    .sort((a, b) => ms(b.at) - ms(a.at))

  const merged: LiveLogRow[] = []
  let c = 0
  for (const row of fetched.events) {
    while (c < clientRows.length && ms(clientRows[c].at) > ms(row.at)) merged.push(clientRows[c++])
    merged.push(row)
  }
  while (c < clientRows.length) merged.push(clientRows[c++])
  return { ...fetched, runs, events: merged.slice(0, LIVE_MAX_LOG_ROWS) }
}

// An authoritative refetch that joins a request already in flight (TanStack shares it) makes THAT
// response authoritative: the mark is taken by the next response to resolve.
const authoritativePending = new WeakMap<QueryClient, true>()

/** Marks the next resolving snapshot response of this client as authoritative (see LiveMergeOptions). */
export function markLiveFetchAuthoritative(queryClient: QueryClient): void {
  authoritativePending.set(queryClient, true)
}

/**
 * The query function of `useLive` and of every realtime refetch (ALY-215 D-16): fetches the snapshot
 * and merges it over the cache as it is WHEN THE RESPONSE RESOLVES, so a flush that landed during
 * the request survives. The 10 s poll and the unknown-run refetch keep no-regress; resync,
 * reconnect and the down-poll pass `authoritative`.
 */
export async function fetchLiveSnapshotMerged(
  queryClient: QueryClient,
  { authoritative = false }: LiveMergeOptions = {},
): Promise<LiveSnapshot> {
  const fetched = await liveService.getSnapshot()
  const marked = authoritativePending.delete(queryClient)
  return mergeLiveSnapshot(queryClient.getQueryData<LiveSnapshot>(liveSnapshotKey()), fetched, {
    authoritative: authoritative || marked,
  })
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const e = error as { status?: unknown; response?: { status?: unknown } }
  const status = e.response?.status ?? e.status
  return typeof status === 'number' ? status : undefined
}

export interface UseLiveOptions {
  /** The caller's visibility gate (not compact, session body on screen); runs are checked here. */
  pollWhileVisible?: boolean
  /**
   * A fixed poll interval in ms (ALY-254 connect dialog). When given it wins over the safety net; the
   * queryFn stays `fetchLiveSnapshotMerged`. Never polls in a hidden tab.
   */
  refetchInterval?: number
  /** Defaults to true; false reads the cache without fetching. */
  enabled?: boolean
}

interface PollState {
  /** `serverTime` of the last fetched snapshot seen (patches keep it, fetches change it). */
  serverTime: string | null
  /** `errorUpdateCount` at the last successful fetch: the difference is the consecutive error count. */
  errorsAtSuccess: number
  /** Local time of the last fetch start (any caller) or of the gate turning on; the next tick is 10 s later. */
  anchor: number
  on: boolean
}

/**
 * Live snapshot of the caller's own runs; no team in the key. With `pollWhileVisible` and at least
 * one run, refetches every 10 s while the tab is focused (TanStack focusManager), and stops after
 * 3 consecutive errors or a 401/403/429 until the next successful fetch (ALY-215 BR-08). The cache
 * is kept on a failed fetch.
 */
export function useLive({ pollWhileVisible = false, refetchInterval: fixedInterval, enabled = true }: UseLiveOptions = {}) {
  const queryClient = useQueryClient()
  const poll = useRef<PollState>({ serverTime: null, errorsAtSuccess: 0, anchor: 0, on: false })

  // TanStack re-evaluates this on every update of the query (fetches AND patches) and restarts its
  // interval each time, so it returns the time left until 10 s after the anchor, not a fixed 10 s.
  const refetchInterval = (query: Query<LiveSnapshot, Error, LiveSnapshot, ReturnType<typeof liveSnapshotKey>>) => {
    const p = poll.current
    const { data, error, errorUpdateCount, fetchStatus } = query.state
    const now = Date.now()
    if (data && data.serverTime !== p.serverTime) {
      p.serverTime = data.serverTime
      p.errorsAtSuccess = errorUpdateCount
    }
    if (fetchStatus === 'fetching') p.anchor = now
    if (!pollWhileVisible || !data || data.runs.length === 0) {
      p.on = false
      return false
    }
    if (!p.on) {
      p.on = true
      p.anchor = now
    }
    const errors = errorUpdateCount - p.errorsAtSuccess
    if (errors >= LIVE_SAFETY_POLL_MAX_ERRORS) return false
    if (errors > 0 && BACKOFF_STATUSES.includes(statusOf(error) ?? 0)) return false
    return Math.max(MIN_TICK_MS, p.anchor + LIVE_SAFETY_POLL_MS - now)
  }

  return useQuery({
    queryKey: liveSnapshotKey(),
    queryFn: () => fetchLiveSnapshotMerged(queryClient),
    refetchInterval: fixedInterval ?? refetchInterval,
    refetchIntervalInBackground: false,
    enabled,
  })
}
