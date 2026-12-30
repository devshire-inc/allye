/**
 * SSE (Server-Sent Events) Service
 * Manages real-time updates from the backend via EventSource
 */

import { PROJECTS_SSE_EVENTS } from '@/types/projects.types'
import { LIVE_SSE_EVENT_NAMES } from '@/types/live.types'
import { maySend } from '@/lib/session-takeover'
import { handleTeamHeaderRejected, isTeamHeaderRejected, mayRetryAfterRecovery } from '@/lib/team-header-rejected'
import {
  SESSION_REJECTED_STATUSES,
  SessionRejectedError,
  isSessionRejected,
  shareTokenRefresh,
} from '@/lib/token-refresh'

/** Ceiling of the reconnect backoff, before jitter. Retries never stop while the session is alive. */
const RECONNECT_MAX_MS = 60_000
/** Up to this share of the delay is added at random, so clients dropped together do not return together. */
const RECONNECT_JITTER = 0.2
/**
 * Only a stream that stayed open this long resets the backoff. Longer than the API's 60 s revalidation, so a stream
 * the server keeps closing (a refused member, an eviction by the 11th stream) backs off instead of looping.
 */
const STREAM_STABLE_MS = 90_000
/** A request of a reconnect attempt that takes longer is abandoned: on a suspended phone fetch may never settle. */
const RECONNECT_REQUEST_TIMEOUT_MS = 15_000

type EventCallback = (payload: unknown) => void

/** Stream transport transitions: 'open' on every (re)connect, 'error' when the stream drops. */
export type SSEConnectionEvent = 'open' | 'error'
type ConnectionCallback = (event: SSEConnectionEvent) => void

export class SSEService {
  private eventSource: EventSource | null = null
  private listeners: Map<string, Set<EventCallback>> = new Map()
  private connectionListeners: Set<ConnectionCallback> = new Set()
  private reconnectAttempts = 0
  private reconnectDelay = 3000
  private isManualDisconnect = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnecting = false
  /** Bumped whenever a pending attempt is cancelled: an attempt that finds another value drops its result. */
  private generation = 0
  private openedAt: number | null = null

