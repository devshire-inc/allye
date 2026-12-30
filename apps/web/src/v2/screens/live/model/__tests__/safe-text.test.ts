// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { LIVE_HOSTILE_TEXTS } from '@/test/fixtures/live'
import { AGENT_TEXT_MAX, agentText, cleanText, safeText } from '../safe-text'

// ALY-259 D-01, D-55, AC-25 (model part): the three agent texts are one plain line of at most 140 code points.

/** True when the text holds a control, bidi, zero-width, line-separator or soft-hyphen code point. */
const hasHidden = (text: string | null | undefined) =>
  [...(text ?? '')].some((ch) => {
    const cp = ch.codePointAt(0) ?? 0
    return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0xad || cp === 0x61c || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)
  })

describe('agentText', () => {
  it('caps at 140 code points', () => {
    expect(AGENT_TEXT_MAX).toBe(140)
    expect(agentText(LIVE_HOSTILE_TEXTS.unbroken)).toBe('W'.repeat(140))
    expect(agentText('W'.repeat(141))).toBe('W'.repeat(140))
    // Counted in code points, not UTF-16 units.
    expect([...(agentText(LIVE_HOSTILE_TEXTS.astral) ?? '')]).toHaveLength(140)
  })

  it('strips control and bidi characters and keeps one line', () => {
    const bidi = agentText(LIVE_HOSTILE_TEXTS.bidi)
    expect(bidi).toBe('Approve txt.exe now ALY-2.1 done')
    const control = agentText(LIVE_HOSTILE_TEXTS.control)
    expect(hasHidden(control)).toBe(false)
    expect(hasHidden(bidi)).toBe(false)
    expect(control).not.toContain('\n')
    expect(agentText('first line\nsecond line\r\nthird')).toBe('first line second line third')
  })

  it('keeps markup as inert text (the caller renders a text node)', () => {
    expect(agentText(LIVE_HOSTILE_TEXTS.markup)).toBe(LIVE_HOSTILE_TEXTS.markup)
  })

  it('is null for a non-string, an empty or an invisible-only value', () => {
    for (const value of [null, undefined, 42, {}, [], '', '   ', '\u200b\u202e\u2066', '\u0000']) expect(agentText(value)).toBeNull()
  })

  it('leaves cleanText and safeText unchanged', () => {
    expect(cleanText('  a\u0007b  ')).toBe('a b')
    expect(safeText('', 32, 'unknown')).toBe('unknown')
    expect(safeText('x'.repeat(33))).toBe(`${'x'.repeat(32)}…`)
  })
})
