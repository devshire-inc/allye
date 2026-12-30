import {
  describeOpenItems,
  isResolvedAnchor,
  parseSpecAnchors,
  syncAnchors,
  SPEC_ANCHOR_REF_REGEX,
} from '../../../../../modules/specs/domain/spec-anchor-parser.js';

describe('parseSpecAnchors', () => {
  it('parses list items and headings', () => {
    const md = [
      '## Business rules',
      '- [BR-01] A placement only receives current results.',
      '* [BR-02]   Trailing spaces are trimmed   ',
      '1. [AC-01] WHEN reprocessed THE SYSTEM SHALL keep the old version.',
      '2) [NFR-10] p95 < 200ms',
      '### [D-01] Postgres, no queue',
      '[Q-01] Which SLA?',
      '+ [AC-100] Three digits are fine',
    ].join('\n');

    const { anchors, duplicates } = parseSpecAnchors(md);

    expect(duplicates).toEqual([]);
    expect(anchors).toEqual([
      { anchor: 'BR-01', kind: 'BR', text: 'A placement only receives current results.', line: 2, resolved: false },
      { anchor: 'BR-02', kind: 'BR', text: 'Trailing spaces are trimmed', line: 3, resolved: false },
      { anchor: 'AC-01', kind: 'AC', text: 'WHEN reprocessed THE SYSTEM SHALL keep the old version.', line: 4, resolved: false },
      { anchor: 'NFR-10', kind: 'NFR', text: 'p95 < 200ms', line: 5, resolved: false },
      { anchor: 'D-01', kind: 'D', text: 'Postgres, no queue', line: 6, resolved: false },
      { anchor: 'Q-01', kind: 'Q', text: 'Which SLA?', line: 7, resolved: false },
      { anchor: 'AC-100', kind: 'AC', text: 'Three digits are fine', line: 8, resolved: false },
    ]);
  });

  it('ignores anchors inside fenced code', () => {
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
    ].join('\n');

    const { anchors, openItems } = parseSpecAnchors(md);
    expect(anchors.map((a) => a.anchor)).toEqual(['AC-03']);
    expect(openItems).toEqual([]);
  });

  it('ignores markers that are not at the start of the line or are in inline code', () => {
    const md = [
      'See [AC-01] for details',
      '- text `[NEEDS CLARIFICATION]` quoted',
      '    - [AC-02] indented four spaces is code',
      '- [ac-03] lowercase kind',
      '- [XY-01] unknown kind',
    ].join('\n');
    const { anchors, openItems } = parseSpecAnchors(md);
    expect(anchors).toEqual([]);
    expect(openItems).toEqual([]);
  });

  it('detects NEEDS CLARIFICATION with line numbers', () => {
    const md = ['# Spec', '', '- [BR-01] Rule [NEEDS CLARIFICATION]', 'Body', 'Who owns it? [needs clarification]'].join('\r\n');
    const { openItems } = parseSpecAnchors(md);
    expect(openItems).toEqual([
      { type: 'needs_clarification', marker: '[NEEDS CLARIFICATION]', line: 3 },
      { type: 'needs_clarification', marker: '[NEEDS CLARIFICATION]', line: 5 },
    ]);
  });

  it('lists Q anchors as open questions sorted by line', () => {
    const md = ['[NEEDS CLARIFICATION] first', '- [Q-02] second', '- [Q-01] third'].join('\n');
    const { openItems } = parseSpecAnchors(md);
    expect(openItems).toEqual([
      { type: 'needs_clarification', marker: '[NEEDS CLARIFICATION]', line: 1 },
      { type: 'question', anchor: 'Q-02', line: 2 },
      { type: 'question', anchor: 'Q-01', line: 3 },
    ]);
    expect(describeOpenItems(openItems)).toBe('[NEEDS CLARIFICATION] at line 1, Q-02, Q-01');
  });

  it('treats [Q-NN] (resolved) as a resolved anchor, not an open item', () => {
    const md = [
      '- [Q-01] (resolved) Which SLA? → 5 min',
      '- [Q-02]   ( RESOLVED )  spaced and upper case',
      '- [Q-03] (Resolved)',
      '- [Q-04] Which SLA? → 5 min (resolved) later in the text',
      '- [Q-05] resolved without parentheses',
      '- [AC-01] (resolved) only questions resolve',
      '- [Q-06] (resolved) but [NEEDS CLARIFICATION] stays open',
    ].join('\n');
    const { anchors, openItems } = parseSpecAnchors(md);
    expect(anchors.map((a) => [a.anchor, a.resolved])).toEqual([
      ['Q-01', true],
      ['Q-02', true],
      ['Q-03', true],
      ['Q-04', true],
      ['Q-05', false],
      ['AC-01', false],
      ['Q-06', true],
    ]);
    expect(openItems).toEqual([
      { type: 'question', anchor: 'Q-05', line: 5 },
      { type: 'needs_clarification', marker: '[NEEDS CLARIFICATION]', line: 7 },
    ]);
  });

  it('resolves when (resolved) appears at the end of a long line (past the stored text limit)', () => {
    const md = `- [Q-01] ${'x'.repeat(600)} ( Resolved )`;
    const { anchors, openItems } = parseSpecAnchors(md);
    expect(anchors[0].resolved).toBe(true);
    expect(openItems).toEqual([]);
  });

  it('isResolvedAnchor only accepts Q anchors with (resolved) anywhere in the text', () => {
    expect(isResolvedAnchor('Q', '(resolved) x')).toBe(true);
    expect(isResolvedAnchor('Q', '  (resolved)')).toBe(true);
    expect(isResolvedAnchor('Q', 'x (resolved)')).toBe(true);
    expect(isResolvedAnchor('Q', 'x (RESOLVED) y')).toBe(true);
    expect(isResolvedAnchor('Q', 'x resolved')).toBe(false);
    expect(isResolvedAnchor('BR', '(resolved) x')).toBe(false);
  });

  it('reports duplicates', () => {
    const md = ['- [AC-01] a', '- [AC-01] b', '- [BR-01] c', '- [AC-01] d', '- [BR-01] e'].join('\n');
    const { anchors, duplicates } = parseSpecAnchors(md);
    expect(duplicates).toEqual(['AC-01', 'BR-01']);
    expect(anchors.map((a) => a.text)).toEqual(['a', 'c']);
  });

  it('rejects single-digit numbers (AC-3)', () => {
    expect(parseSpecAnchors('- [AC-3] nope').anchors).toEqual([]);
    expect(SPEC_ANCHOR_REF_REGEX.test('AC-3')).toBe(false);
    expect(SPEC_ANCHOR_REF_REGEX.test('AC-03')).toBe(true);
  });

  it('truncates text to 500 chars and handles empty input', () => {
    const { anchors } = parseSpecAnchors(`- [AC-01] ${'x'.repeat(600)}`);
    expect(anchors[0].text).toHaveLength(500);
    expect(parseSpecAnchors('')).toEqual({ anchors: [], duplicates: [], openItems: [], malformed: [] });
    expect(parseSpecAnchors(undefined as unknown as string).anchors).toEqual([]);
  });

  it('lists near-miss anchors in definition position as malformed', () => {
    const md = [
      '- [AC-1] single digit',
      '- [ac-01] lowercase kind',
      '- [XX-01] unknown kind',
      '- [AC 01] space separator',
      '- [AC_01] underscore separator',
      '## [D-1] heading',
      '1. [Q-3] numbered question',
      '+ [AC-2] plus marker',
      '* [br-03] star marker',
      '2) [NFR-1] paren numbered',
      '- [AC-01] valid anchor',
    ].join('\n');
    const { anchors, malformed } = parseSpecAnchors(md);
    expect(anchors.map((a) => a.anchor)).toEqual(['AC-01']);
    expect(malformed).toEqual([
      { token: '[AC-1]', line: 1 },
      { token: '[ac-01]', line: 2 },
      { token: '[XX-01]', line: 3 },
      { token: '[AC 01]', line: 4 },
      { token: '[AC_01]', line: 5 },
      { token: '[D-1]', line: 6 },
      { token: '[Q-3]', line: 7 },
      { token: '[AC-2]', line: 8 },
      { token: '[br-03]', line: 9 },
      { token: '[NFR-1]', line: 10 },
    ]);
  });

  it('does not flag checkboxes, links, footnotes, markers, inline code, fences, indented code or mid-line tokens', () => {
    const md = [
      '- [ ] [AC-1]',
      '- [x] [ac-01]',
      '- [AC-1](http://x)',
      '[^1]: note',
      '[NEEDS CLARIFICATION] x',
      '- `x` [AC-1]',
      '- `[AC-1]`',
      '```',
      '- [AC-1] inside backticks',
      '```',
      '~~~',
      '- [ac-01] inside tildes',
      '~~~',
      '    - [AC-1] indented four spaces',
      'See [AC-1] mid-line',
      '- [AC-001] valid three digits',
      '- [AC01] no separator',
      '- [AC-1]: http://ref',
      '## [Step 1] Setup',
      '- [Day 2] x',
    ].join('\n');
    expect(parseSpecAnchors(md).malformed).toEqual([]);
  });

  it('keeps anchors, duplicates and openItems unchanged when malformed tokens are present', () => {
    const md = ['- [AC-01] a', '- [AC-1] near miss', '- [AC-01] dup', '- [Q-01] open?'].join('\n');
    const result = parseSpecAnchors(md);
    expect(result.anchors.map((a) => a.anchor)).toEqual(['AC-01', 'Q-01']);
    expect(result.duplicates).toEqual(['AC-01']);
    expect(result.openItems).toEqual([{ type: 'question', anchor: 'Q-01', line: 4 }]);
    expect(result.malformed).toEqual([{ token: '[AC-1]', line: 2 }]);
  });
});

