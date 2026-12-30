import { useId, useRef, useState } from 'react'
import { PixelIcon } from '@v2/assets'
import { Button, Checkbox, Field, Input } from '@v2/ui'

import type { LiveRequest, LiveRequestDecision, LiveRequestOption, LiveRequestQuestion } from '@/types/live.types'

import { cleanText, safeText } from '../model/safe-text'
import { useArmDelay } from './use-arm-delay'

// One question request (ALY-270 AC-01, AC-18, BR-03). Props in, a decision out: answers travel by question and option
// index, labels are display only. Nothing is preselected, a pick never submits and no label wording changes anything,
// the first option included. There is no form, so Enter cannot send; server text stays a plain text node.

const HEADER_MAX = 40
const QUESTION_MAX = 400
const LABEL_MAX = 100
const DESCRIPTION_MAX = 300
const OTHER_MAX = 500
const PICK_ICON_SIZE = 12 as const

export const ONE_TIME_NOTE = 'Your answer goes back to the session as a signed one-time request; the terminal can still answer first.'

/** The Button sizes are one fixed line: an option holds two wrapping ones, and stays 44 px on touch (NFR-03). */
export const OPTION = 'h-auto min-h-ay-40 w-full justify-between whitespace-normal py-ay-8 text-left font-normal coarse:h-auto coarse:min-h-ay-tree-row-touch'
/** A border, not CURRENT_SURFACE: text on the accent-soft fill drops under 4.5:1 in some themes (NFR-03). */
const OPTION_PICKED = 'border-ay-a'

type Answer = Extract<LiveRequestDecision, { answers: unknown }>['answers'][number]

interface Draft {
  picks: readonly number[]
  other: string
}

const EMPTY_DRAFT: Draft = { picks: [], other: '' }

function answerOf(q: number, draft: Draft): Answer {
  const other = cleanText(draft.other)
  const picks = [...draft.picks].sort((a, b) => a - b)
  return other ? { q, picks, other } : { q, picks }
}

function OptionText({ option, index }: { option: LiveRequestOption; index: number }) {
  const description = safeText(option.description, DESCRIPTION_MAX, '')
  return (
    <span className="flex min-w-ay-0 flex-col gap-ay-2 break-words">
      <span className="text-ay-sm font-semibold text-ay-t">{safeText(option.label, LABEL_MAX, `Option ${index + 1}`)}</span>
      {description ? <span className="text-ay-xs text-ay-m">{description}</span> : null}
    </span>
  )
}

interface QuestionBlockProps {
  question: LiveRequestQuestion
  index: number
  draft: Draft
  disabled: boolean
  onToggle(option: number): void
  onOther(text: string): void
}

function QuestionBlock({ question, index, draft, disabled, onToggle, onOther }: QuestionBlockProps) {
  const textId = useId()
  const header = safeText(question.header, HEADER_MAX, '')
  return (
    <div role="group" aria-labelledby={textId} className="flex flex-col gap-ay-6">
      {header ? <span className="break-words font-mono text-ay-xs text-ay-m">{header}</span> : null}
      <span id={textId} className="break-words text-ay-md text-ay-t">
        {safeText(question.question, QUESTION_MAX, `Question ${index + 1}`)}
      </span>
      {question.options.map((option, o) => {
        const picked = draft.picks.includes(o)
        return question.multiSelect === true ? (
          <label key={o} className="flex items-start gap-ay-8 coarse:min-h-ay-tree-row-touch coarse:items-center">
            <Checkbox checked={picked} disabled={disabled} onCheckedChange={() => onToggle(o)} />
            <OptionText option={option} index={o} />
          </label>
        ) : (
          <Button
            key={o}
            variant="secondary"
            size="sm"
            aria-pressed={picked}
            disabled={disabled}
            className={picked ? `${OPTION} ${OPTION_PICKED}` : OPTION}
            onClick={() => onToggle(o)}
          >
            <OptionText option={option} index={o} />
            <PixelIcon name="check" size={PICK_ICON_SIZE} className={picked ? 'text-ay-a' : 'invisible'} />
          </Button>
        )
      })}
      <Field label="Other">
        <Input size="sm" placeholder="Type an answer" maxLength={OTHER_MAX} value={draft.other} disabled={disabled} onChange={(event) => onOther(event.target.value)} />
      </Field>
    </div>
  )
}

export interface QuestionPanelProps {
  request: LiveRequest
  onDecide(decision: LiveRequestDecision): void
  /** The caller's lock: a decision on its way, or a request that ran out. */
  disabled?: boolean
}

function QuestionForm({ request, onDecide, disabled = false }: QuestionPanelProps) {
  const root = useRef<HTMLDivElement>(null)
  const armed = useArmDelay(request.id, root)
  const [drafts, setDrafts] = useState<Readonly<Record<number, Draft>>>({})
  const questions = request.questions ?? []
  const answers = questions.map((_, q) => answerOf(q, drafts[q] ?? EMPTY_DRAFT))
  const ready = answers.length > 0 && answers.every((answer) => answer.picks.length > 0 || answer.other !== undefined)

  const update = (q: number, change: (draft: Draft) => Draft) => {
    setDrafts((current) => ({ ...current, [q]: change(current[q] ?? EMPTY_DRAFT) }))
  }
  const toggle = (q: number, option: number) => {
    const multiple = questions[q]?.multiSelect === true
    update(q, (draft) => {
      if (draft.picks.includes(option)) return { ...draft, picks: draft.picks.filter((pick) => pick !== option) }
      return { ...draft, picks: multiple ? [...draft.picks, option] : [option] }
    })
  }

  return (
    <div ref={root} role="group" aria-label="Question request" className="flex flex-col gap-ay-12">
      {questions.map((question, q) => (
        <QuestionBlock
          key={q}
          question={question}
          index={q}
          draft={drafts[q] ?? EMPTY_DRAFT}
          disabled={disabled}
          onToggle={(option) => toggle(q, option)}
          onOther={(other) => update(q, (draft) => ({ ...draft, other }))}
        />
      ))}
      <div className="flex justify-end">
        <Button variant="secondary" size="sm" disabled={disabled || !armed || !ready} onClick={() => onDecide({ answers })}>
          Send
        </Button>
      </div>
      <p className="text-ay-xs text-ay-m">{ONE_TIME_NOTE}</p>
    </div>
  )
}

/** Keyed by request: a new request starts from an empty form, whatever was picked for the last one. */
export function QuestionPanel(props: QuestionPanelProps) {
  return <QuestionForm key={props.request.id} {...props} />
}
