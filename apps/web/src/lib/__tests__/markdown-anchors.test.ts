// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { ANCHOR_RE, ANCHOR_REF_RE, anchorKind, parseAnchors, renderMarkdownWithAnchors } from '@/lib/markdown-anchors'

// Cases mirror the API parser tests (allye-api spec-anchor-parser.spec.ts) for parity.
describe('parseAnchors (API parity)', () => {
  it('parses list items, numbered items, headings and bare lines', () => {
    const md = [
      '## Business rules',
      '- [BR-01] A placement only receives current results.',
      '* [BR-02]   Trailing spaces are trimmed   ',
      '1. [AC-01] WHEN reprocessed THE SYSTEM SHALL keep the old version.',
      '2) [NFR-10] p95 < 200ms',
      '### [D-01] Postgres, no queue',
      '[Q-01] Which SLA?',
      '+ [AC-100] Three digits are fine',
      '   - [AC-02] three leading spaces',
      '-[AC-03] no space after the marker is not a list item',
    ].join('\n')
    const { anchors, duplicates } = parseAnchors(md)
    expect(duplicates).toEqual([])
    expect(anchors).toEqual([
      { anchor: 'BR-01', kind: 'BR', text: 'A placement only receives current results.', line: 2 },
      { anchor: 'BR-02', kind: 'BR', text: 'Trailing spaces are trimmed', line: 3 },
      { anchor: 'AC-01', kind: 'AC', text: 'WHEN reprocessed THE SYSTEM SHALL keep the old version.', line: 4 },
      { anchor: 'NFR-10', kind: 'NFR', text: 'p95 < 200ms', line: 5 },
      { anchor: 'D-01', kind: 'D', text: 'Postgres, no queue', line: 6 },
      { anchor: 'Q-01', kind: 'Q', text: 'Which SLA?', line: 7, resolved: false },
      { anchor: 'AC-100', kind: 'AC', text: 'Three digits are fine', line: 8 },
      { anchor: 'AC-02', kind: 'AC', text: 'three leading spaces', line: 9 },
    ])
  })

  it('ignores anchors inside fenced code (``` and ~~~)', () => {
    const md = [
      '```md',
      '- [AC-01] inside backticks',
      '```js not a closing fence',
      '[NEEDS CLARIFICATION]',
      '```',
      '~~~~',
      '- [AC-02] inside tildes',
      '~~~',
      'still inside (closing fence shorter than opening)',
      '~~~~',
      '- [AC-03] outside',
    ].join('\n')
    const { anchors, openItems } = parseAnchors(md)
    expect(anchors.map((a) => a.anchor)).toEqual(['AC-03'])
    expect(openItems).toEqual([])
  })

  it('ignores mid-line markers, inline code, 4-space indentation, lowercase and unknown kinds', () => {
    const md = [
      'See [AC-01] for details',
      '- text `[NEEDS CLARIFICATION]` quoted',
      '    - [AC-02] indented four spaces is code',
      '- [ac-03] lowercase kind',
      '- [XY-01] unknown kind',
      '- [ ] [AC-04] task list item',
    ].join('\n')
    const { anchors, openItems } = parseAnchors(md)
    expect(anchors).toEqual([])
    expect(openItems).toEqual([])
  })

  it('detects NEEDS CLARIFICATION (case-insensitive) and Q anchors as open items, sorted', () => {
    const md = ['[NEEDS CLARIFICATION] first', '- [Q-02] second', '- [Q-01] third', 'Who? [needs clarification]'].join('\r\n')
    expect(parseAnchors(md).openItems).toEqual([
      { type: 'needs_clarification', line: 1 },
      { type: 'question', anchor: 'Q-02', line: 2 },
      { type: 'question', anchor: 'Q-01', line: 3 },
      { type: 'needs_clarification', line: 4 },
    ])
  })

  it('reports duplicates', () => {
    const { anchors, duplicates } = parseAnchors(['- [AC-01] a', '- [AC-01] b', '- [BR-01] c', '- [BR-01] e'].join('\n'))
    expect(duplicates).toEqual(['AC-01', 'BR-01'])
    expect(anchors.map((a) => a.text)).toEqual(['a', 'c'])
  })

  it('rejects single-digit numbers (AC-3) and truncates long text', () => {
    expect(parseAnchors('- [AC-3] nope').anchors).toEqual([])
    expect(ANCHOR_REF_RE.test('AC-3')).toBe(false)
    expect(ANCHOR_REF_RE.test('AC-03')).toBe(true)
    expect(ANCHOR_RE.test('## [D-07] x')).toBe(true)
    expect(parseAnchors(`- [AC-01] ${'x'.repeat(600)}`).anchors[0].text).toHaveLength(500)
    expect(parseAnchors('')).toEqual({ anchors: [], duplicates: [], openItems: [] })
    expect(parseAnchors(undefined).anchors).toEqual([])
  })

  it('anchorKind', () => {
    expect(anchorKind('NFR-02')).toBe('NFR')
    expect(anchorKind('nope')).toBeNull()
  })
})

describe('renderMarkdownWithAnchors', () => {
  it('renders anchors for every line of a multi-line paragraph', () => {
    const html = renderMarkdownWithAnchors('[AC-01] first\n[AC-02] second')
    expect(html).toContain('id="AC-01"')
    expect(html).toContain('id="AC-02"')
  })

  it('does not touch blockquotes or inline code', () => {
    const html = renderMarkdownWithAnchors('> - [AC-01] quoted\n\nUse `[AC-02]` here')
    expect(html).not.toContain('data-anchor')
  })

  it('highlights clarifications inside tables and can be disabled', () => {
    const md = '| a |\n| --- |\n| [NEEDS CLARIFICATION] |'
    expect(renderMarkdownWithAnchors(md)).toContain('data-clarification')
    expect(renderMarkdownWithAnchors(md, { highlightClarifications: false })).not.toContain('data-clarification')
  })

  it('escapes the href attribute', () => {
    const html = renderMarkdownWithAnchors('- [AC-01] x', { hrefFor: () => '?a="b"' })
    expect(html).toContain('href="?a=&quot;b&quot;"')
  })
})
