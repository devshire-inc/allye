import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import type { LiveEvent, LiveLogRow, LiveSnapshot } from '@/types/live.types'
import { makeLiveRun, makeLiveSnapshot, makeLiveSubagent } from '@/test/fixtures/live'

const getSnapshot = vi.fn<() => Promise<LiveSnapshot>>()
vi.mock('@/services/live.service', () => ({ liveService: { getSnapshot: () => getSnapshot() } }))

const {
  useLive,
  mergeLiveSnapshot,
  fetchLiveSnapshotMerged,
  markLiveFetchAuthoritative,
  isLiveClientRow,
  LIVE_CLIENT_ROW_KINDS,
  LIVE_MAX_LOG_ROWS,
  LIVE_SAFETY_POLL_MS,
} = await import('@/hooks/use-live')

const T0 = '2026-10-20T12:00:00.000Z'
const T0_MS = Date.parse(T0)
const at = (s: number) => new Date(T0_MS + s * 1000).toISOString()
const key = queryKeys.live.snapshot()

const ev = (id: string, s: number, over: Partial<LiveEvent> = {}): LiveEvent => ({ id, at: at(s), runId: 'run-1', kind: 'state', ...over })
/** A cached client-kind (`tool`) row: the merge still carries rows of LIVE_CLIENT_ROW_KINDS by kind. */
const toolRow = (runId: string, subagentId: string | null, s: number): LiveEvent =>
  ev(`tool:${runId}:${subagentId ?? 'run'}`, s, { runId, kind: 'tool' })
const ids = (rows: LiveLogRow[]) => rows.map((r) => r.id)

