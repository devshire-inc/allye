import axios, { type AxiosError, CanceledError, type InternalAxiosRequestConfig, isAxiosError, isCancel } from 'axios'
import { sessionReturnPath } from '@/lib/auth-return-path'
import { handleTeamHeaderRejected, isTeamHeaderRejected, mayRetryAfterRecovery, readApiErrorCode } from '@/lib/team-header-rejected'
import { loadPageAgain, maySend, onSignInPage, requestLeaves, requestSettled, requestsStopped } from '@/lib/session-takeover'
import {
  REFRESH_BUDGET_MS,
  RefreshDroppedError,
  SessionRejectedError,
  isSessionRejected,
  retryRefresh,
  shareTokenRefresh,
} from '@/lib/token-refresh'

declare module 'axios' {
  interface AxiosRequestConfig {
    /** Set once a request was retried after 403 TEAM_HEADER_REJECTED (ALY-222): it is never recovered twice. */
    _teamHeaderRetried?: boolean
    /** Set once this request opened the code dialog after 403 SUDO_REQUIRED (ALY-331): it never opens it twice. */
    _sudoPrompted?: boolean
    /** Do not send X-Team-Id (account-level calls that must not depend on the selected team, ALY-246). */
    skipTeamHeader?: boolean
    /** A 401 on this request is returned as is: no token refresh, no redirect, no token removal (ALY-246). */
    skipAuthRecovery?: boolean
  }
}

/**
 * Where the two hard redirects go (ALY-275 D-13): `/login`, plus a return path only for a Live session link
 * (`/hq/live?session=<id>`, one allowlisted parameter). Any other page, query or hash gives the plain login.
 */
function signInPath(): string {
  const back = sessionReturnPath(window.location.pathname, window.location.search)
  return back ? `/login?redirect=${encodeURIComponent(back)}` : '/login'
}

// Em dev: vazio (usa proxy do Vite)
// Em prod: URL completa da API
const API_URL = import.meta.env.VITE_API_URL || ''

// Callback to notify auth context when tokens are refreshed with new permissions
type OnTokenRefreshCallback = (data: {
  user: { id: string; name: string; email: string; tenantId: string }
  tenant: { id: string; name: string; type: string; plan?: { id: string; name: string; type: string } }
  teams?: Array<{ id: string; name: string; description?: string; prefix?: string; role: string }>
  team?: { id: string; name: string }
  permissions: string[]
}) => void

let onTokenRefreshCallback: OnTokenRefreshCallback | null = null

export function setOnTokenRefreshCallback(callback: OnTokenRefreshCallback | null) {
  onTokenRefreshCallback = callback
}

type OnSudoRequiredCallback = () => Promise<boolean>
let onSudoRequiredCallback: OnSudoRequiredCallback | null = null

export function setOnSudoRequiredCallback(callback: OnSudoRequiredCallback | null) {
  onSudoRequiredCallback = callback
}

// While on, a 401 never refreshes tokens nor redirects to login (ALY-246: the "account deleted" state must not be
// replaced by a redirect). Cleared by setAuthRecoverySuspended(false) or by the next login / OAuth exchange request.
let authRecoverySuspended = false

export function setAuthRecoverySuspended(on: boolean) {
  authRecoverySuspended = on
}

// While on, a rejected session does not send the page to sign-in: the password change does that itself, with its
// own message (ALY-311). A 401 still refreshes as usual.
let signInRedirectHeld = false

export function holdSignInRedirect(on: boolean) {
  signInRedirectHeld = on
}

// Track if we're currently refreshing to prevent multiple refresh attempts
let isRefreshing = false
let failedQueue: Array<{
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
}> = []

const processQueue = (error: unknown, token: string | null = null) => {
  failedQueue.forEach((prom) => {
    if (error) {
      prom.reject(error)
    } else {
      prom.resolve(token)
    }
  })
  failedQueue = []
}

const REFRESH_COOLDOWN_MS = 15_000

// After a transient flight new 401s get its error with no POST, so an outage costs a bounded number of them. Keyed to
// the refresh token that failed: a new login is not held back. In memory only. The key stays here; the error is what
// callers get, so `requestTokens` clears the sent token from it first.
let refreshCooldown: { token: string | null; error: unknown; until: number } | null = null

