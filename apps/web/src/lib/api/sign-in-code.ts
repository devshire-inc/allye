import { AxiosError, CanceledError } from 'axios'
import api from '@/services/api'

import { getAuthBridgeCode } from './auth-bridge'

// Sign-in with a code by e-mail. The code only ever travels in the body of the verify call: it is never stored, logged
// or left on a failed request. What stays in this tab, until the code expires, is the address with its open requests:
// a code is valid only with the request that made it, and a page that forgets a request makes a mailed code useless.

const KEY = 'allye_sign_in_code'
/** Counted from the answer on this device's clock, which may differ from the server's. */
export const CODE_TTL_MS = 10 * 60 * 1000
/** The API mails one code a minute to an address, and does not say so when it sends none. */
export const ASK_AGAIN_MS = 60 * 1000
export const MAX_REQUESTS = 3

export interface SignInRequest {
  requestId: string
  askedAt: number
}

interface Kept {
  /** The address whose code step is open, so that a reload comes back to it. */
  step: string | null
  addresses: { email: string; requests: SignInRequest[] }[]
}

/** Used only where the browser refuses the tab storage. */
let memory: Kept | null = null

// A clock that was set back must neither end a request nor keep it for hours
export const isOpen = ({ askedAt }: SignInRequest) => Math.abs(Date.now() - askedAt) < CODE_TTL_MS
const keyOf = (email: string) => email.trim().toLowerCase()

function parse(raw: string): Kept | null {
  try {
    const value = JSON.parse(raw) as Kept | null
    const valid =
      Array.isArray(value?.addresses) &&
      value.addresses.every(
        (entry) =>
          typeof entry?.email === 'string' &&
          Array.isArray(entry.requests) &&
          entry.requests.every((request) => typeof request?.requestId === 'string' && typeof request.askedAt === 'number'),
      )
    return valid ? value : null
  } catch {
    return null
  }
}

function write(kept: Kept): void {
  memory = null
  try {
    if (kept.addresses.length === 0) window.sessionStorage.removeItem(KEY)
    else window.sessionStorage.setItem(KEY, JSON.stringify(kept))
  } catch {
    memory = kept
  }
}

/** What is still open; everything that expired is removed from the tab. */
function read(): Kept {
  let raw: string | null = null
  try {
    raw = window.sessionStorage.getItem(KEY)
  } catch {
    // storage unavailable
  }
  const found = memory ?? (raw === null ? null : parse(raw))
  const addresses = (found?.addresses ?? [])
    .map(({ email, requests }) => ({ email, requests: requests.filter(isOpen) }))
    .filter(({ requests }) => requests.length > 0)
  const step = addresses.some(({ email }) => keyOf(email) === keyOf(String(found?.step ?? ''))) ? found!.step : null
  const kept: Kept = { step, addresses }
  if (memory !== null || raw !== null) write(kept)
  return kept
}

/** The open requests of this address, the newest first. */
export function openSignInRequests(email: string): SignInRequest[] {
  return read().addresses.find((entry) => keyOf(entry.email) === keyOf(email))?.requests ?? []
}

function keepRequest(email: string, request: SignInRequest): void {
  const { step, addresses } = read()
  const requests = [request, ...openSignInRequests(email)].slice(0, MAX_REQUESTS)
  write({ step, addresses: [...addresses.filter((entry) => keyOf(entry.email) !== keyOf(email)), { email, requests }] })
}

/** The address of the code step that was open in this tab, while a code of it can still be used. */
export function codeStepEmail(): string | null {
  return read().step
}

/** Opens the code step of an address, or closes it with null; the requests stay with their address. */
export function setCodeStep(email: string | null): void {
  write({ ...read(), step: email })
}

/** Forgets the requests of one address, or everything. */
export function forgetSignInCodes(email?: string): void {
  const { step, addresses } = read()
  write({ step, addresses: email === undefined ? [] : addresses.filter((entry) => keyOf(entry.email) !== keyOf(email)) })
}

/** POST with the cookie that marks a known device. The error goes on to callers and their logs: without the sent body. */
async function post(path: string, body: Record<string, string>): Promise<unknown> {
  try {
    const response = await api.post(path, body, { withCredentials: true })
    return response.data?.data ?? response.data
  } catch (error) {
    if (error instanceof AxiosError) {
      for (const config of [error.config, error.response?.config]) if (config) config.data = undefined
    }
    throw error
  }
}

/** Asks for a code. The answer is the same for every address. `wanted`: whether the page still waits for it. */
export async function askSignInCode(email: string, wanted: () => boolean): Promise<void> {
  const answer = (await post('/api/auth/code', { email })) as { requestId?: unknown } | null | undefined
  if (typeof answer?.requestId !== 'string') throw new Error('Malformed answer to a request for a code')
  if (wanted()) keepRequest(email, { requestId: answer.requestId, askedAt: Date.now() })
}

/** The payload of a sign-in: tokens, or the step that comes before them. */
export interface SignInAnswer {
  accessToken: string
  refreshToken: string
  /** Instead of the tokens: a one-time pass to join with the invite link that was sent along. */
  joinPass?: string
  mfaRequired?: boolean
  mfaEnrolled?: boolean
  mfaTicket?: string
}

export interface SignInCodeEntry {
  email: string
  code: string
  inviteLinkToken?: string
}

/** The API refuses a code without an open request in the same words. */
function noOpenRequest(): AxiosError {
  const config = { headers: {} } as never
  const data = { error: { statusCode: 401, message: { code: 'CODE_INVALID' } } }
  return new AxiosError('No open request', 'ERR_BAD_REQUEST', undefined, undefined, { status: 401, statusText: '', data, headers: {}, config })
}

/** After a right code the API refuses only for a reason of the account or because it cannot finish: the code is gone. */
export function isCodeUsedUp(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status
  return status === 403 || status === 503 || (status === 401 && getAuthBridgeCode(error) !== 'CODE_INVALID')
}

/**
 * Sends a code once with each open request, the newest first, because a limited request mails nothing and the code is
 * then one of an earlier request. `wanted`: whether somebody still waits for the answer.
 */
export async function tryEachRequest<T>(requests: SignInRequest[], wanted: () => boolean, send: (requestId: string) => Promise<T>): Promise<T> {
  for (const { requestId } of requests) {
    if (!wanted()) throw new CanceledError()
    try {
      return await send(requestId)
    } catch (error) {
      if (getAuthBridgeCode(error) !== 'CODE_INVALID') throw error
    }
  }
  throw noOpenRequest()
}

/** Signs in with the code. An accepted code ends every open request. */
export async function verifySignInCode({ email, code, inviteLinkToken }: SignInCodeEntry, wanted: () => boolean): Promise<SignInAnswer> {
  try {
    const answer = await tryEachRequest(openSignInRequests(email), wanted, (requestId) =>
      post('/api/auth/code/verify', { requestId, code, ...(inviteLinkToken ? { inviteLinkToken } : {}) }),
    )
    forgetSignInCodes()
    return answer as SignInAnswer
  } catch (error) {
    if (isCodeUsedUp(error)) forgetSignInCodes(email)
    throw error
  }
}