describe('syncAnchors', () => {
  const existing = [
    { anchor: 'AC-01', kind: 'AC' as const, text: 'old', deprecated: false, version: 1 },
    { anchor: 'AC-02', kind: 'AC' as const, text: 'gone', deprecated: false, version: 1 },
    { anchor: 'BR-01', kind: 'BR' as const, text: 'was deprecated', deprecated: true, version: 1 },
    { anchor: 'BR-02', kind: 'BR' as const, text: 'still deprecated', deprecated: true, version: 1 },
  ];

  it('syncAnchors deprecates removed and reactivates restored', () => {
    const parsed = parseSpecAnchors(['- [AC-01] new text', '- [BR-01] back', '- [AC-03] fresh'].join('\n')).anchors;
    const plan = syncAnchors(existing, parsed, 3);
    expect(plan.upserts).toEqual([
      { anchor: 'AC-01', kind: 'AC', text: 'new text', version: 3 },
      { anchor: 'BR-01', kind: 'BR', text: 'back', version: 3 },
      { anchor: 'AC-03', kind: 'AC', text: 'fresh', version: 3 },
    ]);
    expect(plan.deprecations).toEqual(['AC-02']);
    expect(plan.reactivations).toEqual(['BR-01']);
  });

  it('never deprecates twice', () => {
    expect(syncAnchors(existing, [], 2).deprecations).toEqual(['AC-01', 'AC-02']);
  });
});
