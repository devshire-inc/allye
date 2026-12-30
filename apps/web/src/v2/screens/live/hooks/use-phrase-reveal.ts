import { useEffect, useState } from 'react'

import type { LiveTrailItem } from '@/types/live.types'

// Staggered reveal of the pushed phrases of one call (ALY-264 AC-21). A push that brings several phrases
// reveals them one by one: the first at once, then one every 250 ms, so the tick of the newest (`newestKey`, a
// changed React `key`) plays per phrase. More than 4 queued are applied at once (the queue is bounded); the queue
// flushes at once when the call ends or under reduced motion, and is dropped on a call switch (`callKey`) or unmount.
// The phrases held at mount show at once. `received` follows the push at once ("N actions so far" never waits for the
// reveal). One timer per instance (cleared on unmount, on a call switch and on a flush), no listener, no clock read.

/** Pace of the reveal (AC-21). */
export const PHRASE_REVEAL_MS = 250
/** Most phrases a queue reveals one by one; beyond, they are applied at once (AC-21). */
export const PHRASE_QUEUE_MAX = 4
/** Most phrases a trail holds (the model's TRAIL_MAX_ITEMS, ALY-262 AC-03): the newest kept. */
const TRAIL_CAP = 50

/** Stable keys of the phrases (time and text; a repeat takes a suffix), so the newest keeps or changes its key. */
export function phraseKeys(items: readonly LiveTrailItem[]): string[] {
  const seen = new Map<string, number>()
  return items.map((item) => {
    const base = `${item.at}|${item.text}`
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    return n === 0 ? base : `${base}~${n}`
  })
}

export interface PhraseRevealOptions {
  /** The call runs: an ended call flushes its queue. */
  running: boolean
  /** `prefers-reduced-motion: reduce` (the Live `motion` signal negated): the queue flushes. */
  reducedMotion: boolean
}

export interface PhraseReveal {
  /** The revealed phrases, oldest to newest (a prefix of the held ones). */
  shown: readonly LiveTrailItem[]
  /** Key of the newest revealed phrase (`phraseKeys`), null with none. */
  newestKey: string | null
  /** Phrases received (held, at most the trail cap), revealed or not. */
  received: number
}

/** The newest revealed phrase of a call; `cooling` while the 250 ms pause after a reveal lasts. */
interface Mark {
  callKey: string
  key: string | null
  cooling: boolean
}

export function usePhraseReveal(callKey: string, items: readonly LiveTrailItem[], { running, reducedMotion }: PhraseRevealOptions): PhraseReveal {
  const held = items.length > TRAIL_CAP ? items.slice(-TRAIL_CAP) : items
  const keys = phraseKeys(held)
  const lastKey = keys.length > 0 ? keys[keys.length - 1] : null
  const [mark, setMark] = useState<Mark>(() => ({ callKey, key: lastKey, cooling: false }))

  const next = nextMark(mark, callKey, keys, running && !reducedMotion)
  // Adjusting the state while rendering (React's "previous render" pattern): the reveal shows in this commit.
  if (next !== mark) setMark(next)

  useEffect(() => {
    if (!mark.cooling) return undefined
    const timer = setTimeout(() => setMark((m) => (m === mark ? { ...m, cooling: false } : m)), PHRASE_REVEAL_MS)
    return () => clearTimeout(timer)
  }, [mark])

  const at = next.key === null ? -1 : keys.lastIndexOf(next.key)
  return { shown: held.slice(0, at + 1), newestKey: at >= 0 ? keys[at] : null, received: held.length }
}

/** The mark after this render: unchanged, one phrase further (staggered), or the newest one (flush or drop). */
function nextMark(mark: Mark, callKey: string, keys: readonly string[], stagger: boolean): Mark {
  const lastKey = keys.length > 0 ? keys[keys.length - 1] : null
  const all: Mark = { callKey, key: lastKey, cooling: false }
  // A call switch drops the queue: the new call's phrases show at once.
  if (mark.callKey !== callKey) return all
  const at = mark.key === null ? -1 : keys.lastIndexOf(mark.key)
  // The revealed phrase is no longer held (the trail was replaced): show what is held.
  if (mark.key !== null && at === -1) return all
  const queued = keys.length - 1 - at
  if (queued <= 0) return mark
  if (!stagger || queued > PHRASE_QUEUE_MAX) return all
  if (mark.cooling) return mark
  return { callKey, key: keys[at + 1], cooling: true }
}
