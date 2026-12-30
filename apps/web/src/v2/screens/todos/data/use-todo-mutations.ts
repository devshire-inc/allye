/**
 * Todos v2 mutation hooks (ALY-148.6): optimistic, with rollback and a final invalidation (AC-09, BR-05).
 *
 * Policy shared by every mutation
 * - Scope: only ["todos", userId, ...] of the signed-in user is read or written (views, Board columns,
 *   counts, detail). Other users' keys are never touched. Data written is always an infinite-query object,
 *   the counts object or a single todo, never a bare array (v1 maps arrays under ["todos"]).
 * - onMutate: guard, cancel the user's in-flight todo queries, snapshot them, apply the optimistic change.
 *   onError: restore the snapshot exactly. onSettled: invalidate the user's todo queries and the v1 lists.
 * - A changed todo moves between cached views by the same bucket rule as the API (classifyTodo) and
 *   updates the counts by the difference of its contribution. An insert that cannot be placed with
 *   certainty (more pages to load, unknown filter) is skipped; the final invalidation brings it.
 * - Concurrency: all todo mutations share one mutationKey. The snapshot is restored on error, and the settle
 *   invalidation runs, only when the failing/settling mutation is the last one pending; otherwise a restore would
 *   clobber the optimistic state of a sibling. The last settle's invalidation converges the cache to the server.
 * - Temp ids (optimistic create / checklist add) never reach the API: a dependent mutation awaits the pending
 *   create/add and uses the real id; if the create failed it rejects with TodoCreateFailedError without a request.
 * - A late callback after a user switch writes and invalidates nothing (BR-01) and never recreates a removed query.
 * - Errors are rethrown raw (callers use toUserError; 429 carries `retryAfter`). No retries. No copy built here
 *   except the typed client-side error of a closed todo move.
 */
import { useRef } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { InfiniteData, QueryClient, QueryKey, UseMutationResult } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { todoService } from '@/services/todo.service'
import type {
  CreateTodoItemDto,
  TodoBucket,
  TodoChecklistItem,
  TodoItem,
  TodoMoveResult,
  TodoViewCounts,
  TodoViewPage,
  UpdateTodoItemDto,
} from '@/services/todo.service'
import { PRIORITY_RANK } from '../model/constants'
import { classifyTodo, localIsoDate, scheduledDay, todayGroupOf } from '../model/classify'
import { readLocalToday } from './use-local-today'
import { refetchAfterRenumber, todoCacheKeys, useTodoUserId } from './use-todo-queries'

// ---------------------------------------------------------------- public types

export type TodoPriority = TodoItem['priority']
export type TodoStatus = TodoItem['status']

export interface CreateTodoInput {
  title: string
  /** YYYY-MM-DD; absent or null means Someday. */
  scheduledFor?: string | null
  priority?: TodoPriority
  /** Initial status (the composer, ALY-149.8); absent means pending. */
  status?: TodoStatus
  /** One of the 8 categories (the composer); absent means none. */
  category?: string
  tags?: string[]
  specKey?: string | null
  /** Todo body; `notes` is an alias. */
  content?: string
  notes?: string
}

export interface EditTodoInput {
  id: string
  title?: string
  /** The notes (todo body). */
  content?: string
  /** null clears the category (the API takes an empty string). */
  category?: string | null
}

export interface MoveTodoInput {
  id: string
  beforeId?: string
  afterId?: string
}

export interface ChecklistMoveInput {
  todoId: string
  itemId: string
  beforeId?: string
  afterId?: string
}

/** Thrown client-side (no API call) when a completed or cancelled todo is moved. Same code as the API's 409. */
export class TodoClosedMoveError extends Error {
  readonly code = 'TODO_CLOSED'
  constructor(message = 'Reopen the todo before moving it.') {
    super(message)
    this.name = 'TodoClosedMoveError'
  }
}

/** Thrown (no API call) by a mutation that depends on a todo/checklist item whose optimistic create failed. */
export class TodoCreateFailedError extends Error {
  readonly code = 'TODO_CREATE_FAILED'
  constructor(readonly cause?: unknown) {
    super('The item this action depends on could not be created.')
    this.name = 'TodoCreateFailedError'
  }
}

// temp id -> promise of the real id (kept after settling so stale temp ids still resolve)
const tempRegistry = new Map<string, Promise<string>>()
interface Deferred {
  resolve: (id: string) => void
  reject: (error: unknown) => void
}
function registerTemp(tempId: string): Deferred {
  let resolve!: (id: string) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<string>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => undefined)
  tempRegistry.set(tempId, promise)
  return { resolve, reject: (e) => reject(new TodoCreateFailedError(e)) }
}
/** The real id behind a possibly temporary id (waits for the pending create). */
async function realId(id: string): Promise<string> {
  const pending = tempRegistry.get(id)
  return pending ? pending : id
}
const realIdOpt = (id: string | undefined) => (id === undefined ? Promise.resolve(undefined) : realId(id))