describe('mergeLiveSnapshot (ALY-215 BR-09, AC-15)', () => {
  it('returns the fetched snapshot when nothing is cached', () => {
    const fetched = makeLiveSnapshot()
    expect(mergeLiveSnapshot(undefined, fetched)).toBe(fetched)
  })

  it('keeps a cached run (and its subagents) newer than the fetched one; otherwise the server wins', () => {
    const newer = makeLiveRun({ id: 'a', lastEventAt: at(30), state: 'waiting_input', subagents: [makeLiveSubagent({ id: 's-new' })] })
    const older = makeLiveRun({ id: 'b', lastEventAt: at(5), state: 'idle' })
    const cached = makeLiveSnapshot({ runs: [newer, older] })
    const fetched = makeLiveSnapshot({
      serverTime: at(40),
      runs: [makeLiveRun({ id: 'b', lastEventAt: at(20), state: 'working' }), makeLiveRun({ id: 'a', lastEventAt: at(10), state: 'working' })],
    })
    const merged = mergeLiveSnapshot(cached, fetched)
    // Server order of the runs is kept; a run the server dropped is gone.
    expect(merged.runs.map((r) => [r.id, r.state])).toEqual([['b', 'working'], ['a', 'waiting_input']])
    expect(merged.runs[1]).toBe(newer)
    expect(merged.runs[1].subagents.map((s) => s.id)).toEqual(['s-new'])
    expect(mergeLiveSnapshot(cached, makeLiveSnapshot({ runs: [] })).runs).toEqual([])
  })

  it('authoritative: the server wins for every run, client rows are still merged', () => {
    const newer = makeLiveRun({ id: 'a', lastEventAt: at(30), state: 'working', subagents: [makeLiveSubagent({ id: 's' })] })
    const cached = makeLiveSnapshot({ runs: [newer], events: [toolRow('a', null, 15)] })
    const fetched = makeLiveSnapshot({
      serverTime: at(40),
      runs: [makeLiveRun({ id: 'a', lastEventAt: at(10), state: 'idle', subagents: [] })],
      events: [ev('s1', 10)],
    })
    const merged = mergeLiveSnapshot(cached, fetched, { authoritative: true })
    expect(merged.runs[0]).toBe(fetched.runs[0])
    expect(ids(merged.events)).toEqual(['tool:a:run', 's1'])
    expect(mergeLiveSnapshot(cached, fetched).runs[0]).toBe(newer)
  })

  it('an authoritative mark makes the next resolving response authoritative, once', async () => {
    const queryClient = new QueryClient()
    const newer = makeLiveRun({ lastEventAt: at(30) })
    queryClient.setQueryData(key, makeLiveSnapshot({ runs: [newer] }))
    getSnapshot.mockResolvedValue(makeLiveSnapshot({ runs: [makeLiveRun({ lastEventAt: at(10), state: 'idle' })] }))
    markLiveFetchAuthoritative(queryClient)
    expect((await fetchLiveSnapshotMerged(queryClient)).runs[0].state).toBe('idle')
    expect((await fetchLiveSnapshotMerged(queryClient)).runs[0]).toBe(newer)
  })

  it('recognizes client rows by kind only: server ids "tool:1" and "local:1" stay server rows', () => {
    expect(LIVE_CLIENT_ROW_KINDS).toEqual(new Set(['tool']))
    expect(isLiveClientRow(toolRow('run-1', null, 0))).toBe(true)
    expect(isLiveClientRow(ev('local:1', 0))).toBe(false)
    expect(isLiveClientRow(ev('tool:1', 0))).toBe(false)
    // Cached server rows are not carried (the fetch is the server truth) whatever their id.
    const cached = makeLiveSnapshot({ events: [ev('tool:1', 9), ev('local:1', 8), toolRow('run-1', null, 7)] })
    const fetched = makeLiveSnapshot({ events: [ev('tool:2', 10), ev('local:2', 6)] })
    expect(ids(mergeLiveSnapshot(cached, fetched).events)).toEqual(['tool:2', 'tool:run-1:run', 'local:2'])
  })

  it('a task move is a server history row (ALY-257 D-07): only the fetch keeps it, the cache never carries it (ALY-259 decision a)', () => {
    const move = ev('t1', 9, { kind: 'task', taskKey: 'ALY-2.1', from: 'todo', to: 'done' })
    expect(isLiveClientRow(move)).toBe(false)
    const cached = makeLiveSnapshot({ events: [move, ev('old', 8, { kind: 'task', taskKey: 'ALY-2.2', from: 'todo', to: 'done' })] })
    expect(ids(mergeLiveSnapshot(cached, makeLiveSnapshot({ events: [move] })).events)).toEqual(['t1'])
    expect(mergeLiveSnapshot(cached, makeLiveSnapshot({ events: [] })).events).toEqual([])
  })

  it('keeps the server order and inserts client rows by time', () => {
    // The server order wins even when it is not sorted by time.
    const fetched = makeLiveSnapshot({
      runs: [makeLiveRun({ subagents: [makeLiveSubagent({ id: 'sx' })] })],
      events: [ev('s3', 30), ev('s1', 10), ev('s2', 20)],
    })
    const cached = makeLiveSnapshot({ events: [toolRow('run-1', null, 15), toolRow('run-1', 'sx', 40), ev('gone', 50)] })
    expect(ids(mergeLiveSnapshot(cached, fetched).events)).toEqual(['tool:run-1:sx', 's3', 'tool:run-1:run', 's1', 's2'])
  })

  it('caps server and client rows together at 50', () => {
    const server = Array.from({ length: LIVE_MAX_LOG_ROWS }, (_, i) => ev(`s${i}`, 100 - i))
    const cached = makeLiveSnapshot({ events: [toolRow('run-1', null, 99.5)] })
    const merged = mergeLiveSnapshot(cached, makeLiveSnapshot({ serverTime: at(100), events: server }))
    expect(merged.events).toHaveLength(LIVE_MAX_LOG_ROWS)
    expect(ids(merged.events).slice(0, 3)).toEqual(['s0', 'tool:run-1:run', 's1'])
    expect(ids(merged.events)).not.toContain(`s${LIVE_MAX_LOG_ROWS - 1}`)
  })

  it('keeps a client row older than every server row at the end (no task-row expiry any more)', () => {
    const cached = makeLiveSnapshot({ events: [toolRow('run-1', null, 10)] })
    const fetched = makeLiveSnapshot({ serverTime: at(60 * 60), events: [ev('s2', 30), ev('s1', 20)] })
    expect(ids(mergeLiveSnapshot(cached, fetched).events)).toEqual(['s2', 's1', 'tool:run-1:run'])
  })

  it('never changes serverTime, and is idempotent with no duplicate ids', () => {
    const cached = makeLiveSnapshot({ serverTime: at(0), events: [toolRow('run-1', null, 15)] })
    const fetched = makeLiveSnapshot({ serverTime: at(60), events: [ev('s2', 20), ev('s1', 10)] })
    const once = mergeLiveSnapshot(cached, fetched)
    expect(once.serverTime).toBe(at(60))
    const twice = mergeLiveSnapshot(once, fetched)
    expect(ids(twice.events)).toEqual(ids(once.events))
    expect(new Set(ids(twice.events)).size).toBe(twice.events.length)
  })
})

