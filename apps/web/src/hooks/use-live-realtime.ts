import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { sseService } from '@/lib/sse-service'
import { queryKeys } from '@/lib/query-keys'
import { fetchLiveSnapshotMerged, LIVE_MAX_LOG_ROWS, markLiveFetchAuthoritative } from '@/hooks/use-live'
import { setLiveServerOffset } from '@/hooks/use-live-clock'
import { appendLiveRunEvent, refreshLiveRunEventsHead } from '@/hooks/use-live-run-events'
import {
  LIVE_TRAIL_COUNT_MAX,
  LIVE_TRAIL_MAX_ITEMS,
  liveEventSchema,
  liveRunPatchSchema,
  liveSpecProgressSchema,
  liveSubagentSchema,
  liveToolSchema,
} from '@/services/live.service'
import {
  LIVE_SSE_EVENTS,
  type LiveConnectionState,
  type LiveEvent,
  type LiveRun,
  type LiveRunEndedPayload,
  type LiveSpecProgressPayload,
  type LiveSnapshot,
  type LiveSubagent,
  type LiveToolPayload,
  type LiveTrail,
  type LiveTrailItem,
} from '@/types/live.types'

/** Burst window: every delta received inside it is applied as ONE cache write (AC-04). */
export const LIVE_COALESCE_WINDOW_MS = 300
/** While the stream is down the snapshot is re-fetched at this interval (AC-05). */
export const LIVE_POLL_INTERVAL_MS = 30_000
/** The state is `reconnecting` while the stream has been down for less than this, then `offline`. */
export const LIVE_OFFLINE_AFTER_MS = 30_000
/** A working/started run with no event for this long (by the corrected clock) is stale (BR-10). */
export const LIVE_STALE_AFTER_MS = 5 * 60_000
/** Coarse cadence of the stale evaluation; it writes only when a flag changes. */
export const LIVE_STALE_CHECK_MS = 30_000
/** Events list cap, shared by server rows and client tool rows (BR-09); owned by the merged fetch. */
export { LIVE_MAX_LOG_ROWS }
/** Per-run cap on cached subagents; the oldest ended ones go first. */
export const LIVE_MAX_SUBAGENTS = 200
/** Minimum spacing between re-fetches caused by deltas of unknown runs (one trailing fetch). */
export const LIVE_UNKNOWN_REFETCH_MIN_MS = 5000

const STALE_STATES: readonly string[] = ['working', 'started']

/** Server clock minus local clock, taken when a snapshot is fetched. 0 if `serverTime` is unparsable. */
export function liveServerOffsetMs(serverTime: string, localNowMs: number): number {
  const server = Date.parse(serverTime)
  return Number.isNaN(server) ? 0 : server - localNowMs
}

/**
 * Stale rule (BR-10). Server timestamps are in the server frame, so the corrected local
 * clock is `nowMs + offsetMs`; the run is stale when its `lastEventAt` is at least 5 minutes behind it.
 */
export function isRunStale(
  run: Pick<LiveRun, 'state' | 'lastEventAt' | 'endedAt'>,
  nowMs: number,
  offsetMs: number,
): boolean {
  if (run.endedAt || !STALE_STATES.includes(run.state)) return false
  const last = Date.parse(run.lastEventAt)
  if (Number.isNaN(last)) return false
  return nowMs + offsetMs - last >= LIVE_STALE_AFTER_MS
}

// ---------------------------------------------------------------------------
// Delta queue (validated on arrival; malformed payloads never get in)

/** The only run fields a `live.run.updated` delta may change (never deviceName, id, role, subagents). */
type RunPatch = Pick<LiveRun, 'id' | 'lastEventAt'> &
  Partial<
    Pick<
      LiveRun,
      | 'state'
      | 'stateSince'
      | 'tool'
      | 'noteCode'
      | 'attention'
      | 'mode'
      | 'endedAt'
      | 'endReason'
      | 'binding'
      | 'gates'
      | 'returnedCount'
      | 'label'
      | 'labelSource'
      | 'cwdBase'
      | 'stateFlips'
      | 'pr'
      | 'trail'
    >
  >

