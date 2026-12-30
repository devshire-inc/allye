import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import { LIVE_SSE_EVENT_NAMES, LIVE_SSE_EVENTS, type LiveEvent, type LiveEventsPage, type LiveSnapshot, type LiveLogRow, type LiveTrail, type LiveTrailItem } from '@/types/live.types'
import { makeLiveRun, makeLiveSnapshot, makeLiveSpec, makeLiveStep, makeLiveSubagent, makeLiveToolPush } from '@/test/fixtures/live'

const handlers = new Map<string, (payload: unknown) => void>()
let connectionCb: ((e: 'open' | 'error') => void) | null = null
const on = vi.fn((event: string, cb: (payload: unknown) => void) => handlers.set(event, cb))
const off = vi.fn((event: string) => handlers.delete(event))
const onConnectionChange = vi.fn((cb: (e: 'open' | 'error') => void) => {
  connectionCb = cb
  return () => {
    connectionCb = null
  }
})
const isConnected = vi.fn(() => true)
vi.mock('@/lib/sse-service', () => ({ sseService: { on, off, onConnectionChange, isConnected } }))

const getSnapshot = vi.fn<() => Promise<LiveSnapshot>>()
const getRunEvents = vi.fn<(runId: string, params?: { before?: string | null; limit?: number }) => Promise<LiveEventsPage>>()
vi.mock('@/services/live.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/live.service')>()
  return {
    ...actual,
    liveService: { getSnapshot: () => getSnapshot(), getRunEvents: (...args: Parameters<typeof getRunEvents>) => getRunEvents(...args) },
  }
})

const setOffset = vi.fn()
vi.mock('@/hooks/use-live-clock', () => ({ setLiveServerOffset: (ms: number) => setOffset(ms) }))

const {
  useLiveRealtime,
  appendTrailPhrases,
  isRunStale,
  liveServerOffsetMs,
  LIVE_COALESCE_WINDOW_MS,
  LIVE_POLL_INTERVAL_MS,
  LIVE_OFFLINE_AFTER_MS,
  LIVE_STALE_AFTER_MS,
  LIVE_MAX_LOG_ROWS,
  LIVE_MAX_SUBAGENTS,
  LIVE_UNKNOWN_REFETCH_MIN_MS,
} = await import('@/hooks/use-live-realtime')

const T0 = '2026-10-20T12:00:00.000Z'
const T0_MS = Date.parse(T0)
const key = queryKeys.live.snapshot()

function setup(snapshot: LiveSnapshot = makeLiveSnapshot()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  queryClient.setQueryData(key, snapshot)
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  const set = vi.spyOn(queryClient, 'setQueryData')
  const hook = renderHook(() => useLiveRealtime(), { wrapper })
  set.mockClear()
  const snap = () => queryClient.getQueryData<LiveSnapshot>(key)!
  return { queryClient, set, hook, snap }
}

const emit = (name: string, payload: unknown) => handlers.get(name)?.(payload)
const flush = () => act(() => vi.advanceTimersByTimeAsync(LIVE_COALESCE_WINDOW_MS))
const settle = () => act(() => vi.advanceTimersByTimeAsync(0))

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T0_MS)
  vi.clearAllMocks()
  handlers.clear()
  connectionCb = null
  isConnected.mockReturnValue(true)
  getSnapshot.mockResolvedValue(makeLiveSnapshot({ serverTime: T0 }))
  getRunEvents.mockResolvedValue({ events: [], nextBefore: null })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('pure helpers', () => {
  it('computes the server offset as serverTime minus the local clock at fetch', () => {
    expect(liveServerOffsetMs(T0, T0_MS - 5000)).toBe(5000)
    expect(liveServerOffsetMs('garbage', T0_MS)).toBe(0)
  })

  it('isRunStale: working/started runs only, 5 minutes behind the corrected clock', () => {
    const run = makeLiveRun({ state: 'working', lastEventAt: T0 })
    const at5 = T0_MS + LIVE_STALE_AFTER_MS
    expect(isRunStale(run, at5 - 1, 0)).toBe(false)
    expect(isRunStale(run, at5, 0)).toBe(true)
    expect(isRunStale({ ...run, state: 'started' }, at5, 0)).toBe(true)
    expect(isRunStale({ ...run, state: 'waiting_input' }, at5, 0)).toBe(false)
    expect(isRunStale({ ...run, endedAt: T0 }, at5, 0)).toBe(false)
    // the local clock is 1 minute behind the server: corrected now = local + offset
    expect(isRunStale(run, at5 - 60_000, 60_000)).toBe(true)
    expect(isRunStale(run, at5 - 60_000, 0)).toBe(false)
  })
})

describe('useLiveRealtime subscriptions', () => {
  it('subscribes to the seven live events (live.tool included) and cleans up', () => {
    const { hook } = setup()
    expect(Object.values(LIVE_SSE_EVENTS)).toHaveLength(7)
    expect([...handlers.keys()]).toContain('live.tool')
    expect([...handlers.keys()].sort()).toEqual(Object.values(LIVE_SSE_EVENTS).sort())
    hook.unmount()
    expect(off).toHaveBeenCalledTimes(Object.values(LIVE_SSE_EVENTS).length)
    expect(connectionCb).toBeNull()
  })
})