/** Cache key of a todo detail (data: TodoItem with `checklist`). Screens read it with useQuery. */
export function todoDetailKey(userId: string, id: string): QueryKey {
  return [...todoCacheKeys.userAll(userId), 'detail', id]
}

// ---------------------------------------------------------------- cache plumbing

type ViewData = InfiniteData<TodoViewPage, unknown>
type StatusData = InfiniteData<TodoItem[], unknown>
type Snapshot = Array<[QueryKey, unknown]>
type Match = 'yes' | 'no' | 'unknown'
type Filters = Record<string, unknown> | undefined

interface Ctx {
  qc: QueryClient
  userId: string
  snapshot: Snapshot
  /** False once the signed-in user is no longer the one that started the mutation. */
  alive: () => boolean
}

const MUTATION_KEY = ['todos-v2', 'mutation'] as const

let tempCounter = 0
const newTempId = () => `temp-${Date.now().toString(36)}-${++tempCounter}`

function takeSnapshot(qc: QueryClient, userId: string): Snapshot {
  return qc.getQueriesData({ queryKey: todoCacheKeys.userAll(userId) }) as Snapshot
}

/** setQueryData that never creates a query (a removed one stays removed). */
function put(qc: QueryClient, key: QueryKey, data: unknown): void {
  if (qc.getQueryCache().find({ queryKey: key, exact: true })) qc.setQueryData(key, data)
}

function restore(qc: QueryClient, snapshot: Snapshot): void {
  for (const [key, data] of snapshot) if (data !== undefined) put(qc, key, data)
}

function invalidateOnSettle(qc: QueryClient, userId: string): void {
  void qc.invalidateQueries({ queryKey: todoCacheKeys.userAll(userId) })
  // v1 lists, stats and details live under the same prefix (their data is arrays/objects v1 owns).
  void qc.invalidateQueries({ queryKey: queryKeys.todos.lists() })
  void qc.invalidateQueries({ queryKey: queryKeys.todos.stats() })
  void qc.invalidateQueries({ queryKey: [...queryKeys.todos.all, 'detail'] })
}

function isInfinite(data: unknown): data is { pages: unknown[]; pageParams: unknown[] } {
  return typeof data === 'object' && data !== null && Array.isArray((data as { pages?: unknown }).pages)
}

function findTodo(snapshot: Snapshot, id: string): TodoItem | undefined {
  let found: TodoItem | undefined
  for (const [key, data] of snapshot) {
    if (key[2] === 'detail') {
      if (data && (data as TodoItem).id === id) return data as TodoItem
      continue
    }
    if (key[2] !== 'view' && key[2] !== 'status') continue
    if (!isInfinite(data)) continue
    for (const page of data.pages) {
      const items = Array.isArray(page) ? (page as TodoItem[]) : ((page as TodoViewPage).items ?? [])
      const hit = items.find((i) => i.id === id)
      if (hit && !found) found = hit
    }
  }
  return found
}

// ---------------------------------------------------------------- filters, order

function matchFilters(todo: TodoItem, filters: Filters): Match {
  let result: Match = 'yes'
  for (const [k, v] of Object.entries(filters ?? {})) {
    if (v === undefined || v === null || v === '') continue
    switch (k) {
      case 'today':
      case 'sort':
      case 'limit':
      case 'offset':
      case 'order':
      case 'cursor':
      case 'status':
        break
      case 'priority':
        if (todo.priority !== v) return 'no'
        break
      case 'category':
        if (todo.category !== v) return 'no'
        break
      case 'tag':
        if (!(todo.tags ?? []).some((t) => t.toLowerCase() === String(v).toLowerCase())) return 'no'
        break
      case 'q':
      case 'search': {
        const needle = String(v).toLowerCase()
        if (!`${todo.title}\n${todo.content ?? ''}`.toLowerCase().includes(needle)) return 'no'
        break
      }
      case 'spec': {
        const spec = todo.spec
        if (!spec) return 'no'
        if (spec.state === 'ok') {
          if (spec.key.toUpperCase() !== String(v).toUpperCase()) return 'no'
        } else result = 'unknown'
        break
      }
      default:
        result = 'unknown'
    }
  }
  return result
}

const cmp = (a: number | string, b: number | string): number => (a === b ? 0 : a < b ? -1 : 1)
const pos = (t: TodoItem): number => t.position ?? Number.POSITIVE_INFINITY

interface Order {
  /** Negative when a sorts before b. */
  compare: (a: TodoItem, b: TodoItem) => number
  /** Changes when a todo must be repositioned. */
  key: (t: TodoItem) => string
}

