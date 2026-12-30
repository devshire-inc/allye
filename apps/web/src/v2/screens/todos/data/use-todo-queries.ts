/**
 * Todos v2 read hooks (ALY-148.5): views, counts, Board status columns.
 *
 * Cache policy
 * - Every key is under ["todos", userId, ...] (queryKeys.todos.*). Queries are enabled only with a signed-in
 *   user; when the user changes (or logs out) every todo query of the previous user is removed. Nothing is
 *   persisted to storage.
 * - Data under the ["todos"] prefix is never a bare array (v1's optimistic updates map every array under it):
 *   views and status columns are infinite queries ({ pages, pageParams }), counts is an object.
 * - Polling (D-06, BR-07): only the counts endpoint, every 60 s while the tab is visible and not paused by a 429,
 *   plus on window focus. A views refetch happens only when the counts `version` changes (one request, first
 *   page only: NFR-02). The Todos screen must mount useTodoCounts() (it owns the polling); useTodoView only reads
 *   the same cache entry.
 * - A status move on the Board ignores `position` (the mutation slice decides; the server renumbers).
 * Errors are exposed raw: callers map them with toUserError.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query'
import { useAuth } from '@/contexts/auth.context'
import { queryKeys } from '@/lib/query-keys'
import { todoService } from '@/services/todo.service'
import type { TodoBucket, TodoFilterDto, TodoItem, TodoViewCounts, TodoViewPage, TodoViewParams } from '@/services/todo.service'
import { readLocalToday, useLocalToday } from './use-local-today'

export const COUNTS_POLL_MS = 60_000
export const VIEW_PAGE_SIZE = 200
export const LOGBOOK_PAGE_SIZE = 50
export const STATUS_PAGE_SIZE = 50
export const DEFAULT_RETRY_AFTER_S = 60
export const MAX_RETRY_AFTER_S = 3600
/** Focus/visibility never refetch counts that are fresher than this. */
export const WAKE_FLOOR_MS = 5_000

export type TodoViewFilters = Omit<TodoViewParams, 'today' | 'limit' | 'cursor'>
export type TodoStatusValue = 'pending' | 'in_progress' | 'completed' | 'cancelled'
export type TodoStatusFilters = Omit<TodoFilterDto, 'status' | 'limit' | 'offset' | 'order'>

/** Key builders the mutation slice reuses (all under ["todos", userId]). */
export const todoCacheKeys = {
  userAll: (userId: string) => queryKeys.todos.userAll(userId),
  counts: (userId: string, today: string) => queryKeys.todos.counts(userId, today),
  countsPrefix: (userId: string) => [...queryKeys.todos.userAll(userId), 'counts'] as const,
  viewsPrefix: (userId: string) => [...queryKeys.todos.userAll(userId), 'view'] as const,
  viewPrefix: (userId: string, bucket: string) => [...queryKeys.todos.userAll(userId), 'view', bucket] as const,
  view: (userId: string, bucket: string, filters: Record<string, unknown>) => queryKeys.todos.view(userId, bucket, filters),
  statusPrefix: (userId: string) => [...queryKeys.todos.userAll(userId), 'status'] as const,
  status: (userId: string, status: string, filters: Record<string, unknown>) => queryKeys.todos.status(userId, status, filters),
}

// ---------------------------------------------------------------- user isolation

const lastUser = new WeakMap<QueryClient, string | null>()

/** Drops every todo query that does not belong to `userId` (all of them when logged out). */
export function dropForeignTodoQueries(queryClient: QueryClient, userId: string | null): void {
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] === 'todos' && (userId === null || query.queryKey[1] !== userId),
  })
}

/** The signed-in user id, or null. Also clears todo data when the user changes (AC-10, BR-01). */
export function useTodoUserId(): string | null {
  const { user } = useAuth()
  const userId = user?.id ?? null
  const queryClient = useQueryClient()
  useEffect(() => {
    const had = lastUser.has(queryClient)
    const previous = lastUser.get(queryClient) ?? null
    lastUser.set(queryClient, userId)
    if (had && previous !== userId) dropForeignTodoQueries(queryClient, userId)
  }, [queryClient, userId])
  return userId
}

