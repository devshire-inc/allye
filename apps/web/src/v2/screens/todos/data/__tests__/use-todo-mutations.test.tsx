import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { InfiniteData } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createTodo: vi.fn(),
  updateTodo: vi.fn(),
  updateTodoStatus: vi.fn(),
  deleteTodo: vi.fn(),
  moveTodo: vi.fn(),
  addChecklistItem: vi.fn(),
  updateChecklistItem: vi.fn(),
  deleteChecklistItem: vi.fn(),
  moveChecklistItem: vi.fn(),
  getView: vi.fn(),
  getCounts: vi.fn(),
  user: { current: { id: 'user-a' } as { id: string } | null },
}))

vi.mock('@/services/todo.service', () => ({
  todoService: {
    createTodo: mocks.createTodo,
    updateTodo: mocks.updateTodo,
    updateTodoStatus: mocks.updateTodoStatus,
    deleteTodo: mocks.deleteTodo,
    moveTodo: mocks.moveTodo,
    addChecklistItem: mocks.addChecklistItem,
    updateChecklistItem: mocks.updateChecklistItem,
    deleteChecklistItem: mocks.deleteChecklistItem,
    moveChecklistItem: mocks.moveChecklistItem,
    getView: mocks.getView,
    getCounts: mocks.getCounts,
  },
}))
vi.mock('@/contexts/auth.context', () => ({
  useAuth: () => ({ user: mocks.user.current }),
}))

import type { TodoChecklistItem, TodoItem, TodoViewCounts, TodoViewPage } from '@/services/todo.service'
import { todoCacheKeys } from '../use-todo-queries'
import { useTodoView } from '../use-todo-queries'
import {
  TodoClosedMoveError,
  TodoCreateFailedError,
  todoDetailKey,
  useAddChecklistItem,
  useCompleteTodo,
  useCreateTodo,
  useDeleteChecklistItem,
  useDeleteTodo,
  useEditChecklistItem,
  useEditTodo,
  useLinkSpec,
  useMoveChecklistItem,
  useMoveTodo,
  useReopenTodo,
  useRescheduleTodo,
  useSetPriority,
  useSetTags,
  useSetTodoStatus,
  useToggleChecklistItem,
} from '../use-todo-mutations'

const TODAY = '2026-10-18'
const NOW = new Date(2026, 9, 18, 10, 0, 0)

function todo(id: string, extra: Partial<TodoItem> = {}): TodoItem {
  return {
    id,
    user_id: 'user-a',
    title: `t-${id}`,
    content: '',
    status: 'pending',
    priority: 'medium',
    tags: [],
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
    scheduled_for: null,
    closed_at: null,
    position: null,
    checklist_total: 0,
    checklist_done: 0,
    spec: null,
    ...extra,
  }
}

const A = todo('a', { scheduled_for: TODAY, position: 100 })
const B = todo('b', { scheduled_for: '2026-10-17', position: 200 })
const C = todo('c', { status: 'in_progress', position: 300 })
const U1 = todo('u1', { scheduled_for: '2026-10-20', position: 400 })
const S1 = todo('s1', { position: 500 })
const S2 = todo('s2', { position: 600 })
const L1 = todo('l1', { status: 'completed', closed_at: new Date(2026, 9, 18, 8).toISOString(), position: 50 })

function counts(): TodoViewCounts {
  return { today: { total: 3, overdue: 1, now: 1, later: 1, closed_today: 1 }, upcoming: 1, someday: 2, logbook: 1, version: 'v1' }
}
function page(items: TodoItem[], next: string | null = null): InfiniteData<TodoViewPage, unknown> {
  return { pages: [{ items, next_cursor: next }], pageParams: [undefined] }
}
function statusData(items: TodoItem[]): InfiniteData<TodoItem[], unknown> {
  return { pages: [items], pageParams: [0] }
}

let client: QueryClient
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function seed(userId = 'user-a', owner = userId) {
  const k = (o: object) => ({ ...o, today: TODAY })
  const s = (items: TodoItem[]) => items.map((i) => ({ ...i, user_id: owner }))
  client.setQueryData(todoCacheKeys.view(userId, 'today', k({})), page(s([A, B, C])))
  client.setQueryData(todoCacheKeys.view(userId, 'upcoming', k({})), page(s([U1])))
  client.setQueryData(todoCacheKeys.view(userId, 'someday', k({})), page(s([S1, S2])))
  client.setQueryData(todoCacheKeys.view(userId, 'logbook', k({})), page(s([L1])))
  client.setQueryData(todoCacheKeys.counts(userId, TODAY), counts())
  client.setQueryData(todoCacheKeys.status(userId, 'pending', {}), statusData(s([A, B, U1, S1, S2])))
  client.setQueryData(todoCacheKeys.status(userId, 'in_progress', {}), statusData(s([C])))
  client.setQueryData(todoCacheKeys.status(userId, 'completed', {}), statusData(s([L1])))
}
const viewItems = (bucket: string, userId = 'user-a') =>
  client.getQueryData<InfiniteData<TodoViewPage>>(todoCacheKeys.view(userId, bucket, { today: TODAY }))!.pages.flatMap((p) => p.items.map((i) => i.id))
const getView = (bucket: string, userId = 'user-a') =>
  client.getQueryData<InfiniteData<TodoViewPage>>(todoCacheKeys.view(userId, bucket, { today: TODAY }))!.pages.flatMap((p) => p.items)
const colItems = (status: string) =>
  client.getQueryData<InfiniteData<TodoItem[]>>(todoCacheKeys.status('user-a', status, {}))!.pages.flat().map((i) => i.id)