function orderFor(bucket: string, sort: unknown): Order {
  if (bucket === 'logbook' || sort === 'closed_at') {
    return { compare: (a, b) => cmp(b.closed_at ?? '', a.closed_at ?? ''), key: (t) => t.closed_at ?? '' }
  }
  if (sort === 'created') return { compare: (a, b) => cmp(b.created_at, a.created_at), key: (t) => t.created_at }
  if (sort === 'title') return { compare: (a, b) => cmp(a.title.toLowerCase(), b.title.toLowerCase()), key: (t) => t.title.toLowerCase() }
  if (sort === 'priority') {
    return {
      compare: (a, b) => cmp(PRIORITY_RANK[b.priority] ?? 0, PRIORITY_RANK[a.priority] ?? 0) || cmp(pos(a), pos(b)),
      key: (t) => `${t.priority}|${pos(t)}`,
    }
  }
  if (sort === 'date' || bucket === 'upcoming') {
    const day = (t: TodoItem) => scheduledDay(t) ?? '9999-99-99'
    return { compare: (a, b) => cmp(day(a), day(b)) || cmp(pos(a), pos(b)), key: (t) => `${day(t)}|${pos(t)}` }
  }
  return { compare: (a, b) => cmp(pos(a), pos(b)), key: () => '' }
}

// ---------------------------------------------------------------- page algebra (generic over view and column pages)

interface PageAccess<P> {
  items: (p: P) => TodoItem[]
  withItems: (p: P, items: TodoItem[]) => P
  /** True when more items exist beyond the loaded pages. */
  hasMore: (pages: P[]) => boolean
}

const viewAccess: PageAccess<TodoViewPage> = {
  items: (p) => p.items ?? [],
  withItems: (p, items) => ({ ...p, items }),
  hasMore: (pages) => Boolean(pages[pages.length - 1]?.next_cursor),
}
const STATUS_PAGE = 50
const statusAccess: PageAccess<TodoItem[]> = {
  items: (p) => p,
  withItems: (_p, items) => items,
  hasMore: (pages) => (pages[pages.length - 1]?.length ?? 0) >= STATUS_PAGE,
}

/** Inserts at the sorted place; null when the place is at the end of a list that has more pages. */
function insertSorted<P>(pages: P[], acc: PageAccess<P>, todo: TodoItem, order: Order): P[] | null {
  if (pages.length === 0) return null
  for (let p = 0; p < pages.length; p++) {
    const items = acc.items(pages[p])
    const at = items.findIndex((it) => order.compare(todo, it) < 0)
    if (at >= 0) {
      const next = [...pages]
      next[p] = acc.withItems(pages[p], [...items.slice(0, at), todo, ...items.slice(at)])
      return next
    }
  }
  if (acc.hasMore(pages)) return null
  const last = pages.length - 1
  const next = [...pages]
  next[last] = acc.withItems(pages[last], [...acc.items(pages[last]), todo])
  return next
}

interface PatchArgs {
  id: string
  /** Per cached copy; null deletes the todo. */
  next: (copy: TodoItem) => TodoItem | null
  accepts: (t: TodoItem) => Match
  /** The todo (already changed) to insert where it was not present; undefined when none. */
  incoming?: TodoItem
  /** The todo belonged to this list before the change. */
  wasAccepted: boolean
  order: Order
}

function patchPages<P>(pages: P[], acc: PageAccess<P>, a: PatchArgs): P[] {
  const contained = pages.some((p) => acc.items(p).some((i) => i.id === a.id))
  if (!contained) {
    if (!a.incoming || a.wasAccepted || a.accepts(a.incoming) !== 'yes') return pages
    return insertSorted(pages, acc, a.incoming, a.order) ?? pages
  }
  let reinsert: TodoItem | null = null
  const inPlace = pages.map((p) => {
    const items = acc.items(p)
    if (!items.some((i) => i.id === a.id)) return p
    const out: TodoItem[] = []
    for (const it of items) {
      if (it.id !== a.id) {
        out.push(it)
        continue
      }
      const n = a.next(it)
      if (n === null || a.accepts(n) === 'no') continue
      if (a.order.key(n) !== a.order.key(it)) reinsert = n
      out.push(n)
    }
    return acc.withItems(p, out)
  })
  if (!reinsert) return inPlace
  const moved: TodoItem = reinsert
  const without = inPlace.map((p) => {
    const items = acc.items(p)
    return items.some((i) => i.id === a.id) ? acc.withItems(p, items.filter((i) => i.id !== a.id)) : p
  })
  // Past the loaded pages the position is unknown: drop it, the settle refetch brings it back.
  return insertSorted(without, acc, moved, a.order) ?? without
}

// ---------------------------------------------------------------- counts

interface Contribution {
  now: number
  overdue: number
  later: number
  upcoming: number
  someday: number
  logbook: number
  closedToday: number
}
const ZERO: Contribution = { now: 0, overdue: 0, later: 0, upcoming: 0, someday: 0, logbook: 0, closedToday: 0 }