describe('delta patches (AC-03)', () => {
  it('run.updated merges the run, keeps subagents and clears stale', async () => {
    const run = makeLiveRun({ stale: true, subagents: [makeLiveSubagent()] })
    const { snap } = setup(makeLiveSnapshot({ runs: [run] }))
    const { subagents: _s, ...rest } = run
    emit('live.run.updated', { ...rest, state: 'waiting_input', lastEventAt: '2026-10-20T12:00:30.000Z', stale: true })
    await flush()
    const r = snap().runs[0]
    expect(r.state).toBe('waiting_input')
    expect(r.stale).toBe(false)
    expect(r.subagents).toHaveLength(1)
  })

  it('run.updated older than the cached lastEventAt is discarded', async () => {
    const { snap, set } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ lastEventAt: '2026-10-20T12:00:30.000Z' })] }))
    const { subagents: _s, ...rest } = makeLiveRun()
    emit('live.run.updated', { ...rest, state: 'idle' })
    await flush()
    expect(snap().runs[0].state).toBe('working')
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('run.ended marks the run ended', async () => {
    const { snap } = setup()
    emit('live.run.ended', { id: 'run-1', endReason: 'clear', endedAt: '2026-10-20T12:01:00.000Z' })
    await flush()
    expect(snap().runs[0]).toMatchObject({ endReason: 'clear', endedAt: '2026-10-20T12:01:00.000Z' })
  })

  it('subagent.updated upserts by id', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent()] })] }))
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'sub-1', state: 'ended', outcome: 'success', endedAt: T0 }) })
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'sub-2' }) })
    await flush()
    const subs = snap().runs[0].subagents
    expect(subs.map((s) => [s.id, s.state])).toEqual([['sub-1', 'ended'], ['sub-2', 'running']])
  })

  it('a late running update never regresses an ended subagent', async () => {
    const ended = makeLiveSubagent({ state: 'ended', endedAt: T0 })
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [ended] })] }))
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ state: 'running' }) })
    await flush()
    expect(snap().runs[0].subagents[0].state).toBe('ended')
  })

  it('live.event prepends, dedupes by id and keeps at most 50 rows', async () => {
    const existing: LiveLogRow[] = Array.from({ length: 50 }, (_, i) => ({
      id: `e${i}`, at: T0, runId: 'run-1', kind: 'state' as const,
    }))
    const { snap } = setup(makeLiveSnapshot({ events: existing }))
    emit('live.event', { event: { id: 'new', at: '2026-10-20T12:00:05.000Z', runId: 'run-1', kind: 'gate' } })
    emit('live.event', { event: { id: 'e3', at: T0, runId: 'run-1', kind: 'state' } })
    await flush()
    expect(snap().events).toHaveLength(LIVE_MAX_LOG_ROWS)
    expect(snap().events[0].id).toBe('new')
    expect(snap().events.filter((e) => e.id === 'e3')).toHaveLength(1)
    expect(snap().events.at(-1)?.id).toBe('e48')
  })

  it('spec.progress sets the task status and creates no client row (task moves are server rows, ALY-259 decision a)', async () => {
    const existing: LiveLogRow[] = Array.from({ length: 50 }, (_, i) => ({
      id: `e${i}`, at: T0, runId: 'run-1', kind: 'state' as const,
    }))
    const { snap, hook } = setup(makeLiveSnapshot({ events: existing }))
    emit('live.spec.progress', { specKey: 'ALY-2', taskKey: 'ALY-2.1', from: 'in_progress', to: 'done' })
    await flush()
    expect(snap().specs[0].tasks[0].status).toBe('done')
    expect(snap().events).toBe(existing)
    hook.unmount()
  })

  it('spec.progress for a spec not in the snapshot is ignored (no row)', async () => {
    const { snap } = setup()
    emit('live.spec.progress', { specKey: 'ZZZ-9', taskKey: 'ZZZ-9.1', from: 'todo', to: 'done' })
    await flush()
    expect(snap().events).toHaveLength(0)
  })

  it.each([
    ['live.run.updated', { ...makeLiveRun({ id: 'ghost' }), subagents: undefined }],
    ['live.run.ended', { id: 'ghost', endReason: 'clear', endedAt: T0 }],
    ['live.subagent.updated', { runId: 'ghost', subagent: makeLiveSubagent() }],
    ['live.event', { event: { id: 'x', at: T0, runId: 'ghost', kind: 'state' } }],
  ])('%s for an unknown run re-fetches and creates no row (D-05)', async (name, payload) => {
    const { snap } = setup()
    emit(name, payload)
    await flush()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    expect(snap().runs.map((r) => r.id)).toEqual(['run-1'])
    expect(snap().events).toHaveLength(0)
  })

  it('malformed payloads are ignored', async () => {
    const { snap, set } = setup()
    for (const name of LIVE_SSE_EVENT_NAMES) {
      if (name === 'live.resync') continue
      emit(name, null)
      emit(name, 'x')
      emit(name, { bogus: 1 })
    }
    await flush()
    expect(getSnapshot).not.toHaveBeenCalled()
    expect(snap().runs[0].state).toBe('working')
    expect(set.mock.calls.length).toBeLessThanOrEqual(1)
  })

  it('no snapshot in cache: deltas create nothing', async () => {
    const { queryClient, set } = setup()
    queryClient.removeQueries({ queryKey: key })
    emit('live.event', { event: { id: 'x', at: T0, runId: 'run-1', kind: 'state' } })
    await flush()
    // the updater runs but returns undefined, which TanStack treats as no write
    expect(queryClient.getQueryData(key)).toBeUndefined()
    expect(set).toHaveBeenCalledTimes(1)
  })
})

describe('coalescing (AC-04)', () => {
  it('applies all events of a 300 ms window as one setQueryData write', async () => {
    const { set, snap } = setup()
    emit('live.event', { event: { id: 'a', at: T0, runId: 'run-1', kind: 'state' } })
    await act(() => vi.advanceTimersByTimeAsync(100))
    emit('live.event', { event: { id: 'b', at: T0, runId: 'run-1', kind: 'gate' } })
    emit('live.run.ended', { id: 'run-1', endReason: 'clear', endedAt: T0 })
    expect(set).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_COALESCE_WINDOW_MS - 100))
    expect(set).toHaveBeenCalledTimes(1)
    expect(snap().events.map((e) => e.id)).toEqual(['b', 'a'])
    expect(snap().runs[0].endReason).toBe('clear')
  })

  it('logs the cost of a delta on 20 runs / 100 tasks (not asserted)', async () => {
    const runs = Array.from({ length: 20 }, (_, i) => makeLiveRun({ id: `r${i}`, shortId: `s${i}` }))
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      key: `ALY-2.${i}`, title: 't', status: 'todo' as const, blocked: false, position: i, dependsOn: [],
    }))
    const { snap } = setup(makeLiveSnapshot({ runs, specs: [makeLiveSpec({ tasks })] }))
    emit('live.spec.progress', { specKey: 'ALY-2', taskKey: 'ALY-2.50', from: 'todo', to: 'done' })
    const t = vi.getRealSystemTime()
    await flush()
    console.info(`[bench] live delta on 20 runs/100 tasks (real wall clock, 1 ms resolution, includes timer plumbing): ${vi.getRealSystemTime() - t} ms`)
    expect(snap().specs[0].tasks[50].status).toBe('done')
  })
})

describe('resync, reconnect, polling (AC-05)', () => {
  it('live.resync re-fetches and replaces the server rows, keeping client rows by kind (ALY-215 BR-09)', async () => {
    // Amended (ALY-215 AC-15, ALY-259 decision a): the merged fetch keeps client rows (kind `tool`, no producer left); server
    // rows, task moves included, come from the fetch only.
    const snapshot = makeLiveSnapshot({
      runs: [makeLiveRun({ subagents: [makeLiveSubagent()] })],
      events: [{ id: 'old', at: T0, runId: 'run-1', kind: 'state' }, { id: 'client-tool', at: T0, runId: 'run-1', kind: 'tool' }, { id: 'move', at: T0, runId: 'run-1', kind: 'task', taskKey: 'ALY-2.1', from: 'todo', to: 'done' }],
    })
    const { snap } = setup(snapshot)
    expect(snap().events).toHaveLength(3)
    getSnapshot.mockResolvedValue(makeLiveSnapshot({ serverTime: T0, runs: [makeLiveRun({ subagents: [makeLiveSubagent()] })], events: [] }))
    emit('live.resync', {})
    await settle()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    expect(snap().events.map((e) => e.kind)).toEqual(['tool'])
  })

  it('a server row whose id looks local ("local:1", "tool:1") stays a server row and is replaced by the fetch', async () => {
    const lookalikes: LiveLogRow[] = [
      { id: 'tool:1', at: T0, runId: 'run-1', kind: 'state' },
      { id: 'local:1', at: T0, runId: 'run-1', kind: 'gate' },
    ]
    const { snap } = setup(makeLiveSnapshot({ events: lookalikes }))
    getSnapshot.mockResolvedValue(makeLiveSnapshot({ serverTime: T0, events: [] }))
    emit('live.resync', {})
    await settle()
    expect(snap().events).toHaveLength(0)
  })

  it('resync drops the pending queue (the fetch is the truth)', async () => {
    const { snap } = setup()
    emit('live.event', { event: { id: 'a', at: T0, runId: 'run-1', kind: 'state' } })
    emit('live.resync', {})
    await flush()
    expect(snap().events).toHaveLength(0)
  })

  it('connection goes reconnecting, then offline after the threshold; reconnect re-fetches', async () => {
    const { hook } = setup()
    expect(hook.result.current.connection).toBe('connected')
    act(() => connectionCb?.('error'))
    expect(hook.result.current.connection).toBe('reconnecting')
    await act(() => vi.advanceTimersByTimeAsync(LIVE_OFFLINE_AFTER_MS))
    expect(hook.result.current.connection).toBe('offline')
    getSnapshot.mockClear()
    act(() => connectionCb?.('open'))
    await settle()
    expect(hook.result.current.connection).toBe('connected')
    expect(getSnapshot).toHaveBeenCalledTimes(1)
  })

  it('the first open without a prior drop does not re-fetch', async () => {
    setup()
    act(() => connectionCb?.('open'))
    await settle()
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('polls every 30 s while the stream is down and stops when it is back', async () => {
    setup()
    act(() => connectionCb?.('error'))
    await act(() => vi.advanceTimersByTimeAsync(LIVE_POLL_INTERVAL_MS * 3))
    expect(getSnapshot).toHaveBeenCalledTimes(3)
    act(() => connectionCb?.('open'))
    await settle()
    getSnapshot.mockClear()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_POLL_INTERVAL_MS * 2))
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('a failed poll is swallowed and lastFetchedAt keeps the last success', async () => {
    const { hook } = setup()
    const before = hook.result.current.lastFetchedAt
    expect(before).not.toBeNull()
    act(() => connectionCb?.('error'))
    getSnapshot.mockRejectedValue(new Error('down'))
    await act(() => vi.advanceTimersByTimeAsync(LIVE_POLL_INTERVAL_MS))
    expect(hook.result.current.lastFetchedAt).toBe(before)
  })

  it('lastFetchedAt advances after a successful fetch', async () => {
    const { hook } = setup()
    const before = hook.result.current.lastFetchedAt
    await act(() => vi.advanceTimersByTimeAsync(5000))
    getSnapshot.mockResolvedValue(makeLiveSnapshot({ serverTime: new Date(T0_MS + 5000).toISOString() }))
    emit('live.resync', {})
    await settle()
    expect(hook.result.current.lastFetchedAt).toBeGreaterThan(before!)
  })
})

describe('stale derive (AC-12, BR-10)', () => {
  it('flags a working run 5 minutes after lastEventAt without a server event, only writing on change', async () => {
    const { snap, set } = setup()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_STALE_AFTER_MS - 60_000))
    expect(snap().runs[0].stale).toBe(false)
    expect(set).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(snap().runs[0].stale).toBe(true)
    expect(set).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(120_000))
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('an update to the run clears the flag', async () => {
    const { snap } = setup()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_STALE_AFTER_MS + 30_000))
    expect(snap().runs[0].stale).toBe(true)
    const { subagents: _s, ...rest } = makeLiveRun()
    emit('live.run.updated', { ...rest, lastEventAt: new Date(Date.now()).toISOString(), stale: true })
    await flush()
    expect(snap().runs[0].stale).toBe(false)
  })

  it('a live.event on the run clears the flag', async () => {
    const { snap } = setup()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_STALE_AFTER_MS + 30_000))
    expect(snap().runs[0].stale).toBe(true)
    emit('live.event', { event: { id: 'z', at: new Date(Date.now()).toISOString(), runId: 'run-1', kind: 'state' } })
    await flush()
    expect(snap().runs[0].stale).toBe(false)
  })
})

