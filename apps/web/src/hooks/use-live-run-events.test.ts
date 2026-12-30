import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { act, renderHook, waitFor } from '@testing-library/react'
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { queryKeys } from '@/lib/query-keys'
import type { LiveEvent, LiveEventsPage, LiveSnapshot } from '@/types/live.types'
import { LIVE_RUN_UUID, makeLiveEvent, makeLiveEventsPage, makeLiveRun, makeLiveSnapshot, makeLiveStep, makeLiveSubagent } from '@/test/fixtures/live'

const getRunEvents = vi.fn<(runId: string, params?: { before?: string | null; limit?: number }) => Promise<LiveEventsPage>>()
vi.mock('@/services/live.service', () => ({ liveService: { getRunEvents: (...args: Parameters<typeof getRunEvents>) => getRunEvents(...args) } }))

const {
  useLiveRunEvents,
  appendLiveRunEvent,
  refreshLiveRunEventsHead,
  resetLiveRunEvents,
  LIVE_EVENTS_PAGE_SIZE,
  LIVE_RUN_TAIL_MAX,
} = await import('@/hooks/use-live-run-events')

const OTHER_UUID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } })

function setup(runId: string | null = LIVE_RUN_UUID, queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } })) {
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children)
  const hook = renderHook(({ id }: { id: string | null }) => useLiveRunEvents(id), { wrapper, initialProps: { id: runId } })
  return { queryClient, hook }
}

const ev = (id: string, over: Partial<LiveEvent> = {}) => makeLiveEvent({ id, ...over })

beforeEach(() => {
  vi.clearAllMocks()
  getRunEvents.mockResolvedValue(makeLiveEventsPage())
})

describe('query keys (ALY-259 S3 contract)', () => {
  it('scopes pages and tail by run id under the live prefix', () => {
    expect(queryKeys.live.runEvents('r')).toEqual(['live', 'runEvents', 'r'])
    expect(queryKeys.live.runTail('r')).toEqual(['live', 'runTail', 'r'])
    expect(queryKeys.live.runEventsAll()).toEqual(['live', 'runEvents'])
    expect(queryKeys.live.runTailAll()).toEqual(['live', 'runTail'])
  })
})

