/**
 * Shared recovery for 403 TEAM_HEADER_REJECTED (ALY-222, D-07): the API refused the `X-Team-Id` header (the user
 * left that team, or it never was theirs). One handler serves the axios interceptor, the raw KB fetches and the
 * SSE reconnect. Single-flight: N parallel rejections share one recovery (one profile reload, one toast).
 *
 * A leaf module on purpose: it must not import `services/api` (api imports it) nor any UI layer. Team state is
 * owned by AuthProvider, which registers the actual recovery with `setRecoverTeamCallback`.
 */
import { toast } from 'sonner'

export const TEAM_HEADER_REJECTED_CODE = 'TEAM_HEADER_REJECTED'
const TEAM_ID_STORAGE_KEY = 'allye_current_team_id'

export type TeamHeaderRecovery =
  | { status: 'switched'; teamId: string; teamName: string }
  | { status: 'none' }
  /** The session is ending: nothing was recovered, say nothing, do not retry. */
  | { status: 'aborted' }
  /** Circuit breaker: the server still rejects the team a recent recovery adopted. Do not retry. */
  | { status: 'blocked' }

/** Whether the caller may retry its request after this outcome. */
export function mayRetryAfterRecovery(recovery: TeamHeaderRecovery): boolean {
  return recovery.status === 'switched' || recovery.status === 'none'
}

/** A rejection of the team a recovery adopted inside this window is not recovered again. */
export const RECOVERY_COOLDOWN_MS = 10_000
let lastRecovery: { teamId: string; at: number } | null = null

/** Test seam: forgets the in-flight recovery and the circuit breaker. */
export function resetTeamHeaderRejectedForTests() {
  inflight = null
  lastRecovery = null
}

type RecoverTeamCallback = () => Promise<TeamHeaderRecovery>

let recoverTeamCallback: RecoverTeamCallback | null = null

export function setRecoverTeamCallback(callback: RecoverTeamCallback | null) {
  recoverTeamCallback = callback
}

/** The API error `code`, top level or nested in `message` (never the message text). */
export function readApiErrorCode(data: unknown): string | undefined {
  const body = data as { code?: unknown; message?: unknown } | null | undefined
  if (typeof body?.code === 'string') return body.code
  const nested = body?.message
  if (nested && typeof nested === 'object') {
    const code = (nested as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

export function isTeamHeaderRejected(status: number | undefined, data: unknown): boolean {
  return status === 403 && readApiErrorCode(data) === TEAM_HEADER_REJECTED_CODE
}

let inflight: Promise<TeamHeaderRecovery> | null = null

async function recover(): Promise<TeamHeaderRecovery> {
  // The stale id must never go out again, whatever happens next
  localStorage.removeItem(TEAM_ID_STORAGE_KEY)
  if (!recoverTeamCallback) return { status: 'none' }
  let result: TeamHeaderRecovery
  try {
    result = await recoverTeamCallback()
  } catch {
    return { status: 'none' }
  }
  if (result.status === 'aborted') return result
  if (result.status === 'switched') {
    lastRecovery = { teamId: result.teamId, at: Date.now() }
    toast.info(`Your selected team is no longer available. Switched to ${result.teamName}.`)
  } else {
    toast.info('You are not a member of any team yet. Ask an admin to add you.')
  }
  return result
}

/**
 * `sentTeamId` is the team the rejected request carried. When it is the team a recovery adopted a moment ago the
 * server keeps rejecting it: no new reload, the caller surfaces the original error.
 */
export function handleTeamHeaderRejected(sentTeamId?: string | null): Promise<TeamHeaderRecovery> {
  if (
    !inflight &&
    sentTeamId &&
    lastRecovery &&
    sentTeamId === lastRecovery.teamId &&
    Date.now() - lastRecovery.at < RECOVERY_COOLDOWN_MS
  ) {
    return Promise.resolve({ status: 'blocked' })
  }
  if (!inflight) {
    inflight = recover().finally(() => {
      inflight = null
    })
  }
  return inflight
}