const getCounts = (userId = 'user-a') => client.getQueryData<TodoViewCounts>(todoCacheKeys.counts(userId, TODAY))!
const snapshotAll = () => JSON.parse(JSON.stringify(client.getQueriesData({ queryKey: ['todos'] })))

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } })
  mocks.user.current = { id: 'user-a' }
  for (const key of ['createTodo', 'updateTodo', 'updateTodoStatus', 'deleteTodo', 'moveTodo', 'addChecklistItem', 'updateChecklistItem', 'deleteChecklistItem', 'moveChecklistItem', 'getView', 'getCounts'] as const) {
    mocks[key].mockReset()
  }
  seed()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('useCreateTodo', () => {
  it('inserts into the right view with a temp id and bumps counts before the request resolves, then swaps in the server item', async () => {
    const d = deferred<TodoItem>()
    mocks.createTodo.mockReturnValue(d.promise)
    const { result } = renderHook(() => useCreateTodo(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = result.current.mutateAsync({ title: 'new one', scheduledFor: TODAY, priority: 'high', tags: ['x'], specKey: 'ALY-57', notes: 'n' }) })
    await waitFor(() => expect(viewItems('today')).toHaveLength(4))
    const added = getView('today')[3]
    expect(added.id).toMatch(/^temp-/)
    expect(added).toMatchObject({ title: 'new one', priority: 'high', tags: ['x'], status: 'pending', scheduled_for: TODAY })
    expect(getCounts().today).toMatchObject({ total: 4, later: 2, overdue: 1, now: 1 })
    expect(colItems('pending')).toContain(added.id)
    expect(mocks.createTodo).toHaveBeenCalledWith({ title: 'new one', content: 'n', scheduledFor: TODAY, priority: 'high', tags: ['x'], specKey: 'ALY-57' })
    d.resolve(todo('srv', { title: 'new one', scheduled_for: TODAY, position: 700 }))
    await act(async () => { await promise })
    expect(viewItems('today')).toEqual(['a', 'b', 'c', 'srv'])
    expect(client.getQueryState(todoCacheKeys.counts('user-a', TODAY))!.isInvalidated).toBe(true)
  })

  it('classifies into upcoming and someday and appends at the end of manual order', async () => {
    mocks.createTodo.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useCreateTodo(), { wrapper })
    act(() => { void result.current.mutateAsync({ title: 'up', scheduledFor: '2026-10-25' }) })
    act(() => { void result.current.mutateAsync({ title: 'some' }) })
    await waitFor(() => expect(viewItems('someday')).toHaveLength(3))
    expect(getView('someday')[2].title).toBe('some')
    expect(getView('upcoming').map((i) => i.title)).toEqual(['t-u1', 'up'])
    expect(getCounts()).toMatchObject({ upcoming: 2, someday: 3 })
    expect(getCounts().today.total).toBe(3)
  })

  it('rolls back exactly (counts too) when the request fails and invalidates on settle', async () => {
    const before = snapshotAll()
    const d = deferred<TodoItem>()
    mocks.createTodo.mockReturnValue(d.promise)
    const { result } = renderHook(() => useCreateTodo(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = result.current.mutateAsync({ title: 'x', scheduledFor: TODAY }).catch((e: unknown) => e) })
    await waitFor(() => expect(viewItems('today')).toHaveLength(4))
    const error = new Error('Server said no')
    d.reject(error)
    await expect(promise).resolves.toBe(error)
    expect(snapshotAll()).toEqual(before)
    expect(client.getQueryState(todoCacheKeys.view('user-a', 'today', { today: TODAY }))!.isInvalidated).toBe(true)
  })

  it('creates a completed todo in the Logbook with closed_at and sends the status and category', async () => {
    mocks.createTodo.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useCreateTodo(), { wrapper })
    act(() => { void result.current.mutateAsync({ title: 'done already', status: 'completed', category: 'work' }) })
    await waitFor(() => expect(viewItems('logbook')).toHaveLength(2))
    const added = getView('logbook').find((i) => i.title === 'done already')!
    expect(added).toMatchObject({ status: 'completed', category: 'work' })
    expect(added.closed_at).toEqual(expect.any(String))
    expect(viewItems('today')).toHaveLength(3)
    expect(mocks.createTodo).toHaveBeenCalledWith({ title: 'done already', content: '', status: 'completed', category: 'work' })
  })

  it('lands an in_progress todo with a future date in Today, not Upcoming', async () => {
    mocks.createTodo.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useCreateTodo(), { wrapper })
    act(() => { void result.current.mutateAsync({ title: 'working', status: 'in_progress', scheduledFor: '2026-10-25' }) })
    await waitFor(() => expect(viewItems('today')).toHaveLength(4))
    expect(getView('today').map((i) => i.title)).toContain('working')
    expect(getView('upcoming').map((i) => i.title)).toEqual(['t-u1'])
    expect(mocks.createTodo).toHaveBeenCalledWith({ title: 'working', content: '', status: 'in_progress', scheduledFor: '2026-10-25' })
  })

  it('removes the temporary row of a failed create with a status', async () => {
    const before = snapshotAll()
    mocks.createTodo.mockRejectedValue(new Error('nope'))
    const { result } = renderHook(() => useCreateTodo(), { wrapper })
    await expect(result.current.mutateAsync({ title: 'x', status: 'completed', category: 'work' })).rejects.toThrow('nope')
    expect(snapshotAll()).toEqual(before)
    expect(mocks.createTodo).toHaveBeenCalledWith({ title: 'x', content: '', status: 'completed', category: 'work' })
  })

  it('rejects without calling the API when nobody is signed in', async () => {
    mocks.user.current = null
    const { result } = renderHook(() => useCreateTodo(), { wrapper })
    await expect(result.current.mutateAsync({ title: 'x' })).rejects.toThrow()
    expect(mocks.createTodo).not.toHaveBeenCalled()
  })
})

describe('useCompleteTodo / useReopenTodo / useSetTodoStatus', () => {
  it('moves a todo from Today to the head of the Logbook with the counts', async () => {
    const d = deferred<TodoItem>()
    mocks.updateTodoStatus.mockReturnValue(d.promise)
    const { result } = renderHook(() => useCompleteTodo(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = result.current.mutateAsync('a') })
    await waitFor(() => expect(viewItems('today')).toEqual(['b', 'c']))
    expect(viewItems('logbook')).toEqual(['a', 'l1'])
    const moved = getView('logbook')[0]
    expect(moved.status).toBe('completed')
    expect(moved.closed_at).toBe(NOW.toISOString())
    expect(getCounts()).toMatchObject({ upcoming: 1, someday: 2, logbook: 2, today: { total: 2, later: 0, overdue: 1, now: 1, closed_today: 2 } })
    expect(colItems('completed')).toEqual(['l1', 'a'])
    expect(colItems('pending')).not.toContain('a')
    expect(result.current.isPending).toBe(true)
    d.resolve({ ...A, status: 'completed' })
    await act(async () => { await promise })
    expect(mocks.updateTodoStatus).toHaveBeenCalledWith('a', 'completed')
  })

  it('decrements upcoming and someday when those todos are completed', async () => {
    mocks.updateTodoStatus.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useCompleteTodo(), { wrapper })
    act(() => { void result.current.mutateAsync('u1') })
    act(() => { void result.current.mutateAsync('s1') })
    await waitFor(() => expect(viewItems('logbook')).toHaveLength(3))
    expect(getCounts()).toMatchObject({ upcoming: 0, someday: 1, logbook: 3 })
  })

  it('reopen moves a completed todo back to its bucket and drops closed_today', async () => {
    mocks.updateTodoStatus.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useReopenTodo(), { wrapper })
    act(() => { void result.current.mutateAsync('l1') })
    await waitFor(() => expect(viewItems('logbook')).toEqual([]))
    expect(viewItems('someday')).toEqual(['l1', 's1', 's2'])
    expect(getView('someday')[0]).toMatchObject({ status: 'pending', closed_at: null })
    expect(getCounts()).toMatchObject({ someday: 3, logbook: 0, today: { closed_today: 0 } })
    expect(mocks.updateTodoStatus).toHaveBeenCalledWith('l1', 'pending')
  })

  it('rolls back on failure', async () => {
    const before = snapshotAll()
    mocks.updateTodoStatus.mockRejectedValue(new Error('nope'))
    const { result } = renderHook(() => useCompleteTodo(), { wrapper })
    await expect(result.current.mutateAsync('a')).rejects.toThrow('nope')
    expect(snapshotAll()).toEqual(before)
    expect(client.getQueryState(todoCacheKeys.counts('user-a', TODAY))!.isInvalidated).toBe(true)
  })

  it('a Board status move changes status only, ignores position and keeps the stored order', async () => {
    mocks.updateTodoStatus.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useSetTodoStatus(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 's1', status: 'in_progress' }) })
    await waitFor(() => expect(colItems('in_progress')).toEqual(['c', 's1']))
    expect(colItems('pending')).not.toContain('s1')
    expect(getCounts().today).toMatchObject({ total: 4, now: 2 })
    expect(mocks.updateTodoStatus).toHaveBeenCalledWith('s1', 'in_progress')
    expect(mocks.moveTodo).not.toHaveBeenCalled()
  })
})