describe('useLiveRunEvents (D-50, AC-09)', () => {
  it('fetches the first page of 50 and exposes the older-page cursor', async () => {
    const { hook } = setup()
    expect(hook.result.current.status).toBe('pending')
    await waitFor(() => expect(hook.result.current.status).toBe('success'))
    expect(LIVE_EVENTS_PAGE_SIZE).toBe(50)
    expect(getRunEvents).toHaveBeenCalledTimes(1)
    expect(getRunEvents).toHaveBeenCalledWith(LIVE_RUN_UUID, { before: null, limit: 50 })
    expect(hook.result.current.pages).toHaveLength(1)
    expect(hook.result.current.hasOlder).toBe(true)
    expect(hook.result.current.tail).toEqual([])
    expect(hook.result.current.error).toBeNull()
  })

  it('loads older pages with nextBefore until it is null', async () => {
    getRunEvents.mockResolvedValueOnce(makeLiveEventsPage({ nextBefore: 'cursor-1' }))
    getRunEvents.mockResolvedValueOnce(makeLiveEventsPage({ events: [ev('old-1')], nextBefore: null }))
    const { hook } = setup()
    await waitFor(() => expect(hook.result.current.status).toBe('success'))
    act(() => hook.result.current.fetchOlder())
    await waitFor(() => expect(hook.result.current.pages).toHaveLength(2))
    expect(getRunEvents).toHaveBeenLastCalledWith(LIVE_RUN_UUID, { before: 'cursor-1', limit: 50 })
    expect(hook.result.current.hasOlder).toBe(false)
    // Nothing older: fetchOlder is a no-op.
    act(() => hook.result.current.fetchOlder())
    expect(getRunEvents).toHaveBeenCalledTimes(2)
  })

  it('a failed older page keeps the loaded rows, reports olderError and retries that page', async () => {
    getRunEvents.mockResolvedValueOnce(makeLiveEventsPage({ nextBefore: 'cursor-1' }))
    getRunEvents.mockRejectedValueOnce(httpError(429))
    const { hook } = setup()
    await waitFor(() => expect(hook.result.current.status).toBe('success'))
    act(() => hook.result.current.fetchOlder())
    await waitFor(() => expect(hook.result.current.olderError).not.toBeNull())
    expect(hook.result.current.status).toBe('success')
    expect(hook.result.current.error).toBeNull()
    expect(hook.result.current.pages).toHaveLength(1)
    getRunEvents.mockResolvedValueOnce(makeLiveEventsPage({ events: [ev('old-1')], nextBefore: null }))
    act(() => hook.result.current.retryOlder())
    await waitFor(() => expect(hook.result.current.pages).toHaveLength(2))
    expect(hook.result.current.olderError).toBeNull()
    expect(getRunEvents).toHaveBeenLastCalledWith(LIVE_RUN_UUID, { before: 'cursor-1', limit: 50 })
  })

  it('a 404 first page is an error at once (no retry); retry() fetches again', async () => {
    getRunEvents.mockRejectedValueOnce(httpError(404))
    const { hook } = setup()
    await waitFor(() => expect(hook.result.current.status).toBe('error'))
    expect(getRunEvents).toHaveBeenCalledTimes(1)
    expect(hook.result.current.error).toMatchObject({ response: { status: 404 } })
    expect(hook.result.current.olderError).toBeNull()
    act(() => hook.result.current.retry())
    await waitFor(() => expect(hook.result.current.status).toBe('success'))
    expect(getRunEvents).toHaveBeenCalledTimes(2)
  })

  it('a null run fetches nothing', async () => {
    const { hook } = setup(null)
    await act(async () => {})
    expect(getRunEvents).not.toHaveBeenCalled()
    expect(hook.result.current).toMatchObject({ status: 'pending', pages: [], tail: [], hasOlder: false })
  })

  it('never refetches on window focus or remount (staleTime Infinity); a run switch is a new key', async () => {
    const { hook, queryClient } = setup()
    await waitFor(() => expect(hook.result.current.status).toBe('success'))
    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
    })
    hook.unmount()
    const again = setup(LIVE_RUN_UUID, queryClient)
    await act(async () => {})
    expect(again.hook.result.current.status).toBe('success')
    expect(getRunEvents).toHaveBeenCalledTimes(1)
    again.hook.rerender({ id: OTHER_UUID })
    await waitFor(() => expect(getRunEvents).toHaveBeenCalledTimes(2))
    expect(getRunEvents).toHaveBeenLastCalledWith(OTHER_UUID, { before: null, limit: 50 })
    focusManager.setFocused(undefined)
  })
})

describe('steps[] across pages (ALY-264 D-05, D-17)', () => {
  it('keeps the steps and run trail of each loaded page as parsed; an older API page has none', async () => {
    const steps = [makeLiveStep()]
    getRunEvents.mockResolvedValueOnce(makeLiveEventsPage({ nextBefore: 'cursor-1', steps, runTrail: null }))
    getRunEvents.mockResolvedValueOnce(makeLiveEventsPage({ events: [ev('old-1')], nextBefore: null }))
    const { hook, queryClient } = setup()
    await waitFor(() => expect(hook.result.current.status).toBe('success'))
    act(() => hook.result.current.fetchOlder())
    await waitFor(() => expect(hook.result.current.pages).toHaveLength(2))
    act(() => appendLiveRunEvent(queryClient, ev('t1')))
    await waitFor(() => expect(hook.result.current.tail).toHaveLength(1))
    expect(hook.result.current.pages[0]).toMatchObject({ steps, runTrail: null })
    expect(hook.result.current.pages[1]).not.toHaveProperty('steps')
  })
})

