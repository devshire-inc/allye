import { toUserError, type UserError } from '@v2/ui'
import { isAxiosError } from 'axios'

import type { RequestOutcome } from '../model/requests'

// What a failed decision call means to the owner (ALY-270 AC-07). The failed error object stops here: `decisionOutcome`
// keeps only a UserError and the wait, so nothing of the call outlives it. The copy is fixed text by API code, never the
// server's message. `toUserError` writes the one log of a failure, with no request data: a warning for a network failure,
// a timeout or a session outage (ALY-280), an error for anything unexpected. An API code it has mapped here logs nothing.

const CONTEXT = { operation: 'live.request.decision' }

const NETWORK_COPY = 'Could not reach Allye to confirm this answer. Check your connection and try again.'
const ALREADY_ANSWERED_COPY = 'This request was already answered'
const NOT_ANSWERABLE_COPY = 'This request can no longer be answered here. Answer in the terminal.'

/** Unknown result: the decision may or may not have landed, and a retry of the same body is safe either way. */
const NO_ANSWER: UserError = { title: NETWORK_COPY, isUnexpected: false }

const COPY: Readonly<Record<string, string>> = {
  interactive_session_required: 'This session cannot answer requests. Sign in to Allye on the web, desktop or mobile app, or answer in the terminal.',
  hash_mismatch: 'This request changed after it was shown. Answer in the terminal.',
  nonce_mismatch: 'This answer could not be verified. Reload and try again, or answer in the terminal.',
  request_locked: 'This request is locked after too many failed attempts. Answer in the terminal.',
  invalid_answer: 'This answer does not fit the question. Check your choices and try again.',
  invalid_request: 'This answer could not be read. Check it and try again.',
  option_not_offered: 'This option is no longer offered. Answer in the terminal.',
  not_answerable: NOT_ANSWERABLE_COPY,
  not_found: 'This request is no longer available. Answer in the terminal.',
}

/** A decision that cannot be sent: no secret, or the request is past answering. No call was made and no hash is guessed. */
export const NOT_ANSWERABLE_OUTCOME: RequestOutcome = {
  kind: 'error',
  error: { title: NOT_ANSWERABLE_COPY, code: 'not_answerable', isUnexpected: false },
}

/**
 * A 409 won by Allye after an earlier attempt of this tab ended unknown. The API answers an identical body with 200, so
 * this body differs: the earlier answer landed and this change did not, and the panel must not read it as sent (BR-05).
 */
export const CHANGED_ANSWER_OUTCOME: RequestOutcome = {
  kind: 'error',
  error: { title: 'An earlier answer was already accepted, so this change was not sent.', code: 'already_answered', status: 409, isUnexpected: false },
}

/** True when the call says nothing about whether the decision landed: no readable response, or a 5xx. */
export function resultUnknown(outcome: RequestOutcome): boolean {
  if (outcome.kind !== 'error') return false
  const { status } = outcome.error
  return status === undefined || status >= 500
}

const failed = (error: UserError): RequestOutcome => ({ kind: 'error', error })

/** The coded object of a Live error, in `error.message`; a string or an array there is not one. */
function codedBody(error: unknown): { by?: unknown; retryAfter?: unknown } {
  if (!isAxiosError(error)) return {}
  const data = error.response?.data as { error?: { message?: unknown } } | null | undefined
  const message = data?.error?.message
  return typeof message === 'object' && message !== null && !Array.isArray(message) ? message : {}
}

/** Whole seconds to wait, rounded up; undefined for anything else, a date form of `Retry-After` included. */
function seconds(raw: unknown): number | undefined {
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const whole = Math.ceil(value)
  return Number.isSafeInteger(whole) ? whole : undefined
}

function retryAfterHeader(error: unknown): unknown {
  if (!isAxiosError(error)) return undefined
  const headers = error.response?.headers as { get?(name: string): unknown; 'retry-after'?: unknown } | undefined
  return headers?.get?.('retry-after') ?? headers?.['retry-after']
}

function rateLimited(error: unknown, retryAfter: unknown): RequestOutcome {
  const wait = seconds(retryAfter) ?? seconds(retryAfterHeader(error))
  const title = wait === undefined ? 'Too many answers, try again in a moment.' : `Too many answers, try again in ${wait} s.`
  const limited: UserError = { title, code: 'rate_limited', status: 429, isUnexpected: false }
  return wait === undefined ? failed(limited) : { kind: 'error', error: limited, retryAfter: wait }
}

/** `toUserError` shows the server text of a 4xx it does not know; here that is unexpected, so it goes down the logged path. */
function unknownFailure(code: string | undefined, status: number | undefined): UserError {
  const logged = toUserError(new Error(`Unexpected live decision failure (status ${status}, code ${code ?? 'none'})`), CONTEXT)
  return { ...(logged ?? NO_ANSWER), code, status }
}

/** One failed decision call as the outcome the panel shows. */
export function decisionOutcome(error: unknown): RequestOutcome {
  const known = toUserError(error, CONTEXT)
  // Cancelled, or an expected failure with no response (network, timeout): the shared copy gives way to the decision's.
  if (known === null || (!known.isUnexpected && known.status === undefined)) return failed(NO_ANSWER)
  const { code, status } = known
  // Already logged, once: an unexpected failure as it is, or a 5xx session outage with its shared copy.
  if (known.isUnexpected || (status !== undefined && status >= 500)) return failed(known)

  const { by, retryAfter } = codedBody(error)
  if (status === 429 || code === 'rate_limited') return rateLimited(error, retryAfter)
  if (code === 'expired') return { kind: 'expired' }
  if (code === 'already_answered') {
    // Who won decides what the panel claims (BR-05), so a missing `by` is never guessed.
    if (by === 'terminal' || by === 'allye') return { kind: 'lost', by }
    return failed({ title: ALREADY_ANSWERED_COPY, code, status, isUnexpected: false })
  }
  // Fresh re-authentication: the shared text of `toUserError` (one copy, ALY-246), shown as it is.
  if (code === 'REAUTH_REQUIRED') return failed({ ...known, isUnexpected: false })
  if (code !== undefined && Object.hasOwn(COPY, code)) return failed({ title: COPY[code], code, status, isUnexpected: false })
  return failed(unknownFailure(code, status))
}