describe('field mutations', () => {
  it('reschedules between today, upcoming and someday with counts', async () => {
    mocks.updateTodo.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useRescheduleTodo(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 'a', scheduledFor: '2026-11-01' }) })
    await waitFor(() => expect(viewItems('upcoming')).toEqual(['u1', 'a']))
    expect(viewItems('today')).toEqual(['b', 'c'])
    expect(getCounts()).toMatchObject({ upcoming: 2, today: { total: 2, later: 0 } })
    expect(mocks.updateTodo).toHaveBeenCalledWith('a', { scheduledFor: '2026-11-01' })
    act(() => { void result.current.mutateAsync({ id: 'u1', scheduledFor: null }) })
    await waitFor(() => expect(viewItems('someday')).toContain('u1'))
    expect(getCounts()).toMatchObject({ upcoming: 1, someday: 3 })
    act(() => { void result.current.mutateAsync({ id: 's1', scheduledFor: TODAY }) })
    await waitFor(() => expect(viewItems('today')).toContain('s1'))
    expect(getCounts().today).toMatchObject({ total: 3, later: 1 })
  })

  it('reprioritizes and retags in place, linking a spec only sends the key, unlinking clears the chip', async () => {
    mocks.updateTodo.mockReturnValue(new Promise(() => {}))
    client.setQueryData(todoCacheKeys.view('user-a', 'someday', { today: TODAY }), page([{ ...S1, spec: { state: 'unavailable' } }, S2]))
    const p = renderHook(() => useSetPriority(), { wrapper })
    const t = renderHook(() => useSetTags(), { wrapper })
    const l = renderHook(() => useLinkSpec(), { wrapper })
    act(() => { void p.result.current.mutateAsync({ id: 's1', priority: 'urgent' }) })
    act(() => { void t.result.current.mutateAsync({ id: 's1', tags: ['a', 'b'] }) })
    await waitFor(() => expect(getView('someday')[0]).toMatchObject({ priority: 'urgent', tags: ['a', 'b'] }))
    expect(viewItems('someday')).toEqual(['s1', 's2'])
    expect(mocks.updateTodo).toHaveBeenCalledWith('s1', { priority: 'urgent' })
    expect(mocks.updateTodo).toHaveBeenCalledWith('s1', { tags: ['a', 'b'] })
    act(() => { void l.result.current.mutateAsync({ id: 's1', specKey: 'ALY-9' }) })
    await waitFor(() => expect(mocks.updateTodo).toHaveBeenCalledWith('s1', { specKey: 'ALY-9' }))
    expect(mocks.updateTodo).toHaveBeenCalledWith('s1', { specKey: 'ALY-9' })
    expect(getView('someday')[0].spec).toEqual({ state: 'unavailable' })
    act(() => { void l.result.current.mutateAsync({ id: 's1', specKey: null }) })
    await waitFor(() => expect(getView('someday')[0].spec).toBeNull())
  })

  it('removes an item from a priority-filtered view when its priority changes away', async () => {
    client.setQueryData(todoCacheKeys.view('user-a', 'someday', { priority: 'medium', today: TODAY }), page([S1, S2]))
    mocks.updateTodo.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useSetPriority(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 's1', priority: 'low' }) })
    await waitFor(() =>
      expect(client.getQueryData<InfiniteData<TodoViewPage>>(todoCacheKeys.view('user-a', 'someday', { priority: 'medium', today: TODAY }))!.pages[0].items.map((i) => i.id)).toEqual(['s2']),
    )
  })

  it('rolls back a failed field mutation exactly', async () => {
    const before = snapshotAll()
    mocks.updateTodo.mockRejectedValue(new Error('bad'))
    const { result } = renderHook(() => useRescheduleTodo(), { wrapper })
    await expect(result.current.mutateAsync({ id: 'a', scheduledFor: null })).rejects.toThrow('bad')
    expect(snapshotAll()).toEqual(before)
  })
})

describe('useEditTodo', () => {
  it('sends only the given fields, clears the category with an empty string and updates the cache optimistically', async () => {
    mocks.updateTodo.mockReturnValue(new Promise(() => {}))
    client.setQueryData(todoCacheKeys.view('user-a', 'someday', { today: TODAY }), page([{ ...S1, category: 'work' }, S2]))
    const { result } = renderHook(() => useEditTodo(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 's1', title: 'renamed', content: 'notes' }) })
    await waitFor(() => expect(getView('someday')[0]).toMatchObject({ title: 'renamed', content: 'notes', category: 'work' }))
    expect(mocks.updateTodo).toHaveBeenLastCalledWith('s1', { title: 'renamed', content: 'notes' })
    act(() => { void result.current.mutateAsync({ id: 's1', category: null }) })
    await waitFor(() => expect(getView('someday')[0].category).toBeUndefined())
    expect(mocks.updateTodo).toHaveBeenLastCalledWith('s1', { category: '' })
    act(() => { void result.current.mutateAsync({ id: 's1', category: 'home' }) })
    await waitFor(() => expect(getView('someday')[0].category).toBe('home'))
    expect(mocks.updateTodo).toHaveBeenLastCalledWith('s1', { category: 'home' })
  })

  it('rolls back a failed edit exactly', async () => {
    const before = snapshotAll()
    mocks.updateTodo.mockRejectedValue(new Error('bad'))
    const { result } = renderHook(() => useEditTodo(), { wrapper })
    await expect(result.current.mutateAsync({ id: 'a', title: 'x' })).rejects.toThrow('bad')
    expect(snapshotAll()).toEqual(before)
  })
})