function contribution(todo: TodoItem | undefined, today: string): Contribution {
  if (!todo) return ZERO
  const bucket = classifyTodo(todo, today)
  const group = todayGroupOf(todo, today)
  const closedAt = todo.closed_at ?? todo.completed_at
  const closedToday =
    bucket === 'logbook' && closedAt && !Number.isNaN(new Date(closedAt).getTime()) && localIsoDate(new Date(closedAt)) === today ? 1 : 0
  return {
    now: group === 'now' ? 1 : 0,
    overdue: group === 'overdue' ? 1 : 0,
    later: group === 'later' ? 1 : 0,
    upcoming: bucket === 'upcoming' ? 1 : 0,
    someday: bucket === 'someday' ? 1 : 0,
    logbook: bucket === 'logbook' ? 1 : 0,
    closedToday,
  }
}

function applyCounts(counts: TodoViewCounts, before: Contribution, after: Contribution): TodoViewCounts {
  const d = (k: keyof Contribution) => after[k] - before[k]
  const add = (n: number, delta: number) => Math.max(0, n + delta)
  const now = add(counts.today.now, d('now'))
  const overdue = add(counts.today.overdue, d('overdue'))
  const later = add(counts.today.later, d('later'))
  return {
    ...counts,
    today: {
      ...counts.today,
      now,
      overdue,
      later,
      total: now + overdue + later,
      closed_today: counts.today.closed_today === null ? null : add(counts.today.closed_today, d('closedToday')),
    },
    upcoming: add(counts.upcoming, d('upcoming')),
    someday: add(counts.someday, d('someday')),
    logbook: add(counts.logbook, d('logbook')),
  }
}

// ---------------------------------------------------------------- the generic change

interface Change {
  id: string
  /** Applied to every cached copy; null deletes. */
  next: (copy: TodoItem) => TodoItem | null
  /** When the todo is not cached anywhere (create): the item to insert. */
  create?: TodoItem
}

function applyChange(ctx: Ctx, change: Change): void {
  const { qc, userId, snapshot } = ctx
  const old = findTodo(snapshot, change.id)
  const incoming = change.create ?? (old ? (change.next(old) ?? undefined) : undefined)
  if (!old && !change.create) return
  const deleting = !change.create && old !== undefined && change.next(old) === null
  for (const [key, data] of snapshot) {
    if (data === undefined) continue
    const kind = key[2]
    if (kind === 'detail') {
      if ((data as TodoItem).id !== change.id) continue
      const n = change.next(data as TodoItem)
      if (n) put(qc, key, n)
    } else if (kind === 'counts') {
      const today = String(key[3])
      const before = contribution(old, today)
      const after = deleting ? ZERO : contribution(incoming, today)
      put(qc, key, applyCounts(data as TodoViewCounts, before, after))
    } else if (kind === 'view' && isInfinite(data)) {
      const filters = key[4] as Filters
      const bucket = String(key[3])
      const today = String((filters as { today?: string } | undefined)?.today ?? readLocalToday().today)
      const accepts = (t: TodoItem): Match => (classifyTodo(t, today) === bucket ? matchFilters(t, filters) : 'no')
      const pages = patchPages((data as ViewData).pages as TodoViewPage[], viewAccess, {
        id: change.id,
        next: change.next,
        accepts,
        incoming: deleting ? undefined : incoming,
        wasAccepted: old ? accepts(old) !== 'no' : false,
        order: orderFor(bucket, filters?.sort),
      })
      if (pages !== (data as ViewData).pages) put(qc, key, { ...(data as ViewData), pages })
    } else if (kind === 'status' && isInfinite(data)) {
      const filters = key[4] as Filters
      const status = String(key[3])
      const accepts = (t: TodoItem): Match => (t.status === status ? matchFilters(t, filters) : 'no')
      const pages = patchPages((data as StatusData).pages as TodoItem[][], statusAccess, {
        id: change.id,
        next: change.next,
        accepts,
        incoming: deleting ? undefined : incoming,
        wasAccepted: old ? accepts(old) !== 'no' : false,
        order: orderFor('status', 'manual'),
      })
      if (pages !== (data as StatusData).pages) put(qc, key, { ...(data as StatusData), pages })
    }
  }
}

/** Replaces cached copies of `fromId` with the server item (temp id swap, server position after a move). */
function swapItem(ctx: Ctx, fromId: string, item: TodoItem, merge: boolean): void {
  const { qc, userId } = ctx
  // merge: the server item wins. Otherwise (temp id swap) only identity and order come from the server, so the
  // optimistic edits made on the temp row meanwhile are kept.
  const swap = (it: TodoItem): TodoItem =>
    it.id !== fromId
      ? it
      : merge
        ? { ...it, ...item }
        : { ...it, id: item.id, position: item.position, created_at: item.created_at, updated_at: item.updated_at }
  for (const [key, data] of qc.getQueriesData({ queryKey: todoCacheKeys.userAll(userId) })) {
    if (data === undefined) continue
    if (key[2] === 'detail' && (data as TodoItem).id === fromId) put(qc, key, swap(data as TodoItem))
    else if (key[2] === 'view' && isInfinite(data)) {
      put(qc, key, { ...data, pages: (data.pages as TodoViewPage[]).map((p) => ({ ...p, items: p.items.map(swap) })) })
    } else if (key[2] === 'status' && isInfinite(data)) {
      put(qc, key, { ...data, pages: (data.pages as TodoItem[][]).map((p) => p.map(swap)) })
    }
  }
}

