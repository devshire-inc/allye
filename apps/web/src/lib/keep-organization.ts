import axios, { AxiosHeaders, isAxiosError } from 'axios'
import { clearCache } from '@/lib/cache'
import { signOutOnServer } from '@/lib/server-sign-out'
import { organizationOf, personOf } from '@/lib/session-takeover'
import { readApiErrorCode } from '@/lib/team-header-rejected'

// A new sign-in always lands in the person's oldest organization. Over an open session of the same person it must not
// change the organization (ALY-331 D-11): the new tokens are switched to the open one before anybody stores them.

export interface SessionTokens {
  accessToken: string
  refreshToken: string
}

const SWITCH_TIMEOUT_MS = 15_000

/** Whether the new sign-in `next` is of the person of the `open` session, but in another organization. */
export function leavesOrganization(open: string | null, next: string): boolean {
  if (open === null || personOf(open) === undefined || personOf(open) !== personOf(next)) return false
  const organization = organizationOf(open)
  return organization !== undefined && organizationOf(next) !== organization
}

/** The code of an API answer, in its error envelope or on top. */
function codeOf(data: unknown): string | undefined {
  return readApiErrorCode((data as { error?: unknown } | null | undefined)?.error) ?? readApiErrorCode(data)
}

/**
 * The tokens to store for a new sign-in over the session of `open`: of the open organization, or `next` itself when that
 * organization is no longer available to the person. On any other failure nothing may be stored: the new sign-in is
 * ended on the server and the error is thrown.
 */
export async function keepOrganization(open: string | null, next: SessionTokens): Promise<SessionTokens> {
  if (open === null || !leavesOrganization(open, next.accessToken)) return next
  try {
    // Not the shared client: it always sends the stored token, and these are not stored yet
    const response = await axios.post(
      `${import.meta.env.VITE_API_URL || ''}/api/auth/switch-organization`,
      { organizationId: organizationOf(open), refreshToken: next.refreshToken },
      { headers: { Authorization: `Bearer ${next.accessToken}` }, timeout: SWITCH_TIMEOUT_MS },
    )
    const { accessToken, refreshToken } = (response.data?.data ?? response.data ?? {}) as Partial<SessionTokens>
    if (typeof accessToken !== 'string' || typeof refreshToken !== 'string') throw new Error('The switch answered without a session')
    return { accessToken, refreshToken }
  } catch (error) {
    if (isAxiosError(error)) {
      if (error.response?.status === 404 && codeOf(error.response.data) === 'ORGANIZATION_NOT_AVAILABLE') return next
      // The error goes on to callers and their logs, and its config holds both tokens
      if (error.config) {
        error.config.data = undefined
        error.config.headers = new AxiosHeaders()
      }
    }
    signOutOnServer(next.refreshToken)
    throw error
  }
}

/** What this browser stores for one organization with no owner in it: goes whenever the stored session changes to another. */
export function forgetOrganization(): void {
  clearCache('current_team_id')
  clearCache('profile_cache')
  clearCache('teams_list')
  localStorage.removeItem('allye:team:userTeam') // the team filter of the Users tab (`TEAM_USER_TEAM_KEY`)
}
