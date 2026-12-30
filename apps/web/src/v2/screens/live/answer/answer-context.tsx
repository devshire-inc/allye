import { LazyReauthPrompt } from '@v2/patterns/reauth'
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'

import { useLiveRequests } from '@/hooks/use-live-requests'
import { useReauth } from '@/hooks/use-reauth'
import { sseService } from '@/lib/sse-service'
import { LIVE_REQUEST_SSE_EVENT, type LiveRequest, type LiveRequestDecision } from '@/types/live.types'

import { currentRequest, requestHoldEndsMs, requestShowing, type RequestLocal, type RequestOutcome } from '../model/requests'
import { safeText } from '../model/safe-text'
import { CHANGED_ANSWER_OUTCOME } from './decide-errors'
import { useDecide } from './use-decide'

// The answer state of the Live screen (ALY-270). The provider sits above the session and the view, so `useDecide` is
// mounted once for ship and tree alike, and its lock and its unknown-result mark outlive a session switch and any per-
// request key. The context also carries this state across the ShipLoader boundary. What a tab learned about a decision
// is kept per request id for the life of the screen; a reload starts with nothing and shows only the server's summary.

const LABEL_MAX = 100
const SUBMITTING: RequestLocal = { kind: 'submitting' }
/** No request to show: `useDecide` holds nothing for it and the context offers no way to reach it. */
const NO_REQUEST: Pick<LiveRequest, 'id' | 'state' | 'answerable'> = { id: '', state: 'expired', answerable: false }
const NO_IDS: ReadonlySet<string> = new Set()
const NO_RECORDS: ReadonlyMap<string, AnswerRecord> = new Map()

/** The result of a decision this tab made. Labels and time exist only for an accepted one. */
export interface AnswerRecord {
  outcome: RequestOutcome
  labels: readonly string[]
  /** The scope of the permission option chosen; null for a question, or when no option matched. */
  scope: string | null
  atMs: number
}

export interface AnswerContextValue {
  available: boolean
  /** The tool of the focused run, as served; null when absent. */
  agentKind: string | null
  requests: readonly LiveRequest[]
  /** The request the session shows; see `answerShowing`. */
  request: LiveRequest | null
  answerShowing: boolean
  hasSecret: boolean
  local: RequestLocal | null
  record: AnswerRecord | null
  /** Bumped when the confirmation prompt closed without confirming: the panel restarts its arm delay (ALY-291 AC-18). */
  restartKey: number
  /** Bumped every time the confirmation prompt closes: the slot takes the focus back (ALY-291 AC-15). */
  promptClosedCount: number
  /** A decision on `id`; ignored unless `id` is the request shown. */
  decide(id: string, decision: LiveRequestDecision): void
}

const AnswerContext = createContext<AnswerContextValue>({
  available: false,
  agentKind: null,
  requests: [],
  request: null,
  answerShowing: false,
  hasSecret: false,
  local: null,
  record: null,
  restartKey: 0,
  promptClosedCount: 0,
  decide: () => undefined,
})

/** The answer state; outside a provider, nothing to show. */
export function useAnswer(): AnswerContextValue {
  return useContext(AnswerContext)
}

const DENY_ID = 'deny'

interface Chosen {
  labels: readonly string[]
  scope: string | null
}

/** Display only: the wire label of the option chosen (from the options this tab was shown), and never the text typed in Other. */
function chosenOf(request: LiveRequest, decision: LiveRequestDecision): Chosen {
  if (!('answers' in decision)) {
    const id = decision.option ?? (decision.behavior === 'deny' ? DENY_ID : undefined)
    const option = id === undefined ? undefined : request.options?.find((offered) => offered.id === id)
    const label = safeText(option?.label, LABEL_MAX, '')
    return label === '' || option === undefined ? { labels: [], scope: null } : { labels: [label], scope: option.scope }
  }
  const labels = decision.answers.flatMap(({ q, picks, other }) => [
    ...picks.map((pick) => safeText(request.questions?.[q]?.options[pick]?.label, LABEL_MAX, `Option ${pick + 1}`)),
    ...(other === undefined ? [] : ['Other']),
  ])
  return { labels, scope: null }
}

/** A request counts once it left pending only if this tab saw it pending, and a tab that decided it saw it. */
function useWitnessed(requests: readonly LiveRequest[]): ReadonlySet<string> {
  const [witnessed, setWitnessed] = useState(NO_IDS)
  const unseen = requests.filter((request) => request.state === 'pending' && !witnessed.has(request.id))
  if (unseen.length > 0) setWitnessed(new Set([...witnessed, ...unseen.map((request) => request.id)]))
  return witnessed
}

/** The server time the final hold of `current` reached: one timeout per final state, no tick. */
function useHoldClock(current: LiveRequest | null, serverOffsetMs: number): number {
  const [holdNow, setHoldNow] = useState(0)
  const endsMs = current === null ? null : requestHoldEndsMs(current)
  useEffect(() => {
    if (endsMs === null) return
    const wait = endsMs - (Date.now() + serverOffsetMs)
    const timer = setTimeout(() => setHoldNow((held) => Math.max(held, endsMs)), Math.max(0, wait))
    return () => clearTimeout(timer)
  }, [endsMs, serverOffsetMs])
  return holdNow
}

export interface AnswerProviderProps {
  /** The focused run; null while no session is selected. */
  runId: string | null
  /** The tool of that run, as served. */
  agentKind?: string | null
  /** The server's needs-you state of that run. */
  needsYou: boolean
  /** Server clock minus local clock. */
  serverOffsetMs?: number
  children: ReactNode
}

