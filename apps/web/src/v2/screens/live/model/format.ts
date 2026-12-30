import type { LiveSubagentRoleValue } from '@/types/live.types'
import { CREW, isKnownRole, oldNamesOf } from './crew-names'
import { toolLabel } from './note-labels'

const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n))

/** Seconds, `Nm SSs` from a minute, `Nh MMm` from an hour (Live design `dur`). */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total >= 3600) return `${Math.floor(total / 3600)}h ${pad2(Math.floor(total / 60) % 60)}m`
  if (total >= 60) return `${Math.floor(total / 60)}m ${pad2(total % 60)}s`
  return `${total}s`
}

/** The local wall clock of an ISO instant or epoch ms, `HH:MM` or `HH:MM:SS`; null when missing or not a date. */
function localClock(at: string | number | null | undefined, seconds: boolean): string | null {
  const ms = typeof at === 'number' ? at : typeof at === 'string' && at !== '' ? Date.parse(at) : NaN
  if (!Number.isFinite(ms)) return null
  const d = new Date(ms)
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return seconds ? `${hm}:${pad2(d.getSeconds())}` : hm
}

/**
 * Local wall-clock `HH:MM` of an ISO instant or epoch ms (timeline row times, the "as of" pill); null when the
 * value is missing or not a date.
 */
export function clockTime(at: string | number | null | undefined): string | null {
  return localClock(at, false)
}

/** Local wall-clock `HH:MM:SS` (the flight-log tree's time column, the board's `hms`); null as `clockTime`. */
export function clockSeconds(at: string | number | null | undefined): string | null {
  return localClock(at, true)
}

/** The text without that leading word, or null when it does not start with it as a word of its own. */
function dropWord(text: string, word: string): string | null {
  if (word === '' || !text.startsWith(word)) return null
  const rest = text.slice(word.length)
  const sep = /^:? /.exec(rest)
  return sep === null ? null : rest.slice(sep[0].length)
}

/**
 * START without its leading role word (board: `desc.replace(^Role:? )`), the name shown or one an older plugin wrote
 * (ALY-323 AC-04); the text itself when nothing is left.
 */
export function withoutRoleWord(text: string, roleLabel: string): string {
  for (const word of [roleLabel, ...oldNamesOf(roleLabel)]) {
    const rest = dropWord(text, word)
    if (rest) return rest
  }
  return text
}

/**
 * Duration from an ISO instant to `now` (epoch ms, already corrected by the server offset).
 * Returns the em dash when the instant is missing or not a date.
 */
export function formatSince(iso: string | null, now: number): string {
  if (iso === null) return '—'
  const at = Date.parse(iso)
  return Number.isNaN(at) ? '—' : formatDuration(now - at)
}

/** Drops the project prefix of a key: `ALY-204.3` becomes `204.3` (design `short`). */
export function shortKey(key: string | null | undefined): string {
  return (key ?? '').replace(/^[A-Za-z][A-Za-z0-9]*-/, '')
}

const hasOwn = (map: object, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key)

const STATE_LABELS: Record<string, string> = {
  started: 'started',
  working: 'working',
  waiting_input: 'waiting for you',
  idle: 'idle',
  error: 'error',
  ended: 'ended',
}

/** Human word of a run state; an unknown code is shown as is. */
export function stateLabel(state: string): string {
  return hasOwn(STATE_LABELS, state) ? STATE_LABELS[state] : state
}

/** Crew role name; a subagent without a role (or with one this client does not know) falls back to its type, then to "subagent" (BR-03). */
export function roleLabel(role: LiveSubagentRoleValue | null, type: string | null): string {
  if (isKnownRole(role)) return CREW[role].name
  return type ?? 'subagent'
}

const TYPE_TOKEN_MAX = 40
const TYPE_LABEL_MAX = 16

/**
 * Subagent type shown for a null or unknown role (ALY-215 BR-13, D-23): the safe tool-name token
 * (`toolLabel`), at most 40 characters, hard cut at 16 without an ellipsis and lowercased; anything else
 * (markup, spaces, invisible or bidi characters, longer values, a non-string) is the empty string.
 */
export function typeLabel(type: unknown): string {
  const token = typeof type === 'string' ? toolLabel(type) : null
  if (token === null || token.length > TYPE_TOKEN_MAX) return ''
  return token.slice(0, TYPE_LABEL_MAX).toLowerCase()
}

/** Crew label of a subagent or event: the known role name, else its type label, else "crew" (BR-13). */
export function crewLabel(role: LiveSubagentRoleValue | null | undefined, type: unknown): string {
  return roleLabel(role ?? null, typeLabel(type)) || 'crew'
}

/** Neutral stand-in for the short id of a run that has none yet (BR-02). */
export const SHORT_ID_PLACEHOLDER = '—'

/** Characters of a tool label in a log row (ALY-215 BR-10). */
export const TOOL_DISPLAY_MAX = 24

/** A whitelisted tool label cut to 24 characters with an ellipsis; null for an unsafe or missing one. */
export function toolDisplay(tool: unknown): string | null {
  const label = typeof tool === 'string' ? toolLabel(tool) : null
  if (label === null) return null
  return label.length > TOOL_DISPLAY_MAX ? `${label.slice(0, TOOL_DISPLAY_MAX)}…` : label
}

type OutcomeTone = 'g' | 'red' | 'warn' | 'm'

export interface OutcomeView {
  glyph: string
  word: string
  tone: OutcomeTone
}

// Fixed whitelist (moved from the removed components/MiniStage.tsx, ALY-259.2): the server text is never shown,
// an unknown outcome is a neutral "returned".
const OUTCOMES: Record<string, OutcomeView> = {
  pass: { glyph: '✓', word: 'pass', tone: 'g' },
  success: { glyph: '✓', word: 'pass', tone: 'g' },
  fail: { glyph: '✕', word: 'fail', tone: 'red' },
  failure: { glyph: '✕', word: 'fail', tone: 'red' },
  blocked: { glyph: '!', word: 'blocked', tone: 'warn' },
  warning: { glyph: '!', word: 'warning', tone: 'warn' },
}
const NEUTRAL_OUTCOME: OutcomeView = { glyph: '·', word: 'returned', tone: 'm' }

/** Glyph, word and tone of a subagent outcome code; anything not in the whitelist is the neutral "returned". */
export function outcomeView(outcome: string | null | undefined): OutcomeView {
  return typeof outcome === 'string' && hasOwn(OUTCOMES, outcome) ? OUTCOMES[outcome] : NEUTRAL_OUTCOME
}