// ---------------------------------------------------------------- helpers

function statusOf(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status
}

/** One retry policy for every todo read: never retry a 4xx (429 and 400 included), at most one retry otherwise. */
export function todoRetry(failureCount: number, error: unknown): boolean {
  const status = statusOf(error)
  if (status !== undefined && status >= 400 && status < 500) return false
  return failureCount < 1
}

/** Seconds to pause polling after a 429: Retry-After, fallback 60, clamped to 1..3600. */
export function retryAfterSeconds(error: unknown): number {
  const raw = (error as { retryAfter?: unknown } | null)?.retryAfter
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : DEFAULT_RETRY_AFTER_S
  return Math.min(MAX_RETRY_AFTER_S, Math.max(1, Math.ceil(n)))
}

function dedupeById<T extends { id: string }>(lists: T[][]): T[] {
  const seen = new Map<string, T>()
  for (const list of lists) for (const item of list) if (!seen.has(item.id)) seen.set(item.id, item)
  return [...seen.values()]
}

/** Keeps only the first loaded page of the matching infinite queries, then refetches the active ones. */
async function refetchFirstPage(queryClient: QueryClient, queryKey: QueryKey, exact: boolean): Promise<void> {
  queryClient.setQueriesData<InfiniteData<unknown>>({ queryKey, exact }, (data) =>
    data && Array.isArray(data.pages) && data.pages.length > 1
      ? { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) }
      : data,
  )
  await queryClient.invalidateQueries({ queryKey, exact, refetchType: 'active' })
}

/**
 * After a move response with `renumbered: true` (AC-08): refetch the first page of every cached view of
 * the bucket (the stored positions changed server-side). One request per active view.
 */
export function refetchAfterRenumber(queryClient: QueryClient, userId: string, bucket: TodoBucket): Promise<void> {
  return refetchFirstPage(queryClient, todoCacheKeys.viewPrefix(userId, bucket), false)
}

// ---------------------------------------------------------------- counts

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden')
  useEffect(() => {
    const on = () => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', on)
    return () => document.removeEventListener('visibilitychange', on)
  }, [])
  return visible
}

function buildCountsOptions(userId: string | null, today: string, utcOffset: number) {
  return {
    queryKey: todoCacheKeys.counts(userId ?? '', today),
    queryFn: () => todoService.getCounts(today, utcOffset),
    enabled: userId !== null,
    staleTime: 10_000,
    retry: todoRetry,
    refetchOnWindowFocus: false,
  }
}

export interface UseTodoCountsResult {
  counts: TodoViewCounts | undefined
  version: string | undefined
  isLoading: boolean
  isError: boolean
  error: unknown
  refetch: () => Promise<unknown>
  /** True while polling is paused by a 429. */
  isPaused: boolean
}

export interface UseTodoCountsOptions {
  /** Default true. False stops the 60 s polling and the focus/visibility refetch; the first fetch and `refetch` still work. */
  live?: boolean
}

