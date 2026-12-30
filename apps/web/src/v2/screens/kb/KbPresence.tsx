import { useEffect, useRef, useState } from 'react'
import { useCan } from '@v2/access'
import { Avatar } from '@v2/ui'
import { useOptionalAuth } from '@/contexts/auth.context'
import { useKbUserName } from '@/hooks/use-kb'
import { kbStrings } from '@/lib/kb-strings'
import { kbService, toKbApiError } from '@/services/kb.service'
import type { KbPage, KbPresenceEditor } from '@/types/kb.types'

/**
 * Avatars of the other people editing the open page, and the owner of the heartbeat (ALY-73.4, v1
 * `KbPresence` behavior). Advisory and for writers only: gated by `kb.page.presence` (the API answers
 * 403 to readers, so a reader never beats and never sees avatars). Failures are silent by design
 * (presence never blocks a save), so no error surface exists for it.
 */

/** D-58: one heartbeat every 20 seconds while the page is focused. */
export const KB_PRESENCE_INTERVAL_MS = 20_000
/** The API refuses beats closer than 2 seconds; the client keeps a wider gap against focus flapping. */
export const KB_PRESENCE_MIN_GAP_MS = 4_000
/** Failures (429, 5xx, network) double the delay up to this ceiling. */
export const KB_PRESENCE_MAX_BACKOFF_MS = 120_000
/** Upper bound for a server supplied Retry-After. */
const KB_PRESENCE_MAX_RETRY_AFTER_MS = 600_000
export const KB_PRESENCE_MAX_VISIBLE = 3

function isPageActive(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus()
}

/**
 * "Focused" is window focus plus document visibility (AC-12 wording), not editor caret focus:
 * a visible, focused window keeps the heartbeat alive.
 */