/** One validated realtime delta (exported for the dev harness, which applies demo pushes synchronously). */
export type Delta =
  | { kind: 'runUpdated'; payload: RunPatch }
  | { kind: 'runEnded'; payload: LiveRunEndedPayload }
  | { kind: 'subagent'; runId: string; subagent: LiveSubagent }
  | { kind: 'event'; event: LiveEvent }
  | { kind: 'progress'; payload: LiveSpecProgressPayload; receivedAtMs: number }
  | { kind: 'tool'; payload: LiveToolPayload; receivedAtMs: number }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const isStr = (v: unknown): v is string => typeof v === 'string'

const isIso = (v: unknown): v is string => isStr(v) && !Number.isNaN(Date.parse(v))

/** Holds a phrase with an exact command (ALY-270 D-01). */
const hasCommand = (trail: LiveTrail | null | undefined) => trail?.items.some((i) => i.tu !== undefined) === true

/** Validates one named SSE payload into a delta, or null (malformed payloads never get in). */
export function parseDelta(name: string, payload: unknown, receivedAtMs: number): Delta | null {
  if (!isObj(payload)) return null
  switch (name) {
    case LIVE_SSE_EVENTS.runUpdated: {
      const parsed = liveRunPatchSchema.safeParse(payload)
      return parsed.success && isIso(parsed.data.lastEventAt)
        ? { kind: 'runUpdated', payload: parsed.data as RunPatch }
        : null
    }
    case LIVE_SSE_EVENTS.runEnded:
      return isStr(payload.id) && isIso(payload.endedAt) && isStr(payload.endReason)
        ? { kind: 'runEnded', payload: payload as unknown as LiveRunEndedPayload }
        : null
    case LIVE_SSE_EVENTS.subagentUpdated: {
      const sub = liveSubagentSchema.safeParse(payload.subagent)
      return isStr(payload.runId) && sub.success
        ? { kind: 'subagent', runId: payload.runId, subagent: sub.data as LiveSubagent }
        : null
    }
    case LIVE_SSE_EVENTS.event: {
      const ev = liveEventSchema.safeParse(payload.event)
      return ev.success ? { kind: 'event', event: ev.data as LiveEvent } : null
    }
    case LIVE_SSE_EVENTS.specProgress: {
      const parsed = liveSpecProgressSchema.safeParse(payload)
      return parsed.success
        ? { kind: 'progress', payload: parsed.data as LiveSpecProgressPayload, receivedAtMs }
        : null
    }
    case LIVE_SSE_EVENTS.tool: {
      // Provisional (ALY-215 BR-10): strict fields, unknown keys stripped; any failure drops the whole push.
      const parsed = liveToolSchema.safeParse(payload)
      return parsed.success ? { kind: 'tool', payload: parsed.data as LiveToolPayload, receivedAtMs } : null
    }
    default:
      return null
  }
}

export interface Applied {
  snapshot: LiveSnapshot
  unknownRun: boolean
}

const RUN_PATCH_FIELDS = [
  'state', 'stateSince', 'lastEventAt', 'tool', 'noteCode', 'attention', 'mode', 'endedAt', 'endReason',
  'binding', 'gates', 'returnedCount', 'label', 'labelSource', 'cwdBase', 'stateFlips', 'pr', 'trail',
] as const satisfies readonly (keyof RunPatch)[]

const laterIso = (a: string, b: string) => (Date.parse(b) > Date.parse(a) ? b : a)

/**
 * Replaces one run. Any applied update clears `stale` (BR-10); the coarse timer may flag it
 * again later if the corrected clock still says the run is quiet.
 */
function withRun(snap: LiveSnapshot, index: number, run: LiveRun): LiveSnapshot {
  const next = { ...run, stale: false }
  const runs = snap.runs.slice()
  runs[index] = next
  return { ...snap, runs }
}

function withEvents(snap: LiveSnapshot, rows: LiveEvent[]): LiveSnapshot {
  return { ...snap, events: [...rows, ...snap.events].slice(0, LIVE_MAX_LOG_ROWS) }
}