describe('useDeleteTodo', () => {
  it('removes everywhere and fixes counts, rolls back on failure', async () => {
    const before = snapshotAll()
    const d = deferred<void>()
    mocks.deleteTodo.mockReturnValue(d.promise)
    const { result } = renderHook(() => useDeleteTodo(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = result.current.mutateAsync('b').catch(() => 'failed') })
    await waitFor(() => expect(viewItems('today')).toEqual(['a', 'c']))
    expect(colItems('pending')).not.toContain('b')
    expect(getCounts().today).toMatchObject({ total: 2, overdue: 0 })
    d.reject(new Error('x'))
    await act(async () => { await promise })
    expect(snapshotAll()).toEqual(before)
  })

  it('deletes a completed todo from the logbook and its counts', async () => {
    mocks.deleteTodo.mockResolvedValue(undefined)
    const { result } = renderHook(() => useDeleteTodo(), { wrapper })
    await act(async () => { await result.current.mutateAsync('l1') })
    expect(viewItems('logbook')).toEqual([])
    expect(getCounts()).toMatchObject({ logbook: 0, today: { closed_today: 0 } })
  })
})

describe('useMoveTodo', () => {
  it('reorders within the cached view (after / before) and sends only the neighbour ids', async () => {
    const d = deferred<{ todo: TodoItem; renumbered: boolean }>()
    mocks.moveTodo.mockReturnValue(d.promise)
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = result.current.mutateAsync({ id: 'a', afterId: 'c' }) })
    await waitFor(() => expect(viewItems('today')).toEqual(['b', 'c', 'a']))
    expect(colItems('pending')).toEqual(['a', 'b', 'u1', 's1', 's2']) // neighbour not loaded in this column: untouched
    expect(mocks.moveTodo).toHaveBeenCalledWith('a', { afterId: 'c' })
    d.resolve({ todo: { ...A, position: 350 }, renumbered: false })
    await act(async () => { await promise })
    expect(getView('today')[2]).toMatchObject({ id: 'a', position: 350 })
    mocks.moveTodo.mockResolvedValue({ todo: C, renumbered: false })
    act(() => { void result.current.mutateAsync({ id: 'c', beforeId: 'b' }) })
    await waitFor(() => expect(viewItems('today')).toEqual(['c', 'b', 'a']))
    expect(mocks.moveTodo).toHaveBeenLastCalledWith('c', { beforeId: 'b' })
  })

  it('rejects a closed todo client-side with a typed error and never calls the API', async () => {
    const before = snapshotAll()
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    const error = await result.current.mutateAsync({ id: 'l1', afterId: 'a' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TodoClosedMoveError)
    expect((error as TodoClosedMoveError).code).toBe('TODO_CLOSED')
    expect(mocks.moveTodo).not.toHaveBeenCalled()
    expect(snapshotAll()).toEqual(before)
  })

  it('rolls back on a 409 TODO_CLOSED from the server and invalidates', async () => {
    const before = snapshotAll()
    const err = Object.assign(new Error('Reopen the todo before moving it.'), { response: { status: 409 } })
    mocks.moveTodo.mockRejectedValue(err)
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    await expect(result.current.mutateAsync({ id: 'a', afterId: 'c' })).rejects.toBe(err)
    expect(snapshotAll()).toEqual(before)
    expect(client.getQueryState(todoCacheKeys.view('user-a', 'today', { today: TODAY }))!.isInvalidated).toBe(true)
  })

  it('refetches the affected view first page after renumbered: true', async () => {
    client.setQueryData(todoCacheKeys.view('user-a', 'today', { today: TODAY }), {
      pages: [{ items: [A, B], next_cursor: 'c1' }, { items: [C], next_cursor: null }],
      pageParams: [undefined, 'c1'],
    })
    mocks.moveTodo.mockResolvedValue({ todo: { ...A, position: 1 }, renumbered: true })
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    await act(async () => { await result.current.mutateAsync({ id: 'a', afterId: 'b' }) })
    expect(client.getQueryData<InfiniteData<TodoViewPage>>(todoCacheKeys.view('user-a', 'today', { today: TODAY }))!.pages).toHaveLength(1)
  })

  it('surfaces a 429 with retryAfter and does not retry', async () => {
    const err = Object.assign(new Error('Too many'), { response: { status: 429 }, retryAfter: 17 })
    mocks.moveTodo.mockRejectedValue(err)
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    const e = (await result.current.mutateAsync({ id: 'a', afterId: 'c' }).catch((x: unknown) => x)) as { retryAfter: number }
    expect(e.retryAfter).toBe(17)
    expect(mocks.moveTodo).toHaveBeenCalledTimes(1)
  })
})

