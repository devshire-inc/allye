// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { cleanDeviceName, normalizeDeviceName, rowDeviceName } from '../devices'
import { crewLabel, outcomeView, toolDisplay, typeLabel } from '../format'
import { gateEventText } from '../gates'
import { cleanText, safeText } from '../safe-text'
import { callReport, reportChips, verbsLine } from '../summary'

// Fixed vocabularies and the shared strip-and-cap of the Live screen (ALY-205 BR-05, BR-11; ALY-215 BR-13,
// BR-14; ALY-259 AC-17, D-44). These pure checks used to live in the tests of the removed List, sheet, radar,
// event log and lanes (ALY-259.2); they move here so the kept vocabularies stay covered. D-44: the three D-01
// texts (desc, activity, summary) are the only server text Live may render, always through `cleanText`; every
// other server field still maps to a fixed word or is stripped and capped.

const HOSTILE = '<img src=x onerror=alert(1)>\u202e\u200b' + 'z'.repeat(300)

describe('cleanText and safeText', () => {
  it.each([
    ['tag chars', String.fromCodePoint(0xe0041, 0xe0042)],
    ['variation selector', '\ufe0f'],
    ['combining grapheme joiner', '\u034f'],
    ['hangul fillers', '\u115f\u1160\u3164\uffa0'],
    ['deprecated format', '\u206a\u206f'],
    ['braille blank', '\u2800'],
    ['khmer inherent', '\u17b4\u17b5'],
    ['interlinear', '\ufff9\ufffa\ufffb'],
    ['bidi and zero-width', '\u202e\u2066\u200b'],
    ['controls and newlines', '\u0000\u0007\n\r\t'],
  ])('turns %s into one space and falls back when nothing is left', (_n, chars) => {
    expect(cleanText(`a${chars}b`)).toBe('a b')
    expect(cleanText(chars)).toBe('')
    expect(safeText(chars)).toBe('unknown')
  })

  it('keeps markup as text, caps at 32 code points with an ellipsis and takes a fallback', () => {
    expect(safeText('<b>x</b>')).toBe('<b>x</b>')
    expect(safeText('y'.repeat(32))).toBe('y'.repeat(32))
    expect(safeText('y'.repeat(33))).toBe(`${'y'.repeat(32)}…`)
    expect(safeText('😀'.repeat(40))).toBe(`${'😀'.repeat(32)}…`)
    expect(safeText(HOSTILE, 80)).not.toMatch(/[\u202e\u200b]/)
    expect(safeText(undefined)).toBe('unknown')
    expect(safeText(42, 32, 'n/a')).toBe('n/a')
  })
})

describe('device names (ALY-205 BR-11)', () => {
  it('neutralizes bidi, zero-width and newlines on one line', () => {
    expect(cleanDeviceName('a\u202eb\u200bc\u2066d\ne')).toBe('a b c d e')
    expect(cleanDeviceName('\u200b')).toBe('unnamed device')
  })

  it('cuts row names to 32 code points plus an ellipsis', () => {
    expect(rowDeviceName('x'.repeat(64))).toBe(`${'x'.repeat(32)}…`)
    expect(rowDeviceName('y'.repeat(32))).toBe('y'.repeat(32))
    expect(rowDeviceName('😀'.repeat(40))).toBe(`${'😀'.repeat(32)}…`)
    expect(rowDeviceName('\u2800')).toBe('unnamed device')
  })

  it('counts "Laptop", " laptop " and an invisible-split name as one device', () => {
    expect(normalizeDeviceName('Laptop')).toBe(normalizeDeviceName(' laptop '))
    expect(normalizeDeviceName('lap\u200btop')).toBe('laptop')
  })
})