/** Replaces one run WITHOUT clearing `stale` (a `live.tool` push never changes it, ALY-215 BR-10). */
function replaceRun(snap: LiveSnapshot, index: number, run: LiveRun): LiveSnapshot {
  const runs = snap.runs.slice()
  runs[index] = run
  return { ...snap, runs }
}

/** What a copy of a phrase adds to the held one: the command fields it does not have yet. */
function commandFields(held: LiveTrailItem, copy: LiveTrailItem): Partial<LiveTrailItem> {
  return {
    ...(held.tu === undefined && copy.tu !== undefined ? { tu: copy.tu } : {}),
    ...(held.end === undefined && copy.end !== undefined ? { end: copy.end } : {}),
    ...(held.ok === undefined && copy.ok !== undefined ? { ok: copy.ok } : {}),
  }
}

/**
 * Appends pushed phrases to a trail (ALY-264 D-02): in order, a phrase equal to the newest one (consecutive
 * duplicate, also a re-delivered push) or already held with the same time is not accepted; the newest
 * LIVE_TRAIL_MAX_ITEMS are kept; the count grows by the accepted phrases (a trail without a count starts from its
 * items); the verbs stay the server ones. One `tu` is one command (ALY-270 D-01): a copy adds its `end` and `ok` to the
 * held phrase, and phrases of two `tu` are never duplicates. Returns the same trail when nothing changed.
 */
export function appendTrailPhrases(trail: LiveTrail | null | undefined, phrases: readonly LiveTrailItem[]): LiveTrail | null {
  const base = trail ?? null
  if (phrases.length === 0) return base
  const items = base?.items.slice() ?? []
  const held = new Set(items.map((i) => `${i.at}\n${i.text}`))
  let accepted = 0
  let merged = false
  for (const p of phrases) {
    const key = `${p.at}\n${p.text}`
    if (p.tu !== undefined) {
      const copy = items.findIndex((i) => i.tu === p.tu || (i.tu === undefined && i.at === p.at && i.text === p.text))
      if (copy >= 0) {
        const next = { ...items[copy], ...commandFields(items[copy], p) }
        merged ||= Object.keys(next).length !== Object.keys(items[copy]).length
        items[copy] = next
        continue
      }
    } else if (held.has(key) || items[items.length - 1]?.text === p.text) continue
    items.push(p)
    held.add(key)
    accepted += 1
  }
  if (accepted === 0 && !merged) return base
  const count = Math.min(LIVE_TRAIL_COUNT_MAX, (base?.count ?? base?.items.length ?? 0) + accepted)
  return { items: items.slice(-LIVE_TRAIL_MAX_ITEMS), verbs: base?.verbs ?? [], count }
}

