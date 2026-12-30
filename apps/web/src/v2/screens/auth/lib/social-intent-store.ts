// Tab-only store for the gated social terms step (ALY-248.3, AC-07, D-66). Holds the one-time intent from the
// exchange outcome together with the re-stored PKCE verifier and return path, because the callback consumed the
// verifier before the outcome was known. It lives in sessionStorage only, never in a URL, log or error report,
// and is cleared on completion, on an expired intent and when it is older than the TTL.

const KEY = 'allye_social_intent'
const TTL_MS = 15 * 60 * 1000

export interface SocialIntent {
  intent: string
  email: string
  name: string
  termsVersion: string
  privacyVersion: string
  codeVerifier: string
  returnPath: string
}

interface Stored extends SocialIntent {
  savedAt: number
}

function area(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

export function clearSocialIntent(): void {
  try {
    area()?.removeItem(KEY)
  } catch {
    // storage unavailable
  }
}

/** Returns false when the entry could not be stored (the terms step cannot continue then). */
export function saveSocialIntent(value: SocialIntent): boolean {
  const storage = area()
  if (!storage) return false
  try {
    const entry: Stored = { ...value, savedAt: Date.now() }
    storage.setItem(KEY, JSON.stringify(entry))
    return true
  } catch {
    return false
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** The stored intent, or null when missing, malformed or expired (an invalid entry is removed). */
export function readSocialIntent(): SocialIntent | null {
  const storage = area()
  if (!storage) return null
  try {
    const raw = storage.getItem(KEY)
    if (raw === null) return null
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    const intent = text(parsed?.intent)
    const email = text(parsed?.email)
    const name = text(parsed?.name)
    const termsVersion = text(parsed?.termsVersion)
    const privacyVersion = text(parsed?.privacyVersion)
    const codeVerifier = text(parsed?.codeVerifier)
    const returnPath = text(parsed?.returnPath)
    const savedAt = typeof parsed?.savedAt === 'number' ? parsed.savedAt : 0
    const valid =
      intent && email !== null && name !== null && termsVersion && privacyVersion && codeVerifier && returnPath !== null
    if (!valid || Date.now() - savedAt > TTL_MS) {
      storage.removeItem(KEY)
      return null
    }
    return { intent, email, name, termsVersion, privacyVersion, codeVerifier, returnPath }
  } catch {
    clearSocialIntent()
    return null
  }
}

/** Replaces the versions of the stored entry and keeps its original savedAt, so the TTL never outlives the intent. */
export function updateSocialVersions(termsVersion: string, privacyVersion: string): boolean {
  const storage = area()
  if (!storage) return false
  try {
    const raw = storage.getItem(KEY)
    if (raw === null) return false
    const parsed = JSON.parse(raw) as Record<string, unknown>
    storage.setItem(KEY, JSON.stringify({ ...parsed, termsVersion, privacyVersion }))
    return true
  } catch {
    return false
  }
}