describe('crew labels, tools, outcomes and gates stay fixed vocabularies (ALY-215 BR-13, D-23)', () => {
  it.each(['__proto__', 'constructor', 'toString', '<b>x</b>\u202e\u200b', 'x'.repeat(200), 'Evil Type'])(
    'never echoes the hostile type %j',
    (h) => {
      const label = typeLabel(h)
      expect(label).toMatch(/^[a-z0-9_.:-]{0,16}$/)
      expect(crewLabel(null, h)).toBe(label || 'crew')
      expect(crewLabel(h as never, h)).toBe(label || 'crew')
    },
  )

  it('shows a known role, a safe type, or "crew"', () => {
    expect(crewLabel('pilot', 'x')).toBe('Engineer')
    expect(crewLabel(null, 'general-purpose')).toBe('general-purpose')
    expect(crewLabel(null, null)).toBe('crew')
  })

  it('shows only whitelisted tool names, cut to 24', () => {
    expect(toolDisplay('Bash')).toBe('Bash')
    expect(toolDisplay('<b>x</b>')).toBeNull()
    expect(toolDisplay('rm -rf /')).toBeNull()
    expect(toolDisplay(`mcp__${'a'.repeat(40)}`)).toBe(`${`mcp__${'a'.repeat(40)}`.slice(0, 24)}…`)
  })

  it('maps outcomes through the whitelist; anything else is the neutral "returned"', () => {
    expect(outcomeView('pass')).toEqual({ glyph: '✓', word: 'pass', tone: 'g' })
    expect(outcomeView('failure')).toEqual({ glyph: '✕', word: 'fail', tone: 'red' })
    expect(outcomeView('blocked')).toEqual({ glyph: '!', word: 'blocked', tone: 'warn' })
    for (const v of [HOSTILE, '__proto__', 'constructor', '', null, undefined]) {
      expect(outcomeView(v)).toEqual({ glyph: '·', word: 'returned', tone: 'm' })
    }
  })

  it('names known gates and shows an unknown token only stripped and capped', () => {
    expect(gateEventText('SHIELD_CLEAR,WATCHER_APPROVED')).toBe('gate shield clear, inspector approved')
    expect(gateEventText(null)).toBe('gate update')
    expect(gateEventText('<script>alert(1)</script>')).toBe('gate <script>alert(1)</script…')
    expect(gateEventText(HOSTILE)).not.toMatch(/[\u202e\u200b]/)
  })
})

describe('D-20 call chips stay a fixed vocabulary (ALY-264 D-20, AC-24, D-44)', () => {
  /** Every label the chip table may produce; anything else would be a server string leaking through. */
  const CHIP =
    /^(★ (SHIELD CLEAR|INSPECTOR APPROVED)|! [0-9]{1,2} (CRITICAL|HIGH|MEDIUM)|[0-9]{1,2} (CRITICAL|HIGH|MEDIUM) · disposition|✓ [0-9]{1,2} (LOW|INFO)|✓ clear|[✓!] [0-9]{1,2}\/[0-9]{1,2} (checks|ACs)|✓ round [23]|✓ (staged|published)|✓ [0-9]+ slices?|✓ (passed|ready|advisory)|✕ failed|! (blocked|warning)|↩ returned|→ correction round)$/
  const VALUES: unknown[] = [HOSTILE, '__proto__', 'constructor', 'toString', '', null, undefined, 7, -1, 1.5, 100, {}, [], { ok: 1 }]
  const FIELDS = ['outcome', 'outcomeCode', 'findings', 'checks', 'attempt', 'gate', 'next', 'phase'] as const

  it.each(FIELDS)('never echoes a hostile %s', (field) => {
    for (const value of VALUES) {
      for (const role of ['pilot', 'shield', 'watcher', 'strategist', '__proto__', null]) {
        const { chips, next } = reportChips(callReport({ [field]: value }), role, { taskNodeCount: 3 })
        for (const chip of [...chips, ...(next ? [next] : [])]) {
          expect(chip.label).toMatch(CHIP)
          expect(['ok', 'warn', 'error', 'next']).toContain(chip.tone)
        }
      }
    }
  })

  it('the next chip exists only for a correction round', () => {
    for (const next of ['reviewers', 'watcher', 'done', 'mothership', HOSTILE]) expect(reportChips(callReport({ next }), 'pilot').next).toBeNull()
    expect(reportChips(callReport({ next: 'pilot_correction' }), 'medic').next?.label).toBe('→ correction round')
  })

  it('the fold verbs line joins the given verbs with fixed separators', () => {
    expect(verbsLine([{ verb: 'Read', n: 3 }, { verb: 'Other', n: 1 }])).toBe('Read ×3 · Other')
  })
})