describe('checklist mutations', () => {
  const items: TodoChecklistItem[] = [
    { id: 'i1', text: 'one', done: true, done_at: '2026-10-18T09:00:00.000Z', position: 65536 },
    { id: 'i2', text: 'two', done: false, done_at: null, position: 131072 },
  ]
  const detailKey = todoDetailKey('user-a', 's1')
  const countsOf = () => getView('someday')[0]
  beforeEach(() => {
    client.setQueryData(todoCacheKeys.view('user-a', 'someday', { today: TODAY }), page([{ ...S1, checklist_total: 2, checklist_done: 1 }, S2]))
    client.setQueryData(detailKey, { ...S1, checklist_total: 2, checklist_done: 1, checklist: items })
  })
  const detail = () => client.getQueryData<TodoItem>(detailKey)!

  it('adds an item optimistically (temp id) and counts it in views and detail', async () => {
    const d = deferred<TodoChecklistItem>()
    mocks.addChecklistItem.mockReturnValue(d.promise)
    const { result } = renderHook(() => useAddChecklistItem(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = result.current.mutateAsync({ todoId: 's1', text: 'three' }) })
    await waitFor(() => expect(detail().checklist).toHaveLength(3))
    expect(detail().checklist![2]).toMatchObject({ text: 'three', done: false })
    expect(detail().checklist![2].id).toMatch(/^temp-/)
    expect(countsOf()).toMatchObject({ checklist_total: 3, checklist_done: 1 })
    expect(detail()).toMatchObject({ checklist_total: 3 })
    d.resolve({ id: 'i3', text: 'three', done: false, done_at: null, position: 196608 })
    await act(async () => { await promise })
    expect(detail().checklist!.map((i) => i.id)).toEqual(['i1', 'i2', 'i3'])
  })

  it('toggles done and adjusts checklist_done, rolling back on failure', async () => {
    mocks.updateChecklistItem.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useToggleChecklistItem(), { wrapper })
    act(() => { void result.current.mutateAsync({ todoId: 's1', itemId: 'i2', done: true }) })
    await waitFor(() => expect(detail().checklist![1].done).toBe(true))
    expect(detail().checklist![1].done_at).toBe(NOW.toISOString())
    expect(countsOf()).toMatchObject({ checklist_total: 2, checklist_done: 2 })
    expect(mocks.updateChecklistItem).toHaveBeenCalledWith('s1', 'i2', { done: true })
  })

  it('rolls back a failed toggle exactly', async () => {
    const before = snapshotAll()
    mocks.updateChecklistItem.mockRejectedValue(new Error('x'))
    const { result } = renderHook(() => useToggleChecklistItem(), { wrapper })
    await expect(result.current.mutateAsync({ todoId: 's1', itemId: 'i1', done: false })).rejects.toThrow('x')
    expect(snapshotAll()).toEqual(before)
  })

  it('edits text, deletes (updating counts) and moves', async () => {
    mocks.updateChecklistItem.mockReturnValue(new Promise(() => {}))
    mocks.deleteChecklistItem.mockReturnValue(new Promise(() => {}))
    mocks.moveChecklistItem.mockReturnValue(new Promise(() => {}))
    const edit = renderHook(() => useEditChecklistItem(), { wrapper })
    const del = renderHook(() => useDeleteChecklistItem(), { wrapper })
    const mv = renderHook(() => useMoveChecklistItem(), { wrapper })
    act(() => { void edit.result.current.mutateAsync({ todoId: 's1', itemId: 'i2', text: 'TWO' }) })
    await waitFor(() => expect(detail().checklist![1].text).toBe('TWO'))
    expect(mocks.updateChecklistItem).toHaveBeenCalledWith('s1', 'i2', { text: 'TWO' })
    act(() => { void mv.result.current.mutateAsync({ todoId: 's1', itemId: 'i2', beforeId: 'i1' }) })
    await waitFor(() => expect(detail().checklist!.map((i) => i.id)).toEqual(['i2', 'i1']))
    expect(mocks.moveChecklistItem).toHaveBeenCalledWith('s1', 'i2', { beforeId: 'i1' })
    act(() => { void del.result.current.mutateAsync({ todoId: 's1', itemId: 'i1' }) })
    await waitFor(() => expect(detail().checklist!.map((i) => i.id)).toEqual(['i2']))
    expect(countsOf()).toMatchObject({ checklist_total: 1, checklist_done: 0 })
  })

  it('surfaces a 429 on a checklist write with retryAfter and no retry', async () => {
    const err = Object.assign(new Error('slow'), { response: { status: 429 }, retryAfter: 5 })
    mocks.addChecklistItem.mockRejectedValue(err)
    const before = snapshotAll()
    const { result } = renderHook(() => useAddChecklistItem(), { wrapper })
    const e = (await result.current.mutateAsync({ todoId: 's1', text: 'x' }).catch((x: unknown) => x)) as { retryAfter: number }
    expect(e.retryAfter).toBe(5)
    expect(mocks.addChecklistItem).toHaveBeenCalledTimes(1)
    expect(snapshotAll()).toEqual(before)
  })
})

describe('isolation', () => {
  it('never touches or invalidates another user\'s keys, nor writes bare arrays under the todos prefix', async () => {
    seed('user-b', 'user-b')
    client.setQueryData(['todos', 'list', {}], [todo('legacy')])
    const otherBefore = JSON.parse(JSON.stringify(client.getQueriesData({ queryKey: ['todos', 'user-b'] })))
    const legacyBefore = JSON.stringify(client.getQueryData(['todos', 'list', {}]))
    mocks.updateTodoStatus.mockResolvedValue({ ...A, status: 'completed' })
    mocks.deleteTodo.mockResolvedValue(undefined)
    mocks.createTodo.mockResolvedValue(todo('n'))
    const c = renderHook(() => useCompleteTodo(), { wrapper })
    const d = renderHook(() => useDeleteTodo(), { wrapper })
    const n = renderHook(() => useCreateTodo(), { wrapper })
    await act(async () => { await c.result.current.mutateAsync('a') })
    await act(async () => { await d.result.current.mutateAsync('b') })
    await act(async () => { await n.result.current.mutateAsync({ title: 'n', scheduledFor: TODAY }) })
    expect(JSON.parse(JSON.stringify(client.getQueriesData({ queryKey: ['todos', 'user-b'] })))).toEqual(otherBefore)
    for (const [key] of client.getQueriesData({ queryKey: ['todos', 'user-b'] })) {
      expect(client.getQueryState(key)!.isInvalidated).toBe(false)
    }
    expect(JSON.stringify(client.getQueryData(['todos', 'list', {}]))).toBe(legacyBefore)
    // v2 data under the prefix is never a bare array
    for (const [key, data] of client.getQueriesData({ queryKey: ['todos', 'user-a'] })) {
      expect(Array.isArray(data), JSON.stringify(key)).toBe(false)
    }
  })

  it('invalidates the signed-in user\'s views, counts, columns and the v1 lists on settle', async () => {
    client.setQueryData(['todos', 'list', {}], [todo('legacy')])
    mocks.updateTodoStatus.mockResolvedValue({ ...A, status: 'completed' })
    const { result } = renderHook(() => useCompleteTodo(), { wrapper })
    await act(async () => { await result.current.mutateAsync('a') })
    for (const [key] of client.getQueriesData({ queryKey: ['todos'] })) {
      expect(client.getQueryState(key)!.isInvalidated, JSON.stringify(key)).toBe(true)
    }
  })
})

const API_MOCKS = ['createTodo', 'updateTodo', 'updateTodoStatus', 'deleteTodo', 'moveTodo', 'addChecklistItem', 'updateChecklistItem', 'deleteChecklistItem', 'moveChecklistItem'] as const
function expectNoTempIdSentToApi() {
  for (const name of API_MOCKS) {
    for (const call of mocks[name].mock.calls) {
      expect(JSON.stringify(call), name).not.toContain('temp-')
    }
  }
}
const tempRow = (bucket: string) => getView(bucket).find((i) => i.id.startsWith('temp-'))!

