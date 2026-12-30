// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { LIVE_HOSTILE_TEXTS, makeLiveRun, makeLiveSpec } from '@/test/fixtures/live'
import type { LiveRun } from '@/types/live.types'
import { clockTime } from '../format'
import { SESSION_LABEL_MAX, sessionLabel } from '../session-label'

// ALY-264 AC-12 (card part), D-04, D-18: the session label is composed in the app only, by one precedence:
// an explicit name, then the bound spec "KEY · title", then the agent's auto title, then the fallback
// "<agent kind> · <cwd basename> · <start time>". Every server string is stripped and capped at 60 code points.

const T0 = '2026-10-20T12:00:00.000Z'
const plain: Partial<LiveRun> = { binding: null }

/** True when the text holds a control, bidi, zero-width, line-separator or soft-hyphen code point. */
const hasHidden = (text: string) =>
  [...text].some((ch) => {
    const cp = ch.codePointAt(0) ?? 0
    return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0xad || cp === 0x61c || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069)
  })

describe('sessionLabel precedence (D-04, D-18)', () => {
  it('an explicit name wins over the bound spec and the auto title', () => {
    const label = sessionLabel(makeLiveRun({ label: 'Refactor auth', labelSource: 'explicit' }), [makeLiveSpec()])
    expect(label).toEqual({ text: 'Refactor auth', source: 'name', shortId: 'a1b2' })
  })

  it('the bound spec "KEY · title" comes next, with the snapshot title when known', () => {
    const run = makeLiveRun({ label: 'Fix the parser', labelSource: 'ai' })
    expect(sessionLabel(run, [makeLiveSpec({ title: 'Timeline spec' })])).toEqual({ text: 'ALY-2 · Timeline spec', source: 'spec', shortId: 'a1b2' })
    // Not in the snapshot: the binding's own title.
    expect(sessionLabel(run, []).text).toBe('ALY-2 · Spec')
    expect(sessionLabel(run).text).toBe('ALY-2 · Spec')
  })

  it('shows just the key when no title is left after cleaning', () => {
    const run = makeLiveRun({ binding: { epic: null, spec: { key: 'ALY-2', title: ' \u{200B} ' }, taskKey: null, source: 'x' } })
    expect(sessionLabel(run, [])).toMatchObject({ text: 'ALY-2', source: 'spec' })
  })

  it('the auto title comes after the spec: a plain or hidden-bound session with an ai label', () => {
    expect(sessionLabel(makeLiveRun({ ...plain, label: 'Fix the parser', labelSource: 'ai' }))).toMatchObject({ text: 'Fix the parser', source: 'auto title' })
    expect(sessionLabel(makeLiveRun({ binding: { hidden: true }, label: 'Fix the parser', labelSource: 'ai' }))).toMatchObject({ source: 'auto title' })
  })

  it('never takes the spec level from a hidden binding or an unsafe bound key', () => {
    expect(sessionLabel(makeLiveRun({ binding: { hidden: true } }), [makeLiveSpec()]).source).toBe('fallback')
    const unsafe = makeLiveRun({ binding: { epic: null, spec: { key: 'ALY-2/../x', title: 'T' }, taskKey: null, source: 'x' } })
    expect(sessionLabel(unsafe, []).source).toBe('fallback')
  })

  it('falls back to "<agent kind> · <cwd basename> · <start time>"', () => {
    const label = sessionLabel(makeLiveRun({ ...plain, cwdBase: 'allye-app', startedAt: T0 }))
    expect(label).toEqual({ text: `claude-code · allye-app · ${clockTime(T0)}`, source: 'fallback', shortId: 'a1b2' })
  })

  it('omits the cwd basename when it is null or absent (Detailed Live off: kind and start time only)', () => {
    expect(sessionLabel(makeLiveRun({ ...plain, cwdBase: null })).text).toBe(`claude-code · ${clockTime(T0)}`)
    expect(sessionLabel(makeLiveRun(plain)).text).toBe(`claude-code · ${clockTime(T0)}`)
  })

  it('omits the start time when it is not a date', () => {
    expect(sessionLabel(makeLiveRun({ ...plain, startedAt: 'nope', cwdBase: 'repo' })).text).toBe('claude-code · repo')
  })

  it('ignores a label without a known source, and a source without a label', () => {
    expect(sessionLabel(makeLiveRun({ ...plain, label: 'Orphan', labelSource: null })).source).toBe('fallback')
    expect(sessionLabel(makeLiveRun({ ...plain, label: null, labelSource: 'explicit' })).source).toBe('fallback')
    expect(sessionLabel(makeLiveRun({ ...plain, label: 'Odd', labelSource: 'manual' as never })).source).toBe('fallback')
  })

  it('treats a label that cleans to nothing as absent and moves to the next source', () => {
    const blank = '\u{200B}\u{202E} \u{2066}'
    expect(sessionLabel(makeLiveRun({ label: blank, labelSource: 'explicit' }), [makeLiveSpec()]).source).toBe('spec')
    expect(sessionLabel(makeLiveRun({ ...plain, label: blank, labelSource: 'ai' })).source).toBe('fallback')
    expect(sessionLabel(makeLiveRun({ ...plain, cwdBase: blank })).text).toBe(`claude-code · ${clockTime(T0)}`)
  })

  it('updates when a better source appears', () => {
    const base = makeLiveRun({ ...plain, cwdBase: 'repo' })
    expect(sessionLabel(base).source).toBe('fallback')
    expect(sessionLabel({ ...base, label: 'Auto', labelSource: 'ai' }).source).toBe('auto title')
    expect(sessionLabel({ ...base, label: 'Auto', labelSource: 'ai', binding: makeLiveRun().binding }).source).toBe('spec')
    expect(sessionLabel({ ...base, label: 'Mine', labelSource: 'explicit', binding: makeLiveRun().binding }).source).toBe('name')
  })
})