describe('delta validation', () => {
  const runPayload = (over: Record<string, unknown>) => {
    const { subagents: _s, ...rest } = makeLiveRun()
    return { ...rest, lastEventAt: '2026-10-20T12:00:30.000Z', ...over }
  }

  it('run.updated only takes the allow-listed fields, never deviceName, role, shortId or subagents', async () => {
    const hidden = makeLiveRun({ binding: { hidden: true }, subagents: [makeLiveSubagent({ taskKey: null })] })
    const { snap } = setup(makeLiveSnapshot({ runs: [hidden], specs: [] }))
    emit('live.run.updated', runPayload({
      state: 'idle',
      binding: makeLiveRun().binding,
      deviceName: 'evil',
      role: 'session',
      gates: [1],
      shortId: 'zzzz',
      subagents: [],
    }))
    await flush()
    const r = snap().runs[0]
    expect(r.state).toBe('idle')
    expect(r.deviceName).toBe('laptop')
    expect(r.role).toBe('bridge')
    expect(r.shortId).toBe('a1b2')
    expect(r.subagents).toHaveLength(1)
  })

  it.each([
    ['unparsable lastEventAt', { lastEventAt: 'nope' }],
    ['non-ISO stateSince', { stateSince: 'yesterday' }],
    ['unknown attention', { attention: 'panic' }],
    ['non-string state', { state: 5 }],
  ])('run.updated with %s is rejected whole', async (_n, over) => {
    const { snap } = setup()
    emit('live.run.updated', runPayload({ state: 'idle', ...over }))
    await flush()
    expect(snap().runs[0].state).toBe('working')
  })

  it('invalid subagent, event and progress payloads are ignored', async () => {
    const { snap } = setup()
    emit('live.subagent.updated', { runId: 'run-1', subagent: { ...makeLiveSubagent({ id: 'bad' }), state: 'zombie' } })
    emit('live.subagent.updated', { runId: 'run-1', subagent: { ...makeLiveSubagent({ id: 'bad2' }), startedAt: 'x' } })
    emit('live.event', { event: { id: 'bad', at: 'not a date', runId: 'run-1', kind: 'state' } })
    emit('live.spec.progress', { specKey: 'ALY-2', taskKey: 'ALY-2.1', from: 'todo', to: 'flying' })
    await flush()
    expect(snap().runs[0].subagents).toHaveLength(0)
    expect(snap().events).toHaveLength(0)
    expect(snap().specs[0].tasks[0].status).toBe('in_progress')
  })

  it('an event kind this client does not know is kept (D-01 additive)', async () => {
    const { snap } = setup()
    emit('live.event', { event: { id: 'k', at: T0, runId: 'run-1', kind: 'future_kind' } })
    await flush()
    expect(snap().events[0].id).toBe('k')
  })

  it('caps subagents per run, dropping the oldest ended first', async () => {
    const subs = Array.from({ length: LIVE_MAX_SUBAGENTS }, (_, i) =>
      makeLiveSubagent({ id: `s${i}`, state: i === 0 ? 'running' : 'ended', endedAt: i === 0 ? null : T0 }),
    )
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: subs })] }))
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'new' }) })
    await flush()
    const ids = snap().runs[0].subagents.map((x) => x.id)
    expect(ids).toHaveLength(LIVE_MAX_SUBAGENTS)
    expect(ids).toContain('s0')
    expect(ids).not.toContain('s1')
    expect(ids).toContain('new')
  })
})

