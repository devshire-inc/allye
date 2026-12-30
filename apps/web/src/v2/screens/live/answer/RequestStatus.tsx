import { Card } from '@v2/ui'

import type { LiveRequest } from '@/types/live.types'

import { clockTime } from '../model/format'
import type { RequestLocal, RequestViewState } from '../model/requests'
import { safeText } from '../model/safe-text'
import type { AnswerRecord } from './answer-context'
import { CHANGED_ANSWER_OUTCOME } from './decide-errors'

const SCOPED_DELIVERED = 'Delivered to the session, not confirmed as saved'

// The words of one request's view state (ALY-270 AC-05, AC-07, BR-01, BR-05). Fixed copy, except the server's decision
// summary, which is safe text. Chosen labels exist only for a decision this tab saw accepted; anything else shows the
// summary, and a refused change never shows what was refused. A failure stays inline: `ErrorState` is an alert, and
// Live has one live region, the attention announcer.

const SUMMARY_MAX = 100
const TERMINAL_OPEN = 'Until then, the terminal can still answer first.'

const LINE: Partial<Record<RequestViewState, string>> = {
  not_answerable: 'answer in the terminal',
  submitting: 'Sending your answer',
  sent: 'Sent, waiting for the session',
  delivered: 'Delivered',
  not_delivered: 'Not delivered: answer in the terminal',
  terminal: 'answered in the terminal',
  expired: 'expired — answer in the terminal',
}

export interface RequestStatusProps {
  view: RequestViewState
  request: LiveRequest
  local: RequestLocal | null
  record: AnswerRecord | null
}

/** The scope of what was delivered: this tab's record first, else the option the server reports. */
function deliveredScope(request: LiveRequest, record: AnswerRecord | null): string | null {
  return record !== null && record.labels.length > 0 ? record.scope : (request.decision.option?.scope ?? null)
}

function deliveredDetail(request: LiveRequest, record: AnswerRecord | null): string {
  if (record !== null && record.labels.length > 0) return `${record.labels.join(', ')} · ${clockTime(record.atMs) ?? ''}`
  const chosen = safeText(request.decision.option?.label, SUMMARY_MAX, '')
  if (chosen !== '') return chosen
  return safeText(request.decision.summary, SUMMARY_MAX, '')
}

export function RequestStatus({ view, request, local, record }: RequestStatusProps) {
  const fromAllye = view === 'sent' && local?.kind === 'lost' && local.by === 'allye'
  const scope = view === 'delivered' ? deliveredScope(request, record) : null
  const line = fromAllye ? 'answered from Allye' : view === 'delivered' && scope !== null && scope !== 'once' ? SCOPED_DELIVERED : LINE[view]
  const failure = local?.kind === 'error' && (view === 'error' || local === CHANGED_ANSWER_OUTCOME) ? local.error : null
  let detail = ''
  if (view === 'sent') detail = fromAllye ? 'Sent, waiting for the session; the terminal can still answer first.' : TERMINAL_OPEN
  else if (view === 'delivered') detail = deliveredDetail(request, record)
  return (
    <>
      {line === undefined ? null : <p className="text-ay-sm font-semibold text-ay-t">{line}</p>}
      {detail === '' ? null : <p className="break-words text-ay-xs text-ay-m">{detail}</p>}
      {failure === null ? null : (
        <Card padding="12" className="border-ay-red">
          <p className="break-words text-ay-sm text-ay-t">{failure.title}</p>
          {failure.message ? <p className="break-words text-ay-xs text-ay-m">{failure.message}</p> : null}
        </Card>
      )}
    </>
  )
}