/** Pure reducer: one delta over one snapshot. Never creates a run (D-05). */
export function applyDelta(snap: LiveSnapshot, delta: Delta): Applied {
  switch (delta.kind) {
    case 'runUpdated': {
      const i = snap.runs.findIndex((r) => r.id === delta.payload.id)
      if (i < 0) return { snapshot: snap, unknownRun: true }
      const existing = snap.runs[i]
      // Older than what the last fetch (or delta) already holds for this run.
      if (Date.parse(delta.payload.lastEventAt) < Date.parse(existing.lastEventAt)) {
        return { snapshot: snap, unknownRun: false }
      }
      // Allow-list merge: only validated mutable fields, never deviceName, role, subagents (binding, gates and returnedCount are patched: ALY-209 BR-05; the label fields: ALY-264 D-04; stateFlips, pr and the run trail: ALY-264 D-06, D-22).
      const merged: LiveRun = { ...existing }
      for (const field of RUN_PATCH_FIELDS) {
        if (delta.payload[field] !== undefined) Object.assign(merged, { [field]: delta.payload[field] })
      }
      return { snapshot: withRun(snap, i, merged), unknownRun: false }
    }
    case 'runEnded': {
      const i = snap.runs.findIndex((r) => r.id === delta.payload.id)
      if (i < 0) return { snapshot: snap, unknownRun: true }
      const ended = snap.runs[i]
      // The run's snapshot trails end with it (ALY-215 BR-10; ALY-264 D-06): the stored trails of its steps are read
      // from the events page `steps[]`.
      const run = {
        ...ended,
        endedAt: delta.payload.endedAt,
        endReason: delta.payload.endReason,
        ...(ended.trail != null ? { trail: null } : {}),
        subagents: ended.subagents.map((s) => (s.trail == null ? s : { ...s, trail: null })),
      }
      return { snapshot: withRun(snap, i, run), unknownRun: false }
    }
    case 'subagent': {
      const i = snap.runs.findIndex((r) => r.id === delta.runId)
      if (i < 0) return { snapshot: snap, unknownRun: true }
      const run = snap.runs[i]
      const j = run.subagents.findIndex((s) => s.id === delta.subagent.id)
      // A late `running` update must not reopen a subagent that already ended.
      if (j >= 0 && run.subagents[j].state !== 'running' && delta.subagent.state === 'running') {
        return { snapshot: snap, unknownRun: false }
      }
      // A stop clears the tool of the subagent (ALY-215 BR-10). A delta without the server trail fields (an older API,
      // or a delta that does not carry them) keeps the cached trail with its pushed phrases (ALY-264 D-09, D-02).
      const stopped = delta.subagent.state !== 'running'
      const prevTrail = j >= 0 && delta.subagent.trail === undefined ? run.subagents[j].trail : undefined
      const update: LiveSubagent = prevTrail === undefined ? delta.subagent : { ...delta.subagent, trail: prevTrail }
      const incoming: LiveSubagent = stopped ? { ...update, tool: null } : update
      const subagents = run.subagents.slice()
      if (j >= 0) subagents[j] = incoming
      else subagents.push(incoming)
      while (subagents.length > LIVE_MAX_SUBAGENTS) {
        const ended = subagents.findIndex((s) => s.state !== 'running')
        subagents.splice(ended >= 0 ? ended : 0, 1)
      }
      const lastEventAt = laterIso(run.lastEventAt, incoming.endedAt ?? incoming.startedAt)
      return { snapshot: withRun(snap, i, { ...run, subagents, lastEventAt }), unknownRun: false }
    }
    case 'event': {
      const ev = delta.event
      const i = snap.runs.findIndex((r) => r.id === ev.runId)
      if (i < 0) return { snapshot: snap, unknownRun: true }
      if (snap.events.some((e) => e.id === ev.id)) return { snapshot: snap, unknownRun: false }
      const run = snap.runs[i]
      const withLog = withEvents(snap, [ev])
      const lastEventAt = laterIso(run.lastEventAt, ev.at)
      return { snapshot: withRun(withLog, i, { ...run, lastEventAt }), unknownRun: false }
    }
    case 'progress': {
      // Patches the task status only: the task move itself is a server history row (`live.event` of kind `task`,
      // ALY-257 D-07); the hook refreshes the timeline head when that row does not arrive (ALY-259 decision i).
      const { specKey, taskKey, to } = delta.payload
      const si = snap.specs.findIndex((s) => s.key === specKey)
      if (si < 0) return { snapshot: snap, unknownRun: false }
      const spec = snap.specs[si]
      const ti = spec.tasks.findIndex((t) => t.key === taskKey)
      if (ti < 0) return { snapshot: snap, unknownRun: false }
      const tasks = spec.tasks.slice()
      tasks[ti] = { ...tasks[ti], status: to }
      const specs = snap.specs.slice()
      specs[si] = { ...spec, tasks }
      return { snapshot: { ...snap, specs }, unknownRun: false }
    }
    case 'tool': {
      // Unknown or ended run, unknown or non-running row → no-op, no refetch: a push never invents a row (its phrases
      // reach the trail through the events page `steps[]` or the next snapshot).
      const { runId, subagentId, tool, agentKey, segment } = delta.payload
      const phrases = delta.payload.phrases ?? []
      const i = snap.runs.findIndex((r) => r.id === runId)
      if (i < 0 || snap.runs[i].endedAt) return { snapshot: snap, unknownRun: false }
      const run = snap.runs[i]
      // The tool of the latest push replaces the previous one; its phrases are appended, in order, to the trail of its
      // source (ALY-264 D-02, D-12: the trail replaced the client-only activity phrase).
      let next: LiveRun
      if (subagentId === null) {
        const trail = appendTrailPhrases(run.trail, phrases)
        next = { ...run, tool, ...(trail !== (run.trail ?? null) ? { trail } : {}) }
      } else {
        // Keyed by the segment row id (ALY-262.7): the subagent whose `id` is `subagentId`.
        const j = run.subagents.findIndex((s) => s.id === subagentId)
        if (j < 0 || run.subagents[j].state !== 'running') return { snapshot: snap, unknownRun: false }
        const held = run.subagents[j]
        const trail = appendTrailPhrases(held.trail, phrases)
        const subagents = run.subagents.slice()
        subagents[j] = {
          ...held,
          tool,
          ...(trail !== (held.trail ?? null) ? { trail } : {}),
          // A row the snapshot knows without its D-05 fields takes them from the push; never overwritten.
          ...(held.agentKey == null && typeof agentKey === 'string' ? { agentKey } : {}),
          ...(held.segment === undefined && segment !== undefined ? { segment } : {}),
        }
        next = { ...run, subagents }
      }
      // Never withRun: a tool push changes neither `stale` nor `lastEventAt`.
      return { snapshot: replaceRun(snap, i, next), unknownRun: false }
    }
  }
}