describe('appendLiveRunEvent (decision i)', () => {
  it('writes only when the run has an events query; de-duplicates by id; the hook reads the tail', async () => {
    const queryClient = new QueryClient()
    appendLiveRunEvent(queryClient, ev('early'))
    expect(queryClient.getQueryData(queryKeys.live.runTail(LIVE_RUN_UUID))).toBeUndefined()
    const { hook } = setup(LIVE_RUN_UUID, queryClient)
    await waitFor(() => expect(hook.result.current.status).toBe('success'))
    act(() => {
      appendLiveRunEvent(queryClient, ev('t1'))
      appendLiveRunEvent(queryClient, ev('t1'))
      appendLiveRunEvent(queryClient, ev('t2'))
      appendLiveRunEvent(queryClient, ev('x', { runId: OTHER_UUID }))
    })
    await waitFor(() => expect(hook.result.current.tail.map((e) => e.id)).toEqual(['t1', 't2']))
    expect(queryClient.getQueryData(queryKeys.live.runTail(OTHER_UUID))).toBeUndefined()
    // No page was refetched by an update (BR-09).
    expect(getRunEvents).toHaveBeenCalledTimes(1)
  })

  it('keeps the newest LIVE_RUN_TAIL_MAX rows', () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(queryKeys.live.runEvents(LIVE_RUN_UUID), { pages: [], pageParams: [] })
    for (let i = 0; i < LIVE_RUN_TAIL_MAX + 5; i += 1) appendLiveRunEvent(queryClient, ev(`e${i}`))
    const tail = queryClient.getQueryData<LiveEvent[]>(queryKeys.live.runTail(LIVE_RUN_UUID)) ?? []
    expect(LIVE_RUN_TAIL_MAX).toBe(1000)
    expect(tail).toHaveLength(LIVE_RUN_TAIL_MAX)
    expect(tail[0].id).toBe('e5')
    expect(tail.at(-1)?.id).toBe(`e${LIVE_RUN_TAIL_MAX + 4}`)
  })
})

describe('refreshLiveRunEventsHead (decision i)', () => {
  const seed = (queryClient: QueryClient, runId: string) =>
    queryClient.setQueryData(queryKeys.live.runEvents(runId), { pages: [makeLiveEventsPage()], pageParams: [null] })

  it('fetches the first page of every run with an events query into its tail, pages untouched', async () => {
    const queryClient = new QueryClient()
    seed(queryClient, LIVE_RUN_UUID)
    seed(queryClient, OTHER_UUID)
    const pagesBefore = queryClient.getQueryData(queryKeys.live.runEvents(LIVE_RUN_UUID))
    getRunEvents.mockImplementation(async (runId) => makeLiveEventsPage({ events: [ev(`head-${runId.slice(0, 4)}`, { runId })] }))
    await refreshLiveRunEventsHead(queryClient)
    expect(getRunEvents.mock.calls.map((c) => c[0]).sort()).toEqual([LIVE_RUN_UUID, OTHER_UUID].sort())
    expect(getRunEvents).toHaveBeenCalledWith(LIVE_RUN_UUID, { before: null, limit: 50 })
    expect(queryClient.getQueryData<LiveEvent[]>(queryKeys.live.runTail(LIVE_RUN_UUID))?.map((e) => e.id)).toEqual(['head-3f2c'])
    expect(queryClient.getQueryData(queryKeys.live.runEvents(LIVE_RUN_UUID))).toBe(pagesBefore)
  })

  it('a head with steps[] replaces the steps, run trail and run binding of the newest page; older pages and events stay (ALY-264 D-05)', async () => {
    const queryClient = new QueryClient()
    const older = makeLiveEventsPage({ events: [ev('old-1')], nextBefore: null, steps: [makeLiveStep()] })
    queryClient.setQueryData(queryKeys.live.runEvents(LIVE_RUN_UUID), {
      pages: [makeLiveEventsPage({ steps: [makeLiveStep({ state: 'running', endedAt: null })] }), older],
      pageParams: [null, 'eyJydW4iOiJ4In0'],
    })
    const fresh = [makeLiveStep(), makeLiveStep({ key: 'sub-1b', id: 'sub-1b', segment: 1, state: 'running', endedAt: null })]
    const runTrail = { items: [], verbs: [{ verb: 'Read' as const, n: 2 }], count: 2 }
    const runBinding = { hidden: true as const }
    getRunEvents.mockResolvedValueOnce(makeLiveEventsPage({ events: [ev('head-1')], steps: fresh, runTrail, runBinding }))
    await refreshLiveRunEventsHead(queryClient, LIVE_RUN_UUID)
    const data = queryClient.getQueryData<{ pages: LiveEventsPage[] }>(queryKeys.live.runEvents(LIVE_RUN_UUID))!
    expect(data.pages[0]).toMatchObject({ steps: fresh, runTrail, runBinding, nextBefore: 'eyJydW4iOiJ4In0' })
    expect(data.pages[0].events.map((e) => e.id)).toEqual(makeLiveEventsPage().events.map((e) => e.id))
    expect(data.pages[1]).toBe(older)
    expect(queryClient.getQueryData<LiveEvent[]>(queryKeys.live.runTail(LIVE_RUN_UUID))?.map((e) => e.id)).toEqual(['head-1'])
  })

  it('a given run without an events query is skipped; a failure is swallowed', async () => {
    const queryClient = new QueryClient()
    await refreshLiveRunEventsHead(queryClient, LIVE_RUN_UUID)
    expect(getRunEvents).not.toHaveBeenCalled()
    seed(queryClient, LIVE_RUN_UUID)
    getRunEvents.mockRejectedValueOnce(httpError(429))
    await expect(refreshLiveRunEventsHead(queryClient, LIVE_RUN_UUID)).resolves.toBeUndefined()
    expect(queryClient.getQueryData(queryKeys.live.runTail(LIVE_RUN_UUID))).toBeUndefined()
  })
})

