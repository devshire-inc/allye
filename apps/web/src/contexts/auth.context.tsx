import { flushSync } from 'react-dom'
import { createContext, useContext, useState, useEffect, useLayoutEffect, useCallback, useRef, type ReactNode } from 'react'
import { AxiosError, CanceledError, isCancel } from 'axios'
import api, { setOnTokenRefreshCallback } from '@/services/api'
import type { SignInAnswer, SignInCodeEntry } from '@/lib/api/sign-in-code'
import { forgetSignInCodes } from '@/lib/sign-in-code-store'
import type { LoginCredentials, AuthState, ProfileResponse, AuthProvider, Organization, TeamMembership, TermsAcceptance, TermsVersions } from '@/types/auth'
import { getCache, setCache, clearCache, clearAllCache } from '@/lib/cache'
import { sseService } from '@/lib/sse-service'
import { useQueryClient } from '@tanstack/react-query'
import { authReturnPath } from '@/lib/auth-return-path'
import { clearKbLocalPrefs } from '@/lib/kb-local-prefs'
import { clearAll, clearForTeam, flushAll, pendingFlushCount } from '@/lib/local-drafts'
import { resetKbAttachmentResolvers } from '@/lib/kb-attachment-resolver'
import { resetManagedImageResolvers } from '@/lib/storage-images'
import { resetKbTitleState } from '@/components/kb/kb-title-store'
import { teamScopeStore } from '@/lib/team-scope-store'
import { clearMfaTicket, setMfaTicket } from '@/lib/mfa-ticket-store'
import { clearLegacySupabaseStorage } from '@/lib/legacy-auth-storage'
import { forgetOrganization, keepOrganization, leavesOrganization } from '@/lib/keep-organization'
import { endReplacedSession } from '@/lib/replaced-session'
import { signOutOnServer } from '@/lib/server-sign-out'
import { isElsewhere, isOthers, loadPageAgain, maySend, nextSession, organizationOf, personOf, requestsStopped, stopRequests, whenTaken, workFor, writesSettled } from '@/lib/session-takeover'
import { setRecoverTeamCallback, type TeamHeaderRecovery } from '@/lib/team-header-rejected'
import { isSessionRejected } from '@/lib/token-refresh'
import { isElectron } from '@/lib/desktop'
import { PUSH_OWNER_KEY } from '@/lib/pwa/push-state'

const PROFILE_CACHE_KEY = 'profile_cache'

/**
 * Look at the screens without an API: a sample person with every permission and empty data. Only the development
 * server knows it: `import.meta.env.DEV` is false in every build, so the build drops this code.
 */
const DEV_NO_AUTH = import.meta.env.DEV && import.meta.env.VITE_DEV_NO_AUTH === 'true'

/** A stored session is being restored: its team is not known until the profile resolves. */
const restoresSession = () => !DEV_NO_AUTH && localStorage.getItem('access_token') !== null

const DEV_MOCK_PERMISSIONS = [
  'access_management', 'api_catalog',
  'documentation_items', 'organization', 'projects', 'skills',
].flatMap((m) =>
  ['select', 'insert', 'update', 'delete', 'manage', 'export', 'import'].map((a) => `${m}:${a}`),
)

// A UUID: scoped requests send it as team_id
const DEV_TEAM_ID = '00000000-0000-4000-8000-000000000001'

const DEV_MOCK_STATE: AuthState = {
  user: { id: 'dev-user', email: 'dev@allye.local', name: 'Dev user' },
  tenant: { id: 'dev-tenant', name: 'Allye Dev', type: 'org' },
  teams: [{ id: DEV_TEAM_ID, name: 'Dev team', role: 'owner' }],
  currentTeamId: DEV_TEAM_ID,
  team: { id: DEV_TEAM_ID, name: 'Dev team' },
  permissions: DEV_MOCK_PERMISSIONS,
  isAuthenticated: true,
  isLoading: false,
}

/**
 * The session's team (ALY-156 BR-07, D-08): the stored id when it is one of the user's teams, else the only team,
 * else the user's default team when it is one of them, else the first. Only that last case is async and sends a
 * request; meanwhile the scope stays pending and the stale id leaves storage, so it never goes out as X-Team-Id.
 */
function resolveCurrentTeamId(teams: { id: string }[], storedId: string | null): string | null | Promise<string> {
  const ids = teams.map((t) => t.id)
  if (storedId && ids.includes(storedId)) return storedId
  if (ids.length < 2) return ids[0] ?? null
  teamScopeStore.setPending()
  localStorage.removeItem('allye_current_team_id')
  return (async () => {
    try {
      const res = await api.get('/api/user-settings/default-team')
      const id = (res.data?.data ?? res.data)?.team?.id
      if (ids.includes(id)) return id
    } catch {
      // Any failure or unexpected answer: the first team, silently
    }
    return ids[0]
  })()
}

/** In memory only: never part of AuthState, so no spread can reach a persisted profile (ALY-244 AC-06). */
interface TermsState {
  termsAcceptance: TermsAcceptance
  termsVersions: TermsVersions | null
}

const TERMS_UNKNOWN: TermsState = { termsAcceptance: 'unknown', termsVersions: null }
const TERMS_SATISFIED: TermsState = { termsAcceptance: 'satisfied', termsVersions: null }