window.addEventListener('online', () => {
  refreshCooldown = null
})

/** Sign-in by code: public, like the password sign-in. The routes that confirm an action need the session. */
const SIGN_IN_CODE_URL = /\/auth\/code(\/verify)?$/
const CONFIRM_CODE_URL = '/auth/code/confirm/verify'
/** Sign-in with a passkey: public too. */
const SIGN_IN_PASSKEY_URL = /\/auth\/passkeys\/sign-in\/(options|verify)$/
/** Refusals of a passkey, or of a sign-in without one: they say nothing about the open session. */
const PASSKEY_REFUSALS: ReadonlySet<string | undefined> = new Set(['PASSKEY_INVALID', 'PASSKEY_REQUIRED'])

type ApiErrorBody = {
  code?: string
  message?: string | { code?: string } | null
}

export const api = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
})

const SESSION_CHANGED = 'The session changed during the refresh'

/** One POST of a refresh flight for `flightToken`, the token stored as the flight began. Stores the new tokens. */
async function requestTokens(flightToken: string | null, signal: AbortSignal, timeoutMs: number) {
  const storedToken = localStorage.getItem('refresh_token')
  if (!storedToken && !flightToken) {
    throw new SessionRejectedError('No refresh token')
  }
  if (storedToken !== flightToken) {
    throw new RefreshDroppedError(SESSION_CHANGED)
  }

  // Anything an abandoned flight hears, or that answers for a token no longer stored, is for nobody: a 401 included
  const isDropped = () => signal.aborted || localStorage.getItem('refresh_token') !== flightToken
  let response
  try {
    response = await axios.post(`${API_URL}/api/auth/refresh-token`, { refreshToken: flightToken }, { timeout: timeoutMs })
  } catch (error) {
    // `config` holds the sent body, the token in it, and this error goes on to callers, their logs and the cooldown.
    // Every adapter hands `response.config` the same object. Status and code stay: they classify the failure.
    if (isAxiosError(error) && error.config) error.config.data = undefined
    if (isDropped()) throw new RefreshDroppedError(SESSION_CHANGED)
    throw error
  }
  if (isDropped()) throw new RefreshDroppedError(SESSION_CHANGED)

  // API wraps response: { timestamp, requestId, ..., data: { accessToken, refreshToken, permissions, ... } }
  const data = response.data?.data || response.data
  const { accessToken, refreshToken } = data ?? {}
  if (!accessToken || typeof accessToken !== 'string' || (refreshToken != null && typeof refreshToken !== 'string')) {
    throw new Error('Malformed refresh response')
  }
  localStorage.setItem('access_token', accessToken)
  if (refreshToken) {
    localStorage.setItem('refresh_token', refreshToken)
  }
  return data
}

export type ApiChannel = 'app' | 'mcp' | 'plugin' | 'api'

function requestId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.()
  return `${prefix}-${uuid || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`
}

// Request interceptor - add auth token, correlation context and convert undefined to null in PATCH requests
api.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    const token = localStorage.getItem('access_token')
    requestLeaves(config, token)
    if (token) {
      config.headers.Authorization = `Bearer ${token}`
    }

    // Propagate the originating channel context so API audit events can
    // correlate App mutations without moving authorization into the client.
    config.headers['X-Allye-Channel'] = config.headers['X-Allye-Channel'] || 'app'
    config.headers['X-Correlation-Id'] = config.headers['X-Correlation-Id'] || requestId('app-correlation')
    config.headers['X-Request-Id'] = config.headers['X-Request-Id'] || requestId('app-request')

    const requestUrl = config.url || ''
    if (requestUrl.includes('/auth/login') || requestUrl.includes('/auth/oauth/exchange') || requestUrl.endsWith('/auth/code/verify') || SIGN_IN_PASSKEY_URL.test(requestUrl)) {
      authRecoverySuspended = false
    }

    // Add active team header
    const teamId = localStorage.getItem('allye_current_team_id')
    if (teamId && !config.skipTeamHeader) {
      config.headers['X-Team-Id'] = teamId
    }

    // Convert undefined to null in request body for PATCH requests
    // This allows unsetting fields by explicitly sending null values
    if (config.method === 'patch' && config.data) {
      const cleanData = JSON.parse(JSON.stringify(config.data, (key, value) => {
        return value === undefined ? null : value
      }))
      config.data = cleanData
    }

    return config
  },
  (error) => Promise.reject(error)
)