export function useTodoCounts({ live: liveOption = true }: UseTodoCountsOptions = {}): UseTodoCountsResult {
  const userId = useTodoUserId()
  const { today, utcOffset } = useLocalToday()
  const visible = useDocumentVisible()
  const live = visible && liveOption
  const [paused, setPaused] = useState(false)
  const pauseTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pausedRef = useRef(false)

  const options = buildCountsOptions(userId, today, utcOffset)
  const query = useQuery({
    ...options,
    refetchInterval: live && !paused ? COUNTS_POLL_MS : false,
    // Same user only: the sidebar keeps its numbers across the midnight key change, never across users.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === userId ? previous : undefined),
  })
  const { refetch: queryRefetch } = query
  const queryClient = useQueryClient()
  const dataKey = JSON.stringify(options.queryKey)
  const stateRef = useRef({ key: dataKey, today })
  stateRef.current = { key: dataKey, today }

  // A changed version marks every cached view and column stale (inactive ones refetch when mounted again).
  const version = query.isPlaceholderData ? undefined : query.data?.version
  const lastVersion = useRef<{ scope: string; version: string } | null>(null)
  useEffect(() => {
    if (version === undefined || userId === null) return
    const scope = `${userId}|${today}`
    const previous = lastVersion.current
    lastVersion.current = { scope, version }
    if (previous && previous.scope === scope && previous.version !== version) markTodoDataStale(queryClient, userId)
  }, [version, userId, today, queryClient])

  // The UTC offset changed mid-day (DST): refetch the counts once.
  const lastOffset = useRef(utcOffset)
  useEffect(() => {
    if (lastOffset.current === utcOffset) return
    lastOffset.current = utcOffset
    if (userId !== null) void queryRefetch({ cancelRefetch: false })
  }, [utcOffset, userId, queryRefetch])

  useEffect(() => {
    if (!query.error || statusOf(query.error) !== 429) return
    const seconds = retryAfterSeconds(query.error)
    if (pauseTimer.current !== undefined) clearTimeout(pauseTimer.current)
    pausedRef.current = true
    setPaused(true)
    pauseTimer.current = setTimeout(() => {
      pauseTimer.current = undefined
      pausedRef.current = false
      setPaused(false)
      void queryRefetch({ cancelRefetch: false })
    }, seconds * 1000)
    // errorUpdatedAt makes a repeated 429 re-arm the pause.
  }, [query.error, query.errorUpdatedAt, queryRefetch])

  useEffect(
    () => () => {
      if (pauseTimer.current !== undefined) clearTimeout(pauseTimer.current)
    },
    [],
  )

  // Window focus / tab visible: one deduplicated refetch (never while paused, never on a stale day).
  useEffect(() => {
    if (userId === null || !liveOption) return
    const wake = () => {
      if (document.visibilityState === 'hidden' || pausedRef.current) return
      if (readLocalToday().today !== today) return
      const state = queryClient.getQueryState(JSON.parse(stateRef.current.key) as QueryKey)
      if (state && Date.now() - state.dataUpdatedAt < WAKE_FLOOR_MS) return
      void queryRefetch({ cancelRefetch: false })
    }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('focus', wake)
    return () => {
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
    }
  }, [userId, today, liveOption, queryRefetch, queryClient])

  return {
    counts: query.data,
    version: query.data?.version,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
    isPaused: paused,
  }
}

// ---------------------------------------------------------------- version-driven refresh

/** Marks every cached view and Board column of the user stale without fetching (inactive ones refetch on mount). */
function markTodoDataStale(queryClient: QueryClient, userId: string): void {
  void queryClient.invalidateQueries({ queryKey: todoCacheKeys.viewsPrefix(userId), refetchType: 'none' })
  void queryClient.invalidateQueries({ queryKey: todoCacheKeys.statusPrefix(userId), refetchType: 'none' })
}

/**
 * Watches the counts `version` (passive reader: polling belongs to useTodoCounts). When it changes within the
 * same user and day, everything cached is marked stale and the active query `activeKey` refetches its first page.
 * The first version seen never triggers a refetch.
 */
function useRefetchOnVersionChange(userId: string | null, activeKey: QueryKey): void {
  const queryClient = useQueryClient()
  const { today, utcOffset } = useLocalToday()
  const { data } = useQuery({ ...buildCountsOptions(userId, today, utcOffset), refetchInterval: false })
  const version = data?.version
  const seen = useRef<{ scope: string; version: string } | null>(null)
  const keyString = JSON.stringify(activeKey)
  useEffect(() => {
    if (version === undefined || userId === null) return
    const scope = `${userId}|${today}`
    const previous = seen.current
    seen.current = { scope, version }
    if (previous && previous.scope === scope && previous.version !== version) {
      markTodoDataStale(queryClient, userId)
      void refetchFirstPage(queryClient, JSON.parse(keyString) as QueryKey, true)
    }
  }, [version, userId, today, queryClient, keyString])
}