describe('mergeLiveSnapshot tool rows and trails (ALY-215 BR-09, BR-10; ALY-264 D-09, D-12)', () => {
  it('treats tool rows as client rows by kind and keeps them while the source runs', () => {
    const row = toolRow('run-1', 'sub-1', 5)
    expect(isLiveClientRow(row)).toBe(true)
    const cached = makeLiveSnapshot({ runs: [makeLiveRun({ subagents: [makeLiveSubagent()] })], events: [row] })
    const fetched = makeLiveSnapshot({ serverTime: at(10), runs: [makeLiveRun({ subagents: [makeLiveSubagent()] })], events: [ev('e', 8)] })
    expect(ids(mergeLiveSnapshot(cached, fetched).events)).toEqual(['e', 'tool:run-1:sub-1'])
  })

  it('carries no client activity phrase: carryActivity is gone, the trail replaced it (ALY-264 D-12)', () => {
    const cached = makeLiveSnapshot({ runs: [makeLiveRun({ id: 'a', subagents: [makeLiveSubagent({ id: 's1' })] })] })
    const legacy = { ...makeLiveRun({ id: 'a', lastEventAt: at(10), subagents: [makeLiveSubagent({ id: 's1' })] }) }
    const fetched = makeLiveSnapshot({ serverTime: at(10), runs: [legacy] })
    const [a] = mergeLiveSnapshot(cached, fetched).runs
    expect(a).not.toHaveProperty('activity')
    expect(a.subagents[0]).not.toHaveProperty('activity')
  })

  it('keeps the pushed trail of a still running source when the fetch carries no trail fields (D-09), else the server wins', () => {
    const pushed = { items: [{ at: at(1), text: 'Read spec ALY-2' }], verbs: [], count: 1 }
    const cached = makeLiveSnapshot({
      runs: [
        makeLiveRun({ id: 'a', trail: pushed, subagents: [makeLiveSubagent({ id: 's1', trail: pushed }), makeLiveSubagent({ id: 's2', trail: pushed })] }),
        makeLiveRun({ id: 'b', trail: pushed }),
      ],
    })
    const fetched = makeLiveSnapshot({
      serverTime: at(10),
      runs: [
        makeLiveRun({ id: 'a', lastEventAt: at(10), tool: 'Read', subagents: [makeLiveSubagent({ id: 's1', tool: 'Edit' }), makeLiveSubagent({ id: 's2', state: 'ended', endedAt: at(9) })] }),
        makeLiveRun({ id: 'b', lastEventAt: at(10), endedAt: at(9), endReason: 'clear' }),
      ],
    })
    const [a, b] = mergeLiveSnapshot(cached, fetched).runs
    expect(a).toMatchObject({ tool: 'Read', trail: pushed })
    expect(a.subagents[0]).toMatchObject({ tool: 'Edit', trail: pushed })
    // A stopped subagent and an ended run keep nothing of the cache.
    expect(a.subagents[1].trail ?? null).toBeNull()
    expect(b.trail ?? null).toBeNull()
  })

  it('takes the server trail (a null one too), stateFlips and pr from the fetch (ALY-264 D-06)', () => {
    const oldTrail = { items: [{ at: at(1), text: 'Read spec ALY-2' }], verbs: [], count: 1 }
    const newTrail = { items: [...oldTrail.items, { at: at(8), text: 'Edit live.ts' }], verbs: [], count: 2 }
    const cached = makeLiveSnapshot({
      runs: [makeLiveRun({ trail: oldTrail, stateFlips: 1, subagents: [makeLiveSubagent({ trail: oldTrail }), makeLiveSubagent({ id: 'sub-2', trail: oldTrail })] })],
    })
    const fetched = makeLiveSnapshot({
      serverTime: at(10),
      runs: [makeLiveRun({ lastEventAt: at(10), trail: newTrail, stateFlips: 2, pr: 194, subagents: [makeLiveSubagent({ trail: newTrail }), makeLiveSubagent({ id: 'sub-2', trail: null })] })],
    })
    const [run] = mergeLiveSnapshot(cached, fetched).runs
    expect(run).toMatchObject({ trail: newTrail, stateFlips: 2, pr: 194 })
    expect(run.subagents[0]).toMatchObject({ trail: newTrail })
    expect(run.subagents[1].trail).toBeNull()
  })
})

