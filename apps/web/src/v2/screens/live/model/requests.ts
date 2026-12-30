import type { UserError } from '@v2/ui'
import type { LiveRequest } from '@/types/live.types'

// Pure model of a Live request (ALY-270 AC-04, AC-05, BR-05): a request plus what this tab knows becomes one view state.
// No clock and no timer: every time is the server-adjusted `nowMs` the caller passes. The server state decides; local
// facts only cover the gap until the list catches up. Secrets never reach here: `hasSecret` is all it reads of them.

export type RequestViewState =
  | 'answerable'
  | 'not_answerable'
  | 'submitting'
  | 'sent'
  | 'delivered'
  | 'not_delivered'
  | 'terminal'
  | 'expired'
  | 'error'

/** What a decision call reported: 200, a 409 with its `by`, a 410, or another failure. */
export type RequestOutcome =
  | { kind: 'sent' }
  | { kind: 'lost'; by: 'terminal' | 'allye' }
  | { kind: 'expired' }
  | { kind: 'error'; error: UserError; retryAfter?: number }

export type RequestLocal = { kind: 'submitting' } | RequestOutcome

/** What this tab knows about a request beyond the row. */
export interface RequestFacts {
  hasSecret: boolean
  nowMs: number
  local?: RequestLocal | null
}

/** How long a final state stays after the needs-you state cleared, counted from the state change. */
export const REQUEST_FINAL_HOLD_MS = 60_000

const FINAL_VIEWS: Readonly<Record<'delivered' | 'undelivered' | 'terminal' | 'expired', RequestViewState>> = {
  delivered: 'delivered',
  undelivered: 'not_delivered',
  terminal: 'terminal',
  expired: 'expired',
}

/**
 * Time left until `expiresAt`, in ms: never below zero, and zero for an unreadable time. Computed only from the
 * server-adjusted `nowMs` passed in, never counted in ticks, so a clock jump or a throttled hidden tab reads right.
 */
export function remainingMs(expiresAt: string, nowMs: number): number {
  const left = Date.parse(expiresAt) - nowMs
  return left > 0 ? left : 0
}

/**
 * The one view of a request. The server state comes first (a row past pending may carry a stale `answerable`), and a
 * local fact only speaks for what the list has not caught up with. Nothing reads as delivered before the server says so
 * (BR-05): an accepted decision is `sent`, also after a 409 won by another Allye client.
 */
export function requestViewState(req: Pick<LiveRequest, 'state' | 'answerable' | 'expiresAt'>, { hasSecret, nowMs, local }: RequestFacts): RequestViewState {
  if (req.state === 'answered') return local?.kind === 'lost' && local.by === 'terminal' ? 'terminal' : 'sent'
  if (req.state !== 'pending') return FINAL_VIEWS[req.state]
  const timedOut = remainingMs(req.expiresAt, nowMs) === 0
  switch (local?.kind) {
    case 'submitting':
      return 'submitting'
    case 'sent':
      return 'sent'
    case 'lost':
      return local.by === 'terminal' ? 'terminal' : 'sent'
    case 'expired':
      return 'expired'
    case 'error':
      return timedOut ? 'expired' : 'error'
    default:
      if (!req.answerable || !hasSecret) return 'not_answerable'
      return timedOut ? 'expired' : 'answerable'
  }
}

const createdMs = (req: LiveRequest) => {
  const ms = Date.parse(req.createdAt)
  return Number.isNaN(ms) ? -Infinity : ms
}

/** Oldest first; the id settles a tie, so the pick does not depend on the list order. */
const byAge = (a: LiveRequest, b: LiveRequest) => createdMs(a) - createdMs(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * The request a session shows: the oldest pending answerable one, else the newest one this tab witnessed pending or
 * decided (`witnessed`, request ids). A row that left pending is never an offer, whatever its `answerable` says.
 */
export function currentRequest(requests: readonly LiveRequest[], witnessed: ReadonlySet<string>): LiveRequest | null {
  const ordered = [...requests].sort(byAge)
  const offered = ordered.find((req) => req.state === 'pending' && req.answerable)
  if (offered !== undefined) return offered
  return ordered.filter((req) => witnessed.has(req.id)).pop() ?? null
}

/**
 * When the hold of a final state ends, in ms: the time of the audit row of that state (else the expiry) plus
 * REQUEST_FINAL_HOLD_MS; 0 when no time is readable. Null while the request is not final.
 */
export function requestHoldEndsMs(req: LiveRequest): number | null {
  if (req.state === 'pending' || req.state === 'answered') return null
  const row = [...req.audit].reverse().find((entry) => entry.event === req.state)
  const changedAt = Date.parse(row?.at ?? req.expiresAt)
  return Number.isNaN(changedAt) ? 0 : changedAt + REQUEST_FINAL_HOLD_MS
}

/**
 * Whether a request still shows once the needs-you state cleared: a pending one does; one that left pending only if
 * this tab witnessed it, an `answered` one until it reaches a final state and a final one for the hold.
 */
export function requestShowing(req: LiveRequest, witnessed: ReadonlySet<string>, nowMs: number): boolean {
  if (req.state === 'pending') return true
  if (!witnessed.has(req.id)) return false
  const ends = requestHoldEndsMs(req)
  return ends === null || nowMs < ends
}