function usePageActive(): boolean {
  const [active, setActive] = useState(isPageActive)
  useEffect(() => {
    const update = () => setActive(isPageActive())
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    document.addEventListener('visibilitychange', update)
    update()
    return () => {
      window.removeEventListener('focus', update)
      window.removeEventListener('blur', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [])
  return active
}

interface PresenceState {
  /** `tenant:user:page`: an answer never outlives the identity or page it was fetched for. */
  scope: string
  editors: KbPresenceEditor[]
  /** Epoch ms after which the answer is stale (`ttl_seconds` of the response). */
  expiresAt: number
}

/** Retry-After in seconds when the error carries one in its details (headers are not surfaced by the service). */
function retryAfterMs(details: unknown): number | null {
  const value = (details as { retry_after?: unknown; retry_after_seconds?: unknown } | undefined)
  const raw = value?.retry_after_seconds ?? value?.retry_after
  const seconds = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return Math.min(seconds * 1000, KB_PRESENCE_MAX_RETRY_AFTER_MS)
}

/**
 * The heartbeat loop. Advisory only, and only for writers: the API answers 403 to readers, so readers
 * never beat and never see avatars. Failures are silent; 403/404 end the loop for the page; any other
 * failure backs off. Backoff state lives in refs so a focus/blur flip cannot reset it. Nothing runs
 * while `enabled` is false (no timer is left behind).
 */
function usePresenceHeartbeat(pageId: string, identity: string, enabled: boolean): KbPresenceEditor[] {
  const scope = `${identity}:${pageId}`
  const [state, setState] = useState<PresenceState | null>(null)
  const lastBeatAt = useRef(0)
  const nextAllowedAt = useRef(0)
  const failures = useRef(0)
  const forbiddenScope = useRef<string | null>(null)
  const identityRef = useRef(identity)

  useEffect(() => {
    // Refs are reset here, never during render, when the identity changed since the last run.
    if (identityRef.current !== identity) {
      identityRef.current = identity
      lastBeatAt.current = 0
      nextAllowedAt.current = 0
      failures.current = 0
      forbiddenScope.current = null
    }
    if (!enabled || forbiddenScope.current === scope) return undefined
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const schedule = (delay: number) => {
      timer = setTimeout(() => void beat(), delay)
    }
    const beat = async () => {
      if (cancelled) return
      lastBeatAt.current = Date.now()
      try {
        const answer = await kbService.presence(pageId)
        // A beat that resolves after blur/unmount/page change never touches the display.
        failures.current = 0
        nextAllowedAt.current = Date.now() + KB_PRESENCE_MIN_GAP_MS
        if (cancelled) return
        const ttlMs = typeof answer?.ttl_seconds === 'number' ? answer.ttl_seconds * 1000 : 0
        // Never expire before the next beat can refresh the answer (no flicker with a short ttl).
        const keepMs = Math.max(ttlMs, KB_PRESENCE_INTERVAL_MS + KB_PRESENCE_MIN_GAP_MS)
        setState({
          scope,
          editors: Array.isArray(answer?.editors) ? answer.editors : [],
          expiresAt: Date.now() + keepMs,
        })
        schedule(KB_PRESENCE_INTERVAL_MS)
      } catch (error) {
        const failure = toKbApiError(error)
        if (failure.status === 403 || failure.status === 404) {
          forbiddenScope.current = scope
          if (!cancelled) setState(null)
          return
        }
        failures.current += 1
        const delay = Math.max(
          KB_PRESENCE_MIN_GAP_MS,
          retryAfterMs(failure.details) ??
            Math.min(KB_PRESENCE_INTERVAL_MS * 2 ** failures.current, KB_PRESENCE_MAX_BACKOFF_MS),
        )
        nextAllowedAt.current = Date.now() + delay
        if (cancelled) return
        setState(null) // stale avatars are worse than none
        schedule(delay)
      }
    }

    const now = Date.now()
    schedule(Math.max(0, nextAllowedAt.current - now, lastBeatAt.current + KB_PRESENCE_MIN_GAP_MS - now))
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [pageId, identity, scope, enabled])

  // Contract: avatars are kept while blurred, until the next answer, a failure, a page/identity change
  // or `ttl_seconds` after the last answer.
  const expiresAt = state && state.scope === scope ? state.expiresAt : null
  useEffect(() => {
    if (expiresAt === null) return undefined
    const timer = setTimeout(() => setState(null), Math.max(0, expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [expiresAt])

  return state && state.scope === scope ? state.editors : []
}


function PresenceAvatar({ userId }: { userId: string }) {
  const name = useKbUserName(userId)
  const unknown = name === kbStrings.shell.unknownUser
  // The Avatar names itself after the person; the wrapper carries the sentence ("X is editing this page").
  return (
    <span role="img" aria-label={kbStrings.presence.avatarLabel(name)} title={name} className="inline-flex">
      <Avatar size="md" name={unknown ? '' : name} aria-hidden="true" className="border border-ay-bg" />
    </span>
  )
}

interface KbPresenceProps {
  page: KbPage
}

export function KbPresence({ page }: KbPresenceProps) {
  const allowed = useCan('kb.page.presence', { kbCapabilities: page.capabilities })
  const auth = useOptionalAuth()
  const selfId = auth?.user?.id
  const identity = `${auth?.tenant?.id ?? ''}:${selfId ?? ''}`
  const active = usePageActive()
  const editors = usePresenceHeartbeat(page.id, identity, allowed && active && !!selfId)

  const seen = new Set<string>()
  const others = editors.filter((editor) => {
    if (!editor.user_id || editor.user_id === selfId || seen.has(editor.user_id)) return false
    seen.add(editor.user_id)
    return true
  })
  if (!allowed || !selfId || others.length === 0) return null

  const visible = others.slice(0, KB_PRESENCE_MAX_VISIBLE)
  const extra = others.length - visible.length
  return (
    <div role="group" aria-label={kbStrings.presence.groupLabel} className="flex items-center -space-x-ay-6">
      {visible.map((editor) => (
        <PresenceAvatar key={editor.user_id} userId={editor.user_id} />
      ))}
      {extra > 0 ? (
        <span
          role="img"
          aria-label={kbStrings.presence.moreLabel(extra)}
          className="flex h-ay-24 min-w-ay-24 items-center justify-center rounded-ay-pill border border-ay-bg bg-ay-r px-ay-4 text-ay-2xs text-ay-m"
        >
          {kbStrings.presence.more(extra)}
        </span>
      ) : null}
    </div>
  )
}
