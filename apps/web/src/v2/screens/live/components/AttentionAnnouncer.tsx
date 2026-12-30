import { useEffect, useRef, useState } from 'react'

import type { LiveAttention, LiveRun } from '@/types/live.types'
import { isEnded } from '../model/derive'
import { safeText } from '../model/safe-text'

/** Minimum spacing between two announcements (BR-09). */
export const ANNOUNCE_INTERVAL_MS = 5000
/** More queued announcements than this collapse into one summary line. */
export const ANNOUNCE_QUEUE_MAX = 5

interface QueueItem {
  /** Run id, or null for the collapsed summary. */
  id: string | null
  attention: LiveAttention | null
  text: string
  /** Set on a request alert: the request whose turn it is. */
  requestId?: string
}

const PHRASES: Record<LiveAttention, string> = {
  needs_you: 'needs you',
  error: 'has an error',
  blocked: 'is blocked',
}

/** Fixed, like every line here: an alert carries ids only, and the terminal path is named (ALY-270 BR-01). */
const REQUEST_PHRASE = 'has a request: answer here or in the terminal'

function phrase(attention: LiveAttention): string {
  return Object.prototype.hasOwnProperty.call(PHRASES, attention) ? PHRASES[attention] : 'needs attention'
}

export interface AttentionAnnouncerProps {
  runs: readonly LiveRun[]
  /** The newest answerable request of any run (ALY-270 AC-15). */
  requestAlert?: { id: string; runId: string } | null
  /** Asked when an alert's turn comes: false drops it. */
  isRequestPending?: (id: string) => boolean
}

const needsAttention = (run: LiveRun): boolean => !isEnded(run) && run.attention !== null

/**
 * Polite live region for attention changes (ALY-205 BR-09, AC-02). A session is announced once per
 * ENTRY into an attention state (needs_you, error, blocked). Decision kept: a session already in
 * attention when the announcer first sees it counts as an entry and is announced once; the queue cap
 * keeps a page load with many waiting sessions bounded. Repeats of the same state, tool and subagent
 * updates, and ended runs never are. The attention value is the server's (BR-04). Announcements are
 * queued (deduped per run and attention, capped, stale items dropped at drain time) and spaced by at
 * least 5 seconds. The text is fixed copy plus the cleaned short id or a number.
 *
 * A request alert joins the same queue, once per request id (ALY-270 AC-15), for a run in focus or not. A request and its
 * needs-you entry are one event that reaches the app by two paths in either order: whichever comes first is spoken, or
 * still queued, and the other is dropped. A request later in the same needs-you state is a new event and is spoken.
 */
export function AttentionAnnouncer({ runs, requestAlert = null, isRequestPending }: AttentionAnnouncerProps) {
  const [message, setMessage] = useState({ text: '', seq: 0 })
  const previous = useRef(new Map<string, LiveAttention | null>())
  const queue = useRef<QueueItem[]>([])
  const lastAt = useRef<number | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef<readonly LiveRun[]>(runs)
  const pendingCheck = useRef(isRequestPending)
  const alerted = useRef(new Set<string>())
  /** Per run, the path that came first of a request and its needs-you entry, until the other one arrives. */
  const firstPath = useRef(new Map<string, { via: 'alert' | 'entry'; at: number }>())

  useEffect(() => {
    latest.current = runs
    pendingCheck.current = isRequestPending

    const sentence = (runId: string | null, words: string): string => {
      // A missing or unreadable short id is omitted, never a bare dash (ALY-215 BR-13).
      const sid = safeText(latest.current.find((r) => r.id === runId)?.shortId, 12, '')
      return sid ? `Session ${sid} ${words}` : `Session ${words}`
    }

    const current = (item: QueueItem): string | null => {
      if (item.requestId !== undefined) return pendingCheck.current?.(item.requestId) === false ? null : sentence(item.id, REQUEST_PHRASE)
      if (item.id === null) {
        const n = latest.current.filter(needsAttention).length
        return n > 0 ? `${n} sessions need attention` : null
      }
      const run = latest.current.find((r) => r.id === item.id)
      return run && needsAttention(run) && run.attention === item.attention ? item.text : null
    }

    const drain = () => {
      timer.current = null
      const wait = lastAt.current === null ? 0 : lastAt.current + ANNOUNCE_INTERVAL_MS - Date.now()
      if (wait > 0) {
        if (queue.current.length > 0) timer.current = setTimeout(drain, wait)
        return
      }
      let text: string | null = null
      while (text === null && queue.current.length > 0) text = current(queue.current.shift() as QueueItem)
      if (text === null) return
      const spoken = text
      setMessage((m) => ({ text: spoken, seq: m.seq + 1 }))
      lastAt.current = Date.now()
      if (queue.current.length > 0) timer.current = setTimeout(drain, ANNOUNCE_INTERVAL_MS)
    }

    const enqueue = (item: QueueItem) => {
      // A queued summary already covers every session in attention (its count is read at drain time).
      if (queue.current.some((q) => q.id === null)) return
      if (queue.current.length >= ANNOUNCE_QUEUE_MAX) queue.current = [{ id: null, attention: null, text: '' }]
      else queue.current.push(item)
    }

    /** True when the other path of this event just went out; else this one is the first. A pair is used once. */
    const pairs = (runId: string, via: 'alert' | 'entry'): boolean => {
      const first = firstPath.current.get(runId)
      if (first === undefined || first.via === via || Date.now() - first.at >= ANNOUNCE_INTERVAL_MS) {
        firstPath.current.set(runId, { via, at: Date.now() })
        return false
      }
      firstPath.current.delete(runId)
      return true
    }

    if (requestAlert !== null && !alerted.current.has(requestAlert.id)) {
      const { id, runId } = requestAlert
      alerted.current.add(id)
      const entryQueued = queue.current.some((q) => q.id === runId && q.attention === 'needs_you')
      if (!pairs(runId, 'alert') && !entryQueued) enqueue({ id: runId, attention: null, text: '', requestId: id })
    }

    const next = new Map<string, LiveAttention | null>()
    for (const run of runs) {
      const attention = isEnded(run) ? null : run.attention
      next.set(run.id, attention)
      if (!attention || previous.current.get(run.id) === attention) continue
      if (queue.current.some((q) => q.id === run.id && q.attention === attention)) continue
      if (attention === 'needs_you' && pairs(run.id, 'entry')) continue
      enqueue({ id: run.id, attention, text: sentence(run.id, phrase(attention)) })
    }
    previous.current = next
    if (timer.current === null) drain()
  }, [runs, requestAlert, isRequestPending])

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = null
      queue.current = []
      previous.current = new Map()
      alerted.current = new Set()
      firstPath.current = new Map()
      lastAt.current = null
    },
    [],
  )

  return (
    <div role="status" aria-live="polite" aria-atomic="true" data-testid="live-announcer" className="sr-only">
      {message.text ? <span key={message.seq}>{message.text}</span> : null}
    </div>
  )
}