export function AnswerProvider({ runId, agentKind = null, needsYou, serverOffsetMs = 0, children }: AnswerProviderProps) {
  const { available, requests, secretOf, dropSecret } = useLiveRequests(runId)
  const witnessed = useWitnessed(requests)
  const current = currentRequest(requests, witnessed)
  const target = current ?? NO_REQUEST
  // Fresh confirmation (ALY-291 BR-07): the prompt opens only when the server refuses with REAUTH_REQUIRED. Live offers no
  // provider redirect (AC-22).
  const { requestReauth, cancelReauth, promptProps } = useReauth(undefined, { providerRedirect: false })
  const promptOpen = useRef(false)
  const [restartKey, setRestartKey] = useState(0)
  const [promptClosedCount, setPromptClosedCount] = useState(0)
  const askReauth = useCallback(async () => {
    promptOpen.current = true
    let confirmed = false
    try {
      confirmed = await requestReauth()
    } finally {
      promptOpen.current = false
      setPromptClosedCount((count) => count + 1)
      if (!confirmed) setRestartKey((count) => count + 1)
    }
    return confirmed
  }, [requestReauth])
  const { submit, submitting, outcome } = useDecide(target, secretOf, askReauth)
  const [records, setRecords] = useState(NO_RECORDS)
  const holdNow = useHoldClock(current, serverOffsetMs)

  const chosen = useRef(new Map<string, Chosen>())
  const sending = useRef(new Set<string>())
  const decide = useCallback(
    (id: string, decision: LiveRequestDecision) => {
      if (current === null || id !== current.id || sending.current.has(id)) return
      // Taken with the lock, so a second click in the same tick cannot relabel the call that is out.
      sending.current.add(id)
      chosen.current.set(id, chosenOf(current, decision))
      void submit(decision).finally(() => sending.current.delete(id))
    },
    [current, submit],
  )

  const { id } = target
  // The prompt belongs to one request of one session while it is pending (AC-19): any change closes it with false.
  const pendingId = current?.state === 'pending' ? id : ''
  useEffect(() => {
    if (promptOpen.current) cancelReauth()
    // `cancelReauth` is new on every render of the hook and closes over nothing that changes the answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, pendingId])
  useEffect(() => {
    if (outcome === null || (outcome.kind === 'error' && outcome !== CHANGED_ANSWER_OUTCOME)) return
    const { labels, scope } = outcome.kind === 'sent' ? (chosen.current.get(id) ?? { labels: [], scope: null }) : { labels: [], scope: null }
    chosen.current.delete(id)
    dropSecret(id)
    setRecords((held) => new Map(held).set(id, { outcome, labels, scope, atMs: Date.now() }))
  }, [outcome, id, dropSecret])

  const record = records.get(id) ?? null
  const local = submitting ? SUBMITTING : (outcome ?? record?.outcome ?? null)
  const hasSecret = current !== null && secretOf(current.id) !== undefined
  // Past its hold a delivered or terminal row says nothing of what the session asks now, and it would stand where "answer in
  // the terminal" goes. Expired and undelivered keep their place: their own words send the owner there.
  const answerShowing = available && current !== null && (requestShowing(current, witnessed, holdNow) || (needsYou && current.state !== 'delivered' && current.state !== 'terminal'))

  const value = useMemo<AnswerContextValue>(
    () => ({ available, agentKind, requests, request: current, answerShowing, hasSecret, local, record, restartKey, promptClosedCount, decide }),
    [available, agentKind, requests, current, answerShowing, hasSecret, local, record, restartKey, promptClosedCount, decide],
  )
  return (
    <AnswerContext.Provider value={value}>
      {children}
      {createElement(LazyReauthPrompt, promptProps)}
    </AnswerContext.Provider>
  )
}

export interface RequestAlert {
  id: string
  runId: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Ids and state only, so no text, nonce or hash enters this path; anything malformed reads as nothing. */
function readRequestEvent(payload: unknown): (RequestAlert & { offered: boolean }) | null {
  if (typeof payload !== 'object' || payload === null) return null
  const { id, runId, state, answerable } = payload as { id?: unknown; runId?: unknown; state?: unknown; answerable?: unknown }
  if (typeof id !== 'string' || !UUID.test(id) || typeof runId !== 'string' || !UUID.test(runId)) return null
  return { id, runId, offered: state === 'pending' && answerable === true }
}

export interface RequestAlerts {
  /** The newest offered request of any of the user's runs; null once it left pending. */
  alert: RequestAlert | null
  isRequestPending(id: string): boolean
}

/** Subscribes to the `request` event for every run, so a request on a session out of focus is still announced (AC-15). */
export function useRequestAlert(): RequestAlerts {
  const [alert, setAlert] = useState<RequestAlert | null>(null)
  const open = useRef(new Set<string>())
  useEffect(() => {
    const pending = open.current
    const onRequest = (payload: unknown) => {
      const event = readRequestEvent(payload)
      if (event === null) return
      const { id, runId } = event
      if (!event.offered) {
        pending.delete(id)
        setAlert((held) => (held?.id === id ? null : held))
      } else if (!pending.has(id)) {
        pending.add(id)
        // One stream chunk can carry two events: batched, the announcer would see only the last alert.
        flushSync(() => setAlert({ id, runId }))
      }
    }
    sseService.on(LIVE_REQUEST_SSE_EVENT, onRequest)
    return () => {
      sseService.off(LIVE_REQUEST_SSE_EVENT, onRequest)
      pending.clear()
    }
  }, [])
  const isRequestPending = useCallback((id: string) => open.current.has(id), [])
  return { alert, isRequestPending }
}