function reorder<P>(pages: P[], acc: PageAccess<P>, id: string, beforeId?: string, afterId?: string): P[] {
  let moved: TodoItem | undefined
  const removed = pages.map((p) => {
    const items = acc.items(p)
    const hit = items.find((i) => i.id === id)
    if (!hit) return p
    moved = hit
    return acc.withItems(p, items.filter((i) => i.id !== id))
  })
  if (!moved) return pages
  if (beforeId && afterId) {
    // Between two neighbours: only when both are adjacent in the cached order, else fall back to afterId.
    for (let p = 0; p < removed.length; p++) {
      const items = acc.items(removed[p])
      const ia = items.findIndex((i) => i.id === afterId)
      const ib = items.findIndex((i) => i.id === beforeId)
      if (ia >= 0 && ib >= 0 && Math.abs(ia - ib) === 1) {
        const at = Math.max(ia, ib)
        const out = [...removed]
        out[p] = acc.withItems(removed[p], [...items.slice(0, at), moved, ...items.slice(at)])
        return out
      }
    }
  }
  const anchor = afterId ?? beforeId
  for (let p = 0; p < removed.length; p++) {
    const items = acc.items(removed[p])
    const idx = items.findIndex((i) => i.id === anchor)
    if (idx < 0) continue
    const at = afterId ? idx + 1 : idx
    const out = [...removed]
    out[p] = acc.withItems(removed[p], [...items.slice(0, at), moved, ...items.slice(at)])
    return out
  }
  return pages
}

function applyReorder(ctx: Ctx, id: string, beforeId?: string, afterId?: string): void {
  const { qc, snapshot } = ctx
  for (const [key, data] of snapshot) {
    if (!isInfinite(data)) continue
    if (key[2] === 'view' && key[3] !== 'logbook') {
      const pages = reorder(data.pages as TodoViewPage[], viewAccess, id, beforeId, afterId)
      if (pages !== data.pages) put(qc, key, { ...data, pages })
    } else if (key[2] === 'status') {
      const pages = reorder(data.pages as TodoItem[][], statusAccess, id, beforeId, afterId)
      if (pages !== data.pages) put(qc, key, { ...data, pages })
    }
  }
}

// ---------------------------------------------------------------- mutation factory

interface Config<V, D> {
  mutationFn: (vars: V) => Promise<D>
  /** Throws to reject before anything is cancelled, written or sent. */
  guard?: (vars: V, snapshot: Snapshot) => void
  apply: (vars: V, ctx: Ctx) => void
  onSuccess?: (data: D, vars: V, ctx: Ctx) => void
  /** Extra cleanup when the snapshot was NOT restored (a sibling is pending, or a create this depended on failed). */
  onError?: (error: Error, vars: V, ctx: Ctx) => void
}

function useTodoMutation<V, D>(config: Config<V, D>): UseMutationResult<D, Error, V, Ctx | undefined> {
  const qc = useQueryClient()
  const userId = useTodoUserId()
  const live = useRef(userId)
  live.current = userId
  const lastOne = () => qc.isMutating({ mutationKey: MUTATION_KEY }) <= 1
  return useMutation<D, Error, V, Ctx | undefined>({
    mutationKey: MUTATION_KEY,
    retry: false,
    mutationFn: config.mutationFn,
    onMutate: async (vars) => {
      if (userId === null) throw new Error('Not signed in')
      config.guard?.(vars, takeSnapshot(qc, userId))
      await qc.cancelQueries({ queryKey: todoCacheKeys.userAll(userId) })
      const ctx: Ctx = { qc, userId, snapshot: takeSnapshot(qc, userId), alive: () => live.current === userId }
      config.apply(vars, ctx)
      return ctx
    },
    onSuccess: (data, vars, ctx) => {
      if (ctx?.alive()) config.onSuccess?.(data, vars, ctx)
    },
    onError: (error, vars, ctx) => {
      if (!ctx?.alive()) return
      // A dependent of a failed create never restores: the create's own cleanup removes the temp row for everyone.
      const restored = !(error instanceof TodoCreateFailedError) && lastOne()
      if (restored) restore(qc, ctx.snapshot)
      else config.onError?.(error, vars, ctx)
    },
    onSettled: (_data, _error, _vars, ctx) => {
      if (ctx?.alive() && lastOne()) invalidateOnSettle(qc, ctx.userId)
    },
  })
}

// ---------------------------------------------------------------- todo mutations

const closedPatch = (t: TodoItem, status: TodoStatus): TodoItem => {
  const wasClosed = t.status === 'completed' || t.status === 'cancelled'
  const closed = status === 'completed' || status === 'cancelled'
  if (closed && !(wasClosed && t.status === status)) {
    const now = new Date().toISOString()
    return { ...t, status, closed_at: now, completed_at: status === 'completed' ? now : undefined }
  }
  if (!closed) return { ...t, status, closed_at: null, completed_at: undefined }
  return { ...t, status }
}

