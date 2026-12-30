// Tab-only store for an invite that waits for the normal sign-in (ALY-332 AC-15, AC-18, D-15). Google and GitHub leave
// the page, so the link token lives in sessionStorage, for at most 30 minutes and only while the step is `sign_in`. The
// sign-in screens send it only when they return to the accept page. The one-time pass that a person without an open
// organization gets instead of a session stays in memory, belongs to one link token and is dropped with it. Neither is
// ever in a URL, log or error report.

const KEY = 'allye_pending_invite'
const TTL_MS = 30 * 60 * 1000

export const ACCEPT_INVITE_PATH = '/accept-invite'
/** The sign-in that comes back to the accept page. */
export const INVITE_SIGN_IN_PATH = '/login?redirect=/accept-invite'
/** Where a sign-in for `returnPath` (already safe) starts again: only an invite is worth coming back to. */
export function signInPathFor(returnPath: string): typeof INVITE_SIGN_IN_PATH | '/login' {
  return returnPath === ACCEPT_INVITE_PATH ? INVITE_SIGN_IN_PATH : '/login'
}

let heldPass: { linkToken: string; joinPass: string } | null = null

function area(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/** Drops the link token and the pass. */
export function clearPendingInvite(): void {
  heldPass = null
  try {
    area()?.removeItem(KEY)
  } catch {
    // storage unavailable
  }
}

/**
 * Returns false when the token could not be stored (the sign-in cannot come back to the invite then). A token that already
 * waits keeps its first time, so it never stays longer than 30 minutes.
 */
export function savePendingInvite(linkToken: string): boolean {
  if (readPendingInvite() === linkToken) return true
  if (heldPass?.linkToken !== linkToken) heldPass = null
  const storage = area()
  if (!storage) return false
  try {
    storage.setItem(KEY, JSON.stringify({ linkToken, savedAt: Date.now() }))
    return true
  } catch {
    return false
  }
}

/** The stored link token, or null when missing, malformed or expired (an invalid entry is removed). */
export function readPendingInvite(): string | null {
  try {
    const raw = area()?.getItem(KEY) ?? null
    if (raw === null) return null
    const parsed = JSON.parse(raw) as { linkToken?: unknown; savedAt?: unknown } | null
    const linkToken = parsed?.linkToken
    const savedAt = parsed?.savedAt
    if (typeof linkToken === 'string' && linkToken && typeof savedAt === 'number' && Date.now() - savedAt <= TTL_MS) return linkToken
  } catch {
    // malformed: removed below
  }
  clearPendingInvite()
  return null
}

/** The link token a sign-in request carries: only when `returnPath` (already safe) is the accept page. */
export function inviteLinkTokenFor(returnPath: string): string | null {
  return returnPath === ACCEPT_INVITE_PATH ? readPendingInvite() : null
}

/** Keeps the pass that a sign-in with `linkToken` gave. */
export function holdJoinPass(linkToken: string, joinPass: string): void {
  heldPass = { linkToken, joinPass }
}

/** The pass for `linkToken`, or null. */
export function joinPassFor(linkToken: string): string | null {
  return heldPass?.linkToken === linkToken ? heldPass.joinPass : null
}

/** Drops only the pass: it is used up or expired, and the person signs in again for the same link. */
export function dropJoinPass(): void {
  heldPass = null
}