describe('binding, gates and returnedCount patches (ALY-209 AC-04, BR-05)', () => {
  const runPayload = (over: Record<string, unknown>) => {
    const { subagents: _s, ...rest } = makeLiveRun()
    return { ...rest, lastEventAt: '2026-10-20T12:00:30.000Z', ...over }
  }

  it('applies changed gates, binding and returnedCount to the cached run', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ binding: null, subagents: [makeLiveSubagent()] })] }))
    const binding = { epic: null, spec: { key: 'ALY-9', title: 'Nine' }, taskKey: 'ALY-9.1', source: 'skill' }
    emit('live.run.updated', runPayload({ binding, gates: ['SHIELD_CLEAR', 'WATCHER_APPROVED'], returnedCount: 3 }))
    await flush()
    const r = snap().runs[0]
    expect(r.binding).toEqual(binding)
    expect(r.gates).toEqual(['SHIELD_CLEAR', 'WATCHER_APPROVED'])
    expect(r.returnedCount).toBe(3)
    expect(r.subagents).toHaveLength(1)
  })

  it('a null or hidden binding in the patch replaces the cached one', async () => {
    const { snap } = setup()
    emit('live.run.updated', runPayload({ binding: { hidden: true } }))
    await flush()
    expect(snap().runs[0].binding).toEqual({ hidden: true })
    emit('live.run.updated', runPayload({ binding: null, lastEventAt: '2026-10-20T12:00:40.000Z' }))
    await flush()
    expect(snap().runs[0].binding).toBeNull()
  })

  it('a patch without those fields leaves them alone', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ gates: ['CI_PENDING'], returnedCount: 2 })] }))
    emit('live.run.updated', { id: 'run-1', lastEventAt: '2026-10-20T12:00:30.000Z', state: 'idle' })
    await flush()
    expect(snap().runs[0].gates).toEqual(['CI_PENDING'])
    expect(snap().runs[0].returnedCount).toBe(2)
  })

  it('rejects a patch with a malformed returnedCount or gates whole', async () => {
    const { snap } = setup()
    emit('live.run.updated', runPayload({ state: 'idle', returnedCount: -1 }))
    emit('live.run.updated', runPayload({ state: 'idle', gates: 'SHIELD_CLEAR' }))
    await flush()
    expect(snap().runs[0].state).toBe('working')
  })

  // ALY-264 AC-12, D-04: a run.updated push carries the label fields, so a better label source shows up live.
  it('applies label, labelSource and cwdBase from a push, leniently, and leaves them alone when absent', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ cwdBase: 'repo' })] }))
    emit('live.run.updated', runPayload({ label: 'Auto title', labelSource: 'ai' }))
    await flush()
    expect(snap().runs[0]).toMatchObject({ label: 'Auto title', labelSource: 'ai', cwdBase: 'repo' })
    emit('live.run.updated', { id: 'run-1', lastEventAt: '2026-10-20T12:00:40.000Z', label: 'Mine', labelSource: 'explicit' })
    await flush()
    expect(snap().runs[0]).toMatchObject({ label: 'Mine', labelSource: 'explicit', cwdBase: 'repo' })
    emit('live.run.updated', { id: 'run-1', lastEventAt: '2026-10-20T12:00:50.000Z', state: 'idle', labelSource: 'manual', cwdBase: 9 })
    await flush()
    expect(snap().runs[0]).toMatchObject({ state: 'idle', label: 'Mine', labelSource: null, cwdBase: null })
  })

  it('keeps a subagent delta whose type is null (AC-02)', async () => {
    const { snap } = setup()
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'nt', type: null, role: null }) })
    await flush()
    expect(snap().runs[0].subagents.find((s) => s.id === 'nt')?.type).toBeNull()
  })
})

describe('unknown-run re-fetch throttle', () => {
  it('spaces re-fetches by 5 s with a single trailing one', async () => {
    setup()
    const ghost = (id: string) => ({ event: { id, at: T0, runId: 'ghost', kind: 'state' } })
    emit('live.event', ghost('a'))
    await flush()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    emit('live.event', ghost('b'))
    await flush()
    emit('live.event', ghost('c'))
    await flush()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(LIVE_UNKNOWN_REFETCH_MIN_MS))
    expect(getSnapshot).toHaveBeenCalledTimes(2)
    await act(() => vi.advanceTimersByTimeAsync(LIVE_UNKNOWN_REFETCH_MIN_MS * 2))
    expect(getSnapshot).toHaveBeenCalledTimes(2)
  })
})

describe('stale and offset ownership (BR-10)', () => {
  it('run.updated with an UNCHANGED lastEventAt clears the flag of a stale run', async () => {
    const { snap } = setup()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_STALE_AFTER_MS + 30_000))
    expect(snap().runs[0].stale).toBe(true)
    const { subagents: _s, ...rest } = makeLiveRun()
    emit('live.run.updated', { ...rest, stale: true })
    await flush()
    expect(snap().runs[0].stale).toBe(false)
  })

  it('derives stale with a non-zero server offset (server 60 s ahead of the local clock)', async () => {
    const { snap } = setup(makeLiveSnapshot({ serverTime: new Date(T0_MS + 60_000).toISOString() }))
    await act(() => vi.advanceTimersByTimeAsync(LIVE_STALE_AFTER_MS - 90_000))
    expect(snap().runs[0].stale).toBe(false)
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(snap().runs[0].stale).toBe(true)
  })

  it('the hook owns the server offset and pushes it to the shared clock on every fetch', async () => {
    setup(makeLiveSnapshot({ serverTime: new Date(T0_MS + 7000).toISOString() }))
    expect(setOffset).toHaveBeenLastCalledWith(7000)
    getSnapshot.mockResolvedValue(makeLiveSnapshot({ serverTime: new Date(T0_MS + 9000).toISOString() }))
    emit('live.resync', {})
    await settle()
    expect(setOffset).toHaveBeenLastCalledWith(9000)
  })
})

describe('delta flushed while a fetch is in flight (ALY-215 AC-15)', () => {
  it('a server row flushed mid-flight is replaced by the fetch result when the run is not newer', async () => {
    const { snap } = setup()
    let resolve!: (s: LiveSnapshot) => void
    getSnapshot.mockReturnValueOnce(new Promise<LiveSnapshot>((r) => (resolve = r)))
    emit('live.resync', {})
    emit('live.event', { event: { id: 'mid', at: T0, runId: 'run-1', kind: 'state' } })
    await flush()
    expect(snap().events.map((e) => e.id)).toEqual(['mid'])
    await act(async () => resolve(makeLiveSnapshot({ serverTime: T0 })))
    await settle()
    expect(snap().events).toHaveLength(0)
  })

  it('a deferred unknown-run refetch resolving after a newer flush keeps the newer run, its subagents and the client row', async () => {
    const { snap } = setup()
    let resolve!: (s: LiveSnapshot) => void
    getSnapshot.mockReturnValueOnce(new Promise<LiveSnapshot>((r) => (resolve = r)))
    emit('live.event', { event: { id: 'g', at: T0, runId: 'ghost', kind: 'state' } })
    await flush()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    const later = '2026-10-20T12:00:20.000Z'
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'mid-sub', startedAt: later }) })
    await flush()
    emit('live.tool', { runId: 'run-1', subagentId: 'mid-sub', tool: 'Bash', at: later })
    await flush()
    expect(snap().runs[0].lastEventAt).toBe(later)
    // The response was built before the flush: older run, no subagent.
    await act(async () => resolve(makeLiveSnapshot({ serverTime: '2026-10-20T12:00:10.000Z' })))
    await settle()
    expect(snap().serverTime).toBe('2026-10-20T12:00:10.000Z')
    expect(snap().runs[0].lastEventAt).toBe(later)
    expect(snap().runs[0].subagents.map((x) => x.id)).toEqual(['mid-sub'])
    expect(snap().runs[0].subagents[0].tool).toBe('Bash')
  })

  it.each([
    ['live.resync', () => emit('live.resync', {})],
    ['a reconnect', () => {
      act(() => connectionCb?.('error'))
      act(() => connectionCb?.('open'))
    }],
  ])('%s is authoritative: a run newer only through a log event is replaced (subagents and state)', async (_n, trigger) => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'missed-stop' })] })] }))
    // The cached run gets ahead of the server only through a client-visible event time.
    emit('live.event', { event: { id: 'e', at: '2026-10-20T12:00:30.000Z', runId: 'run-1', kind: 'state' } })
    await flush()
    expect(snap().runs[0].lastEventAt).toBe('2026-10-20T12:00:30.000Z')
    getSnapshot.mockResolvedValue(
      makeLiveSnapshot({
        serverTime: '2026-10-20T12:00:40.000Z',
        runs: [makeLiveRun({ state: 'idle', subagents: [makeLiveSubagent({ id: 'missed-stop', state: 'ended', endedAt: T0 })] })],
      }),
    )
    trigger()
    await settle()
    expect(snap().runs[0].state).toBe('idle')
    expect(snap().runs[0].lastEventAt).toBe(T0)
    expect(snap().runs[0].subagents[0].state).toBe('ended')
  })

  it('a resync joining an unknown-run refetch already in flight makes that response authoritative', async () => {
    const { snap } = setup()
    emit('live.event', { event: { id: 'e', at: '2026-10-20T12:00:30.000Z', runId: 'run-1', kind: 'state' } })
    await flush()
    let resolve!: (s: LiveSnapshot) => void
    getSnapshot.mockReturnValueOnce(new Promise<LiveSnapshot>((r) => (resolve = r)))
    emit('live.event', { event: { id: 'g', at: T0, runId: 'ghost', kind: 'state' } })
    await flush()
    emit('live.resync', {})
    await settle()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    await act(async () => resolve(makeLiveSnapshot({ serverTime: '2026-10-20T12:00:40.000Z', runs: [makeLiveRun({ state: 'idle' })] })))
    await settle()
    expect(snap().runs[0].state).toBe('idle')
  })

  it('overlapping resync, reconnect and unknown-run refetches share one request and leave no duplicate', async () => {
    const { snap } = setup()
    let resolve!: (s: LiveSnapshot) => void
    getSnapshot.mockReturnValueOnce(new Promise<LiveSnapshot>((r) => (resolve = r)))
    emit('live.event', { event: { id: 'g', at: T0, runId: 'ghost', kind: 'state' } })
    await flush()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    emit('live.resync', {})
    act(() => connectionCb?.('error'))
    act(() => connectionCb?.('open'))
    await settle()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    const events: LiveLogRow[] = [{ id: 's1', at: T0, runId: 'run-1', kind: 'state' }]
    await act(async () => resolve(makeLiveSnapshot({ serverTime: '2026-10-20T12:00:10.000Z', events })))
    await settle()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    expect(snap().events.map((e) => e.id)).toEqual(['s1'])
  })
})

