import { useRef, useState } from 'react'
import { Button, Field, Input, Pill } from '@v2/ui'

import type { LiveRequest, LiveRequestDecision } from '@/types/live.types'

import { cleanText, safeText } from '../model/safe-text'
import { OPTION } from './QuestionPanel'
import { scopeMark } from './scope-mark'
import { useArmDelay } from './use-arm-delay'

// One permission request (ALY-270 AC-02, AC-18, BR-02; ALY-291 AC-01 to AC-07). Props in, a decision out: nothing here
// sees a nonce or a hash. Every option the session offered is a button, in the order served, with the wire label as plain
// text and a mark for how far it reaches. An option never reads as a default: none is primary, nothing takes focus and
// there is no form, so Enter cannot decide. Deny comes first and the allow options sit apart below it. A request nobody
// can read, or with nothing to allow, falls on the safe side: the terminal answers. Server text stays a plain text node.

const TOOL_MAX = 64
const PHRASE_MAX = 300
const LABEL_MAX = 100
const MESSAGE_MAX = 200
const DENY_ID = 'deny'

const PERMISSION_NOTE = 'Allye does not send the command or path. The description comes from the agent. The terminal can still answer first.'
const PARTIAL_NOTE = 'The terminal may offer more options.'

// OpenCode gives "always" and "No" a wider reach than Claude Code does (ALY-358 BR-01). The words are the app's own, and only the
// exact kind and the ids of the options drawn choose them: never a label or a scope.
const OPENCODE_KIND = 'opencode'
const ALWAYS_ID = 'allow_always'
const OPENCODE_ALWAYS_NOTE =
  'In OpenCode, “always” is saved for this project, for later sessions too. It covers more than this one call and can release other requests that wait. Only OpenCode shows the exact rule.'
const OPENCODE_DENY_NOTE = 'In OpenCode, “No” also refuses the requests asked together with this one. Without a message it also ends the turn.'

export interface PermissionPanelProps {
  request: LiveRequest
  /** The tool of the run, as served; absent or unknown adds no words. */
  agentKind?: string | null
  onDecide(decision: LiveRequestDecision): void
  /** The caller's lock: a decision on its way, or a request that ran out. */
  disabled?: boolean
  /** Changing it restarts the 600 ms count (a closed re-authentication prompt that left the outcome unknown). */
  restartKey?: string | number
}

function PermissionForm({ request, agentKind, onDecide, disabled = false, restartKey }: PermissionPanelProps) {
  const root = useRef<HTMLDivElement>(null)
  const [message, setMessage] = useState('')
  const normalRisk = request.risk === 'normal'
  const offered = (request.options ?? []).filter((option) => cleanText(option.label) !== '')
  const denyOption = offered.find((option) => option.id === DENY_ID)
  const readable = cleanText(request.phrase) !== ''
  const allowOptions = readable ? offered.filter((option) => option.id !== DENY_ID) : []
  const toolNotes: string[] = []
  if (agentKind === OPENCODE_KIND) {
    if (allowOptions.some((option) => option.id === ALWAYS_ID)) toolNotes.push(OPENCODE_ALWAYS_NOTE)
    if (denyOption) toolNotes.push(OPENCODE_DENY_NOTE)
  }
  // Everything the person reads to decide is part of the key: ids, labels, scopes, Deny, the phrase and the tool's words. A change of any
  // restarts the count, so a click never lands on a meaning that arrived under it.
  const armKey = JSON.stringify([
    cleanText(request.phrase),
    denyOption ? [denyOption.id, cleanText(denyOption.label), denyOption.scope] : null,
    allowOptions.map((option) => [option.id, cleanText(option.label), option.scope]),
    toolNotes,
    restartKey ?? null,
  ])
  const armed = useArmDelay(request.id, root, armKey)
  const locked = disabled || !armed

  const deny = () => {
    const text = cleanText(message)
    onDecide(text ? { option: DENY_ID, message: text } : { option: DENY_ID })
  }

  return (
    <div ref={root} role="group" aria-label="Permission request" className="flex flex-col gap-ay-8">
      <span className="flex flex-wrap items-center gap-ay-6 font-mono text-ay-xs text-ay-m">
        <span className="min-w-ay-0 break-all">{`permission · ${safeText(request.tool, TOOL_MAX)}`}</span>
        <Pill size="sm" tone={normalRisk ? 'neutral' : 'red'}>
          {normalRisk ? 'normal risk' : 'high risk'}
        </Pill>
      </span>
      <p className="break-words text-ay-md text-ay-t">{safeText(request.phrase, PHRASE_MAX, 'No details available')}</p>
      {toolNotes.map((note) => (
        <p key={note} className="text-ay-xs text-ay-m">
          {note}
        </p>
      ))}
      {denyOption ? (
        <>
          <Field label="Message (optional)">
            <Input size="sm" maxLength={MESSAGE_MAX} value={message} disabled={disabled} onChange={(event) => setMessage(event.target.value)} />
          </Field>
          <Button variant="danger" size="sm" disabled={locked} className={OPTION} onClick={deny}>
            {safeText(denyOption.label, LABEL_MAX, 'Deny')}
          </Button>
        </>
      ) : null}
      {allowOptions.length > 0 ? (
        <div className="flex flex-col gap-ay-6 pt-ay-8">
          {allowOptions.map((option) => {
            const mark = scopeMark(option.scope)
            return (
              <Button key={option.id} variant="secondary" size="sm" disabled={locked} className={OPTION} onClick={() => onDecide({ option: option.id })}>
                <span className="min-w-ay-0 break-words">{safeText(option.label, LABEL_MAX)}</span>
                {mark ? (
                  <Pill size="sm" tone={mark.tone}>
                    {mark.text}
                  </Pill>
                ) : null}
              </Button>
            )
          })}
        </div>
      ) : (
        <span className="text-ay-sm text-ay-m">answer in the terminal</span>
      )}
      <p className="text-ay-xs text-ay-m">{PERMISSION_NOTE}</p>
      {request.optionsPartial === true ? <p className="text-ay-xs text-ay-m">{PARTIAL_NOTE}</p> : null}
    </div>
  )
}

/** Keyed by request: a new request starts from an empty form, whatever was typed for the last one. */
export function PermissionPanel(props: PermissionPanelProps) {
  return <PermissionForm key={props.request.id} {...props} />
}