describe('resetLiveRunEvents (AC-26)', () => {
  const pushed = (text: string) => ({ items: [{ at: '2026-10-20T12:00:00.000Z', text }], verbs: [], count: 1 })

  it('removes every run\'s pages and tail and nulls the pushed trails of every run and subagent', () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(queryKeys.live.runEvents(LIVE_RUN_UUID), { pages: [makeLiveEventsPage()], pageParams: [null] })
    queryClient.setQueryData(queryKeys.live.runTail(LIVE_RUN_UUID), [ev('t')])
    queryClient.setQueryData(queryKeys.live.runTail(OTHER_UUID), [ev('u', { runId: OTHER_UUID })])
    const snapshot = makeLiveSnapshot({
      runs: [makeLiveRun({ trail: pushed('Reading'), subagents: [makeLiveSubagent({ trail: pushed('Running tests'), desc: 'kept by the server' })] })],
    })
    queryClient.setQueryData(queryKeys.live.snapshot(), snapshot)
    resetLiveRunEvents(queryClient)
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.live.runEventsAll() })).toHaveLength(0)
    expect(queryClient.getQueryCache().findAll({ queryKey: queryKeys.live.runTailAll() })).toHaveLength(0)
    const run = queryClient.getQueryData<LiveSnapshot>(queryKeys.live.snapshot())!.runs[0]
    expect(run.trail).toBeNull()
    expect(run.subagents[0].trail).toBeNull()
    expect(run.subagents[0].desc).toBe('kept by the server')
    expect(queryClient.getQueryData(queryKeys.live.snapshot())).not.toBe(snapshot)
  })

  it('also nulls the run and subagent trails (Detailed Live off purges texts, ALY-264 D-06); stateFlips and pr stay', () => {
    const queryClient = new QueryClient()
    const trail = { items: [{ at: '2026-10-20T12:00:00.000Z', text: 'Read spec ALY-2' }], verbs: [], count: 1 }
    const snapshot = makeLiveSnapshot({
      runs: [makeLiveRun({ trail, stateFlips: 4, pr: 12, subagents: [makeLiveSubagent({ trail }), makeLiveSubagent({ id: 'sub-2' })] })],
    })
    queryClient.setQueryData(queryKeys.live.snapshot(), snapshot)
    resetLiveRunEvents(queryClient)
    const run = queryClient.getQueryData<LiveSnapshot>(queryKeys.live.snapshot())!.runs[0]
    expect(run).toMatchObject({ trail: null, stateFlips: 4, pr: 12 })
    expect(run.subagents[0].trail).toBeNull()
    expect(run.subagents[1]).not.toHaveProperty('trail')
  })

  it('without a snapshot it only drops the events caches', () => {
    const queryClient = new QueryClient()
    expect(() => resetLiveRunEvents(queryClient)).not.toThrow()
    expect(queryClient.getQueryData(queryKeys.live.snapshot())).toBeUndefined()
  })
})