describe('unknown ids (ALY-215 AC-16, BR-08)', () => {
  it.each([
    ['live.subagent.updated', (n: number) => ({ runId: 'ghost', subagent: makeLiveSubagent({ id: `s${n}` }) })],
    ['live.event', (n: number) => ({ event: { id: `g${n}`, at: T0, runId: 'ghost', kind: 'state' } })],
  ])('%s naming an unknown run schedules one throttled refetch', async (name, payload) => {
    setup()
    emit(name, payload(1))
    emit(name, payload(2))
    await flush()
    emit(name, payload(3))
    await flush()
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(LIVE_UNKNOWN_REFETCH_MIN_MS))
    expect(getSnapshot).toHaveBeenCalledTimes(2)
  })

  it('an unknown subagent of a known run is upserted without a refetch', async () => {
    const { snap } = setup()
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'brand-new' }) })
    await flush()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_UNKNOWN_REFETCH_MIN_MS))
    expect(snap().runs[0].subagents.map((x) => x.id)).toEqual(['brand-new'])
    expect(snap().runs[0].subagents[0].state).toBe('running')
    expect(getSnapshot).not.toHaveBeenCalled()
  })
})

describe('live.tool (ALY-215 AC-17, BR-10, D-18; ALY-264 D-02, D-12)', () => {
  const T1 = '2026-10-20T12:00:01.000Z'
  const T2 = '2026-10-20T12:00:02.000Z'
  const toolPush = (over: Record<string, unknown> = {}) => ({ runId: 'run-1', subagentId: 'sub-1', tool: 'Bash', activity: 'Running API unit suite', at: T0, ...over })
  const withSub = (over: Partial<LiveSnapshot> = {}) =>
    makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sub-1' }), makeLiveSubagent({ id: 'sub-2' })] })], ...over })
  const texts = (trail: { items: { text: string }[] } | null | undefined) => (trail?.items ?? []).map((i) => i.text)

  it('appends the pushed phrases, in order, to the trail of its row id, patches the tool and writes the cache once', async () => {
    const { snap, set } = setup(withSub())
    emit('live.tool', makeLiveToolPush())
    await flush()
    const sub = snap().runs[0].subagents[0]
    expect(sub.tool).toBe('Edit')
    expect(sub.trail).toEqual({
      items: [{ at: '2026-10-20T12:00:01.000Z', text: 'Read live.types.ts' }, { at: '2026-10-20T12:00:02.000Z', text: 'Edit live.service.ts' }],
      verbs: [],
      count: 2,
    })
    expect(snap().runs[0].subagents[1].trail ?? null).toBeNull()
    expect(snap().events).toEqual([])
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('extends the stored trail and bumps its exact count by the accepted phrases (verbs stay the server ones)', async () => {
    const stored = { items: [{ at: T0, text: 'Load the pilot skill' }], verbs: [{ verb: 'Load' as const, n: 1 }], count: 61 }
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sub-1', trail: stored })] })] }))
    emit('live.tool', makeLiveToolPush())
    await flush()
    expect(snap().runs[0].subagents[0].trail).toEqual({
      items: [stored.items[0], { at: T1, text: 'Read live.types.ts' }, { at: T2, text: 'Edit live.service.ts' }],
      verbs: [{ verb: 'Load', n: 1 }],
      count: 63,
    })
  })

  it('a run-level push (subagentId null) patches run.tool and appends to the run trail', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', makeLiveToolPush({ subagentId: null, agentKey: undefined, segment: undefined, tool: 'allye:spec_context', activity: null, phrases: [{ at: T1, text: 'Read spec ALY-2' }] }))
    await flush()
    expect(snap().runs[0]).toMatchObject({ tool: 'allye:spec_context', trail: { items: [{ at: T1, text: 'Read spec ALY-2' }], verbs: [], count: 1 } })
    expect(snap().runs[0].subagents.every((s) => (s.trail ?? null) === null)).toBe(true)
  })

  it('an older server push (activity only) adds that one phrase at the push time', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', toolPush())
    await flush()
    expect(snap().runs[0].subagents[0].trail).toEqual({ items: [{ at: T0, text: 'Running API unit suite' }], verbs: [], count: 1 })
  })

  it('collapses consecutive duplicates (also a re-delivered push) and counts only the accepted phrases', async () => {
    const { snap } = setup(withSub())
    const phrases = [{ at: T1, text: 'Run vitest' }, { at: T1, text: 'Run vitest' }, { at: T2, text: 'Edit tree.ts' }]
    emit('live.tool', makeLiveToolPush({ phrases }))
    await flush()
    emit('live.tool', makeLiveToolPush({ phrases }))
    emit('live.tool', makeLiveToolPush({ phrases: [{ at: '2026-10-20T12:00:03.000Z', text: 'Edit tree.ts' }, { at: '2026-10-20T12:00:04.000Z', text: 'Run vitest' }] }))
    await flush()
    const trail = snap().runs[0].subagents[0].trail
    expect(texts(trail)).toEqual(['Run vitest', 'Edit tree.ts', 'Run vitest'])
    expect(trail?.count).toBe(3)
  })

  it('keeps the newest 50 phrases while the count keeps every accepted phrase', async () => {
    const { snap } = setup(withSub())
    const batch = (from: number) => Array.from({ length: 30 }, (_, i) => ({ at: new Date(T0_MS + (from + i) * 1000).toISOString(), text: `phrase ${from + i}` }))
    emit('live.tool', makeLiveToolPush({ phrases: batch(0) }))
    emit('live.tool', makeLiveToolPush({ phrases: batch(30) }))
    await flush()
    const trail = snap().runs[0].subagents[0].trail
    expect(trail?.items).toHaveLength(50)
    expect(trail?.items[0].text).toBe('phrase 10')
    expect(trail?.items[49].text).toBe('phrase 59')
    expect(trail?.count).toBe(60)
  })

  it('records agentKey and segment from the push on a row that has none, and never overwrites them', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sub-1' }), makeLiveSubagent({ id: 'sub-2', agentKey: 'agent-x', segment: 2 })] })] }))
    emit('live.tool', makeLiveToolPush({ agentKey: 'agent-1', segment: 1 }))
    emit('live.tool', makeLiveToolPush({ subagentId: 'sub-2', agentKey: 'agent-1', segment: 0 }))
    await flush()
    expect(snap().runs[0].subagents[0]).toMatchObject({ agentKey: 'agent-1', segment: 1 })
    expect(snap().runs[0].subagents[1]).toMatchObject({ agentKey: 'agent-x', segment: 2 })
  })

  it('stores no client `activity` phrase on the run or a subagent (D-12)', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', makeLiveToolPush())
    emit('live.tool', makeLiveToolPush({ subagentId: null }))
    await flush()
    expect(snap().runs[0]).not.toHaveProperty('activity')
    expect(snap().runs[0].subagents[0]).not.toHaveProperty('activity')
  })

  it('never changes lastEventAt or stale, and never refetches', async () => {
    const run = makeLiveRun({ stale: true, lastEventAt: T0, subagents: [makeLiveSubagent({ id: 'sub-1' })] })
    const { snap } = setup(makeLiveSnapshot({ runs: [run] }))
    vi.setSystemTime(T0_MS + 60_000)
    emit('live.tool', toolPush({ at: '2026-10-20T12:01:00.000Z' }))
    await flush()
    expect(snap().runs[0].stale).toBe(true)
    expect(snap().runs[0].lastEventAt).toBe(T0)
    expect(snap().runs[0].subagents[0].tool).toBe('Bash')
    await act(() => vi.advanceTimersByTimeAsync(LIVE_UNKNOWN_REFETCH_MIN_MS))
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('the tool of the latest push wins for its source; a push without phrases keeps the trail', async () => {
    const events: LiveLogRow[] = [{ id: 'srv', at: '2026-10-20T12:00:10.000Z', runId: 'run-1', kind: 'state' }]
    const { snap } = setup(withSub({ events }))
    emit('live.tool', toolPush({ tool: 'Grep', activity: 'first' }))
    emit('live.tool', toolPush({ tool: 'Edit', activity: 'second' }))
    await flush()
    expect(snap().runs[0].subagents[0].tool).toBe('Edit')
    emit('live.tool', toolPush({ tool: 'Read', activity: undefined }))
    await flush()
    expect(snap().runs[0].subagents[0]).toMatchObject({ tool: 'Read' })
    expect(texts(snap().runs[0].subagents[0].trail)).toEqual(['first', 'second'])
    expect(snap().events).toEqual(events)
  })

  it('a subagent stop clears its tool and keeps its trail; other sources stay', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', toolPush())
    emit('live.tool', toolPush({ subagentId: 'sub-2' }))
    await flush()
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'sub-1', state: 'ended', outcome: 'pass', endedAt: T0, tool: 'Bash' }) })
    await flush()
    const [s1, s2] = snap().runs[0].subagents
    expect(s1).toMatchObject({ state: 'ended', tool: null })
    expect(texts(s1.trail)).toEqual(['Running API unit suite'])
    expect(texts(s2.trail)).toEqual(['Running API unit suite'])
  })

  it('a late push for a stopped subagent changes nothing', async () => {
    const { snap } = setup(withSub())
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'sub-1', state: 'ended', outcome: 'pass', endedAt: T0 }) })
    await flush()
    const before = snap()
    emit('live.tool', toolPush())
    await flush()
    expect(snap()).toBe(before)
  })

  it('a run end nulls the run and subagent trails', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', toolPush({ subagentId: null }))
    emit('live.tool', toolPush())
    await flush()
    emit('live.run.ended', { id: 'run-1', endReason: 'clear', endedAt: '2026-10-20T12:01:00.000Z' })
    await flush()
    const run = snap().runs[0]
    expect(run.trail).toBeNull()
    expect(run.subagents.every((s) => (s.trail ?? null) === null)).toBe(true)
  })

  it.each([
    ['unknown run', toolPush({ runId: 'ghost' })],
    ['ended run', toolPush({ runId: 'run-ended' })],
    ['unknown subagent (no row is invented)', toolPush({ subagentId: 'nobody' })],
    ['non-running subagent', toolPush({ subagentId: 'sub-done' })],
    ['invalid label', toolPush({ tool: '<img src=x>' })],
    ['label over 64', toolPush({ tool: 'a'.repeat(65) })],
    ['activity over 140 code points', toolPush({ activity: 'x'.repeat(141) })],
    ['astral activity over 140 code points', toolPush({ activity: '\u{1F680}'.repeat(141) })],
    ['non-string activity', toolPush({ activity: 42 })],
    ['missing at', { runId: 'run-1', subagentId: 'sub-1', tool: 'Bash' }],
    ['bad at', toolPush({ at: 'yesterday' })],
    ['runId too long', toolPush({ runId: 'r'.repeat(200) })],
    ['numeric subagentId', toolPush({ subagentId: 7 })],
    ['not an object', 'Bash'],
  ])('%s is a no-op: cache untouched, no refetch', async (_name, payload) => {
    const snapshot = makeLiveSnapshot({
      runs: [
        makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sub-1' }), makeLiveSubagent({ id: 'sub-done', state: 'ended', endedAt: T0 })] }),
        makeLiveRun({ id: 'run-ended', endedAt: T0, endReason: 'clear' }),
      ],
    })
    const { snap } = setup(snapshot)
    emit('live.tool', payload)
    await flush()
    await act(() => vi.advanceTimersByTimeAsync(LIVE_UNKNOWN_REFETCH_MIN_MS))
    expect(snap()).toBe(snapshot)
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('accepts 140 code points and strips unknown keys (never stored)', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', toolPush({ activity: 'y'.repeat(140), extra: 'nope' }))
    await flush()
    expect(snap().runs[0].subagents[0].trail?.items[0].text).toHaveLength(140)
    expect(JSON.stringify(snap())).not.toContain('nope')
  })

  it('keeps the persisted START and RESULT texts of a subagent delta next to the trail (ALY-259 D-44)', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', toolPush())
    await flush()
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'sub-1', desc: 'Build the parser', summary: null }) })
    await flush()
    expect(snap().runs[0].subagents[0]).toMatchObject({ desc: 'Build the parser', summary: null })
    expect(texts(snap().runs[0].subagents[0].trail)).toEqual(['Running API unit suite'])
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'sub-1', state: 'ended', endedAt: T0, desc: 'Build the parser', summary: 'Parser done' }) })
    await flush()
    expect(snap().runs[0].subagents[0]).toMatchObject({ summary: 'Parser done', tool: null })
  })

  it('a merged fetch whose snapshot carries no trail fields keeps the pushed trail of a running source', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', toolPush())
    emit('live.tool', toolPush({ subagentId: null, activity: 'Reading spec context' }))
    await flush()
    getSnapshot.mockResolvedValue(withSub({ serverTime: T0 }))
    emit('live.resync', {})
    await settle()
    expect(texts(snap().runs[0].trail)).toEqual(['Reading spec context'])
    expect(texts(snap().runs[0].subagents[0].trail)).toEqual(['Running API unit suite'])
  })

  it('a merged fetch drops the pushed trail of a stopped subagent unless the server sends one', async () => {
    const { snap } = setup(withSub())
    emit('live.tool', toolPush())
    await flush()
    getSnapshot.mockResolvedValue(
      makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sub-1', state: 'ended', endedAt: T0 })] })] }),
    )
    emit('live.resync', {})
    await settle()
    expect(snap().runs[0].subagents[0].trail ?? null).toBeNull()
  })
})

