import { useCallback, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'

import type { LiveRun, LiveSpec, LiveSpecTask } from '@/types/live.types'
import type { Clarity } from '../model/clarity'
import { snapshotClarity } from '../model/clarity-snapshot'
import { stableOrder, workingOnKey } from '../model/derive'
import { LIVE_VISIBLE_MAX } from '../model/focus'
import { sessionLabel, type SessionLabel } from '../model/session-label'
import { useLiveClarity } from '../hooks/use-live-clarity'
import { FleetCard } from './FleetCard'

export interface FleetStripProps {
  runs: readonly LiveRun[]
  specs: ReadonlyMap<string, LiveSpec> | readonly LiveSpec[]
  /** Run id of the focused session (already resolved); null when none. */
  focusedId: string | null
  /** Intent: focus this session by run id (runs without a short id included). */
  onFocus: (runId: string) => void
}

/** Tasks of the session's working-on spec (ALY-264 AC-06 v4; the LtTreeDesk strip `lvl` counts `S.spec` only), the
 *  spec's own array (stable for the memoized card); null when it has none or the spec is not in the snapshot. */
function sessionTasks(run: LiveRun, byKey: ReadonlyMap<string, LiveSpec>): readonly LiveSpecTask[] | null {
  const key = workingOnKey(run)
  const spec = key === null ? undefined : byKey.get(key)
  return spec && Array.isArray(spec.tasks) ? spec.tasks : null
}

/** One run's clarity and what it was built from. */
interface ClarityMemo {
  specs: ReadonlyMap<string, LiveSpec>
  detailed: boolean
  clarity: Clarity | null
}

/**
 * Keyboard-visible focus (`:focus-visible` semantics): never for focus that a pointer press inside the strip just
 * caused; otherwise the element's own `:focus-visible` match (true when the engine cannot tell).
 */
function isFocusVisible(el: Element, fromPointer: boolean): boolean {
  if (fromPointer) return false
  try {
    return el.matches(':focus-visible')
  } catch {
    return true
  }
}

function sameIds(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return a === b
  return a.length === b.length && a.every((id, i) => id === b[i])
}

/**
 * The session strip, a `nav` "Sessions" (ALY-259 AC-16, D-40) holding a horizontal scroll-snap `list` of session
 * cards in rank order, then start time (D-02, ALY-264 AC-05). Roving tabindex; the keys are bound on the strip, never
 * `document`: Right/Left move the active card and clamp at the ends (no wrap), Home/End jump, Enter (or a click)
 * focuses the active card by calling `onFocus(runId)`. Keys with Alt/Ctrl/Meta/Shift are left alone.
 * Stable order (ALY-264 AC-05, D-15, no state machine): while the pointer is over the strip or keyboard focus is
 * visible inside it, `stableOrder` keeps the shown id order (cards keep live data and badges, arrivals append, an
 * ended run keeps its slot); pointer leave, focus leaving the strip or Esc releases it, and the re-sorted strip keeps
 * keyboard focus on the same session id.
 * The screen must not mount an empty strip (no sessions: render the empty state instead). A focused
 * session beyond the 20-card cap has no card, so no card gets `aria-current`.
 * The scroll padding equals the strip padding (ALY-215 AC-09, D-23): with snap-start cards and no scroll
 * padding, snapping aligns the first card to the scrollport edge and clips its border and focus ring.
 * The list is positioned so it clips the cards' absolute `sr-only` words: an unpositioned scroller lets them escape,
 * and the last card's word widens the page on a phone.
 * Clarity (ALY-284 C-02): each card reads `snapshotClarity`, the selected one too, so the strip never waits on a session's
 * pages. Built per run on run and specs identity: the strip renders per snapshot and one run changes at a time.
 */
export function FleetStrip({ runs, specs, focusedId, onFocus }: FleetStripProps) {
  const listRef = useRef<HTMLUListElement>(null)
  // Hold (AC-05, D-15): the pointer is over the strip, or keyboard focus is visible inside it.
  const [hovered, setHovered] = useState(false)
  const [keyboard, setKeyboard] = useState(false)
  const frozen = hovered || keyboard
  // The id order shown while held (null when not held); kept in step with what is drawn so arrivals keep their slot.
  const [held, setHeld] = useState<readonly string[] | null>(null)
  const ordered = useMemo(() => stableOrder(held, runs, frozen), [held, runs, frozen])
  const shownIds = useMemo(() => (frozen ? ordered.map((run) => run.id) : null), [frozen, ordered])
  if (!sameIds(held, shownIds)) setHeld(shownIds)
  const visible = useMemo(() => ordered.slice(0, LIVE_VISIBLE_MAX), [ordered])
  const hidden = Math.max(0, runs.length - LIVE_VISIBLE_MAX)
  const byKey = useMemo(
    () => (Array.isArray(specs) ? new Map((specs as readonly LiveSpec[]).map((s) => [s.key, s])) : (specs as ReadonlyMap<string, LiveSpec>)),
    [specs],
  )
  const tasksByRun = useMemo(() => new Map(visible.map((run) => [run.id, sessionTasks(run, byKey)])), [visible, byKey])
  const labelsByRun = useMemo(() => {
    const list = [...byKey.values()]
    return new Map<string, SessionLabel>(visible.map((run) => [run.id, sessionLabel(run, list)]))
  }, [visible, byKey])
  const detailed = useLiveClarity()
  const clarityMemo = useRef(new WeakMap<LiveRun, ClarityMemo>())
  const clarityByRun = useMemo(() => {
    if (detailed === null) return null
    const list = [...byKey.values()]
    return new Map(
      visible.map((run) => {
        const memo = clarityMemo.current.get(run)
        if (memo?.specs === byKey && memo.detailed === detailed) return [run.id, memo.clarity]
        const clarity = snapshotClarity({ run, specs: list, detailedLive: detailed })
        clarityMemo.current.set(run, { specs: byKey, detailed, clarity })
        return [run.id, clarity]
      }),
    )
  }, [visible, byKey, detailed])
  // The user's roving choice (a run id, so a run without a short id is reachable too); any change of the
  // focused session resets it (no stale revival).
  const [moved, setMoved] = useState<string | null>(null)
  const [seenFocus, setSeenFocus] = useState(focusedId)
  if (seenFocus !== focusedId) {
    setSeenFocus(focusedId)
    setMoved(null)
  }
  const hasRun = (id: string | null) => id !== null && visible.some((r) => r.id === id)
  const activeId = hasRun(moved) ? moved : hasRun(focusedId) ? focusedId : (visible[0]?.id ?? null)

  // `select` keeps one identity so a new inline `onFocus` never re-renders the memoized cards.
  const onFocusRef = useRef(onFocus)
  useLayoutEffect(() => {
    onFocusRef.current = onFocus
  })
  const select = useCallback((run: LiveRun) => {
    setMoved(run.id)
    onFocusRef.current(run.id)
  }, [])

  // A pointer press inside the strip marks the focus it causes as not focus-visible. The mark lasts one press: a press
  // moves focus on pointerdown or mousedown, so its end (up, cancel, leave) or any key clears it, and a press that
  // focused nothing (Safari, the gap, the "+N more" note, a touch pan) never hides a later keyboard focus.
  const pointerRef = useRef(false)
  const endPress = () => {
    pointerRef.current = false
  }
  // Set while the strip moves focus back to a card itself, so that focus does not count as a new hold.
  const restoringRef = useRef(false)
  // The session id that keeps keyboard focus across a re-sort (Esc).
  const refocusRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    const id = refocusRef.current
    if (id === null) return
    refocusRef.current = null
    const el = listRef.current?.querySelector<HTMLElement>(`[data-run-key="${CSS.escape(id)}"]`)
    if (!el || el.ownerDocument.activeElement === el) return
    restoringRef.current = true
    try {
      el.focus()
    } finally {
      restoringRef.current = false
    }
  })

  // A held card that leaves the snapshot takes the focus with it (no blur event is promised): that is focus leaving
  // the strip, so the hold is released.
  useLayoutEffect(() => {
    const list = listRef.current
    if (keyboard && list && !list.contains(list.ownerDocument.activeElement)) setKeyboard(false)
  }, [keyboard, visible])

  const onFocusIn = (e: FocusEvent<HTMLUListElement>) => {
    const fromPointer = pointerRef.current
    pointerRef.current = false
    if (!restoringRef.current && isFocusVisible(e.target, fromPointer)) setKeyboard(true)
  }
  const onFocusOut = (e: FocusEvent<HTMLUListElement>) => {
    if (restoringRef.current) return
    const next = e.relatedTarget
    if (!(next instanceof Node) || !e.currentTarget.contains(next)) setKeyboard(false)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    pointerRef.current = false
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    const current = (e.target as HTMLElement).closest<HTMLElement>('[data-run-key]')
    if (e.key === 'Escape') {
      // Release the hold; focus follows the session id through the re-sort.
      refocusRef.current = current?.dataset.runKey ?? null
      setHovered(false)
      setKeyboard(false)
      return
    }
    if (!current || visible.length === 0) return
    const i = visible.findIndex((r) => r.id === current.dataset.runKey)
    if (i < 0) return
    if (e.key === 'Enter') {
      e.preventDefault()
      if (!e.repeat) select(visible[i])
      return
    }
    const target = e.key === 'ArrowRight' ? Math.min(i + 1, visible.length - 1) : e.key === 'ArrowLeft' ? Math.max(i - 1, 0) : e.key === 'Home' ? 0 : e.key === 'End' ? visible.length - 1 : null
    if (target === null) return
    e.preventDefault()
    const next = visible[target].id
    setMoved(next)
    listRef.current?.querySelector<HTMLElement>(`[data-run-key="${CSS.escape(next)}"]`)?.focus()
  }

  return (
    <nav aria-label="Sessions" className="min-w-ay-0">
      <ul
        ref={listRef}
        onKeyDown={onKeyDown}
        onFocus={onFocusIn}
        onBlur={onFocusOut}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => {
          pointerRef.current = false
          setHovered(false)
        }}
        onPointerDown={() => {
          pointerRef.current = true
        }}
        onPointerUp={endPress}
        onPointerCancel={endPress}
        className="relative flex snap-x gap-ay-8 overflow-x-auto p-ay-4 scroll-px-ay-4"
      >
        {visible.map((run) => (
          <FleetCard
            key={run.id}
            run={run}
            label={labelsByRun.get(run.id)?.text ?? ''}
            labelSource={labelsByRun.get(run.id)?.source ?? 'fallback'}
            tasks={tasksByRun.get(run.id) ?? null}
            clarity={clarityByRun?.get(run.id) ?? null}
            focused={run.id === focusedId}
            active={run.id === activeId}
            onSelect={select}
          />
        ))}
        {hidden > 0 ? (
          <li className="flex shrink-0 items-center px-ay-12 text-ay-sm text-ay-m">+{hidden} more</li>
        ) : null}
      </ul>
    </nav>
  )
}