export function useCreateTodo() {
  return useTodoMutation<CreateTodoInput, TodoItem>({
    mutationFn: async (input) => {
      const dto: CreateTodoItemDto = { title: input.title, content: input.content ?? input.notes ?? '' }
      if (input.scheduledFor !== undefined && input.scheduledFor !== null) dto.scheduledFor = input.scheduledFor
      if (input.priority) dto.priority = input.priority
      if (input.status) dto.status = input.status
      if (input.category) dto.category = input.category
      if (input.tags && input.tags.length > 0) dto.tags = input.tags
      if (input.specKey) dto.specKey = input.specKey
      const deferred = createDeferreds.get(input)
      try {
        const item = await todoService.createTodo(dto)
        deferred?.resolve(item.id)
        return item
      } catch (error) {
        deferred?.reject(error)
        throw error
      }
    },
    apply: (input, ctx) => {
      const now = new Date().toISOString()
      const temp: TodoItem = {
        id: newTempId(),
        user_id: ctx.userId,
        title: input.title,
        content: input.content ?? input.notes ?? '',
        status: input.status ?? 'pending',
        priority: input.priority ?? 'medium',
        ...(input.category ? { category: input.category } : {}),
        tags: input.tags ?? [],
        created_at: now,
        updated_at: now,
        scheduled_for: input.scheduledFor ?? null,
        closed_at: input.status === 'completed' || input.status === 'cancelled' ? now : null,
        position: null,
        checklist_total: 0,
        checklist_done: 0,
        spec: null,
      }
      tempIds.set(input, temp.id)
      createDeferreds.set(input, registerTemp(temp.id))
      applyChange(ctx, { id: temp.id, next: (t) => t, create: temp })
    },
    onSuccess: (item, input, ctx) => {
      const tempId = tempIds.get(input)
      if (tempId) swapItem(ctx, tempId, item, false)
    },
    onError: (_error, input, ctx) => {
      const tempId = tempIds.get(input)
      if (tempId) applyChange({ ...ctx, snapshot: takeSnapshot(ctx.qc, ctx.userId) }, { id: tempId, next: () => null })
    },
  })
}
const tempIds = new WeakMap<object, string>()
const createDeferreds = new WeakMap<object, Deferred>()

export function useSetTodoStatus() {
  return useTodoMutation<{ id: string; status: TodoStatus }, TodoItem>({
    // Status only: a Board status move never sends or changes `position` (the server decides).
    mutationFn: async ({ id, status }) => todoService.updateTodoStatus(await realId(id), status),
    apply: ({ id, status }, ctx) => applyChange(ctx, { id, next: (t) => closedPatch(t, status) }),
  })
}

function useStatusShortcut(status: TodoStatus) {
  return useTodoMutation<string, TodoItem>({
    mutationFn: async (id) => todoService.updateTodoStatus(await realId(id), status),
    apply: (id, ctx) => applyChange(ctx, { id, next: (t) => closedPatch(t, status) }),
  })
}
export const useCompleteTodo = () => useStatusShortcut('completed')
export const useReopenTodo = () => useStatusShortcut('pending')

export function useRescheduleTodo() {
  return useTodoMutation<{ id: string; scheduledFor: string | null }, TodoItem>({
    mutationFn: async ({ id, scheduledFor }) => todoService.updateTodo(await realId(id), { scheduledFor }),
    apply: ({ id, scheduledFor }, ctx) => applyChange(ctx, { id, next: (t) => ({ ...t, scheduled_for: scheduledFor }) }),
  })
}

export function useSetPriority() {
  return useTodoMutation<{ id: string; priority: TodoPriority }, TodoItem>({
    mutationFn: async ({ id, priority }) => todoService.updateTodo(await realId(id), { priority }),
    apply: ({ id, priority }, ctx) => applyChange(ctx, { id, next: (t) => ({ ...t, priority }) }),
  })
}

export function useSetTags() {
  return useTodoMutation<{ id: string; tags: string[] }, TodoItem>({
    mutationFn: async ({ id, tags }) => todoService.updateTodo(await realId(id), { tags }),
    apply: ({ id, tags }, ctx) => applyChange(ctx, { id, next: (t) => ({ ...t, tags }) }),
  })
}

/** Title, notes and category (the detail panel, ALY-149.10); only the given fields are sent. */
export function useEditTodo() {
  return useTodoMutation<EditTodoInput, TodoItem>({
    mutationFn: async ({ id, title, content, category }) => {
      const dto: UpdateTodoItemDto = {}
      if (title !== undefined) dto.title = title
      if (content !== undefined) dto.content = content
      if (category !== undefined) dto.category = category ?? ''
      return todoService.updateTodo(await realId(id), dto)
    },
    apply: ({ id, title, content, category }, ctx) =>
      applyChange(ctx, {
        id,
        next: (t) => {
          const out: TodoItem = { ...t }
          if (title !== undefined) out.title = title
          if (content !== undefined) out.content = content
          if (category === null) delete out.category
          else if (category !== undefined) out.category = category
          return out
        },
      }),
  })
}