describe('appendTrailPhrases with command fields (ALY-270 D-01)', () => {
  const T1 = '2026-10-20T12:00:01.000Z'
  const T4 = '2026-10-20T12:00:04.000Z'
  const open = { at: T1, text: 'Run vitest', tu: 'toolu_1' }
  const trailOf = (...items: LiveTrailItem[]): LiveTrail => ({ items, verbs: [], count: items.length })

  it('merges `end` and `ok` onto the held phrase of the same `tu`, and counts nothing', () => {
    expect(appendTrailPhrases(trailOf(open), [{ ...open, end: T4, ok: true }])).toEqual(trailOf({ ...open, end: T4, ok: true }))
  })

  it('merges a copy of any time or text of the same `tu`', () => {
    expect(appendTrailPhrases(trailOf(open, { at: T4, text: 'Edit' }), [{ at: T4, text: 'other', tu: 'toolu_1', end: T4 }])?.items).toEqual([{ ...open, end: T4 }, { at: T4, text: 'Edit' }])
  })

  it('takes `tu` onto a phrase held without it', () => {
    expect(appendTrailPhrases(trailOf({ at: T1, text: 'Run vitest' }), [open])?.items).toEqual([open])
  })

  it('accepts a new command with the same text, consecutive or at the same time', () => {
    const next = appendTrailPhrases(trailOf(open), [{ ...open, tu: 'toolu_2' }, { ...open, at: T4, tu: 'toolu_3' }])
    expect(next?.items.map((i) => i.tu)).toEqual(['toolu_1', 'toolu_2', 'toolu_3'])
    expect(next?.count).toBe(3)
  })

  it('returns the same trail when a copy adds nothing, and never loses a held end', () => {
    const closed = trailOf({ ...open, end: T4, ok: false })
    expect(appendTrailPhrases(closed, [open])).toBe(closed)
    expect(appendTrailPhrases(closed, [{ ...open, end: T1, ok: true }])).toBe(closed)
  })

  it('keeps the dedupe of phrases without `tu`', () => {
    const held = trailOf({ at: T1, text: 'Read' })
    expect(appendTrailPhrases(held, [{ at: T1, text: 'Read' }])).toBe(held)
    expect(appendTrailPhrases(held, [{ at: T4, text: 'Read' }])).toBe(held)
    expect(appendTrailPhrases(trailOf(open), [{ at: T4, text: 'Run vitest' }])?.items).toEqual([open])
  })
})

