// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { kbStrings } from '@/lib/kb-strings'
import type { KbDiffItem } from '@/types/kb.types'
import { KB_DIFF_TEXT_CAP, buildRawDiff, clipDiffText, fillTemplate, isIdenticalDiff } from '../kb-diff'

const h = kbStrings.history
const item = (over: Partial<KbDiffItem>): KbDiffItem => ({
  type: 'added',
  from_index: null,
  to_index: 0,
  text: null,
  from_text: null,
  ...over,
})

describe('buildRawDiff', () => {
  it('prefixes added with + and removed with -, a changed block as - then +, per line', () => {
    const raw = buildRawDiff([
      item({ type: 'added', text: 'a1\na2' }),
      item({ type: 'removed', text: 'gone' }),
      item({ type: 'changed', text: 'after', from_text: 'before' }),
    ])
    expect(raw).toBe('+ a1\n+ a2\n\n- gone\n\n- before\n+ after')
  })

  it('collapses runs of unchanged blocks into one line with the count', () => {
    const raw = buildRawDiff([
      item({ type: 'unchanged' }),
      item({ type: 'unchanged' }),
      item({ type: 'added', text: 'x' }),
      item({ type: 'unchanged' }),
    ])
    expect(raw).toBe(`${h.rawUnchanged.replace('{n}', '2')}\n\n+ x\n\n${h.rawUnchanged.replace('{n}', '1')}`)
  })

  it('clips long blocks unless asked for the full text', () => {
    const long = 'x'.repeat(KB_DIFF_TEXT_CAP + 50)
    expect(buildRawDiff([item({ text: long })])).toBe(`+ ${'x'.repeat(KB_DIFF_TEXT_CAP)}...`)
    expect(buildRawDiff([item({ text: long })], true)).toBe(`+ ${long}`)
  })

  it('keeps hostile content as literal text', () => {
    const hostile = '<img src=x onerror=alert(1)> $& $\' `x`'
    expect(buildRawDiff([item({ text: hostile })])).toBe(`+ ${hostile}`)
  })
})

describe('clipDiffText / isIdenticalDiff / fillTemplate', () => {
  it('treats null as empty and leaves short text alone', () => {
    expect(clipDiffText(null, false)).toBe('')
    expect(clipDiffText('abc', false)).toBe('abc')
  })

  it('is identical only when every block is unchanged', () => {
    expect(isIdenticalDiff([item({ type: 'unchanged' })])).toBe(true)
    expect(isIdenticalDiff([item({ type: 'unchanged' }), item({ type: 'added' })])).toBe(false)
    expect(isIdenticalDiff([])).toBe(true)
  })

  it('fills placeholders literally, never with replacement patterns', () => {
    expect(fillTemplate('Restore {title}', { title: "cost $& $' $1" })).toBe("Restore cost $& $' $1")
    expect(fillTemplate('{a} {missing}', { a: 1 })).toBe('1 {missing}')
  })
})
