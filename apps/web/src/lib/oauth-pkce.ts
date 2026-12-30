import { CanceledError } from 'axios'
import { oauthStartUrl, type OAuthLoginPayload, type OAuthProvider } from '@/lib/api/auth-bridge'
import { clearMfaTicket, setMfaTicket } from '@/lib/mfa-ticket-store'
import { sessionNumber } from '@/lib/session-takeover'

// Web OAuth PKCE helpers (ALY-228.3, AC-06, BR-03, D-02). The code verifier lives in sessionStorage only between
// the redirect to the API start URL and the exchange on /auth/callback; taking it removes it. The post-login return
// path is stored next to it with the same lifecycle (the API drops the query of `redirect`, so it cannot carry it).
// Shared with the desktop flow (ALY-228.3b): createPkcePair + oauthStartUrl; the desktop verifier stays in main memory.

export const WEB_CALLBACK_PATH = '/hq/auth/callback'
const VERIFIER_KEY = 'allye_oauth_verifier'
const RETURN_KEY = 'allye_oauth_return'

export interface PkcePair {
  codeVerifier: string
  codeChallenge: string
}

function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** S256 challenge: base64url(sha256(verifier)) without padding. */
export async function codeChallengeOf(codeVerifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))
  return base64url(new Uint8Array(digest))
}

/** A fresh 256-bit verifier (43 base64url characters) and its S256 challenge. */
export async function createPkcePair(): Promise<PkcePair> {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const codeVerifier = base64url(bytes)
  return { codeVerifier, codeChallenge: await codeChallengeOf(codeVerifier) }
}

function store(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

function take(key: string): string | null {
  const area = store()
  if (!area) return null
  try {
    const value = area.getItem(key)
    area.removeItem(key)
    return value
  } catch {
    return null
  }
}

export function storeVerifier(codeVerifier: string, returnPath?: string): void {
  const area = store()
  if (!area) throw new Error('Session storage is unavailable')
  area.setItem(VERIFIER_KEY, codeVerifier)
  if (returnPath !== undefined) area.setItem(RETURN_KEY, returnPath)
  else area.removeItem(RETURN_KEY)
}

/** The stored verifier, removed on read (null when missing). */
export function takeVerifier(): string | null {
  return take(VERIFIER_KEY)
}

/** The stored post-login return path, removed on read. The caller still runs it through safeReturnPath. */
export function takeReturnPath(): string | null {
  return take(RETURN_KEY)
}

/** Creates the pair, stores verifier and return path, and returns the API start URL to navigate to. */
export async function prepareWebSocialLogin(provider: OAuthProvider, returnPath: string): Promise<string> {
  const { codeVerifier, codeChallenge } = await createPkcePair()
  storeVerifier(codeVerifier, returnPath)
  return oauthStartUrl({ provider, target: 'web', codeChallenge, redirect: WEB_CALLBACK_PATH })
}

/**
 * Continues the normal login with an exchange payload (shared by web and desktop). With an MFA branch it holds the
 * ticket in memory (login_mfa for an enrolled user, setup otherwise) and returns the MFA path to open; otherwise it
 * starts the session through `startSession` and returns null. `session` is the number read before the exchange: when a
 * newer sign-in was accepted meanwhile, this one is dropped (ALY-316). A pass to join an organization is no session
 * (ALY-332 AC-18): it only goes to `holdJoinPass`, and null is returned.
 */
export async function completeOAuthLogin(
  payload: OAuthLoginPayload,
  session: number,
  returnTo: string,
  startSession: (accessToken: string, refreshToken: string, returnTo: string) => Promise<void>,
  holdJoinPass?: (joinPass: string) => void,
): Promise<'/mfa/verify' | '/mfa/setup' | null> {
  if (sessionNumber() !== session) throw new CanceledError()
  if (holdJoinPass && typeof payload.joinPass === 'string') {
    holdJoinPass(payload.joinPass)
    return null
  }
  if (payload.mfaRequired) {
    if (typeof payload.mfaTicket !== 'string') {
      clearMfaTicket()
      throw new Error('Social sign-in returned no MFA ticket')
    }
    setMfaTicket(payload.mfaTicket, payload.mfaEnrolled ? 'login_mfa' : 'setup')
    return payload.mfaEnrolled ? '/mfa/verify' : '/mfa/setup'
  }
  if (typeof payload.accessToken !== 'string' || typeof payload.refreshToken !== 'string') {
    throw new Error('Social sign-in returned no session')
  }
  await startSession(payload.accessToken, payload.refreshToken, returnTo)
  return null
}
