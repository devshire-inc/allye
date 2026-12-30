import { useCallback, useEffect, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { LIVE_COALESCE_WINDOW_MS } from '@/hooks/use-live-realtime'
import { queryKeys } from '@/lib/query-keys'
import { sseService } from '@/lib/sse-service'
import { liveService, parseLiveRequestEvent } from '@/services/live.service'
import { Logger } from '@/services/logger.service'
import {
  LIVE_REQUEST_SSE_EVENT,
  LIVE_SSE_EVENTS,
  type LiveRequest,
  type LiveRequestEvent,
  type LiveRequestSecret,
  type LiveRequestState,
} from '@/types/live.types'

// Requests of the focused Live run (ALY-270): the list as a query, patched by the `request` stream event. A nonce and
// a hash stop here: they are stripped in the queryFn and in the event handler, before the cache or any queue, and
// live only in a ref of this hook, wiped on a run change and on unmount (AC-18). No module state.

const NO_REQUESTS: readonly LiveRequest[] = []
const NOT_AVAILABLE: LiveRequestsData = { available: false, requests: [] }

/** A state never moves to a lower rank: an event or a response behind the held row does not change it. */
const STATE_RANK: Record<LiveRequestState, number> = {
  pending: 0,
  answered: 1,
  delivered: 2,
  undelivered: 2,
  terminal: 2,
  expired: 2,
}

interface LiveRequestsData {
  /** True only after a 200 (AC-12, AC-13). */
  available: boolean
  requests: LiveRequest[]
}

type RequestPatch = Omit<LiveRequestEvent, keyof LiveRequestSecret>

interface SecretHolder {
  /** The run whose secrets are kept; a response of any other run keeps none. */
  runId: string | null
  secrets: Map<string, LiveRequestSecret>
  /** Requests seen out of pending: a slower response never brings their secret back. */
  left: Set<string>
}

export interface UseLiveRequestsResult {
  /** True only after a 200: otherwise the session shows today's needs-you behaviour (AC-13). */
  available: boolean
  /** Newest first, as served; a new list on every write, so a new secret also reaches a memoized reader. */
  requests: readonly LiveRequest[]
  /** The nonce and hash of a pending request; undefined when either is absent, which reads as not answerable. */
  secretOf(id: string): LiveRequestSecret | undefined
  dropSecret(id: string): void
}

function statusOf(error: unknown): unknown {
  return (error as { response?: { status?: unknown } } | null)?.response?.status
}

const isBehind = (next: LiveRequestState, held: LiveRequestState) => STATE_RANK[next] < STATE_RANK[held]

function holdSecret(holder: SecretHolder, row: Pick<LiveRequest, 'id' | 'state' | 'answerable'>, { nonce, hash }: Partial<LiveRequestSecret>): void {
  if (row.state !== 'pending') holder.left.add(row.id)
  if (row.state === 'pending' && row.answerable && nonce && hash && !holder.left.has(row.id)) holder.secrets.set(row.id, { nonce, hash })
  else holder.secrets.delete(row.id)
}

/** A fresh list against what the cache holds now, which events may have moved past it while it was in flight. */
function mergeList(held: readonly LiveRequest[], fresh: readonly LiveRequest[]): LiveRequest[] {
  const byId = new Map(held.map((row) => [row.id, row]))
  return fresh.map((row) => {
    const old = byId.get(row.id)
    return old && isBehind(row.state, old.state) ? old : row
  })
}

function patchRow(row: LiveRequest, patch: RequestPatch): LiveRequest {
  if (isBehind(patch.state, row.state)) return row
  const expiresAt = patch.expiresAt ?? row.expiresAt
  // A later change comes with `answerable` forced false and no texts; the API nulls the texts with it.
  if (patch.state !== 'pending') {
    const { options: _options, optionsPartial: _partial, ...kept } = row
    return { ...kept, state: patch.state, expiresAt, phrase: null, questions: null }
  }
  return {
    ...row,
    expiresAt,
    answerable: patch.answerable,
    phrase: patch.phrase ?? row.phrase,
    questions: patch.questions ?? row.questions,
  }
}

/**
 * Requests of one run. A 404 (an older API, another user's run) leaves `available` false with no toast, no log and no
 * retry; any other failure keeps the last data and is logged by status only. A known request is patched from its
 * event, one write per 300 ms; an unknown one, or no list yet, refetches, and so does a patch that moved a row's state:
 * the event carries no audit or decision summary, only the list does. One refetch per window at most, and `holdSecret`
 * and `mergeList` keep it from bringing back a state or a secret. Also refetched on mount, `live.resync` and a stream
 * reopen. A null run does nothing. Mount once, at the Live screen, for the focused run.
 */
export function useLiveRequests(runId: string | null): UseLiveRequestsResult {
  const queryClient = useQueryClient()
  const id = runId ?? ''
  const key = queryKeys.live.requests(id)
  const holder = useRef<SecretHolder>({ runId: null, secrets: new Map(), left: new Set() })

  const query = useQuery({
    queryKey: key,
    queryFn: async (): Promise<LiveRequestsData> => {
      const scoped = () => holder.current.runId === id
      try {
        const wire = await liveService.getRunRequests(id)
        const fresh = wire.map(({ nonce, hash, ...row }) => {
          if (scoped()) holdSecret(holder.current, row, { nonce, hash })
          return row
        })
        const held = queryClient.getQueryData<LiveRequestsData>(key)?.requests ?? []
        return { available: true, requests: mergeList(held, fresh) }
      } catch (error) {
        if (statusOf(error) === 404) {
          if (scoped()) holder.current.secrets.clear()
          return NOT_AVAILABLE
        }
        Logger.warn('Live requests list failed', { status: statusOf(error) })
        throw error
      }
    },
    enabled: runId !== null,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // A secret can arrive with no row change: every write must reach the reader, see `requests`.
    structuralSharing: false,
  })

  useEffect(() => {
    if (runId === null) return
    const scope = holder.current
    scope.runId = runId
    const requestsKey = queryKeys.live.requests(runId)
    const refetch = () => void queryClient.refetchQueries({ queryKey: requestsKey, exact: true })
    let queue: RequestPatch[] = []
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    let wasDown = !sseService.isConnected()

    const flush = () => {
      flushTimer = null
      const batch = queue
      queue = []
      const data = queryClient.getQueryData<LiveRequestsData>(requestsKey)
      const held = new Set(data?.requests.map((row) => row.id))
      const known = batch.filter((patch) => held.has(patch.id))
      let moved = false
      if (data && known.length > 0) {
        const requests = data.requests.map((row) => known.reduce((next, patch) => (patch.id === row.id ? patchRow(next, patch) : next), row))
        moved = requests.some((row, index) => row.state !== data.requests[index].state)
        queryClient.setQueryData<LiveRequestsData>(requestsKey, { ...data, requests })
      }
      if (moved || known.length < batch.length) refetch()
    }

    const onRequest = (payload: unknown) => {
      const event = parseLiveRequestEvent(payload)
      if (!event || event.runId !== runId) return
      const { nonce, hash, ...patch } = event
      holdSecret(scope, patch, { nonce, hash })
      queue.push(patch)
      if (!flushTimer) flushTimer = setTimeout(flush, LIVE_COALESCE_WINDOW_MS)
    }

    sseService.on(LIVE_REQUEST_SSE_EVENT, onRequest)
    sseService.on(LIVE_SSE_EVENTS.resync, refetch)
    const unsubscribeConnection = sseService.onConnectionChange((event) => {
      if (event === 'error') wasDown = true
      else if (wasDown) {
        wasDown = false
        refetch()
      }
    })

    return () => {
      if (flushTimer) clearTimeout(flushTimer)
      unsubscribeConnection()
      sseService.off(LIVE_SSE_EVENTS.resync, refetch)
      sseService.off(LIVE_REQUEST_SSE_EVENT, onRequest)
      scope.runId = null
      scope.secrets.clear()
      scope.left.clear()
    }
  }, [queryClient, runId])

  const secretOf = useCallback((requestId: string) => holder.current.secrets.get(requestId), [])
  const dropSecret = useCallback((requestId: string) => {
    holder.current.secrets.delete(requestId)
  }, [])

  return {
    available: query.data?.available ?? false,
    requests: query.data?.requests ?? NO_REQUESTS,
    secretOf,
    dropSecret,
  }
}