describe('a run end with exact commands (ALY-270 AC-08)', () => {
  const T1 = '2026-10-20T12:00:01.000Z'
  const T4 = '2026-10-20T12:00:04.000Z'
  const openTimeline = (queryClient: QueryClient) =>
    queryClient.setQueryData(queryKeys.live.runEvents('run-1'), { pages: [{ events: [], nextBefore: null, steps: [] }], pageParams: [null] })
  const withTrail = (item: LiveTrailItem) => makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sub-1', trail: { items: [item], verbs: [], count: 1 } })] })] })

  it('reads the events page fresh before the trails go, so a final time on it reaches the row', async () => {
    const closed = { at: T1, text: 'Run vitest', tu: 'toolu_1', end: T4, ok: true }
    const steps = [makeLiveStep({ key: 'sub-1', id: 'sub-1', state: 'ended', endedAt: T4, trail: { items: [closed], verbs: [], count: 1 } })]
    getRunEvents.mockResolvedValue({ events: [], nextBefore: null, steps })
    const { queryClient, snap } = setup(withTrail({ at: T1, text: 'Run vitest', tu: 'toolu_1' }))
    openTimeline(queryClient)
    emit('live.run.ended', { id: 'run-1', endReason: 'clear', endedAt: T4 })
    await flush()
    await settle()
    expect(getRunEvents).toHaveBeenCalledTimes(1)
    expect(snap().runs[0].subagents[0].trail).toBeNull()
    const stored = queryClient.getQueryData<{ pages: LiveEventsPage[] }>(queryKeys.live.runEvents('run-1'))
    expect(stored?.pages[0].steps?.[0].trail?.items).toEqual([closed])
  })

  it('reads it fresh for a command on the run trail too, with no subagent', async () => {
    const trail = { items: [{ at: T1, text: 'Run vitest', tu: 'toolu_1' }], verbs: [], count: 1 }
    const { queryClient, snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ trail, subagents: [] })] }))
    openTimeline(queryClient)
    emit('live.run.ended', { id: 'run-1', endReason: 'clear', endedAt: T4 })
    await flush()
    await settle()
    expect(getRunEvents).toHaveBeenCalledTimes(1)
    expect(snap().runs[0].trail).toBeNull()
  })

  it('fetches nothing without `tu`: a run end stays as it was', async () => {
    const { queryClient } = setup(withTrail({ at: T1, text: 'Run vitest' }))
    openTimeline(queryClient)
    emit('live.run.ended', { id: 'run-1', endReason: 'clear', endedAt: T4 })
    await flush()
    await settle()
    expect(getRunEvents).not.toHaveBeenCalled()
  })
})

