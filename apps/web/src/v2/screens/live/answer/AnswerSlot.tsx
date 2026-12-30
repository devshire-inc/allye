import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

import type { LiveRequest, LiveRequestDecision } from '@/types/live.types'

import { requestViewState, type RequestLocal, type RequestViewState } from '../model/requests'
import { useAnswer, type AnswerContextValue } from './answer-context'
import { Countdown } from './Countdown'
import { PermissionPanel } from './PermissionPanel'
import { QuestionPanel } from './QuestionPanel'
import { RequestStatus } from './RequestStatus'

// The one thing the ship and the tree mount (ALY-270 AC-04, AC-05, AC-15, BR-01): the panel of the request the session
// shows, its countdown and its status. Everything comes from the answer context, so a remount of this slot loses no
// lock and no result. The server decides what is offered: the panel opens only for a pending row, and a decision can
// leave it only while the view says answerable, or on an error a same-body retry can still help.

/** A retry cannot help after these, and a mismatch retried counts toward the lock: the copy sends the owner elsewhere. */
const NO_RETRY_CODES: ReadonlySet<string | undefined> = new Set([
  'already_answered',
  'hash_mismatch',
  'interactive_session_required',
  'nonce_mismatch',
  'not_answerable',
  'not_found',
  'request_locked',
])

/** The form stays through a call and at zero, disabled: its text is still the context of the disabled controls. */
const PANEL_VIEWS: ReadonlySet<RequestViewState> = new Set(['answerable', 'error', 'submitting', 'expired'])
const COUNTING_VIEWS: ReadonlySet<RequestViewState> = new Set(['answerable', 'error', 'submitting'])

const hasForm = ({ kind, questions }: LiveRequest) => kind === 'permission' || (kind === 'question' && (questions?.length ?? 0) > 0)

const retryable = (local: RequestLocal | null) => local?.kind === 'error' && !NO_RETRY_CODES.has(local.error.code)

interface RequestSlotProps {
  answer: AnswerContextValue
  request: LiveRequest
  rootRef: RefObject<HTMLDivElement | null>
}

function RequestSlot({ answer, request, rootRef }: RequestSlotProps) {
  const { agentKind, hasSecret, local, record, restartKey, promptClosedCount, decide } = answer
  // The leaf reports zero: this component never reads the clock, so a tick does not re-render the form.
  const [timedOut, setTimedOut] = useState(false)
  const onZero = useCallback(() => setTimedOut(true), [])

  const raw = requestViewState(request, { hasSecret, nowMs: timedOut ? Number.POSITIVE_INFINITY : 0, local })
  const form = hasForm(request)
  const view = raw === 'answerable' && !form ? 'not_answerable' : raw
  const panelOpen = form && request.state === 'pending' && PANEL_VIEWS.has(view)
  const canDecide = view === 'answerable' || (view === 'error' && request.answerable && hasSecret && retryable(local))

  const onDecide = (decision: LiveRequestDecision) => {
    if (canDecide) decide(request.id, decision)
  }

  // A panel closing under the keyboard drops the focus to the page body, so it comes back here, but only for a focus
  // that was inside: a page nobody is focused on looks the same, and the server closing a panel moves nobody. No
  // blur reaches this flag when a focused control is removed, and disabling one is not leaving: the keyboard is still here.
  const focusInside = useRef(false)
  const hadPanel = useRef(panelOpen)
  useEffect(() => {
    if (hadPanel.current && !panelOpen && focusInside.current && document.activeElement === document.body) rootRef.current?.focus({ preventScroll: true })
    hadPanel.current = panelOpen
  }, [panelOpen, rootRef])

  // The confirmation prompt is a portal dialog: when it closes, the focus is brought back to the slot (ALY-291 AC-15). Its own
  // restore runs in a timeout queued at unmount, so this one is queued after it.
  const closedSeen = useRef(promptClosedCount)
  useEffect(() => {
    if (closedSeen.current === promptClosedCount) return
    closedSeen.current = promptClosedCount
    const timer = setTimeout(() => rootRef.current?.focus({ preventScroll: true }), 0)
    return () => clearTimeout(timer)
  }, [promptClosedCount, rootRef])

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-testid="answer-slot"
      data-view={view}
      className="flex min-w-ay-0 flex-col gap-ay-8 outline-none"
      onFocus={() => {
        focusInside.current = true
      }}
      onBlur={(event) => {
        if (!event.target.matches(':disabled')) focusInside.current = false
      }}>
      {COUNTING_VIEWS.has(view) && request.answerable ? <Countdown expiresAt={request.expiresAt} onZero={onZero} /> : null}
      {panelOpen && request.kind === 'question' ? <QuestionPanel request={request} onDecide={onDecide} disabled={!canDecide} /> : null}
      {panelOpen && request.kind !== 'question' ? <PermissionPanel request={request} agentKind={agentKind} onDecide={onDecide} disabled={!canDecide} restartKey={restartKey} /> : null}
      <RequestStatus view={view} request={request} local={local} record={record} />
    </div>
  )
}

export interface AnswerSlotProps {
  /**
   * True while the owner has this panel open, and turned on only by the owner's own action: expanding the details panel
   * or a rail, opening the sheet, opening the row. Never derive it from a request or the needs-you state. It may stay
   * true for as long as the panel is open: focus moves once per open, when it turns true over a request already showing,
   * or when the slot mounts with it true and a request showing (AC-15). A request that arrives or replaces the shown one
   * under an open panel takes no focus, and an open with nothing to show is used up, not kept for the next request.
   */
  userOpened?: boolean
}

export function AnswerSlot({ userOpened = false }: AnswerSlotProps) {
  const answer = useAnswer()
  // Here, not in the keyed slot: that one mounts again for every request, which is not an open.
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (userOpened) root.current?.focus()
  }, [userOpened])
  if (!answer.answerShowing || answer.request === null) return null
  return <RequestSlot key={answer.request.id} answer={answer} request={answer.request} rootRef={root} />
}