describe('temp ids never reach the API (HIGH-1)', () => {
  it('complete on a temp todo waits for the create and uses the real id', async () => {
    const d = deferred<TodoItem>()
    mocks.createTodo.mockReturnValue(d.promise)
    mocks.updateTodoStatus.mockResolvedValue({})
    const create = renderHook(() => useCreateTodo(), { wrapper })
    const complete = renderHook(() => useCompleteTodo(), { wrapper })
    let created!: Promise<unknown>
    act(() => { created = create.result.current.mutateAsync({ title: 'n', scheduledFor: TODAY }) })
    await waitFor(() => expect(viewItems('today')).toHaveLength(4))
    const tempId = tempRow('today').id
    let done!: Promise<unknown>
    act(() => { done = complete.result.current.mutateAsync(tempId) })
    await waitFor(() => expect(viewItems('logbook')).toContain(tempId))
    expect(mocks.updateTodoStatus).not.toHaveBeenCalled()
    d.resolve(todo('srv', { scheduled_for: TODAY, position: 700 }))
    await act(async () => { await created; await done })
    expect(mocks.updateTodoStatus).toHaveBeenCalledWith('srv', 'completed')
    expect(viewItems('logbook')).toContain('srv')
    expect(getView('logbook').find((i) => i.id === 'srv')!.status).toBe('completed')
    expectNoTempIdSentToApi()
  })

  it('delete on a temp todo uses the real id', async () => {
    const d = deferred<TodoItem>()
    mocks.createTodo.mockReturnValue(d.promise)
    mocks.deleteTodo.mockResolvedValue(undefined)
    const create = renderHook(() => useCreateTodo(), { wrapper })
    const del = renderHook(() => useDeleteTodo(), { wrapper })
    let created!: Promise<unknown>
    act(() => { created = create.result.current.mutateAsync({ title: 'n' }) })
    await waitFor(() => expect(viewItems('someday')).toHaveLength(3))
    const tempId = tempRow('someday').id
    let removed!: Promise<unknown>
    act(() => { removed = del.result.current.mutateAsync(tempId) })
    await waitFor(() => expect(viewItems('someday')).toHaveLength(2))
    d.resolve(todo('srv2'))
    await act(async () => { await created; await removed })
    expect(mocks.deleteTodo).toHaveBeenCalledWith('srv2')
    expectNoTempIdSentToApi()
  })

  it('move resolves the todo and its neighbour when both are temporary', async () => {
    const d1 = deferred<TodoItem>()
    const d2 = deferred<TodoItem>()
    mocks.createTodo.mockReturnValueOnce(d1.promise).mockReturnValueOnce(d2.promise)
    mocks.moveTodo.mockResolvedValue({ todo: todo('r1'), renumbered: false })
    const create = renderHook(() => useCreateTodo(), { wrapper })
    const move = renderHook(() => useMoveTodo(), { wrapper })
    let p1!: Promise<unknown>
    let p2!: Promise<unknown>
    act(() => { p1 = create.result.current.mutateAsync({ title: 'one' }) })
    await waitFor(() => expect(viewItems('someday')).toHaveLength(3))
    act(() => { p2 = create.result.current.mutateAsync({ title: 'two' }) })
    await waitFor(() => expect(viewItems('someday')).toHaveLength(4))
    const [t1, t2] = getView('someday').filter((i) => i.id.startsWith('temp-')).map((i) => i.id)
    let moved!: Promise<unknown>
    act(() => { moved = move.result.current.mutateAsync({ id: t1, afterId: t2 }) })
    await waitFor(() => expect(viewItems('someday').slice(2)).toEqual([t2, t1]))
    expect(mocks.moveTodo).not.toHaveBeenCalled()
    d1.resolve(todo('r1'))
    d2.resolve(todo('r2'))
    await act(async () => { await p1; await p2; await moved })
    expect(mocks.moveTodo).toHaveBeenCalledWith('r1', { afterId: 'r2' })
    expectNoTempIdSentToApi()
  })

  it('toggling a temp checklist item waits for the add', async () => {
    client.setQueryData(todoDetailKey('user-a', 's1'), { ...S1, checklist_total: 0, checklist_done: 0, checklist: [] })
    const d = deferred<TodoChecklistItem>()
    mocks.addChecklistItem.mockReturnValue(d.promise)
    mocks.updateChecklistItem.mockResolvedValue({})
    const add = renderHook(() => useAddChecklistItem(), { wrapper })
    const toggle = renderHook(() => useToggleChecklistItem(), { wrapper })
    let added!: Promise<unknown>
    act(() => { added = add.result.current.mutateAsync({ todoId: 's1', text: 'x' }) })
    const detail = () => client.getQueryData<TodoItem>(todoDetailKey('user-a', 's1'))!
    await waitFor(() => expect(detail().checklist).toHaveLength(1))
    const tempItem = detail().checklist![0].id
    let toggled!: Promise<unknown>
    act(() => { toggled = toggle.result.current.mutateAsync({ todoId: 's1', itemId: tempItem, done: true }) })
    await waitFor(() => expect(detail().checklist![0].done).toBe(true))
    expect(mocks.updateChecklistItem).not.toHaveBeenCalled()
    d.resolve({ id: 'i9', text: 'x', done: false, done_at: null, position: 65536 })
    await act(async () => { await added; await toggled })
    expect(mocks.updateChecklistItem).toHaveBeenCalledWith('s1', 'i9', { done: true })
    expect(detail().checklist![0]).toMatchObject({ id: 'i9', done: true })
    expectNoTempIdSentToApi()
  })

  it('a failed create rejects its dependents without any request', async () => {
    const d = deferred<TodoItem>()
    mocks.createTodo.mockReturnValue(d.promise)
    const create = renderHook(() => useCreateTodo(), { wrapper })
    const complete = renderHook(() => useCompleteTodo(), { wrapper })
    let created!: Promise<unknown>
    act(() => { created = create.result.current.mutateAsync({ title: 'n', scheduledFor: TODAY }).catch(() => 'create failed') })
    await waitFor(() => expect(viewItems('today')).toHaveLength(4))
    let dep!: Promise<unknown>
    act(() => { dep = complete.result.current.mutateAsync(tempRow('today').id).catch((e: unknown) => e) })
    await waitFor(() => expect(viewItems('logbook')).toHaveLength(2))
    d.reject(new Error('create failed'))
    await act(async () => { await created })
    expect(await dep).toBeInstanceOf(TodoCreateFailedError)
    expect(mocks.updateTodoStatus).not.toHaveBeenCalled()
    expectNoTempIdSentToApi()
    await waitFor(() => expect(viewItems('today')).toEqual(['a', 'b', 'c']))
    expect(viewItems('logbook')).toEqual(['l1'])
    expect(getCounts()).toEqual(counts())
  })
})