describe('timeline tail and head refresh (ALY-259 decision i, AC-10, BR-09)', () => {
  const RUN = 'run-1'
  const tailOf = (queryClient: QueryClient, runId = RUN) => queryClient.getQueryData<LiveEvent[]>(queryKeys.live.runTail(runId))
  const openTimeline = (queryClient: QueryClient, runId = RUN) =>
    queryClient.setQueryData(queryKeys.live.runEvents(runId), { pages: [{ events: [], nextBefore: null }], pageParams: [null] })
  const progress = (over: Record<string, unknown> = {}) => ({ specKey: 'ALY-2', taskKey: 'ALY-2.1', from: 'in_progress', to: 'in_review', ...over })
  const taskRow = (id: string, over: Record<string, unknown> = {}) => ({
    event: { id, at: T0, createdAt: T0, runId: RUN, kind: 'task', taskKey: 'ALY-2.1', from: 'in_progress', to: 'in_review', ...over },
  })
  /** Past the progress window, its check and the head fetch. */
  const pastWindow = async () => {
    await act(() => vi.advanceTimersByTimeAsync(LIVE_COALESCE_WINDOW_MS))
    await settle()
  }

  it('appends live.event rows to the tail of a run whose events query exists, once per id, in the flush', async () => {
    const { queryClient, snap } = setup()
    openTimeline(queryClient)
    emit('live.event', taskRow('t1'))
    emit('live.event', taskRow('t1'))
    emit('live.event', { event: { id: 's1', at: T0, runId: RUN, kind: 'sub_start', subId: 'sub-9', role: 'pilot', desc: 'Build it' } })
    expect(tailOf(queryClient)).toBeUndefined()
    await flush()
    expect(tailOf(queryClient)?.map((e) => e.id)).toEqual(['t1', 's1'])
    expect(tailOf(queryClient)?.[1]).toMatchObject({ desc: 'Build it' })
    // The snapshot log is still patched as before; no page was fetched.
    expect(snap().events.map((e) => e.id)).toEqual(['s1', 't1'])
    expect(getRunEvents).not.toHaveBeenCalled()
  })

  it('writes no tail for a run whose timeline was never opened', async () => {
    const { queryClient, set } = setup()
    emit('live.event', taskRow('t1'))
    await flush()
    expect(tailOf(queryClient)).toBeUndefined()
    expect(set).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['live.resync', () => emit('live.resync', {})],
    ['a reconnect', () => {
      act(() => connectionCb?.('error'))
      act(() => connectionCb?.('open'))
    }],
  ])('%s refreshes the first events page of every opened run into its tail', async (_name, trigger) => {
    const { queryClient } = setup()
    openTimeline(queryClient)
    const head: LiveEventsPage = { events: [taskRow('missed').event as LiveEvent], nextBefore: 'c1' }
    getRunEvents.mockResolvedValue(head)
    trigger()
    await settle()
    expect(getRunEvents).toHaveBeenCalledTimes(1)
    expect(getRunEvents).toHaveBeenCalledWith(RUN, { before: null, limit: 50 })
    expect(tailOf(queryClient)?.map((e) => e.id)).toEqual(['missed'])
  })

  it('a resync without an opened timeline fetches no events page', async () => {
    setup()
    emit('live.resync', {})
    await settle()
    expect(getRunEvents).not.toHaveBeenCalled()
  })

  it('live.spec.progress without its task row refreshes the head once after one coalesce window', async () => {
    const { queryClient } = setup()
    openTimeline(queryClient)
    getRunEvents.mockResolvedValue({ events: [taskRow('from-history').event as LiveEvent], nextBefore: null })
    emit('live.spec.progress', progress())
    emit('live.spec.progress', progress({ taskKey: 'ALY-2.2' }))
    await act(() => vi.advanceTimersByTimeAsync(LIVE_COALESCE_WINDOW_MS - 1))
    expect(getRunEvents).not.toHaveBeenCalled()
    await pastWindow()
    expect(getRunEvents).toHaveBeenCalledTimes(1)
    expect(tailOf(queryClient)?.map((e) => e.id)).toEqual(['from-history'])
  })

  it('a progress arriving later in the window is covered by the head fetch already made for its run', async () => {
    const { queryClient } = setup()
    openTimeline(queryClient)
    emit('live.spec.progress', progress())
    await act(() => vi.advanceTimersByTimeAsync(100))
    emit('live.spec.progress', progress({ taskKey: 'ALY-2.2' }))
    await pastWindow()
    await pastWindow()
    expect(getRunEvents).toHaveBeenCalledTimes(1)
    // A later progress, after the window, gets its own refresh.
    emit('live.spec.progress', progress({ taskKey: 'ALY-2.3' }))
    await pastWindow()
    expect(getRunEvents).toHaveBeenCalledTimes(2)
  })

  it('no head refresh when the matching task row arrives, or when no opened run works on the spec', async () => {
    const { queryClient } = setup()
    openTimeline(queryClient)
    emit('live.spec.progress', progress())
    emit('live.event', taskRow('t1'))
    await pastWindow()
    expect(getRunEvents).not.toHaveBeenCalled()
    expect(tailOf(queryClient)?.map((e) => e.id)).toEqual(['t1'])
    emit('live.spec.progress', progress({ specKey: 'ZZZ-9', taskKey: 'ZZZ-9.1' }))
    await pastWindow()
    expect(getRunEvents).not.toHaveBeenCalled()
  })

  it('matches the spec through run.specKeys as well as the binding', async () => {
    const run = makeLiveRun({ binding: null, specKeys: ['ALY-7', 'ALY-2'] })
    const { queryClient } = setup(makeLiveSnapshot({ runs: [run] }))
    openTimeline(queryClient)
    emit('live.spec.progress', progress())
    await pastWindow()
    expect(getRunEvents).toHaveBeenCalledWith(RUN, { before: null, limit: 50 })
  })

  it('a run without an opened timeline is never fetched by the fallback', async () => {
    setup()
    emit('live.spec.progress', progress())
    await pastWindow()
    expect(getRunEvents).not.toHaveBeenCalled()
  })
})

// ALY-264.11 (D-05, D-06, D-09, D-22): the new run and subagent fields through the realtime reducers.
describe('ALY-262 additions in deltas (stateFlips, pr, trails, phrases)', () => {
  const T1 = '2026-10-20T12:00:30.000Z'
  const runPayload = (over: Record<string, unknown>) => {
    const { subagents: _s, ...rest } = makeLiveRun()
    return { ...rest, lastEventAt: T1, ...over }
  }
  const trail = { items: [{ at: T0, text: 'Read spec ALY-2' }], verbs: [{ verb: 'Read' as const, n: 1 }], count: 1 }

  it('run.updated patches stateFlips, pr and the run trail from the server `activity` (never an `activity` field)', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun()] }))
    emit('live.run.updated', runPayload({ stateFlips: 3, pr: 194, activity: [{ at: T0, text: 'Read spec ALY-2' }], activityVerbs: [{ verb: 'Read', n: 1 }] }))
    await flush()
    expect(snap().runs[0]).toMatchObject({ stateFlips: 3, pr: 194, trail })
    expect(snap().runs[0]).not.toHaveProperty('activity')
  })

  it('a patch without the new fields leaves them alone; malformed values are null', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ stateFlips: 2, pr: 7, trail })] }))
    emit('live.run.updated', runPayload({ state: 'idle' }))
    await flush()
    expect(snap().runs[0]).toMatchObject({ state: 'idle', stateFlips: 2, pr: 7, trail })
    emit('live.run.updated', runPayload({ lastEventAt: '2026-10-20T12:00:40.000Z', stateFlips: -1, pr: 10_000_000, activity: 5 }))
    await flush()
    expect(snap().runs[0]).toMatchObject({ stateFlips: null, pr: null, trail: null })
  })

  it('a subagent delta with the server trail replaces it; one without the trail fields keeps the cached one', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sub-1', trail })] })] }))
    emit('live.subagent.updated', { runId: 'run-1', subagent: makeLiveSubagent({ id: 'sub-1', taskKey: 'ALY-2.2' }) })
    await flush()
    expect(snap().runs[0].subagents[0]).toMatchObject({ taskKey: 'ALY-2.2', trail })
    emit('live.subagent.updated', {
      runId: 'run-1',
      subagent: { ...makeLiveSubagent({ id: 'sub-1', state: 'ended', endedAt: T1 }), segment: 1, phase: 'publish', activityCount: 4, activityVerbs: [{ verb: 'Publish', n: 4 }] },
    })
    await flush()
    expect(snap().runs[0].subagents[0]).toMatchObject({ state: 'ended', segment: 1, phase: 'publish', trail: { items: [], verbs: [{ verb: 'Publish', n: 4 }], count: 4 } })
    expect(snap().runs[0].subagents[0]).not.toHaveProperty('activity')
  })

  it('a run end nulls the run and subagent trails; stateFlips and pr stay', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ trail, stateFlips: 5, pr: 3, subagents: [makeLiveSubagent({ trail }), makeLiveSubagent({ id: 'sub-2' })] })] }))
    emit('live.run.ended', { id: 'run-1', endReason: 'clear', endedAt: T1 })
    await flush()
    const run = snap().runs[0]
    expect(run).toMatchObject({ trail: null, stateFlips: 5, pr: 3 })
    expect(run.subagents[0].trail).toBeNull()
    expect(run.subagents[1]).not.toHaveProperty('trail')
  })

  it('a final-shape tool push (phrases, agentKey, segment) reaches the subagent of its row id: the newest phrase ends its trail', async () => {
    const { snap } = setup(makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sub-1' })] })] }))
    emit('live.tool', makeLiveToolPush())
    await flush()
    expect(snap().runs[0].subagents[0]).toMatchObject({ tool: 'Edit', agentKey: 'agent-1', segment: 0 })
    expect(snap().runs[0].subagents[0].trail?.items.at(-1)?.text).toBe('Edit live.service.ts')
    emit('live.tool', makeLiveToolPush({ subagentId: null, agentKey: undefined, segment: undefined, tool: 'Read', activity: null, phrases: [{ at: T0, text: 'Read spec ALY-2' }, { at: T1, text: 'Read a KB page' }] }))
    await flush()
    expect(snap().runs[0]).toMatchObject({ tool: 'Read', trail: { items: [{ at: T0, text: 'Read spec ALY-2' }, { at: T1, text: 'Read a KB page' }], count: 2 } })
  })
})
