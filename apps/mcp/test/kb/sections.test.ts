import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { outlineOf, READ_CAP, truncateMarkdown } from '../../src/kb/sections.ts';

const corpus: { documents: { id: string; markdown: string }[] } = JSON.parse(
  readFileSync(new URL('../../../mcp-py/tests/fixtures/kb/markdown-corpus.json', import.meta.url), 'utf8'),
);
const length = (text: string): number => [...text].length;

describe('where long page text is cut', () => {
  it('keeps text that fits, counting an emoji as one character', () => {
    expect(truncateMarkdown('a'.repeat(READ_CAP))).toBeUndefined();
    expect(truncateMarkdown('😀'.repeat(READ_CAP))).toBeUndefined();
    expect(length(truncateMarkdown('😀'.repeat(READ_CAP + 1)) ?? '')).toBe(READ_CAP);
  });

  it('cuts before a heading, not before one inside a code block', () => {
    const start = '# One\n' + 'line\n'.repeat(5000);
    expect(truncateMarkdown(`${start}## Two\n${'x'.repeat(READ_CAP)}`)).toBe(start);
    expect(truncateMarkdown(`${start}\`\`\`\n# no heading\n\`\`\`\n${'x'.repeat(READ_CAP)}`)).toBe(
      `${start}\`\`\`\n# no heading\n\`\`\`\n`,
    );
  });

  it('ignores a line end that would drop most of the room', () => {
    expect(length(truncateMarkdown(`a\n${'x'.repeat(50_000)}`) ?? '')).toBe(READ_CAP);
  });

  it.each([
    ['a letter with a mark', 'e\u0301'],
    ['a flag', '🇧🇷'],
    ['a skin tone', '👍🏽'],
    ['a family', '👨\u200d👩\u200d👧'],
    ['a tag sequence', '🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}'],
  ])('never splits %s', (_name, unit) => {
    for (const prefix of ['', 'x']) {
      const shown = truncateMarkdown(prefix + unit.repeat(READ_CAP)) ?? '';
      expect(length(shown)).toBeLessThanOrEqual(READ_CAP);
      const body = shown.slice(prefix.length);
      expect(body).toBe(unit.repeat(body.length / unit.length));
    }
  });

  it.each(corpus.documents)('gives a start of the shared document $id', ({ markdown }) => {
    const cap = Math.max(1, Math.floor(length(markdown) / 2));
    const shown = truncateMarkdown(markdown, cap) ?? '';
    expect(markdown.startsWith(shown)).toBe(true);
    expect(length(shown)).toBeLessThanOrEqual(cap);
    expect(truncateMarkdown(markdown, length(markdown))).toBeUndefined();
  });
});

it('stops an outline at its limits and keeps each path whole', () => {
  const headings = Array.from({ length: 600 }, (_, n) => ({ path: [`H${n}`], level: 1, index: 0, other: 1 }));
  const short = outlineOf(headings, () => 1);
  expect(short.entries).toHaveLength(500);
  expect(short.complete).toBe(false);
  expect(outlineOf(headings, () => 3000).entries).toEqual([
    { path: ['H0'], level: 1, index: 0 },
    { path: ['H1'], level: 1, index: 0 },
  ]);
  expect(outlineOf([null, { path: ['A'] }], () => 1)).toEqual({
    entries: [{ path: ['A'], level: null, index: null }],
    complete: true,
  });
});