// ---------------------------------------------------------------------------

export interface LiveRealtime {
  /** `reconnecting` as soon as the stream drops, `offline` after LIVE_OFFLINE_AFTER_MS. */
  connection: LiveConnectionState
  /** Local time (ms) of the last successful snapshot fetch, or null before the first one. */
  lastFetchedAt: number | null
}

/** True when the run works on the spec: its session specs (ALY-257 D-12) or, from an older API, its binding. */
function runHasSpec(run: LiveRun, specKey: string): boolean {
  if ((run.specKeys ?? []).includes(specKey)) return true
  const b = run.binding
  return b !== null && !('hidden' in b) && b.spec.key === specKey
}

/**
 * Keeps the single Live snapshot (`queryKeys.live.snapshot()`) fresh: SSE deltas patch it in place
 * (coalesced per 300 ms window), `live.resync` and every reconnect re-fetch it, a 30 s poll runs
 * while the stream is down, and `stale` is kept current between events on a 30 s timer.
 * Timeline (ALY-259 decision i): each `live.event` is appended to its run's tail when that run's events
 * query exists; resync and reconnect refresh the first events page of those runs; a `live.spec.progress`
 * whose `task` row did not arrive within one coalesce window refreshes it too, at most once per run per window.
 * Mount once per Live screen, next to `useLive()`.
 */