describe('concurrent mutations (MEDIUM-2)', () => {
  it('a failure does not undo the optimistic state of a sibling, and the last settle converges to the server', async () => {
    const da = deferred<TodoItem>()
    const db = deferred<TodoItem>()
    mocks.updateTodoStatus.mockImplementation((id: string) => (id === 'a' ? da.promise : db.promise))
    const serverToday = { items: [{ ...A }, { ...C }], next_cursor: null }
    mocks.getView.mockResolvedValue(serverToday)
    mocks.getCounts.mockResolvedValue(counts())
    const observer = renderHook(() => useTodoView('today'), { wrapper })
    await waitFor(() => expect(observer.result.current.items.length).toBeGreaterThan(0))
    mocks.getView.mockClear()
    const complete = renderHook(() => useCompleteTodo(), { wrapper })
    let pb!: Promise<unknown>
    let pa!: Promise<unknown>
    act(() => { pb = complete.result.current.mutateAsync('b') })
    await waitFor(() => expect(viewItems('logbook')).toContain('b'))
    act(() => { pa = complete.result.current.mutateAsync('a').catch((e: unknown) => e) })
    await waitFor(() => expect(viewItems('logbook')).toContain('a'))
    da.reject(new Error('a failed'))
    await act(async () => { await pa })
    expect(viewItems('logbook')).toContain('b')
    expect(getCounts().logbook).toBeGreaterThanOrEqual(2)
    expect(mocks.getView).not.toHaveBeenCalled()
    db.resolve({ ...B, status: 'completed' })
    await act(async () => { await pb })
    await waitFor(() => expect(mocks.getView).toHaveBeenCalled())
    await waitFor(() => expect(observer.result.current.items.map((i) => i.id)).toEqual(['a', 'c']))
  })
})

describe('user switch (MEDIUM-3)', () => {
  it('a late failure after switching users recreates nothing of the previous user', async () => {
    seed('user-b', 'user-b')
    const d = deferred<TodoItem>()
    mocks.updateTodoStatus.mockReturnValue(d.promise)
    const hook = renderHook(() => useCompleteTodo(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = hook.result.current.mutateAsync('a').catch((e: unknown) => e) })
    await waitFor(() => expect(viewItems('logbook')).toContain('a'))
    const bBefore = JSON.stringify(client.getQueriesData({ queryKey: ['todos', 'user-b'] }))
    mocks.user.current = { id: 'user-b' }
    hook.rerender()
    await waitFor(() => expect(client.getQueryCache().findAll({ queryKey: ['todos', 'user-a'] })).toHaveLength(0))
    d.reject(new Error('late'))
    await act(async () => { await promise })
    expect(client.getQueryCache().findAll({ queryKey: ['todos', 'user-a'] })).toHaveLength(0)
    expect(JSON.stringify(client.getQueriesData({ queryKey: ['todos', 'user-b'] }))).toBe(bBefore)
    for (const [key] of client.getQueriesData({ queryKey: ['todos', 'user-b'] })) expect(client.getQueryState(key)!.isInvalidated).toBe(false)
  })

  it('a late success after switching users writes nothing either', async () => {
    const d = deferred<{ todo: TodoItem; renumbered: boolean }>()
    mocks.moveTodo.mockReturnValue(d.promise)
    const hook = renderHook(() => useMoveTodo(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = hook.result.current.mutateAsync({ id: 'a', afterId: 'c' }) })
    await waitFor(() => expect(viewItems('today')).toEqual(['b', 'c', 'a']))
    mocks.user.current = { id: 'user-b' }
    hook.rerender()
    await waitFor(() => expect(client.getQueryCache().findAll({ queryKey: ['todos', 'user-a'] })).toHaveLength(0))
    d.resolve({ todo: A, renumbered: true })
    await act(async () => { await promise })
    expect(client.getQueryCache().findAll({ queryKey: ['todos', 'user-a'] })).toHaveLength(0)
  })
})

describe('guards do not invalidate (LOW-4)', () => {
  it('a client-side closed-todo rejection leaves every query valid', async () => {
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    await result.current.mutateAsync({ id: 'l1', afterId: 'a' }).catch(() => undefined)
    for (const [key] of client.getQueriesData({ queryKey: ['todos'] })) expect(client.getQueryState(key)!.isInvalidated).toBe(false)
  })
})

describe('move details (LOW-5)', () => {
  it('places a todo between two adjacent neighbours named in either order', async () => {
    mocks.moveTodo.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 'c', beforeId: 'b', afterId: 'a' }) })
    await waitFor(() => expect(viewItems('today')).toEqual(['a', 'c', 'b']))
    expect(mocks.moveTodo).toHaveBeenCalledWith('c', { beforeId: 'b', afterId: 'a' })
  })

  it('falls back to afterId when the neighbours are not adjacent', async () => {
    mocks.moveTodo.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 'a', beforeId: 'c', afterId: 'b' }) })
    await waitFor(() => expect(viewItems('today')).toEqual(['b', 'a', 'c']))
  })

  it('renumbered: true refetches every active open view and Board column', async () => {
    mocks.getView.mockResolvedValue({ items: [A, B, C], next_cursor: null })
    const view = renderHook(() => useTodoView('today'), { wrapper })
    await waitFor(() => expect(view.result.current.items.length).toBeGreaterThan(0))
    mocks.getView.mockClear()
    client.setQueryData(todoCacheKeys.view('user-a', 'today', { today: TODAY }), {
      pages: [{ items: [A, B], next_cursor: 'c1' }, { items: [C], next_cursor: null }],
      pageParams: [undefined, 'c1'],
    })
    mocks.moveTodo.mockResolvedValue({ todo: { ...A, position: 1 }, renumbered: true })
    const { result } = renderHook(() => useMoveTodo(), { wrapper })
    await act(async () => { await result.current.mutateAsync({ id: 'a', afterId: 'b' }) })
    await waitFor(() => expect(mocks.getView).toHaveBeenCalled())
    expect(mocks.getView.mock.calls.every((c) => c[1].cursor === undefined)).toBe(true)
    expect(client.getQueryState(todoCacheKeys.status('user-a', 'pending', {}))!.isInvalidated).toBe(true)
  })

  it('removes a repositioned item when its new place is beyond the loaded pages', async () => {
    client.setQueryData(todoCacheKeys.view('user-a', 'someday', { sort: 'priority', today: TODAY }), {
      pages: [{ items: [{ ...S1, priority: 'urgent' }, { ...S2, priority: 'medium' }], next_cursor: 'more' }],
      pageParams: [undefined],
    })
    mocks.updateTodo.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useSetPriority(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 's1', priority: 'low' }) })
    await waitFor(() =>
      expect(
        client.getQueryData<ViewDataT>(todoCacheKeys.view('user-a', 'someday', { sort: 'priority', today: TODAY }))!.pages[0].items.map((i) => i.id),
      ).toEqual(['s2']),
    )
  })
})
type ViewDataT = InfiniteData<TodoViewPage>