/** Linking keeps the current chip until the server answers (the spec title is unknown here); unlinking clears it. */
export function useLinkSpec() {
  return useTodoMutation<{ id: string; specKey: string | null }, TodoItem>({
    mutationFn: async ({ id, specKey }) => todoService.updateTodo(await realId(id), { specKey }),
    apply: ({ id, specKey }, ctx) => {
      if (specKey === null) applyChange(ctx, { id, next: (t) => ({ ...t, spec: null }) })
    },
  })
}

export function useDeleteTodo() {
  return useTodoMutation<string, void>({
    mutationFn: async (id) => todoService.deleteTodo(await realId(id)),
    apply: (id, ctx) => applyChange(ctx, { id, next: () => null }),
    onSuccess: (_d, id, ctx) => {
      ctx.qc.removeQueries({ queryKey: todoDetailKey(ctx.userId, id) })
    },
  })
}

export function useMoveTodo() {
  return useTodoMutation<MoveTodoInput, TodoMoveResult>({
    mutationFn: async ({ id, beforeId, afterId }) => {
      const [rid, rb, ra] = await Promise.all([realId(id), realIdOpt(beforeId), realIdOpt(afterId)])
      return todoService.moveTodo(rid, { ...(rb ? { beforeId: rb } : {}), ...(ra ? { afterId: ra } : {}) })
    },
    guard: ({ id }, snapshot) => {
      const t = findTodo(snapshot, id)
      if (t && (t.status === 'completed' || t.status === 'cancelled')) throw new TodoClosedMoveError()
    },
    apply: ({ id, beforeId, afterId }, ctx) => applyReorder(ctx, id, beforeId, afterId),
    onSuccess: (result, { id }, ctx) => {
      swapItem(ctx, id, result.todo, true)
      if (id !== result.todo.id) swapItem(ctx, result.todo.id, result.todo, true)
      if (!result.renumbered) return
      // A renumber is global (contract section 14): every open view and every Board column is stale.
      const buckets: TodoBucket[] = ['today', 'upcoming', 'someday']
      for (const bucket of buckets) void refetchAfterRenumber(ctx.qc, ctx.userId, bucket)
      void ctx.qc.invalidateQueries({ queryKey: todoCacheKeys.statusPrefix(ctx.userId) })
    },
  })
}

// ---------------------------------------------------------------- checklist mutations

function withChecklist(t: TodoItem, patch: (list: TodoChecklistItem[]) => TodoChecklistItem[], counts: { total: number; done: number }): TodoItem {
  return {
    ...t,
    ...(t.checklist ? { checklist: patch(t.checklist) } : {}),
    checklist_total: Math.max(0, (t.checklist_total ?? 0) + counts.total),
    checklist_done: Math.max(0, (t.checklist_done ?? 0) + counts.done),
  }
}

export function useAddChecklistItem() {
  return useTodoMutation<{ todoId: string; text: string }, TodoChecklistItem>({
    mutationFn: async (vars) => {
      const todoId = await realId(vars.todoId)
      const deferred = itemDeferreds.get(vars)
      try {
        const item = await todoService.addChecklistItem(todoId, vars.text)
        deferred?.resolve(item.id)
        return item
      } catch (error) {
        deferred?.reject(error)
        throw error
      }
    },
    apply: (vars, ctx) => {
      const temp: TodoChecklistItem = { id: newTempId(), text: vars.text, done: false, done_at: null, position: 0 }
      tempItemIds.set(vars, temp.id)
      itemDeferreds.set(vars, registerTemp(temp.id))
      applyChange(ctx, {
        id: vars.todoId,
        next: (t) => {
          const last = t.checklist?.[t.checklist.length - 1]?.position ?? 0
          return withChecklist(t, (l) => [...l, { ...temp, position: last + 65536 }], { total: 1, done: 0 })
        },
      })
    },
    onError: (_error, vars, ctx) => {
      const tempId = tempItemIds.get(vars)
      if (!tempId) return
      const fresh = takeSnapshot(ctx.qc, ctx.userId)
      const detail = ctx.qc.getQueryData<TodoItem>(todoDetailKey(ctx.userId, vars.todoId))
      if (detail?.checklist && !detail.checklist.some((i) => i.id === tempId)) return
      const wasDone = cachedItemDone(fresh, vars.todoId, tempId) === true
      applyChange({ ...ctx, snapshot: fresh }, {
        id: vars.todoId,
        next: (t) => withChecklist(t, (l) => l.filter((i) => i.id !== tempId), { total: -1, done: wasDone ? -1 : 0 }),
      })
    },
    onSuccess: (item, vars, ctx) => {
      const tempId = tempItemIds.get(vars)
      if (!tempId) return
      const key = todoDetailKey(ctx.userId, vars.todoId)
      const detail = ctx.qc.getQueryData<TodoItem>(key)
      // keep optimistic edits made on the temp item (e.g. toggled): only identity and order come from the server
      if (detail?.checklist) {
        put(ctx.qc, key, {
          ...detail,
          checklist: detail.checklist.map((i) => (i.id === tempId ? { ...i, id: item.id, position: item.position } : i)),
        })
      }
    },
  })
}
const tempItemIds = new WeakMap<object, string>()
const itemDeferreds = new WeakMap<object, Deferred>()