describe('fetchLiveSnapshotMerged (ALY-215 D-16)', () => {
  it('reads the cache when the response resolves: a flush mid-flight keeps the newer run and the client row', async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(key, makeLiveSnapshot({ runs: [makeLiveRun({ lastEventAt: at(0) })] }))
    let resolve!: (s: LiveSnapshot) => void
    getSnapshot.mockReturnValueOnce(new Promise<LiveSnapshot>((r) => (resolve = r)))
    const pending = fetchLiveSnapshotMerged(queryClient)
    // The flush lands while the request is in flight.
    queryClient.setQueryData(
      key,
      makeLiveSnapshot({ runs: [makeLiveRun({ lastEventAt: at(20), state: 'waiting_input', subagents: [makeLiveSubagent()] })], events: [toolRow('run-1', null, 20)] }),
    )
    resolve(makeLiveSnapshot({ serverTime: at(10), runs: [makeLiveRun({ lastEventAt: at(10) })], events: [ev('s1', 10)] }))
    const merged = await pending
    expect(merged.runs[0]).toMatchObject({ state: 'waiting_input', lastEventAt: at(20) })
    expect(merged.runs[0].subagents).toHaveLength(1)
    expect(ids(merged.events)).toEqual(['tool:run-1:run', 's1'])
    expect(merged.serverTime).toBe(at(10))
  })
})

// ---------------------------------------------------------------------------
// Safety-net poll (ALY-215 BR-08, AC-14, NFR-03)

function setup(snapshot: LiveSnapshot = makeLiveSnapshot(), initial = { pollWhileVisible: true }) {
  // staleTime Infinity: the seeded snapshot is not refetched on mount, so every call is a poll.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } } })
  queryClient.setQueryData(key, snapshot)
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children)
  const hook = renderHook((props: { pollWhileVisible: boolean }) => useLive(props), { wrapper, initialProps: initial })
  return { queryClient, hook }
}

const advance = (msTime: number) => act(() => vi.advanceTimersByTimeAsync(msTime))
let serverTick = 0
const fresh = () => makeLiveSnapshot({ serverTime: at(++serverTick) })
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } })

