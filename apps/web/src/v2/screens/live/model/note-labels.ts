// Fixed note labels of the Live screen (ALY-205 BR-05, D-05). The server sends codes, never copy:
// a code outside this table renders "update", so a buggy or hostile field cannot inject text.

const NOTE_LABELS: Record<string, string> = {
  turn_ended: 'turn ended',
  asked_question: 'asked a question',
  permission_prompt: 'permission prompt',
  frontier_blocked: 'frontier blocked',
  returned: 'returned',
  advisory: 'advisory',
}

export const UNKNOWN_NOTE_LABEL = 'update'

const CLI_ERROR_PREFIX = 'cli_error_'
/** Lowercase words joined by single underscores, bounded: the only shape a CLI error reason may have. */
const CLI_REASON = /^[a-z0-9]+(?:_[a-z0-9]+)*$/
const MAX_REASON = 40

const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

const hasOwn = (map: object, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key)

/** Label of a note code; null when there is no note. Unknown or hostile codes become "update". */
export function noteLabel(code: string | null | undefined): string | null {
  if (code === null || code === undefined || code === '') return null
  if (typeof code !== 'string') return UNKNOWN_NOTE_LABEL
  if (hasOwn(NOTE_LABELS, code)) return NOTE_LABELS[code]
  if (code.startsWith(CLI_ERROR_PREFIX)) {
    const reason = code.slice(CLI_ERROR_PREFIX.length)
    if (reason.length <= MAX_REASON && CLI_REASON.test(reason)) {
      return `CLI error: ${reason.replace(/_/g, ' ')}`
    }
  }
  return UNKNOWN_NOTE_LABEL
}

/** A tool name when it matches the safe pattern, otherwise null (the screen shows nothing). */
export function toolLabel(tool: string | null | undefined): string | null {
  return typeof tool === 'string' && TOOL_NAME.test(tool) ? tool : null
}