  /**
   * Connect to SSE stream
   */
  connect(token: string): void {
    if (this.eventSource) {
      console.warn('SSE already connected')
      return
    }

    if (!token) {
      console.error('SSE: No token provided for connection')
      return
    }
    if (!maySend(token)) return

    this.cancelReconnect()
    this.isManualDisconnect = false
    this.openedAt = null
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    window.addEventListener('pageshow', this.reconnectNow)
    window.addEventListener('online', this.reconnectNow)

    this.eventSource = new EventSource(this.streamUrl(token))

    this.eventSource.onopen = () => {
      this.openedAt = Date.now()
      this.notifyConnection('open')
    }

    this.eventSource.addEventListener('activity-event.created', (event) => {
      try {
        const payload = JSON.parse(event.data)
        this.notifyListeners('activity-event.created', payload)
      } catch (error) {
        // Silent fail on parse error
      }
    })

    this.eventSource.addEventListener('comment.created', (event) => {
      try {
        const payload = JSON.parse(event.data)
        this.notifyListeners('comment.created', payload)
      } catch (error) {
        // Silent fail on parse error
      }
    })

    this.eventSource.addEventListener('comment.updated', (event) => {
      try {
        const payload = JSON.parse(event.data)
        this.notifyListeners('comment.updated', payload)
      } catch (error) {
        // Silent fail on parse error
      }
    })

    this.eventSource.addEventListener('comment.deleted', (event) => {
      try {
        const payload = JSON.parse(event.data)
        this.notifyListeners('comment.deleted', payload)
      } catch (error) {
        // Silent fail on parse error
      }
    })

    this.eventSource.addEventListener('comment.reaction', (event) => {
      try {
        const payload = JSON.parse(event.data)
        this.notifyListeners('comment.reaction', payload)
      } catch (error) {
        // Silent fail on parse error
      }
    })

    // Projects module events — exact names from the API contract §6.6.
    PROJECTS_SSE_EVENTS.forEach((eventType) => {
      this.eventSource?.addEventListener(eventType, (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent).data)
          this.notifyListeners(eventType, payload)
        } catch (error) {
          // Silent fail on parse error
        }
      })
    })

    // Live module events (ALY-204 D-01): named SSE events on the user channel.
    LIVE_SSE_EVENT_NAMES.forEach((eventType) => {
      this.eventSource?.addEventListener(eventType, (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent).data)
          this.notifyListeners(eventType, payload)
        } catch (error) {
          // Silent fail on parse error
        }
      })
    })

    this.eventSource.onerror = () => {
      this.notifyConnection('error')
      this.handleConnectionError()
    }
  }

  /**
   * EventSource doesn't support custom headers, so token and teamId travel as query params
   * (API URL from Vite config, same as the axios instance).
   */
  private streamUrl(token: string): string {
    const apiUrl = import.meta.env.VITE_API_URL || ''
    const teamId = localStorage.getItem('allye_current_team_id') || ''
    return `${apiUrl}/api/events/stream?token=${encodeURIComponent(token)}${teamId ? `&teamId=${encodeURIComponent(teamId)}` : ''}`
  }

  /**
   * EventSource never exposes the status or body of a failed handshake, so before a reconnect with a team id
   * the stream URL is probed once with fetch: 403 TEAM_HEADER_REJECTED (ALY-222, D-07) runs the shared recovery.
   * The probe is aborted as soon as the status (and, for a 403, the body) is known, so no stream stays open.
   * Any other outcome, including a failing probe, changes nothing: the reconnect proceeds as before.
   */
  private async recoverRejectedTeam(token: string): Promise<boolean> {
    const sentTeamId = localStorage.getItem('allye_current_team_id')
    if (!sentTeamId) return true
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), RECONNECT_REQUEST_TIMEOUT_MS)
    try {
      const response = await fetch(this.streamUrl(token), {
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      })
      if (response?.status !== 403) return true
      const data = await response.json()
      // Blocked (the server still rejects the team just adopted) or aborted: no reconnect
      if (isTeamHeaderRejected(response.status, data)) return mayRetryAfterRecovery(await handleTeamHeaderRejected(sentTeamId))
      return true
    } catch {
      // not a team rejection: reconnect as usual
      return true
    } finally {
      clearTimeout(timeout)
      controller.abort()
    }
  }

  /**
   * Disconnect from SSE stream
   */
  disconnect(): void {
    this.isManualDisconnect = true
    this.stopReconnecting()
    if (this.eventSource) {
      this.eventSource.close()
      this.eventSource = null
    }
  }

  /**
   * Register a listener for an event type
   */
  on(eventType: string, callback: EventCallback): void {
    if (!this.listeners.has(eventType)) {
      this.listeners.set(eventType, new Set())
    }
    this.listeners.get(eventType)!.add(callback)
  }

  /**
   * Remove a listener for an event type
   */
  off(eventType: string, callback: EventCallback): void {
    const listeners = this.listeners.get(eventType)
    if (listeners) {
      listeners.delete(callback)
      if (listeners.size === 0) {
        this.listeners.delete(eventType)
      }
    }
  }

  /**
   * Subscribe to transport transitions (open / error). Returns the unsubscribe function.
   */
  onConnectionChange(callback: ConnectionCallback): () => void {
    this.connectionListeners.add(callback)
    return () => {
      this.connectionListeners.delete(callback)
    }
  }

  private notifyConnection(event: SSEConnectionEvent): void {
    this.connectionListeners.forEach((callback) => {
      try {
        callback(event)
      } catch (error) {
        // Silent fail on callback error
      }
    })
  }

  /**
   * Notify all listeners for an event type
   */
  private notifyListeners(eventType: string, payload: unknown): void {
    const listeners = this.listeners.get(eventType)
    if (listeners) {
      listeners.forEach((callback) => {
        try {
          callback(payload)
        } catch (error) {
          // Silent fail on callback error
        }
      })
    }
  }

  /**
   * Handle connection errors with auto-reconnect
   * Tries to refresh the access token before reconnecting (mirrors api.ts interceptor)
   */
  private handleConnectionError(): void {
    this.eventSource?.close()
    this.eventSource = null

    if (this.isManualDisconnect) {
      return
    }

    if (this.openedAt !== null && Date.now() - this.openedAt >= STREAM_STABLE_MS) {
      this.reconnectAttempts = 0
    }
    this.openedAt = null
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.reconnecting) return

    this.reconnectAttempts++
    const backoff = Math.min(this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1), RECONNECT_MAX_MS)
    this.reconnectTimer = setTimeout(
      () => {
        this.reconnectTimer = null
        void this.reconnect()
      },
      backoff * (1 + Math.random() * RECONNECT_JITTER),
    )
  }

  /**
   * One reconnect attempt: refresh, team probe, open. Only a session that is really over stops the retries; a
   * transient failure schedules the next attempt.
   */
  private async reconnect(): Promise<void> {
    const generation = this.generation
    this.reconnecting = true

    let token: string | null
    try {
      token = await this.refreshToken()
    } catch (error) {
      if (generation !== this.generation) return
      this.reconnecting = false
      console.warn(`SSE: could not refresh the session, will retry: ${error instanceof Error ? error.message : error}`)
      this.scheduleReconnect()
      return
    }
    if (generation !== this.generation) return

    if (!token) {
      // The API calls see the same rejection and send the user to login
      console.warn('SSE: stream stopped, the refresh token is missing or was rejected')
      this.stopReconnecting()
      return
    }

    const mayConnect = await this.recoverRejectedTeam(token)
    // The recovery may already have reconnected (it reconnects the stream for the new team)
    if (generation !== this.generation) return
    this.reconnecting = false
    if (mayConnect) this.connect(token)
    else console.warn('SSE: stream not reopened, the server rejected the team; the next wake-up tries again')
  }

  /** Drops any pending attempt: the timer, and the result of one already running. */
  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.reconnecting = false
    this.generation++
  }

  private stopReconnecting(): void {
    this.cancelReconnect()
    this.reconnectAttempts = 0
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    window.removeEventListener('pageshow', this.reconnectNow)
    window.removeEventListener('online', this.reconnectNow)
  }

  private readonly onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') this.reconnectNow()
  }

  /**
   * The page came back (foreground, bfcache) or the network did: a stream that is down reconnects now instead of
   * waiting out the backoff. A stream still open or connecting, or an attempt in flight, is left alone.
   */
  private readonly reconnectNow = (): void => {
    if (this.isManualDisconnect || this.reconnecting) return
    if (this.eventSource) {
      if (this.eventSource.readyState !== EventSource.CLOSED) return
      // Closed while the page was frozen, with no error event to tell us
      this.eventSource = null
      this.openedAt = null
      this.notifyConnection('error')
    }
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    void this.reconnect()
  }

  /**
   * Attempt to refresh the access token using the refresh token
   * Uses fetch directly (not axios) to avoid interceptor conflicts, and shares the refresh in flight with it
   * Resolves to null when the session is over (no refresh token, or the endpoint rejected it); rejects on a
   * transient failure (network, timeout, 5xx, 429)
   */
  private async refreshToken(): Promise<string | null> {
    if (!localStorage.getItem('refresh_token')) return null

    const controller = new AbortController()
    let timeout: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        controller.abort()
        reject(new Error(`no answer in ${RECONNECT_REQUEST_TIMEOUT_MS} ms`))
      }, RECONNECT_REQUEST_TIMEOUT_MS)
    })

    try {
      const data = await Promise.race([shareTokenRefresh(() => this.requestTokens(controller.signal)), timedOut])
      return data.accessToken
    } catch (error) {
      if (isSessionRejected(error)) return null
      throw error
    } finally {
      clearTimeout(timeout)
    }
  }

  private async requestTokens(signal: AbortSignal): Promise<{ accessToken: string }> {
    if (signal.aborted) throw new Error('refresh abandoned')
    if (!maySend(localStorage.getItem('access_token'))) throw new Error('the session was replaced')

    const refreshToken = localStorage.getItem('refresh_token')
    if (!refreshToken) throw new SessionRejectedError('no refresh token')

    const apiUrl = import.meta.env.VITE_API_URL || ''
    const response = await fetch(`${apiUrl}/api/auth/refresh-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
      signal,
    })

    if (SESSION_REJECTED_STATUSES.includes(response.status)) {
      // The one rule of axios and the profile (ALY-273 AC-27): a 403 counts only with the API's JSON envelope
      const data = response.status === 403 ? await response.json().catch(() => null) : undefined
      if (isSessionRejected({ response: { status: response.status, data } })) {
        throw new SessionRejectedError(`refresh rejected with ${response.status}`)
      }
    }
    if (!response.ok) throw new Error(`refresh answered ${response.status}`)

    const result = await response.json()
    const data = result.data || result
    const { accessToken, refreshToken: newRefreshToken } = data
    if (typeof accessToken !== 'string' || !accessToken) throw new Error('refresh answered without an access token')

    // A logout or a new login happened meanwhile: these tokens belong to the session that just ended
    if (localStorage.getItem('refresh_token') !== refreshToken) throw new Error('the session changed during the refresh')

    localStorage.setItem('access_token', accessToken)
    if (newRefreshToken) {
      localStorage.setItem('refresh_token', newRefreshToken)
    }

    return data
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.eventSource !== null && this.eventSource.readyState === EventSource.OPEN
  }
}

// Singleton instance
export const sseService = new SSEService()