describe('useLive safety-net poll (AC-14)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0_MS)
    getSnapshot.mockReset()
    getSnapshot.mockImplementation(() => Promise.resolve(fresh()))
  })
  afterEach(() => {
    focusManager.setFocused(undefined)
    vi.useRealTimers()
  })

  it('refetches every 10 s while visible with runs, at most once per 10 s (NFR-03)', async () => {
    setup()
    await advance(LIVE_SAFETY_POLL_MS - 1)
    expect(getSnapshot).toHaveBeenCalledTimes(0)
    await advance(1)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    await advance(LIVE_SAFETY_POLL_MS * 2)
    expect(getSnapshot).toHaveBeenCalledTimes(3)
  })

  it('does not poll when the gate is off or there are no runs', async () => {
    setup(makeLiveSnapshot(), { pollWhileVisible: false })
    await advance(LIVE_SAFETY_POLL_MS * 3)
    expect(getSnapshot).not.toHaveBeenCalled()
    setup(makeLiveSnapshot({ runs: [] }))
    await advance(LIVE_SAFETY_POLL_MS * 3)
    expect(getSnapshot).not.toHaveBeenCalled()
  })

  it('does not poll while the tab is unfocused (focusManager), and resumes when focused', async () => {
    setup()
    act(() => focusManager.setFocused(false))
    await advance(LIVE_SAFETY_POLL_MS * 3)
    expect(getSnapshot).not.toHaveBeenCalled()
    act(() => focusManager.setFocused(true))
    await advance(LIVE_SAFETY_POLL_MS)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
  })

  it('restarts the 10 s timer when the gate goes off and on again (Deck -> List -> Deck)', async () => {
    const { hook } = setup()
    await advance(7000)
    hook.rerender({ pollWhileVisible: false })
    await advance(2000)
    hook.rerender({ pollWhileVisible: true })
    await advance(LIVE_SAFETY_POLL_MS - 1)
    expect(getSnapshot).not.toHaveBeenCalled()
    await advance(1)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
  })

  it('is not starved by realtime patches landing every 3 s', async () => {
    const { queryClient } = setup()
    for (let i = 0; i < 7; i++) {
      await advance(3000)
      act(() => {
        queryClient.setQueryData<LiveSnapshot>(key, (old) => old && { ...old, events: [ev(`p${i}`, i)] })
      })
    }
    // 21 s: two polls, the patches only moved the data.
    expect(getSnapshot).toHaveBeenCalledTimes(2)
  })

  it('the poll keeps a cached run newer than the fetched one (no regress)', async () => {
    const newer = makeLiveRun({ lastEventAt: at(30), state: 'waiting_input' })
    const { hook } = setup(makeLiveSnapshot({ runs: [newer] }))
    getSnapshot.mockImplementation(() => Promise.resolve(makeLiveSnapshot({ serverTime: at(++serverTick), runs: [makeLiveRun({ lastEventAt: at(5), state: 'idle' })] })))
    await advance(LIVE_SAFETY_POLL_MS)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    expect(hook.result.current.data?.runs[0]).toEqual(newer)
  })

  it('stops after 3 consecutive errors, keeps the cache, and resumes after a successful fetch', async () => {
    const seeded = makeLiveSnapshot()
    const { queryClient, hook } = setup(seeded)
    getSnapshot.mockRejectedValue(new Error('down'))
    await advance(LIVE_SAFETY_POLL_MS * 3)
    expect(getSnapshot).toHaveBeenCalledTimes(3)
    await advance(LIVE_SAFETY_POLL_MS * 3)
    expect(getSnapshot).toHaveBeenCalledTimes(3)
    expect(hook.result.current.data).toEqual(seeded)
    // A successful fetch from elsewhere (resync, reconnect) re-arms the poll.
    getSnapshot.mockImplementation(() => Promise.resolve(fresh()))
    await act(() => queryClient.fetchQuery({ queryKey: key, queryFn: () => fetchLiveSnapshotMerged(queryClient), staleTime: 0 }))
    expect(getSnapshot).toHaveBeenCalledTimes(4)
    await advance(LIVE_SAFETY_POLL_MS)
    expect(getSnapshot).toHaveBeenCalledTimes(5)
  })

  it('two errors then a success reset the count', async () => {
    setup()
    getSnapshot.mockRejectedValueOnce(new Error('a')).mockRejectedValueOnce(new Error('b'))
    await advance(LIVE_SAFETY_POLL_MS * 5)
    expect(getSnapshot).toHaveBeenCalledTimes(5)
  })

  it.each([401, 403, 429])('stops at once on a %i until the next successful fetch', async (status) => {
    const { queryClient } = setup()
    getSnapshot.mockRejectedValueOnce(httpError(status))
    await advance(LIVE_SAFETY_POLL_MS * 4)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    await act(() => queryClient.fetchQuery({ queryKey: key, queryFn: () => fetchLiveSnapshotMerged(queryClient), staleTime: 0 }))
    await advance(LIVE_SAFETY_POLL_MS)
    expect(getSnapshot).toHaveBeenCalledTimes(3)
  })

  it('a 500 is counted like any error, not a stop', async () => {
    setup()
    getSnapshot.mockRejectedValueOnce(httpError(500))
    await advance(LIVE_SAFETY_POLL_MS * 2)
    expect(getSnapshot).toHaveBeenCalledTimes(2)
  })

  it('a poll overlapping another fetch of the key shares its request (no duplicate)', async () => {
    const { queryClient } = setup()
    let resolve!: (s: LiveSnapshot) => void
    getSnapshot.mockReturnValueOnce(new Promise<LiveSnapshot>((r) => (resolve = r)))
    await advance(LIVE_SAFETY_POLL_MS)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    // A resync while the poll is in flight.
    const other = queryClient.fetchQuery({ queryKey: key, queryFn: () => fetchLiveSnapshotMerged(queryClient), staleTime: 0 })
    await advance(200)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolve(fresh())
      await other
    })
    expect(getSnapshot).toHaveBeenCalledTimes(1)
  })
})