// Response interceptor - handle 401
api.interceptors.response.use(
  (response) => {
    requestSettled(response.config)
    return response
  },
  async (error: AxiosError) => {
    if (requestsStopped()) throw new CanceledError()
    try {
      return await recoverOrReject(error)
    } finally {
      requestSettled(error.config)
    }
  },
)

/** POST routes that save nothing, as READ_ONLY_POST_ROUTES of the API guard. */
const READ_ONLY_POSTS =
  /^\/api\/(memories\/search|skills\/(validate|import\/list|[^/]+\/(distributions\/(results|[^/]+\/execution-context)|releases\/[^/]+\/(artifact\/)?compatibility)))$/

/** Whether repeating the request in another team changes nothing there. */
function isReadRequest(config: InternalAxiosRequestConfig): boolean {
  const method = (config.method ?? 'get').toLowerCase()
  if (method === 'get' || method === 'head') return true
  return method === 'post' && READ_ONLY_POSTS.test((config.url ?? '').split('?')[0])
}

async function recoverOrReject(error: AxiosError) {
  // Ignore cancelled requests
  if (isCancel(error)) {
    return Promise.reject(error)
  }

  const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean }

  // A 401 the caller owns (skipAuthRecovery) or that must not recover (suspended): surface it untouched
  if (error.response?.status === 401 && (originalRequest?.skipAuthRecovery || authRecoverySuspended)) {
    return Promise.reject(error)
  }

  // Skip auth endpoints to avoid infinite loops
  const url = originalRequest?.url || ''
  if (url.includes('/auth/login') || url.includes('/auth/refresh-token') || url.includes('/auth/oauth/exchange') || SIGN_IN_CODE_URL.test(url) || SIGN_IN_PASSKEY_URL.test(url)) {
    return Promise.reject(error)
  }

  // Auth bridge MFA (ALY-228): these 401s describe the ticket or the code, not the access token. Refreshing
  // or redirecting on them would break the flow. An uncoded 401 (expired bearer on sudo-start) still refreshes.
  if (url.includes('/auth/mfa/') && error.response?.status === 401) {
    const bridgeCode = readApiErrorCode(error.response?.data as ApiErrorBody | undefined)
    if (bridgeCode === 'MFA_TICKET_INVALID' || bridgeCode === 'MFA_CODE_INVALID' || bridgeCode === 'SUDO_SESSION_UNAVAILABLE') {
      return Promise.reject(error)
    }
  }

  // A wrong code or passkey says nothing about the session. An uncoded 401 (expired bearer) still refreshes.
  if (error.response?.status === 401) {
    const body = error.response.data as { error?: unknown } | undefined
    const refusal = readApiErrorCode(body?.error) ?? readApiErrorCode(body)
    if (PASSKEY_REFUSALS.has(refusal) || (refusal === 'CODE_INVALID' && url.endsWith(CONFIRM_CODE_URL))) return Promise.reject(error)
  }

  // From here on the stored tokens are renewed or removed: not when they are another person's by now (ALY-317)
  if (error.response?.status === 401 && !maySend(localStorage.getItem('access_token'))) throw new CanceledError()

  // Handle MFA enrollment required — tenant requires MFA but user hasn't enrolled
  if (error.response?.status === 401) {
    const responseData = error.response?.data as ApiErrorBody | undefined
    const errorCode = readApiErrorCode(responseData)
    if (errorCode === 'MFA_ENROLLMENT_REQUIRED') {
      if (signInRedirectHeld) return Promise.reject(error)
      localStorage.removeItem('access_token')
      localStorage.removeItem('refresh_token')
      if (!onSignInPage()) {
        loadPageAgain(signInPath())
      }
      return Promise.reject(error)
    }
  }

  // The API refused X-Team-Id (ALY-222, D-07): recover the team once for all parallel failures, repeat a read once
  if (!originalRequest._teamHeaderRetried && isTeamHeaderRejected(error.response?.status, error.response?.data)) {
    originalRequest._teamHeaderRetried = true
    const sentTeamId = originalRequest.headers?.['X-Team-Id']
    const currentTeamId = localStorage.getItem('allye_current_team_id')
    // A straggler sent before an earlier recovery finished already has its answer: no second reload
    const alreadyRecovered = !!sentTeamId && !!currentTeamId && sentTeamId !== currentTeamId
    // Blocked (the server still rejects the team just adopted) or aborted (logout): surface the original error
    if (!alreadyRecovered && !mayRetryAfterRecovery(await handleTeamHeaderRejected(sentTeamId))) {
      return Promise.reject(error)
    }
    // The person chose another team for this write: it must not land in the new one without a look (the toast says so)
    if (!isReadRequest(originalRequest)) return Promise.reject(error)
    // The request interceptor re-adds the (new) stored id; the stale one on the config must go
    delete originalRequest.headers?.['X-Team-Id']
    return api(originalRequest)
  }

  // Handle sudo required — re-verify MFA for sensitive actions
  // (also when this request was already repeated after a token refresh)
  if (error.response?.status === 403 && !originalRequest._sudoPrompted) {
    const responseData = error.response?.data as ApiErrorBody | undefined
    const errorCode = readApiErrorCode(responseData)
    if (errorCode === 'SUDO_REQUIRED' && onSudoRequiredCallback) {
      originalRequest._sudoPrompted = true
      originalRequest._retry = true
      try {
        const success = await onSudoRequiredCallback()
        if (success) {
          // Tokens were updated by the callback, retry with new token
          const newToken = localStorage.getItem('access_token')
          originalRequest.headers.Authorization = `Bearer ${newToken}`
          return api(originalRequest)
        }
      } catch {
        // User cancelled or verification failed
      }
      return Promise.reject(error)
    }
  }

  // If 401 and not already retrying, try to refresh
  if (error.response?.status === 401 && !originalRequest._retry) {
    if (isRefreshing) {
      // Wait for the refresh to complete
      return new Promise((resolve, reject) => {
        failedQueue.push({ resolve, reject })
      })
        .then((token) => {
          originalRequest.headers.Authorization = `Bearer ${token}`
          return api(originalRequest)
        })
        .catch((err) => Promise.reject(err))
    }

    // Left without touching `_retry`: this request may recover once the cooldown ends
    const flightToken = localStorage.getItem('refresh_token')
    if (refreshCooldown && flightToken === refreshCooldown.token && Date.now() < refreshCooldown.until) {
      return Promise.reject(refreshCooldown.error)
    }

    originalRequest._retry = true
    isRefreshing = true

    try {
      // The SSE reconnect refreshes too: one request at a time, whoever starts it stores the tokens
      const refreshData = await shareTokenRefresh(
        (signal) => retryRefresh((timeoutMs) => requestTokens(flightToken, signal, timeoutMs), signal),
        REFRESH_BUDGET_MS,
      )
      const { accessToken } = refreshData

      // Notify auth context to update permissions and profile data
      if (onTokenRefreshCallback && refreshData.permissions) {
        onTokenRefreshCallback({
          user: refreshData.user,
          tenant: refreshData.tenant,
          teams: refreshData.teams,
          team: refreshData.team,
          permissions: refreshData.permissions,
        })
      }

      processQueue(null, accessToken)
      originalRequest.headers.Authorization = `Bearer ${accessToken}`
      return api(originalRequest)
    } catch (refreshError) {
      processQueue(refreshError, null)
      if (isSessionRejected(refreshError)) {
        // Only redirect if we're not already on login page
        if (!signInRedirectHeld && !onSignInPage()) {
          localStorage.removeItem('access_token')
          localStorage.removeItem('refresh_token')
          loadPageAgain(signInPath())
        }
      } else if (!(refreshError instanceof RefreshDroppedError)) {
        refreshCooldown = { token: flightToken, error: refreshError, until: Date.now() + REFRESH_COOLDOWN_MS }
      }
      return Promise.reject(refreshError)
    } finally {
      isRefreshing = false
    }
  }

  return Promise.reject(error)
}

export default api