/** The flag comes only from the network profile; absent means not required. */
function termsFrom(data: ProfileResponse): TermsState {
  const v = data.termsVersions
  const versions = v && typeof v.terms === 'string' && typeof v.privacy === 'string' ? { terms: v.terms, privacy: v.privacy } : null
  return { termsAcceptance: data.termsAcceptanceRequired === true ? 'required' : 'satisfied', termsVersions: versions }
}

/** In memory only, like the terms flags: read from the network profile for the re-authentication dialog (ALY-250). */
interface ReauthProfileState {
  hasPassword?: boolean
  authProviders: AuthProvider[]
}

const REAUTH_PROFILE_UNKNOWN: ReauthProfileState = { hasPassword: undefined, authProviders: [] }

/** A missing or malformed hasPassword is true (older API); only google and github are kept. */
function reauthProfileFrom(data: ProfileResponse): ReauthProfileState {
  const providers = Array.isArray(data.authProviders)
    ? data.authProviders.filter((p): p is AuthProvider => p === 'google' || p === 'github')
    : []
  return { hasPassword: data.hasPassword === false ? false : true, authProviders: providers }
}

/** In memory only: from the network profile; an older API sends none (ALY-331 D-05). */
function organizationsFrom(data: ProfileResponse): Organization[] {
  if (!Array.isArray(data.organizations)) return []
  return data.organizations.filter((o) => typeof o?.id === 'string' && typeof o.name === 'string').map(({ id, name }) => ({ id, name }))
}

const UNAUTHENTICATED_STATE: AuthState = {
  user: null,
  tenant: null,
  teams: [],
  currentTeamId: null,
  team: null,
  permissions: [],
  isAuthenticated: false,
  isLoading: false,
}

const isUnauthorized = (err: unknown) => (err as { response?: { status?: number } } | null)?.response?.status === 401

/**
 * The profile of a 200, or a failure with no response (ALY-273 AC-22, D-16): a body that is not the API envelope with a
 * user in it (HTML from a proxy, a captive portal or a worker's offline fallback) says nothing about the session, and
 * is read before anything is destructured. Kind `network` gives it the "Can't reach Allye." copy.
 */
function profileFrom(response: unknown): ProfileResponse {
  const data = (response as { data?: { data?: unknown } } | null | undefined)?.data?.data as Partial<ProfileResponse> | null | undefined
  if (typeof data === 'object' && data !== null && typeof data.user === 'object' && data.user !== null) return data as ProfileResponse
  throw new AxiosError('The profile answer is not the API envelope', 'ERR_BAD_RESPONSE')
}

/**
 * A failed profile load that says nothing about the session (ALY-280 BR-08, D-37; ALY-273 AC-27): no response, 408,
 * 429, 5xx, a 403 that is not the API envelope, or a non-HTTP error. Any other 4xx, a rejected session or a
 * cancellation is not one.
 */
function isTransientProfileFailure(err: unknown): boolean {
  if (isCancel(err) || isSessionRejected(err)) return false
  const status = (err as { response?: { status?: unknown } } | null | undefined)?.response?.status
  return typeof status !== 'number' || status === 403 || status === 408 || status === 429 || status >= 500
}

export interface SignInResult {
  mfaRequired?: boolean
  mfaEnrolled?: boolean
  joinPass?: string
}

interface AuthContextType extends AuthState, TermsState, ReauthProfileState {
  /** Why the stored session could not be loaded, shown by `ProtectedRoute`; null when nothing failed. Never persisted. */
  sessionFailure: unknown
  /** Loads the profile again after a `sessionFailure`: it lands signed in, or on a new failure. */
  retrySession: () => Promise<void>
  /**
   * `inviteLinkToken`: the invite link the person came with. Without an open organization the answer is then only a
   * `joinPass`, which is no session: an open one stays as it is (ALY-332 AC-18).
   */
  login: (
    credentials: LoginCredentials & { inviteLinkToken?: string },
  ) => Promise<SignInResult>
  /** Signs in with a code by e-mail; everything after the code is as in `login`. */
  loginWithCode: (entry: SignInCodeEntry) => Promise<SignInResult>
  /** Signs in with a passkey of this device: a complete sign-in, no second step follows. */
  loginWithPasskey: (entry: { inviteLinkToken?: string }) => Promise<SignInResult>
  /** `returnTo`: the page to open when the sign-in replaces another person's session, which loads the page again. */
  loginWithSocialTokens: (accessToken: string, refreshToken: string, returnTo?: string) => Promise<void>
  logout: (returnTo?: string) => void
  refreshUser: () => Promise<void>
  /** Re-reads the profile from the network (after any fetch in flight); rejects on a real failure. */
  refreshProfile: () => Promise<void>
  switchTeam: (teamId: string) => void
  /** The organizations the person can open, with the current one; empty until the network profile resolves. */
  organizations: Organization[]
  /**
   * Opens another organization in the same sign-in (ALY-331). Rejects when the API refuses, and the session stays as it
   * is; after its yes the page loads again and this never resolves.
   */
  switchOrganization: (organizationId: string) => Promise<void>
}