export function useLiveRealtime(): LiveRealtime {
  const queryClient = useQueryClient()
  const [connection, setConnection] = useState<LiveConnectionState>(() =>
    sseService.isConnected() ? 'connected' : 'reconnecting',
  )
  const [lastFetchedAt, setLastFetchedAt] = useState<number | null>(null)

  useEffect(() => {
    const key = queryKeys.live.snapshot()
    let offsetMs = 0
    let lastServerTime: string | null = null
    let queue: Delta[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let offlineTimer: ReturnType<typeof setTimeout> | null = null
    let wasDown = !sseService.isConnected()

    const markFetched = (snapshot: LiveSnapshot, atMs: number) => {
      lastServerTime = snapshot.serverTime
      offsetMs = liveServerOffsetMs(snapshot.serverTime, atMs)
      setLiveServerOffset(offsetMs)
      setLastFetchedAt(atMs)
    }

    // Pick up a snapshot already cached, and any fetch made by someone else (useLive).
    const cached = queryClient.getQueryState<LiveSnapshot>(key)
    if (cached?.data) markFetched(cached.data, cached.dataUpdatedAt)
    const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return
      if (event.query.queryKey.join('/') !== key.join('/')) return
      const data = event.query.state.data as LiveSnapshot | undefined
      // Patches keep the same serverTime; a new one means a real fetch.
      if (data && data.serverTime !== lastServerTime) markFetched(data, Date.now())
    })

    // `authoritative` (resync, reconnect, down-poll) repairs missed deltas: the server wins for every
    // run. The mark also covers a request already in flight that this call joins.
    const refetch = async (authoritative: boolean) => {
      if (authoritative) markLiveFetchAuthoritative(queryClient)
      try {
        const data = await queryClient.fetchQuery({
          queryKey: key,
          // Every refetch goes through the one merge (ALY-215 D-16); overlapping calls share one request.
          queryFn: () => fetchLiveSnapshotMerged(queryClient, { authoritative }),
          staleTime: 0,
        })
        markFetched(data, Date.now())
      } catch {
        // Swallowed: the poll or the next resync retries; the cache keeps the last good data.
      }
    }

    // Unknown-run deltas trigger a re-fetch, at most one per LIVE_UNKNOWN_REFETCH_MIN_MS (single trailing).
    let lastUnknownRefetchAt = -Infinity
    let unknownTimer: ReturnType<typeof setTimeout> | null = null
    const refetchForUnknownRun = () => {
      if (unknownTimer) return
      const wait = lastUnknownRefetchAt + LIVE_UNKNOWN_REFETCH_MIN_MS - Date.now()
      const run = () => {
        unknownTimer = null
        lastUnknownRefetchAt = Date.now()
        void refetch(false)
      }
      if (wait <= 0) run()
      else unknownTimer = setTimeout(run, wait)
    }

    // A delta flushed while a fetch is in flight survives it when it is newer: the merged fetch reads
    // the cache when the response resolves (no regress by lastEventAt, client rows kept by kind).
    const flush = () => {
      flushTimer = null
      const batch = queue
      queue = []
      if (batch.length === 0) return
      let unknownRun = false
      queryClient.setQueryData<LiveSnapshot>(key, (old) => {
        if (!old) return old
        let next = old
        for (const delta of batch) {
          const applied = applyDelta(next, delta)
          next = applied.snapshot
          unknownRun = unknownRun || applied.unknownRun
        }
        return next
      })
      if (unknownRun) refetchForUnknownRun()
      for (const delta of batch) if (delta.kind === 'event') appendLiveRunEvent(queryClient, delta.event)
    }

    // live.spec.progress fallback: the matching `task` history row normally follows at once (ALY-257 D-07).
    const taskRowsSeen = new Map<string, number>()
    const taskRowKey = (runId: string, taskKey: string) => `${runId}\n${taskKey}`
    let pendingProgress: { specKey: string; taskKey: string; atMs: number }[] = []
    let progressTimer: ReturnType<typeof setTimeout> | null = null
    // Start time of the last head refresh per run, and of the last one for every run (resync, reconnect).
    const headAt = new Map<string, number>()
    let allHeadAt = -Infinity

    const refreshHead = (runId?: string) => {
      const now = Date.now()
      if (runId === undefined) allHeadAt = now
      else headAt.set(runId, now)
      void refreshLiveRunEventsHead(queryClient, runId)
    }

    const checkProgress = () => {
      progressTimer = null
      const now = Date.now()
      const due = pendingProgress.filter((p) => now - p.atMs >= LIVE_COALESCE_WINDOW_MS)
      pendingProgress = pendingProgress.filter((p) => now - p.atMs < LIVE_COALESCE_WINDOW_MS)
      const runs = queryClient.getQueryData<LiveSnapshot>(key)?.runs ?? []
      const refresh = new Set<string>()
      for (const p of due) {
        for (const run of runs) {
          if (!runHasSpec(run, p.specKey)) continue
          const seen = taskRowsSeen.get(taskRowKey(run.id, p.taskKey))
          if (seen !== undefined && seen >= p.atMs - LIVE_COALESCE_WINDOW_MS) continue
          // A head fetch started after this progress arrived already covers it (at most one per run per window).
          if (Math.max(headAt.get(run.id) ?? -Infinity, allHeadAt) >= p.atMs) continue
          refresh.add(run.id)
        }
      }
      for (const runId of refresh) refreshHead(runId)
      for (const [k, t] of taskRowsSeen) if (now - t > 10 * LIVE_COALESCE_WINDOW_MS) taskRowsSeen.delete(k)
      if (pendingProgress.length > 0) {
        progressTimer = setTimeout(checkProgress, Math.max(0, pendingProgress[0].atMs + LIVE_COALESCE_WINDOW_MS - now))
      }
    }

    const noteDelta = (delta: Delta) => {
      if (delta.kind === 'runEnded') {
        // Its trails go with the flush (`applyDelta`): the final time of a command stays on the events page, read fresh here.
        const run = queryClient.getQueryData<LiveSnapshot>(key)?.runs.find((r) => r.id === delta.payload.id)
        if (run !== undefined && (hasCommand(run.trail) || run.subagents.some((s) => hasCommand(s.trail)))) refreshHead(run.id)
      } else if (delta.kind === 'event' && delta.event.kind === 'task' && typeof delta.event.taskKey === 'string') {
        taskRowsSeen.set(taskRowKey(delta.event.runId, delta.event.taskKey), Date.now())
      } else if (delta.kind === 'progress') {
        pendingProgress.push({ specKey: delta.payload.specKey, taskKey: delta.payload.taskKey, atMs: delta.receivedAtMs })
        if (!progressTimer) progressTimer = setTimeout(checkProgress, LIVE_COALESCE_WINDOW_MS)
      }
    }

    const handlers = Object.values(LIVE_SSE_EVENTS)
      .filter((name) => name !== LIVE_SSE_EVENTS.resync)
      .map((name) => {
        const handler = (payload: unknown) => {
          const delta = parseDelta(name, payload, Date.now())
          if (!delta) return
          noteDelta(delta)
          queue.push(delta)
          if (!flushTimer) flushTimer = setTimeout(flush, LIVE_COALESCE_WINDOW_MS)
        }
        sseService.on(name, handler)
        return [name, handler] as const
      })

    const onResync = () => {
      // The fetch is the truth: pending deltas would only replay older state on top of it.
      queue = []
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = null
      void refetch(true)
      refreshHead()
    }
    sseService.on(LIVE_SSE_EVENTS.resync, onResync)

    const setConn = setConnection
    const goDown = () => {
      wasDown = true
      if (pollTimer) return
      setConn('reconnecting')
      offlineTimer = setTimeout(() => setConn('offline'), LIVE_OFFLINE_AFTER_MS)
      pollTimer = setInterval(() => void refetch(true), LIVE_POLL_INTERVAL_MS)
    }
    const goUp = () => {
      if (pollTimer) clearInterval(pollTimer)
      if (offlineTimer) clearTimeout(offlineTimer)
      pollTimer = null
      offlineTimer = null
      setConn('connected')
      if (wasDown) {
        wasDown = false
        void refetch(true)
        refreshHead()
      }
    }
    if (wasDown) goDown()
    const unsubscribeConnection = sseService.onConnectionChange((e) => (e === 'open' ? goUp() : goDown()))

    // Stale between events (BR-10): coarse timer, writes only when a flag changes.
    const staleTimer = setInterval(() => {
      const data = queryClient.getQueryData<LiveSnapshot>(key)
      if (!data) return
      const nowMs = Date.now()
      if (!data.runs.some((r) => r.stale !== isRunStale(r, nowMs, offsetMs))) return
      queryClient.setQueryData<LiveSnapshot>(key, (old) =>
        old
          ? {
              ...old,
              runs: old.runs.map((r) => {
                const stale = isRunStale(r, Date.now(), offsetMs)
                return stale === r.stale ? r : { ...r, stale }
              }),
            }
          : old,
      )
    }, LIVE_STALE_CHECK_MS)

    return () => {
      if (flushTimer) clearTimeout(flushTimer)
      if (pollTimer) clearInterval(pollTimer)
      if (offlineTimer) clearTimeout(offlineTimer)
      if (unknownTimer) clearTimeout(unknownTimer)
      if (progressTimer) clearTimeout(progressTimer)
      clearInterval(staleTimer)
      unsubscribeCache()
      unsubscribeConnection()
      sseService.off(LIVE_SSE_EVENTS.resync, onResync)
      handlers.forEach(([name, handler]) => sseService.off(name, handler))
    }
  }, [queryClient])

  return { connection, lastFetchedAt }
}