async function realPair(todoId: string, itemId: string): Promise<[string, string]> {
  const [t, i] = await Promise.all([realId(todoId), realId(itemId)])
  return [t, i]
}

/** Done state of a checklist item from the cached detail of the todo, or undefined when it is not cached. */
function cachedItemDone(snapshot: Snapshot, todoId: string, itemId: string): boolean | undefined {
  for (const [key, data] of snapshot) {
    if (key[2] === 'detail' && (data as TodoItem | undefined)?.id === todoId) return (data as TodoItem).checklist?.find((i) => i.id === itemId)?.done
  }
  return undefined
}

export function useToggleChecklistItem() {
  return useTodoMutation<{ todoId: string; itemId: string; done: boolean; wasDone?: boolean }, TodoChecklistItem>({
    mutationFn: async ({ todoId, itemId, done }) => todoService.updateChecklistItem(...(await realPair(todoId, itemId)), { done }),
    apply: ({ todoId, itemId, done, wasDone }, ctx) => {
      const prev = cachedItemDone(ctx.snapshot, todoId, itemId) ?? wasDone
      applyChange(ctx, {
        id: todoId,
        next: (t) => {
          const delta = prev === undefined || prev === done ? 0 : done ? 1 : -1
          const doneAt = done ? new Date().toISOString() : null
          return withChecklist(
            t,
            (l) => l.map((i) => (i.id === itemId ? { ...i, done, done_at: i.done === done ? i.done_at : doneAt } : i)),
            { total: 0, done: delta },
          )
        },
      })
    },
  })
}

export function useEditChecklistItem() {
  return useTodoMutation<{ todoId: string; itemId: string; text: string }, TodoChecklistItem>({
    mutationFn: async ({ todoId, itemId, text }) => todoService.updateChecklistItem(...(await realPair(todoId, itemId)), { text }),
    apply: ({ todoId, itemId, text }, ctx) =>
      applyChange(ctx, { id: todoId, next: (t) => withChecklist(t, (l) => l.map((i) => (i.id === itemId ? { ...i, text } : i)), { total: 0, done: 0 }) }),
  })
}

export function useDeleteChecklistItem() {
  return useTodoMutation<{ todoId: string; itemId: string; wasDone?: boolean }, void>({
    mutationFn: async ({ todoId, itemId }) => todoService.deleteChecklistItem(...(await realPair(todoId, itemId))),
    apply: ({ todoId, itemId, wasDone }, ctx) => {
      const prev = cachedItemDone(ctx.snapshot, todoId, itemId) ?? wasDone
      applyChange(ctx, {
        id: todoId,
        next: (t) => withChecklist(t, (l) => l.filter((i) => i.id !== itemId), { total: -1, done: prev === true ? -1 : 0 }),
      })
    },
  })
}

export function useMoveChecklistItem() {
  return useTodoMutation<ChecklistMoveInput, { order: string[]; renumbered: boolean }>({
    mutationFn: async ({ todoId, itemId, beforeId, afterId }) => {
      const [rt, ri, rb, ra] = await Promise.all([realId(todoId), realId(itemId), realIdOpt(beforeId), realIdOpt(afterId)])
      return todoService.moveChecklistItem(rt, ri, { ...(rb ? { beforeId: rb } : {}), ...(ra ? { afterId: ra } : {}) })
    },
    apply: ({ todoId, itemId, beforeId, afterId }, ctx) => {
      const key = todoDetailKey(ctx.userId, todoId)
      const detail = ctx.qc.getQueryData<TodoItem>(key)
      if (!detail?.checklist) return
      const rest = detail.checklist.filter((i) => i.id !== itemId)
      const item = detail.checklist.find((i) => i.id === itemId)
      const anchor = afterId ?? beforeId
      const idx = rest.findIndex((i) => i.id === anchor)
      if (!item || idx < 0) return
      const at = afterId ? idx + 1 : idx
      put(ctx.qc, key, { ...detail, checklist: [...rest.slice(0, at), item, ...rest.slice(at)] })
    },
    onSuccess: (result, { todoId }, ctx) => {
      const key = todoDetailKey(ctx.userId, todoId)
      const detail = ctx.qc.getQueryData<TodoItem>(key)
      if (!detail?.checklist || !result.order) return
      const byId = new Map(detail.checklist.map((i) => [i.id, i]))
      const ordered = result.order.map((id) => byId.get(id)).filter((i): i is TodoChecklistItem => i !== undefined)
      if (ordered.length === detail.checklist.length) put(ctx.qc, key, { ...detail, checklist: ordered })
    },
  })
}
