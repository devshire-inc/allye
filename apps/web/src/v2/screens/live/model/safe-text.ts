// Shared strip-and-cap of every server string the Live screen renders (ALY-205 BR-05, BR-11; ALY-259 AC-25).
// Moved verbatim from the removed components/SubagentRow.tsx (ALY-259.2).

// Control characters, bidirectional controls, zero-width, invisible-filler and tag characters.
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0x2800, 0x2800],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff9, 0xfffb],
  [0xe0000, 0xe007f],
]
const isInvisible = (cp: number) => INVISIBLE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi)

/** Server text as one neutral line: invisible and control characters become spaces, whitespace collapses. */
export function cleanText(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  return text
    .replace(/[\s\S]/gu, (ch) => (isInvisible(ch.codePointAt(0) ?? 0) ? ' ' : ch))
    .replace(/\s+/g, ' ')
    .trim()
}

/** Strip-and-cap for every server string shown in a row (BR-05, BR-11): code points, ellipsis, fixed fallback. */
export function safeText(value: unknown, max = 32, fallback = 'unknown'): string {
  const chars = [...cleanText(value)]
  if (chars.length === 0) return fallback
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

/** Most code points of an agent text: START, PROGRESS or RESULT (ALY-257 D-01). */
export const AGENT_TEXT_MAX = 140

/**
 * One agent-authored text (ALY-259 D-01, D-55, AC-25): invisible, control and bidi characters stripped again
 * (`cleanText`, the server scrubs first), one line, at most AGENT_TEXT_MAX code points (a longer, out-of-contract
 * value is cut, without an ellipsis); null when nothing is left, so the caller shows its fixed template.
 * Render the result as a text node only.
 */
export function agentText(value: unknown): string | null {
  const chars = [...cleanText(value)]
  if (chars.length === 0) return null
  return chars.length > AGENT_TEXT_MAX ? chars.slice(0, AGENT_TEXT_MAX).join('') : chars.join('')
}