describe('sessionLabel text safety (AC-11, D-44)', () => {
  it('strips bidi, zero-width and control characters and keeps one line', () => {
    for (const hostile of [LIVE_HOSTILE_TEXTS.bidi, LIVE_HOSTILE_TEXTS.control, 'two\nlines']) {
      for (const labelSource of ['explicit', 'ai'] as const) {
        const { text } = sessionLabel(makeLiveRun({ ...plain, label: hostile, labelSource }))
        expect(hasHidden(text)).toBe(false)
        expect(text).not.toContain('\n')
      }
      expect(hasHidden(sessionLabel(makeLiveRun({ ...plain, cwdBase: hostile })).text)).toBe(false)
      expect(hasHidden(sessionLabel(makeLiveRun(), [makeLiveSpec({ title: hostile })]).text)).toBe(false)
    }
    expect(sessionLabel(makeLiveRun({ ...plain, label: LIVE_HOSTILE_TEXTS.bidi, labelSource: 'explicit' })).text).toBe(
      'Approve txt.exe now ALY-2.1 done',
    )
  })

  it('keeps markup as inert text (the component renders a text node)', () => {
    const { text } = sessionLabel(makeLiveRun({ ...plain, label: '<img src=x onerror=1>', labelSource: 'explicit' }))
    expect(text).toBe('<img src=x onerror=1>')
  })

  it('caps every label at 60 code points, with an ellipsis when cut', () => {
    expect(SESSION_LABEL_MAX).toBe(60)
    const at = (label: string) => sessionLabel(makeLiveRun({ ...plain, label, labelSource: 'explicit' })).text
    expect(at('W'.repeat(60))).toBe('W'.repeat(60))
    expect(at('W'.repeat(61))).toBe(`${'W'.repeat(59)}…`)
    expect([...at(LIVE_HOSTILE_TEXTS.astral)]).toHaveLength(60)
    expect([...at(LIVE_HOSTILE_TEXTS.unbroken)]).toHaveLength(60)
    const spec = sessionLabel(makeLiveRun(), [makeLiveSpec({ title: 'T'.repeat(200) })]).text
    expect([...spec]).toHaveLength(60)
    expect(spec.startsWith('ALY-2 · T')).toBe(true)
    const fallback = sessionLabel(makeLiveRun({ ...plain, cwdBase: 'd'.repeat(200) })).text
    expect([...fallback]).toHaveLength(60)
  })

  it('normalizes the short id, with the placeholder when it is missing', () => {
    expect(sessionLabel(makeLiveRun({ shortId: null })).shortId).toBe('—')
    expect(sessionLabel(makeLiveRun({ shortId: '\u{202E}7f3a' })).shortId).toBe('7f3a')
  })
})