describe('error cases roll back exactly', () => {
  it('429 on move (retryAfter kept), 404 on move, 409 CHECKLIST_LIMIT_REACHED on add', async () => {
    const before = snapshotAll()
    const e429 = Object.assign(new Error('slow'), { response: { status: 429 }, retryAfter: 9 })
    mocks.moveTodo.mockRejectedValueOnce(e429).mockRejectedValueOnce(Object.assign(new Error('nf'), { response: { status: 404 } }))
    const move = renderHook(() => useMoveTodo(), { wrapper })
    await expect(move.result.current.mutateAsync({ id: 'a', afterId: 'c' })).rejects.toBe(e429)
    expect(snapshotAll()).toEqual(before)
    await expect(move.result.current.mutateAsync({ id: 'a', afterId: 'c' })).rejects.toThrow('nf')
    expect(snapshotAll()).toEqual(before)
    client.setQueryData(todoDetailKey('user-a', 's1'), { ...S1, checklist_total: 50, checklist: [] })
    const withDetail = snapshotAll()
    mocks.addChecklistItem.mockRejectedValue(Object.assign(new Error('limit'), { response: { status: 409 } }))
    const add = renderHook(() => useAddChecklistItem(), { wrapper })
    await expect(add.result.current.mutateAsync({ todoId: 's1', text: 'x' })).rejects.toThrow('limit')
    expect(snapshotAll()).toEqual(withDetail)
  })
})

describe('counts edge cases', () => {
  it('cancelling counts into the logbook and closed_today with no completed_at; reopening from cancelled reverses', async () => {
    mocks.updateTodoStatus.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useSetTodoStatus(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 'a', status: 'cancelled' }) })
    await waitFor(() => expect(viewItems('logbook')).toContain('a'))
    const row = getView('logbook').find((i) => i.id === 'a')!
    expect(row).toMatchObject({ status: 'cancelled', closed_at: NOW.toISOString() })
    expect(row.completed_at).toBeUndefined()
    expect(getCounts()).toMatchObject({ logbook: 2, today: { total: 2, later: 0, closed_today: 2 } })
    act(() => { void result.current.mutateAsync({ id: 'a', status: 'pending' }) })
    await waitFor(() => expect(viewItems('logbook')).not.toContain('a'))
    expect(getCounts()).toMatchObject({ logbook: 1, today: { total: 3, later: 1, closed_today: 1 } })
    expect(getView('today').find((i) => i.id === 'a')).toMatchObject({ status: 'pending', closed_at: null })
  })

  it('an upcoming todo set in_progress appears in Today now', async () => {
    mocks.updateTodoStatus.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useSetTodoStatus(), { wrapper })
    act(() => { void result.current.mutateAsync({ id: 'u1', status: 'in_progress' }) })
    await waitFor(() => expect(viewItems('today')).toContain('u1'))
    expect(viewItems('upcoming')).toEqual([])
    expect(getCounts()).toMatchObject({ upcoming: 0, today: { total: 4, now: 2 } })
  })

  it('a null closed_today stays null', async () => {
    client.setQueryData(todoCacheKeys.counts('user-a', TODAY), { ...counts(), today: { ...counts().today, closed_today: null } })
    mocks.updateTodoStatus.mockReturnValue(new Promise(() => {}))
    const { result } = renderHook(() => useCompleteTodo(), { wrapper })
    act(() => { void result.current.mutateAsync('a') })
    await waitFor(() => expect(getCounts().logbook).toBe(2))
    expect(getCounts().today.closed_today).toBeNull()
  })

  it('a paginated view skips an insert that belongs past the loaded pages (no duplicate), counts still move', async () => {
    client.setQueryData(todoCacheKeys.view('user-a', 'someday', { today: TODAY }), page([S1, S2], 'more'))
    const d = deferred<TodoItem>()
    mocks.createTodo.mockReturnValue(d.promise)
    const { result } = renderHook(() => useCreateTodo(), { wrapper })
    let promise!: Promise<unknown>
    act(() => { promise = result.current.mutateAsync({ title: 'later' }) })
    await waitFor(() => expect(getCounts().someday).toBe(3))
    expect(viewItems('someday')).toEqual(['s1', 's2'])
    d.resolve(todo('srv3', { position: 900 }))
    await act(async () => { await promise })
    expect(viewItems('someday')).toEqual(['s1', 's2'])
  })
})

describe('failed checklist add with a dependent', () => {
  it('removes the temp item and restores the counts without any request for the dependent', async () => {
    client.setQueryData(todoCacheKeys.view('user-a', 'someday', { today: TODAY }), page([{ ...S1, checklist_total: 0, checklist_done: 0 }, S2]))
    client.setQueryData(todoDetailKey('user-a', 's1'), { ...S1, checklist_total: 0, checklist_done: 0, checklist: [] })
    const d = deferred<TodoChecklistItem>()
    mocks.addChecklistItem.mockReturnValue(d.promise)
    const add = renderHook(() => useAddChecklistItem(), { wrapper })
    const toggle = renderHook(() => useToggleChecklistItem(), { wrapper })
    const detail = () => client.getQueryData<TodoItem>(todoDetailKey('user-a', 's1'))!
    let pa!: Promise<unknown>
    act(() => { pa = add.result.current.mutateAsync({ todoId: 's1', text: 'x' }).catch(() => 'failed') })
    await waitFor(() => expect(detail().checklist).toHaveLength(1))
    let pt!: Promise<unknown>
    act(() => { pt = toggle.result.current.mutateAsync({ todoId: 's1', itemId: detail().checklist![0].id, done: true }).catch((e: unknown) => e) })
    await waitFor(() => expect(detail().checklist![0].done).toBe(true))
    d.reject(new Error('limit'))
    await act(async () => { await pa })
    expect(await pt).toBeInstanceOf(TodoCreateFailedError)
    expect(detail().checklist).toEqual([])
    expect(detail()).toMatchObject({ checklist_total: 0, checklist_done: 0 })
    expect(getView('someday')[0]).toMatchObject({ checklist_total: 0, checklist_done: 0 })
    expect(mocks.updateChecklistItem).not.toHaveBeenCalled()
  })
})