/** Keeps the previous data across a `today` change of the same user, bucket and filters; never across users. */
function samePlaceholder<T>(userId: string | null, bucket: string, filters: Record<string, unknown>) {
  const wanted = JSON.stringify(filters)
  return (previous: T | undefined, previousQuery: { queryKey: QueryKey } | undefined): T | undefined => {
    const key = previousQuery?.queryKey
    if (!key || key[1] !== userId || key[3] !== bucket) return undefined
    const rest = { ...((key[4] ?? {}) as Record<string, unknown>) }
    delete rest.today
    return JSON.stringify(rest) === wanted ? previous : undefined
  }
}

// ---------------------------------------------------------------- views

export interface UseTodoViewResult {
  items: TodoItem[]
  isLoading: boolean
  isError: boolean
  error: unknown
  retry: () => Promise<unknown>
  loadMore: () => Promise<unknown>
  hasMore: boolean
  isLoadingMore: boolean
  isFetching: boolean
}

export function useTodoView(bucket: TodoBucket, filters: TodoViewFilters = {}): UseTodoViewResult {
  const userId = useTodoUserId()
  const { today } = useLocalToday()
  const limit = bucket === 'logbook' ? LOGBOOK_PAGE_SIZE : VIEW_PAGE_SIZE
  const queryKey = todoCacheKeys.view(userId ?? '', bucket, { ...filters, today })

  const query = useInfiniteQuery<TodoViewPage, Error, InfiniteData<TodoViewPage, string | undefined>, QueryKey, string | undefined>({
    queryKey,
    queryFn: ({ pageParam }) => todoService.getView(bucket, { ...filters, today, limit, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: userId !== null,
    staleTime: 30_000,
    retry: todoRetry,
    refetchOnWindowFocus: false,
    placeholderData: samePlaceholder<InfiniteData<TodoViewPage, string | undefined>>(userId, bucket, filters),
  })

  useRefetchOnVersionChange(userId, queryKey)

  const items = useMemo(() => dedupeById((query.data?.pages ?? []).map((p) => p.items)), [query.data])
  const { fetchNextPage, refetch } = query
  const loadMore = useCallback(() => fetchNextPage(), [fetchNextPage])
  const retry = useCallback(() => refetch(), [refetch])

  return {
    items,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    retry,
    loadMore,
    hasMore: query.hasNextPage,
    isLoadingMore: query.isFetchingNextPage,
    isFetching: query.isFetching,
  }
}

// ---------------------------------------------------------------- Board columns

export function useTodosByStatus(status: TodoStatusValue, filters: TodoStatusFilters = {}): UseTodoViewResult {
  const userId = useTodoUserId()
  const queryKey = todoCacheKeys.status(userId ?? '', status, filters)
  const query = useInfiniteQuery<TodoItem[], Error, InfiniteData<TodoItem[], number>, QueryKey, number>({
    queryKey,
    queryFn: ({ pageParam }) =>
      todoService.getTodos({ ...filters, status, order: 'position', limit: STATUS_PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.length >= STATUS_PAGE_SIZE ? all.length * STATUS_PAGE_SIZE : undefined),
    enabled: userId !== null,
    staleTime: 30_000,
    retry: todoRetry,
    refetchOnWindowFocus: false,
  })
  useRefetchOnVersionChange(userId, queryKey)
  const items = useMemo(() => dedupeById(query.data?.pages ?? []), [query.data])
  const { fetchNextPage, refetch } = query
  return {
    items,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    retry: useCallback(() => refetch(), [refetch]),
    loadMore: useCallback(() => fetchNextPage(), [fetchNextPage]),
    hasMore: query.hasNextPage,
    isLoadingMore: query.isFetchingNextPage,
    isFetching: query.isFetching,
  }
}