const AuthContext = createContext<AuthContextType | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient()

  const [state, setState] = useState<AuthState>(() => {
    // Seeded before children render (ALY-156 BR-11): their queries start in passive effects, which
    // run before this provider's own effects, so they must never see `unset` or a previous team.
    if (restoresSession()) teamScopeStore.setPending()
    // Before any request too: from here on this document sends only this person's token (ALY-317)
    workFor(localStorage.getItem('access_token'))
    return {
      user: null,
      tenant: null,
      teams: [],
      currentTeamId: null,
      team: null,
      permissions: [],
      isAuthenticated: false,
      isLoading: true,
    }
  })

  const [terms, setTerms] = useState<TermsState>(TERMS_UNKNOWN)
  const [reauthProfile, setReauthProfile] = useState<ReauthProfileState>(REAUTH_PROFILE_UNKNOWN)
  const [organizations, setOrganizations] = useState<Organization[]>([])
  const [sessionFailure, setSessionFailure] = useState<unknown>(null)

  // The team scope follows the auth state. A safety net: every path below writes the store
  // synchronously before its setState; this also restores it after StrictMode's effect replay.
  useLayoutEffect(() => {
    if (state.isAuthenticated) teamScopeStore.setReady(state.currentTeamId, state.teams.length > 0)
    else if (!state.isLoading) teamScopeStore.setReady(null, false)
    else if (restoresSession()) teamScopeStore.setPending()
  }, [state.isAuthenticated, state.isLoading, state.currentTeamId, state.teams.length])
  useLayoutEffect(() => () => teamScopeStore.reset(), [])

  // KB local preferences (favourites, recents) must not outlive a session: also covers forced
  // logouts (failed profile fetch, token refresh failure) that never call logout().
  const wasAuthenticatedRef = useRef(false)
  useEffect(() => {
    if (wasAuthenticatedRef.current && !state.isAuthenticated) {
      // A forced logout keeps the same user's local drafts and the KB recovery mirror (ALY-134, D-03): they
      // expire by TTL and another user never reads them. User-initiated logout wipes them in `logout`.
      clearKbLocalPrefs({ keepRecovery: true })
      resetKbAttachmentResolvers()
      resetManagedImageResolvers()
      resetKbTitleState()
    }
    wasAuthenticatedRef.current = state.isAuthenticated
  }, [state.isAuthenticated])

  // The team a user-initiated switch leaves (drafts of that team are flushed with it, then wiped)
  const currentTeamIdRef = useRef<string | null>(null)
  currentTeamIdRef.current = state.currentTeamId
  // The profile fetch has no dependencies, so it reads this from here; `wasAuthenticatedRef` lags behind an effect
  const isAuthenticatedRef = useRef(false)
  isAuthenticatedRef.current = state.isAuthenticated
  const userIdRef = useRef<string | undefined>(undefined)
  userIdRef.current = state.user?.id
  // Only the latest switch applies, and nothing applies once a logout started (flushes can take up to 2 s)
  const switchSeqRef = useRef(0)
  const endingRef = useRef(false)
  const switchingOrganizationRef = useRef(false)
  const teamIdsRef = useRef<string[]>([])
  teamIdsRef.current = state.teams.map((t) => t.id)

  // Prevent double fetch in StrictMode
  const fetchingRef = useRef(false)

  // The profile fetch in flight, so refreshProfile never silently skips (ALY-244.4)
  const flightRef = useRef<Promise<void> | null>(null)
  // The session generation: bumped by logout and by every accepted login. A profile response that arrives after it
  // changed (or once a logout started) belongs to a gone session and writes nothing (cache, terms or state).
  const epochRef = useRef(0)
  // Only the latest sign-in with a password, a code or a passkey may be accepted
  const signInSeqRef = useRef(0)

  // `sessionStart`: a login stored new tokens, so nothing held so far (state, cache) belongs to them
  const fetchUserImpl = useCallback(async (skipCache = false, strict = false, sessionStart = false) => {
    // Prevent concurrent fetches
    if (fetchingRef.current) return
    // `strict` (refreshProfile) commits synchronously so the next render already sees the new state
    const commit = (fn: () => void) => (strict ? flushSync(fn) : fn())
    const epoch = epochRef.current
    const gone = () => epochRef.current !== epoch || endingRef.current

    // Try cache first (unless skipCache is true)
    if (!skipCache) {
      const cached = getCache<ProfileResponse>(PROFILE_CACHE_KEY, 'profile')
      const token = localStorage.getItem('access_token') ?? ''
      const owner = personOf(token)
      const organization = organizationOf(token)
      const ofAnother = (owner !== undefined && cached?.user?.id !== owner) || (organization !== undefined && cached?.tenant?.id !== organization)
      if (cached && ofAnother) {
        // Written by another tab for another person (ALY-316) or organization (ALY-331)
        clearCache(PROFILE_CACHE_KEY)
      } else if (cached) {
        const teamsList = cached.teams || []

        // Invalidate cache if teams is empty — indicates corrupted cache from
        // a token refresh that didn't include teams in its response
        if (teamsList.length === 0) {
          clearCache(PROFILE_CACHE_KEY)
          // Fall through to fetch fresh data from API
        } else {
          let resolved = resolveCurrentTeamId(teamsList, localStorage.getItem('allye_current_team_id'))
          if (resolved instanceof Promise) {
            // Only a stale id on a multi-team profile waits; the StrictMode replay must not ask twice
            fetchingRef.current = true
            resolved = await resolved
            fetchingRef.current = false
            if (gone()) return
          }
          const currentTeamId = resolved || cached.team?.id || null
          const derivedTeam = teamsList.find((t: { id: string }) => t.id === currentTeamId) || cached.team || null
          // The X-Team-Id source first, then the scope (one source, D-15)
          if (currentTeamId) localStorage.setItem('allye_current_team_id', currentTeamId)
          teamScopeStore.setReady(currentTeamId, true)

          setState({
            user: cached.user,
            tenant: cached.tenant,
            teams: teamsList,
            currentTeamId,
            team: derivedTeam ? { id: derivedTeam.id, name: derivedTeam.name, description: derivedTeam.description } : null,
            permissions: cached.permissions,
            isAuthenticated: true,
            isLoading: false,
          })

          // The cached view renders now, but the terms flag lives only in the network profile: the one profile
          // request of this session (ALY-244 NFR-02). Until it resolves the guard holds at 'unknown'.
          fetchingRef.current = true
          try {
            const response = await api.get<{ data: ProfileResponse }>('/api/auth/profile')
            if (gone()) return
            const data = profileFrom(response)
            setCache(PROFILE_CACHE_KEY, { user: data.user, tenant: data.tenant, teams: data.teams || [], team: data.team, permissions: data.permissions })
            setTerms(termsFrom(data))
            setReauthProfile(reauthProfileFrom(data))
            setOrganizations(organizationsFrom(data))
          } catch (err) {
            if (gone()) return
            if (isUnauthorized(err)) {
              clearCache(PROFILE_CACHE_KEY)
              teamScopeStore.setReady(null, false)
              setState(UNAUTHENTICATED_STATE)
            } else {
              // Unreachable or failing: the cached view stays and the block is not enforced (D-88)
              setTerms(TERMS_SATISFIED)
            }
          } finally {
            fetchingRef.current = false
          }
          return
        }
      }
    }

    fetchingRef.current = true
    try {
      // API wraps response: { timestamp, requestId, ..., data: { user, tenant, team, permissions } }
      const response = await api.get<{ data: ProfileResponse }>('/api/auth/profile')
      if (gone()) {
        if (strict) throw new Error('Session changed during the profile request')
        return
      }
      const profile = profileFrom(response)
      const { user, tenant, teams, team, permissions } = profile

      // Resolve currentTeamId: localStorage preference > default team > first team
      const teamsList = teams || []
      const currentTeamId = (await resolveCurrentTeamId(teamsList, localStorage.getItem('allye_current_team_id'))) || team?.id || null
      if (gone()) {
        if (strict) throw new Error('Session changed during the profile request')
        return
      }

      // Persist selection
      if (currentTeamId) {
        localStorage.setItem('allye_current_team_id', currentTeamId)
      } else {
        // Left by a session that ended by itself, maybe in another organization
        localStorage.removeItem('allye_current_team_id')
      }
      teamScopeStore.setReady(currentTeamId, teamsList.length > 0)

      // Derive team from currentTeamId for backwards compat
      const derivedTeam = teamsList.find((t: { id: string }) => t.id === currentTeamId) || team || null

      // Cache the response (explicit fields: the terms flag is never persisted)
      setCache(PROFILE_CACHE_KEY, { user, tenant, teams: teamsList, team, permissions })

      const nextTerms = termsFrom(profile)
      const nextReauth = reauthProfileFrom(profile)
      commit(() => {
        setState({
          user,
          tenant,
          teams: teamsList,
          currentTeamId,
          team: derivedTeam ? { id: derivedTeam.id, name: derivedTeam.name, description: derivedTeam.description } : null,
          permissions,
          isAuthenticated: true,
          isLoading: false,
        })
        setTerms(nextTerms)
        setReauthProfile(nextReauth)
        setOrganizations(organizationsFrom(profile))
        setSessionFailure(null)
      })
    } catch (err) {
      if (gone()) {
        if (strict) throw err instanceof Error ? err : new Error('Session changed during the profile request')
        return
      }
      // A failed explicit refresh that is not an auth failure keeps the session and reports the error
      if (strict && !isUnauthorized(err)) throw err
      // Tokens gone by now mean the session ended elsewhere (another tab's logout drops the refresh), so it is no
      // failure to retry. Strict never gets here: only a 401 passes the line above, and that is not transient.
      const transient = isTransientProfileFailure(err) && restoresSession()
      // The guard offers a retry (AC-13); null would mean no failure.
      const failure = transient ? (err ?? new Error('Profile load failed')) : null
      if (transient && !sessionStart) {
        // A reload of the signed-in user changes nothing (AC-15)
        if (!isAuthenticatedRef.current) setSessionFailure(failure)
        setState((prev) => (prev.isLoading ? { ...prev, isLoading: false } : prev))
        return
      }
      clearCache(PROFILE_CACHE_KEY)
      teamScopeStore.setReady(null, false)
      commit(() => {
        setState(UNAUTHENTICATED_STATE)
        setTerms(TERMS_UNKNOWN)
        setReauthProfile(REAUTH_PROFILE_UNKNOWN)
        setOrganizations([])
        setSessionFailure(failure)
      })
      if (strict) throw err
    } finally {
      fetchingRef.current = false
    }
  }, [])

  const fetchUser = useCallback(
    (skipCache = false, sessionStart = false): Promise<void> => {
      if (fetchingRef.current) return Promise.resolve()
      const run: Promise<void> = fetchUserImpl(skipCache, false, sessionStart).finally(() => {
        if (flightRef.current === run) flightRef.current = null
      })
      flightRef.current = run
      return run
    },
    [fetchUserImpl],
  )

  const refreshProfile = useCallback(async () => {
    // Never skip: wait for whatever is in flight, then read the network once more
    while (flightRef.current) await flightRef.current.catch(() => {})
    const run: Promise<void> = fetchUserImpl(true, true).finally(() => {
      if (flightRef.current === run) flightRef.current = null
    })
    flightRef.current = run
    await run
  }, [fetchUserImpl])

  // Register callback so the API interceptor can update permissions on token refresh
  useEffect(() => {
    setOnTokenRefreshCallback((data) => {
      // Move setCache inside setState to access prev.teams as fallback,
      // preventing the cache from being saved with teams: [] when the refresh
      // endpoint doesn't return teams in its response.
      setState((prev) => {
        // The refresh payload types role as a plain string; it carries the same membership roles
        const teams = (data.teams as TeamMembership[] | undefined) ?? prev.teams

        setCache(PROFILE_CACHE_KEY, {
          user: data.user,
          tenant: data.tenant,
          teams,
          team: data.team,
          permissions: data.permissions,
        })

        return {
          ...prev,
          user: data.user as AuthState['user'],
          tenant: data.tenant as AuthState['tenant'],
          teams,
          team: (data.team || null) as AuthState['team'],
          permissions: data.permissions,
        }
      })
    })

    return () => setOnTokenRefreshCallback(null)
  }, [])

  // The recovery the shared 403 TEAM_HEADER_REJECTED handler runs (ALY-222, D-07). The stale id is already gone from
  // storage; the profile is reloaded with that marker so the response interceptor never recovers it recursively,
  // then the default team (else the first) is adopted with the same bookkeeping as a user-initiated switch.
  useEffect(() => {
    setRecoverTeamCallback(async (): Promise<TeamHeaderRecovery> => {
      // Asked by a session that ended or that another sign-in replaced meanwhile: its answer writes nothing (ALY-316)
      const epoch = epochRef.current
      const gone = () => endingRef.current || epochRef.current !== epoch
      const response = await api.get<{ data: ProfileResponse }>('/api/auth/profile', { _teamHeaderRetried: true })
      if (gone()) return { status: 'aborted' }
      const { user, tenant, teams, team, permissions } = response.data.data
      const teamsList = teams || []
      const teamId = (await resolveCurrentTeamId(teamsList, null)) || null
      const adopted = teamsList.find((t) => t.id === teamId) || null
      if (gone()) return { status: 'aborted' }

      // Same order as switchTeam: the team being left loses its drafts first (its mirrors stop writing), and a
      // user switch still pending (waiting on a flush) is superseded so it cannot overwrite this recovery
      switchSeqRef.current += 1
      const staleTeamId = currentTeamIdRef.current
      if (staleTeamId && staleTeamId !== teamId) clearForTeam(staleTeamId)
      if (teamId) localStorage.setItem('allye_current_team_id', teamId)
      else localStorage.removeItem('allye_current_team_id')
      teamScopeStore.setReady(teamId, teamsList.length > 0)
      clearAllCache()
      setCache(PROFILE_CACHE_KEY, { user, tenant, teams: teamsList, team, permissions })
      setTerms(termsFrom(response.data.data))
      setReauthProfile(reauthProfileFrom(response.data.data))
      setOrganizations(organizationsFrom(response.data.data))
      setState((prev) => ({
        ...prev,
        user,
        tenant,
        teams: teamsList,
        currentTeamId: teamId,
        team: adopted ? { id: adopted.id, name: adopted.name, description: adopted.description } : null,
        permissions,
      }))

      queryClient.removeQueries()
      queryClient.invalidateQueries()
      sseService.disconnect()
      const token = localStorage.getItem('access_token')
      if (token) sseService.connect(token)

      return adopted ? { status: 'switched', teamId: adopted.id, teamName: adopted.name } : { status: 'none' }
    })
    return () => setRecoverTeamCallback(null)
  }, [queryClient])

  // First load of the auth-bridge build: drop the Supabase tokens older builds left in the browser (ALY-228)
  useEffect(() => {
    clearLegacySupabaseStorage()
  }, [])

  // Check for existing token on mount
  useEffect(() => {
    if (DEV_NO_AUTH) {
      setState(DEV_MOCK_STATE)
      setTerms(TERMS_SATISFIED)
      return
    }
    const token = localStorage.getItem('access_token')
    if (token) {
      fetchUser()
    } else {
      teamScopeStore.setReady(null, false)
      setState((prev) => ({ ...prev, isLoading: false }))
    }
  }, [fetchUser])

  // Another person signed in from another tab, or the same one opened another organization there: the storage is shared,
  // so from here every request of this tab would go out as that session. It stops, and loads again with it (ALY-316): on
  // the start page for another organization, whose pages are not the ones of this address (ALY-331). A sign-out in
  // progress leaves by itself.
  const leaveToStoredSession = useCallback((reload?: () => void) => {
    if (endingRef.current || requestsStopped()) return
    epochRef.current += 1
    nextSession()
    stopRequests()
    sseService.disconnect()
    setState((prev) => ({ ...prev, isLoading: true }))
    // An answer that landed after the other tab emptied it; the list names no owner
    clearCache('teams_list')
    if (reload) reload()
    else if (isOthers(localStorage.getItem('access_token'))) loadPageAgain()
    else loadPageAgain('/')
  }, [])

  // Noticed by a request about to leave, by the event of the other tab, or as the browser brings this page back (Back
  // button), which gets no such events (ALY-317). A token refresh keeps the person.
  useLayoutEffect(() => {
    const look = () => void maySend(localStorage.getItem('access_token'))
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'access_token') look()
    }
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      // A page that signed out does nothing more, and one whose session was ended elsewhere still shows its content
      if (endingRef.current || (isAuthenticatedRef.current && localStorage.getItem('access_token') === null)) loadPageAgain()
      else look()
    }
    const forget = whenTaken(() => leaveToStoredSession())
    window.addEventListener('storage', onStorage)
    window.addEventListener('pageshow', onShow)
    return () => {
      forget()
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('pageshow', onShow)
    }
  }, [leaveToStoredSession])

  // A superseded request in flight is discarded when it lands; this one waits for it, then reads the network
  const loadFreshProfile = async (sessionStart = false) => {
    while (flightRef.current) await flightRef.current.catch(() => {})
    await fetchUser(true, sessionStart)
  }

  const retrySession = async () => {
    if (endingRef.current) return // the logout in progress owns the state from here
    setSessionFailure(null)
    setState((prev) => ({ ...prev, isLoading: true }))
    await loadFreshProfile()
  }

  /**
   * Replaces the open session by one of another person or organization. Nothing of the open one may reach the new tokens
   * or be sent with them (ALY-316): the pages leave the screen while the old tokens are still stored, so their last saves
   * go out as their author in their organization, then this document stops sending and the page loads again. That never
   * resolves: the caller has nothing left to do here.
   */
  const takeOver = async (accessToken: string, refreshToken: string, path?: string): Promise<never> => {
    switchSeqRef.current += 1 // a team switch still waiting on its flush never applies
    const holder = personOf(localStorage.getItem('access_token') ?? '')
    flushSync(() => setState((prev) => ({ ...prev, isLoading: true })))
    await writesSettled(2000)
    const stored = localStorage.getItem('access_token')
    // A switch goes on in the same sign-in, so it does not outlive a sign-out in another tab
    const signedOut = stored === null && holder !== undefined && personOf(accessToken) === holder
    if (requestsStopped() || signedOut || (stored !== null && personOf(stored) !== holder)) {
      // Somebody signed in from another tab during the wait: theirs is the later sign-in, and this one ends (ALY-317)
      endReplacedSession(refreshToken, localStorage.getItem('refresh_token') ?? '')
      leaveToStoredSession()
    } else if (!endingRef.current) {
      stopRequests()
      sseService.disconnect()
      const previous = localStorage.getItem('refresh_token')
      // The tokens first: a tab still open refuses to send once it reads them
      localStorage.setItem('access_token', accessToken)
      localStorage.setItem('refresh_token', refreshToken)
      forgetOrganization()
      endReplacedSession(previous, refreshToken)
      loadPageAgain(path)
    }
    return new Promise<never>(() => {})
  }

  /** Stores the tokens of an accepted sign-in; over another person's open session it takes that one over. */
  const startSession = async (answeredAccess: string, answeredRefresh: string, returnTo?: string) => {
    if (endingRef.current) throw new CanceledError() // a sign-out started: nobody signs in on this page any more
    let accessToken = answeredAccess
    let refreshToken = answeredRefresh
    const openToken = localStorage.getItem('access_token')
    if (leavesOrganization(openToken, accessToken)) {
      // Before anything of the open session changes: when it fails, that session stays as it is (ALY-331 D-11)
      const epoch = epochRef.current
      ;({ accessToken, refreshToken } = await keepOrganization(openToken, { accessToken, refreshToken }))
      if (endingRef.current || epochRef.current !== epoch) {
        signOutOnServer(refreshToken)
        throw new CanceledError()
      }
    }
    epochRef.current += 1
    nextSession()
    // No MFA ticket may outlive the start of a session (ALY-228)
    clearMfaTicket()
    forgetSignInCodes()

    // While the first profile load runs, only the stored token says whose session is open
    const open = isAuthenticatedRef.current ? (userIdRef.current ?? '') : personOf(localStorage.getItem('access_token') ?? '')
    if (open !== undefined && personOf(accessToken) !== open) {
      return takeOver(accessToken, refreshToken, returnTo && authReturnPath(returnTo))
    }

    // This person's own new tokens (a two-step answer), but somebody else signed in from another tab: theirs stay
    if (isOthers(localStorage.getItem('access_token'))) {
      endReplacedSession(refreshToken, localStorage.getItem('refresh_token') ?? '')
      leaveToStoredSession()
      return new Promise<never>(() => {})
    }

    // The organization this page worked for is gone, and the sign-in landed in another one. No last saves: the API
    // refuses them, and that refusal would end the session. What was typed stays on this device.
    if (isElsewhere(accessToken)) {
      const previous = localStorage.getItem('refresh_token')
      localStorage.setItem('access_token', accessToken)
      localStorage.setItem('refresh_token', refreshToken)
      forgetOrganization()
      endReplacedSession(previous, refreshToken)
      leaveToStoredSession(() => loadPageAgain(returnTo && authReturnPath(returnTo)))
      return new Promise<never>(() => {})
    }

    // What a session that ended by itself loaded in this tab, or left in this browser: maybe of another organization
    queryClient.clear()
    clearCache('teams_list')
    sseService.disconnect()
    localStorage.setItem('access_token', accessToken)
    localStorage.setItem('refresh_token', refreshToken)
    workFor(accessToken)
    setTerms(TERMS_UNKNOWN)
    setReauthProfile(REAUTH_PROFILE_UNKNOWN)
    setOrganizations([])
    setSessionFailure(null)
  }

  const switchOrganization = async (organizationId: string): Promise<void> => {
    if (endingRef.current || switchingOrganizationRef.current) throw new CanceledError()
    switchingOrganizationRef.current = true
    try {
      const epoch = epochRef.current
      const refreshToken = localStorage.getItem('refresh_token')
      const response = await api
        .post('/api/auth/switch-organization', { organizationId, refreshToken }, { skipTeamHeader: true })
        .catch((error: unknown) => {
          // The error goes on to callers and their logs, and its config holds the refresh token
          if (error instanceof AxiosError && error.config) error.config.data = undefined
          throw error
        })
      // A sign-out or another sign-in came first; the switched tokens belong to the sign-in it ended
      if (endingRef.current || epochRef.current !== epoch) throw new CanceledError()
      // The same in another tab: its session stays, and this page loads again
      const stored = localStorage.getItem('access_token')
      if (stored === null) leaveToStoredSession()
      if (stored === null || !maySend(stored)) throw new CanceledError()
      const next = response.data?.data ?? {}
      if (typeof next.accessToken !== 'string' || typeof next.refreshToken !== 'string') {
        throw new Error('The switch answered without a session')
      }
      epochRef.current += 1
      nextSession()
      await takeOver(next.accessToken, next.refreshToken, '/')
    } finally {
      switchingOrganizationRef.current = false
    }
  }

  // `isLoading` stays false until the API accepts the sign-in: the guards replace the screen while it is true, and a
  // refused sign-in would lose the typed email and the message (ALY-315). The screens show their own pending state.
  // A session still open in this tab (the consent screen asks for a sign-in over one) also stays as it is until then:
  // forgetting its terms flag, or its profile load in flight, would leave the app on a spinner (ALY-316).
  const signIn = async (send: (wanted: () => boolean) => Promise<SignInAnswer>): Promise<SignInResult> => {
    const seq = (signInSeqRef.current += 1)
    const epoch = epochRef.current

    const wanted = () => signInSeqRef.current === seq && epochRef.current === epoch

    const data = await send(wanted)
    // A newer sign-in (or a logout) started meanwhile: this answer must not replace its session or its MFA ticket
    if (!wanted()) throw new CanceledError()

    // No tokens in this answer, and nothing of an open session changes
    if (typeof data.joinPass === 'string') return { joinPass: data.joinPass }

    // Check if MFA is required
    if (data.mfaRequired) {
      // The ticket stays in memory for the MFA pages (ALY-228, D-02); no Supabase token is ever read or stored.
      if (typeof data.mfaTicket === 'string') {
        setMfaTicket(data.mfaTicket, data.mfaEnrolled ? 'login_mfa' : 'setup')
      } else {
        clearMfaTicket()
      }

      return {
        mfaRequired: true,
        mfaEnrolled: data.mfaEnrolled,
      }
    }

    await startSession(data.accessToken, data.refreshToken)

    // Accepted: from here the guards hide the form, so no other sign-in starts while this profile loads
    setState((prev) => ({ ...prev, isLoading: true }))

    // Fetch full profile with tenant, team and permissions; a cache a previous user left is never trusted here
    await loadFreshProfile(true)

    return {}
  }

  const login: AuthContextType['login'] = (credentials) =>
    signIn(async () => (await api.post('/api/auth/login', credentials)).data.data)

  // Loaded with the sign-in steps, so it is no part of the first load
  const loginWithCode: AuthContextType['loginWithCode'] = (entry) =>
    signIn(async (wanted) => (await import('@/lib/api/sign-in-code')).verifySignInCode(entry, wanted))

  const loginWithPasskey: AuthContextType['loginWithPasskey'] = (entry) =>
    signIn(async (wanted) => (await import('@/lib/api/passkeys')).signInWithPasskey(entry, wanted))

  const loginWithSocialTokens = async (accessToken: string, refreshToken: string, returnTo?: string) => {
    await startSession(accessToken, refreshToken, returnTo)
    await loadFreshProfile(true)
  }

  const logout = (returnTo = '/login') => {
    if (endingRef.current) return
    endingRef.current = true
    epochRef.current += 1
    nextSession()
    let over = false
    const finish = (leaving = false) => {
      if (over) return
      over = true
      window.removeEventListener('pagehide', onHide)
      // Ends the session on the server too (ALY-311). Read here: the flush above may rotate the token.
      // Not when somebody else signed in from another tab during the flush: that session is theirs (ALY-317).
      if (!isOthers(localStorage.getItem('access_token'))) {
        const token = localStorage.getItem('refresh_token')
        if (token) signOutOnServer(token)
        localStorage.removeItem('access_token')
        localStorage.removeItem('refresh_token')
      }
      clearMfaTicket()
      forgetSignInCodes()
      // Not earlier: while the flush below runs, scoped lists stay on the session's team (ALY-156)
      teamScopeStore.setReady(null, false)
      // After the tokens are gone: no mirror write is accepted from here on (ALY-134, AC-07)
      clearAll()
      clearAllCache()
      clearKbLocalPrefs()
      resetKbAttachmentResolvers()
      resetManagedImageResolvers()
      resetKbTitleState()
      queryClient.clear()
      sseService.disconnect()

      // Reset state
      setState(UNAUTHENTICATED_STATE)
      setTerms(TERMS_UNKNOWN)
      setReauthProfile(REAUTH_PROFILE_UNKNOWN)
      setOrganizations([])
      setSessionFailure(null)

      if (!leaving) loadPageAgain(authReturnPath(returnTo))
    }
    // Closed or left during the waits below: nothing comes after them any more, so the session ends now, or the next
    // person at this browser would still be signed in as this one (ALY-320)
    const onHide = () => finish(true)
    window.addEventListener('pagehide', onHide)

    // This device's web push subscription ends with the session that enabled it (ALY-275 AC-15): after the flush and
    // before the tokens go (the DELETE needs them). Only an explicit logout gets here, and only a device with an owner
    // marker outside Electron has anything to do. The marker goes at once; the whole chain (the lazy chunk and the
    // cleanup) shares ONE 1.5 s bound, so a chunk that hangs or a cleanup that fails never blocks the sign-out.
    const hasPush = !isElectron() && localStorage.getItem(PUSH_OWNER_KEY) !== null
    if (hasPush) {
      try {
        localStorage.removeItem(PUSH_OWNER_KEY)
      } catch {
        // Storage refused: the cleanup below clears it too.
      }
    }
    const pushCleanup = () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500)
      })
      const chain = import('@/lib/pwa/push-client').then((m) => m.cleanupPushOnLogout({ timeoutMs: 1500 }))
      return Promise.race([chain, limit]).catch(() => {}).finally(() => clearTimeout(timer))
    }

    // Unsaved autosave fields flush while the session and the team are still the old ones (2 s at most), then
    // everything is wiped. With nothing registered the logout stays synchronous.
    if (pendingFlushCount() > 0) {
      void flushAll(2000).then(() => (hasPush ? pushCleanup() : undefined)).then(() => finish())
    } else if (hasPush) {
      void pushCleanup().then(() => finish())
    } else {
      finish()
    }
  }

  const switchTeam = useCallback((teamId: string) => {
    if (!teamIdsRef.current.includes(teamId)) return // unknown team: nothing flushed, nothing wiped
    const seq = (switchSeqRef.current += 1)
    const startedOn = currentTeamIdRef.current

    const apply = () => {
      if (seq !== switchSeqRef.current || endingRef.current) return // superseded, or the session is ending
      // The team really being left is the one the state is on now (an earlier switch may not have applied)
      const leavingTeamId = currentTeamIdRef.current
      // The old team's drafts go first, and with them any abandoned flush (its requests are aborted), so none
      // can leave under the new team's X-Team-Id header (ALY-134, AC-07)
      if (leavingTeamId && leavingTeamId !== teamId) clearForTeam(leavingTeamId)
      localStorage.setItem('allye_current_team_id', teamId)
      // Same source as the X-Team-Id header, before the caches and queries go (ALY-156, D-15): anything that
      // renders or refetches from here on reads the new team; a superseded or ending switch never gets here
      teamScopeStore.setReady(teamId, true)

      setState((prev) => {
        if (!prev.teams.some((t) => t.id === teamId)) return prev

        const newTeam = prev.teams.find((t) => t.id === teamId)!

        return {
          ...prev,
          currentTeamId: teamId,
          team: { id: newTeam.id, name: newTeam.name, description: newTeam.description },
        }
      })

      // Clear all localStorage caches (teams, etc.)
      clearAllCache()
      localStorage.setItem('allye_current_team_id', teamId)

      // Remove all query cache and force refetch
      // removeQueries wipes cached data; invalidateQueries triggers fresh fetches
      queryClient.removeQueries()
      queryClient.invalidateQueries()

      // Reconnect SSE with new teamId
      sseService.disconnect()
      const token = localStorage.getItem('access_token')
      if (token) {
        sseService.connect(token)
      }

      // Notify backend (fire-and-forget)
      api.post('/api/auth/switch-team', { teamId }).catch(() => {})
    }

    if (pendingFlushCount() > 0 && startedOn && startedOn !== teamId) {
      void flushAll(2000).then(apply)
    } else {
      apply()
    }
  }, [queryClient])

  const refreshUser = async () => {
    // Force refresh, skip cache
    await fetchUser(true)
  }

  return (
    <AuthContext.Provider
      value={{
        ...state,
        ...terms,
        ...reauthProfile,
        sessionFailure,
        retrySession,
        login,
        loginWithCode,
        loginWithPasskey,
        loginWithSocialTokens,
        logout,
        refreshUser,
        refreshProfile,
        switchTeam,
        organizations,
        switchOrganization,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

/** The auth value, or `null` outside an AuthProvider (isolated renders of feature components). */
export function useOptionalAuth() {
  return useContext(AuthContext)
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}
