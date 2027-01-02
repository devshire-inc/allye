import { AxiosError, CanceledError } from 'axios'

import { verifyConfirmCode } from '@/lib/api/confirm-code'
import { confirmWithPasskey } from '@/lib/api/passkeys'
import { mfaComplete, mfaSudoStart, mfaSudoVerify, mfaVerify } from '@/lib/api/auth-bridge'
import { forgetOrganization, keepOrganization, type SessionTokens } from '@/lib/keep-organization'
import { endReplacedSession } from '@/lib/replaced-session'
import { signOutOnServer } from '@/lib/server-sign-out'
import { isElsewhere, maySend } from '@/lib/session-takeover'
import api from './api'

// Account deletion, data export and the fresh re-authentication both need (ALY-246.1, D-90, BR-03).
// Nothing here logs or stores a password or a code: they are arguments of one call and go straight to the API.

export type AccountDeleteStatus = 'completed' | 'auth_cleanup_pending'

export interface AccountDeleteResult {
  status: AccountDeleteStatus
}

export interface AccountExportResult {
  blob: Blob
  /** File name the API suggested (Content-Disposition), or null when absent or not a safe `.json` name. */
  filename: string | null
}

export type ReauthResult = { done: true } | { mfaTicket: string }

interface Envelope<T> {
  data?: T
}

function unwrap<T>(body: unknown): T {
  const envelope = body as Envelope<T> | null | undefined
  return (envelope?.data ?? body) as T
}

const SAFE_JSON_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.json$/

function filenameFrom(headers: unknown): string | null {
  const bag = headers as { get?: unknown } & Record<string, unknown>
  const raw = typeof bag?.get === 'function' ? (bag.get as (name: string) => unknown)('content-disposition') : bag?.['content-disposition']
  if (typeof raw !== 'string') return null
  const match = /filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(raw)
  const name = match?.[1] ?? match?.[2]
  return name && SAFE_JSON_NAME.test(name) ? name : null
}

function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

/** A blob request answers its error body as a Blob (or text): parse it so the error mappers can read the code. */
async function parseErrorBody(error: unknown): Promise<void> {
  if (!(error instanceof AxiosError) || !error.response) return
  const data: unknown = error.response.data
  let text: string
  try {
    text = typeof data === 'string' ? data : data instanceof Blob ? await readBlobText(data) : ''
  } catch {
    return
  }
  if (!text) return
  try {
    error.response.data = JSON.parse(text)
  } catch {
    // not JSON: leave the body as it came
  }
}

interface AnsweredTokens {
  accessToken?: unknown
  refreshToken?: unknown
}

function sessionFrom(tokens: AnsweredTokens): SessionTokens {
  const { accessToken, refreshToken } = tokens
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string') {
    throw new Error('Re-authentication answered without a session')
  }
  return { accessToken, refreshToken }
}

function store({ accessToken, refreshToken }: SessionTokens): void {
  localStorage.setItem('access_token', accessToken)
  localStorage.setItem('refresh_token', refreshToken)
}

/** Tokens of a step-up: the same sign-in goes on, in the same organization. */
function continueSignIn(answer: AnsweredTokens): void {
  const tokens = sessionFrom(answer)
  if (!maySend(localStorage.getItem('access_token'))) throw new Error('The session was replaced')
  store(tokens)
}

/**
 * New tokens of a password re-check start a new sign-in; the one they replace is ended. It stays in the open organization
 * (ALY-331 D-11). When that one is no longer available, the page loads again in the one the sign-in landed in, and what
 * the person was confirming is not done there.
 */
async function replaceSignIn(answer: AnsweredTokens): Promise<void> {
  const open = localStorage.getItem('access_token')
  const tokens = await keepOrganization(open, sessionFrom(answer))
  const stored = localStorage.getItem('access_token')
  const signedOut = open !== null && stored === null
  if (signedOut || !maySend(stored)) {
    if (signedOut) signOutOnServer(tokens.refreshToken)
    else endReplacedSession(tokens.refreshToken, localStorage.getItem('refresh_token') ?? '')
    throw new Error('The session was replaced')
  }
  const landedElsewhere = isElsewhere(tokens.accessToken)
  const previous = localStorage.getItem('refresh_token')
  store(tokens)
  if (landedElsewhere) forgetOrganization()
  endReplacedSession(previous, tokens.refreshToken)
  if (landedElsewhere) {
    maySend(tokens.accessToken) // this document works for the lost organization: it stops and loads again
    throw new CanceledError('The session moved to another organization')
  }
}

export const accountService = {
  /** DELETE /api/account: one request per call; callers never re-send it after a lost answer. */
  async deleteAccount(confirmEmail: string): Promise<AccountDeleteResult> {
    const response = await api.delete('/api/account', { data: { confirmEmail }, skipTeamHeader: true })
    return unwrap<AccountDeleteResult>(response.data)
  },

  /** POST /api/account/export: one JSON document as a Blob. Never returns an empty file. */
  async exportData(): Promise<AccountExportResult> {
    let response
    try {
      response = await api.post<Blob>('/api/account/export', undefined, { responseType: 'blob', skipTeamHeader: true })
    } catch (error) {
      await parseErrorBody(error)
      throw error
    }
    const blob = response.data
    if (!(blob instanceof Blob) || blob.size === 0) throw new Error('The export came back empty')
    return { blob, filename: filenameFrom(response.headers) }
  },

  /** Password step of a fresh re-authentication: a direct login that does not touch the auth context. */
  async passwordReauth(email: string, password: string): Promise<ReauthResult> {
    const response = await api.post('/api/auth/login', { email, password })
    const data = unwrap<{ mfaRequired?: boolean; mfaTicket?: unknown; accessToken?: unknown; refreshToken?: unknown }>(response.data)
    if (data.mfaRequired) {
      if (typeof data.mfaTicket !== 'string') throw new Error('Re-authentication needs an MFA ticket')
      return { mfaTicket: data.mfaTicket }
    }
    await replaceSignIn(data)
    return { done: true }
  },

  /** Step with a code by e-mail: the same sign-in goes on with new tokens. `wanted`: whether the prompt still waits. */
  async mailCodeReauth(person: string, code: string, wanted: () => boolean): Promise<{ done: true }> {
    continueSignIn(await verifyConfirmCode(person, code, wanted))
    return { done: true }
  },

  /** Step with a passkey: the same sign-in goes on with new tokens. `wanted`: whether the prompt still waits. */
  async passkeyReauth(wanted: () => boolean): Promise<{ done: true }> {
    continueSignIn(await confirmWithPasskey(wanted))
    return { done: true }
  },

  /** POST /api/auth/sessions/end-all: every sign-in, personal token and AI-tool connection, this session too. */
  async endAllSessions(): Promise<void> {
    await api.post('/api/auth/sessions/end-all', undefined, { skipTeamHeader: true })
  },

  /** TOTP step: with the login ticket verify and complete it; without one use a sudo ticket for the signed-in user. */
  async totpReauth(code: string, ticket?: string): Promise<{ done: true }> {
    if (ticket) {
      await mfaVerify(ticket, code)
      await replaceSignIn(await mfaComplete(ticket))
      return { done: true }
    }
    const sudoTicket = await mfaSudoStart()
    await mfaVerify(sudoTicket, code)
    continueSignIn(await mfaSudoVerify(sudoTicket))
    return { done: true }
  },
}
