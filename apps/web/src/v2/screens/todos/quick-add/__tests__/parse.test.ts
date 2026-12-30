// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  QUICK_ADD_MAX_INPUT,
  QUICK_ADD_MAX_TITLE,
  isQuickAddInputTooLong,
  isQuickAddTitleTooLong,
  parseQuickAdd,
  type QuickAddResult,
} from '../parse';
import { PARSE_CASES } from './parse.cases';
import { cpuNow } from '@/test/cpu-time';

const TODAY = '2026-10-18';

function parse(input: string, dismissed?: string[]): QuickAddResult {
  return parseQuickAdd(input, { today: TODAY, dismissed });
}

function nonSpaceChars(text: string): string {
  return [...text.replace(/\s+/g, '')].sort().join('');
}

/** Non-space characters of the input, rebuilt in order from the title's characters with each token's raw spliced at its position. */
function wordsInOrder(input: string, result: QuickAddResult): string {
  const titleChars = [...result.title.replace(/\s+/g, '')];
  let out = '';
  let used = 0;
  let consumedBefore = 0;
  for (const token of result.tokens) {
    const before = [...input.slice(0, token.start).replace(/\s+/g, '')].length;
    const take = before - consumedBefore;
    out += titleChars.slice(used, take).join('');
    used = take;
    const raw = token.raw.replace(/\s+/g, '');
    out += raw;
    consumedBefore += [...raw].length;
  }
  return out + titleChars.slice(used).join('');
}

function expectSpansConsistent(input: string, result: QuickAddResult): void {
  let previousEnd = 0;
  for (const token of result.tokens) {
    expect(input.slice(token.start, token.end)).toBe(token.raw);
    expect(token.start).toBeGreaterThanOrEqual(previousEnd);
    previousEnd = token.end;
  }
  for (const note of result.notes) {
    expect(input.slice(note.start, note.end)).toBe(note.raw);
  }
}

describe('parseQuickAdd table', () => {
  it('has at least two rows per rule', () => {
    const perRule = new Map<string, number>();
    for (const row of PARSE_CASES) perRule.set(row.rule, (perRule.get(row.rule) ?? 0) + 1);
    expect(perRule.size).toBeGreaterThanOrEqual(17);
    for (const count of perRule.values()) expect(count).toBeGreaterThanOrEqual(2);
    expect(PARSE_CASES.length).toBeGreaterThanOrEqual(120);
  });

  it.each(PARSE_CASES)('$rule: $name', (row) => {
    const result = parse(row.input, row.dismissed);
    expect(result.title).toBe(row.title);
    expect(result.priority).toBe(row.priority);
    expect(result.tags).toEqual(row.tags ?? []);
    expect(result.specKey).toBe(row.specKey);
    expect(result.scheduledFor).toBe(row.scheduledFor);
    expect(result.someday).toBe(row.someday ?? false);
    expect(result.tokens.map((t) => t.raw)).toEqual(row.tokenRaws ?? []);
    expect(result.notes.map((n) => n.reason)).toEqual(row.noteReasons ?? []);
    expectSpansConsistent(row.input, result);
  });
});

describe('parseQuickAdd tokens', () => {
  it('reports stable keys, kinds and normalised values', () => {
    const result = parse('x !High #Mcp @aly-57 #mcp');
    expect(result.tokens.map((t) => [t.key, t.kind, t.value])).toEqual([
      ['priority:!high:1', 'priority', 'high'],
      ['tag:#mcp:1', 'tag', 'Mcp'],
      ['spec:@aly-57:1', 'spec', 'ALY-57'],
      ['tag:#mcp:2', 'tag', 'mcp'],
    ]);
  });

  it('keeps the same keys when another token is dismissed', () => {
    const base = parse('x #a #b !low');
    const after = parse('x #a #b !low', ['tag:#a:1']);
    expect(after.tokens.map((t) => t.key)).toEqual(base.tokens.filter((t) => t.key !== 'tag:#a:1').map((t) => t.key));
  });

  it('accepts a Set of dismissed keys', () => {
    const result = parseQuickAdd('a !high', { today: TODAY, dismissed: new Set(['priority:!high:1']) });
    expect(result.title).toBe('a !high');
    expect(result.priority).toBeUndefined();
  });

  it('ignores unknown or stale dismissed keys and treats Set and array alike', () => {
    const input = 'a #x !high @ALY-1';
    const stale = ['tag:#gone:1', 'priority:!high:2', 'nonsense', 'tag:#x:1'];
    expect(parse(input, ['tag:#gone:1', 'nonsense'])).toEqual(parse(input));
    expect(parseQuickAdd(input, { today: TODAY, dismissed: new Set(stale) })).toEqual(parse(input, stale));
    expect(parse(input, stale).tags).toEqual([]);
  });

  it('does not mutate or depend on a previous call', () => {
    const first = parse('a #x');
    const second = parse('a #x');
    expect(second).toEqual(first);
    expect(parse('b').tags).toEqual([]);
  });
});

describe('parseQuickAdd inert strings (AC-07)', () => {
  it('returns markup and javascript: strings untouched', () => {
    const input = '<img onerror=1> javascript:alert(1) "><svg/onload=1>';
    const result = parse(input);
    expect(result.title).toBe(input);
    expect(result.tags).toEqual([]);
    expect(result.specKey).toBeUndefined();
  });

  it('keeps tag and spec values as plain strings', () => {
    const result = parse('a #ok @ALY-1');
    expect(result.tags).toEqual(['ok']);
    expect(result.specKey).toBe('ALY-1');
    expect(parse('a #<img>').tags).toEqual([]);
    expect(parse('a @javascript:alert(1)').specKey).toBeUndefined();
  });
});

describe('limits (BR-06)', () => {
  it('exports the caller limits and helpers', () => {
    expect(QUICK_ADD_MAX_INPUT).toBe(500);
    expect(QUICK_ADD_MAX_TITLE).toBe(200);
    expect(isQuickAddInputTooLong('x'.repeat(500))).toBe(false);
    expect(isQuickAddInputTooLong('x'.repeat(501))).toBe(true);
    expect(isQuickAddTitleTooLong('x'.repeat(200))).toBe(false);
    expect(isQuickAddTitleTooLong('x'.repeat(201))).toBe(true);
  });

  it('does not truncate a long input', () => {
    const input = 'w '.repeat(400) + '#end';
    const result = parse(input);
    expect(result.title.length).toBe(799);
    expect(result.tags).toEqual(['end']);
  });
});

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VOCABULARY = [
  'buy', 'milk', 'review', 'PRs', 'amanhã', 'a@b.com', 'c#', '##x', '#', '!', '@x', '@ALY-57.2', '@ALY-57', '@aly-9.',
  '!high', '!HIGH.', '!low,', '!1', '!0', '!10', '!urgent', '#mcp', '#MCP,', '#café', '#日本語', '#a_b', '#a-b', '#1',
  '#' + 'y'.repeat(31), '<img', 'onerror=1>', 'javascript:alert(1)', 'tomorrow', "tomorrow's", 'in', 'next', '3', '...', '?',
  'Tomorrow,', 'mon', 'sun', 'fri.', 'week', 'days', 'day', 'weeks', '0', '400', '15', '5th', 'nov', 'Nov.', 'may', 'mar', '30', 'feb',
  'someday', '2026-12-01', '2026-02-30', 'today',
];

describe('parseQuickAdd property: every character is accounted for (AC-05)', () => {
  it('title plus consumed tokens reproduce the input, with and without dismissals', () => {
    const random = mulberry32(148);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    for (let round = 0; round < 400; round++) {
      const count = 1 + Math.floor(random() * 16);
      const parts: string[] = [];
      for (let i = 0; i < count; i++) {
        parts.push(random() < 0.35 ? `#t${Math.floor(random() * 14)}` : pick(VOCABULARY));
      }
      const input = parts.join(random() < 0.2 ? '  \t' : ' ');

      const plain = parse(input);
      const dismissed = plain.tokens.filter(() => random() < 0.4).map((t) => t.key);
      for (const result of [plain, parse(input, dismissed)]) {
        expect(wordsInOrder(input, result)).toBe(input.replace(/\s+/g, ''));
        expect(nonSpaceChars(result.title + result.tokens.map((t) => t.raw).join(''))).toBe(nonSpaceChars(input));
        expectSpansConsistent(input, result);
        expect(result.tags.length).toBeLessThanOrEqual(10);
        for (const note of result.notes) expect(result.title).toContain(note.raw.replace(/\s+/g, ' '));
      }
      const withDismissed = parse(input, dismissed);
      for (const key of dismissed) {
        expect(withDismissed.tokens.some((t) => t.key === key)).toBe(false);
      }
    }
  });
});

describe('parseQuickAdd linear time (AC-06)', () => {
  const PIECES = ['#', '!', '@', 'in', 'next', '1', '2', '#in', '!1', '@A-1', '3 days', 'next fri', 'in 3 days', 'may 5', '15 nov', 'tomorrow', 'sun'];

  function adversarial(size: number): string {
    let out = '';
    let i = 0;
    while (out.length < size) out += PIECES[i++ % PIECES.length] + (i % 3 === 0 ? '' : ' ');
    return out.slice(0, size);
  }

  function elapsed(input: string): number {
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
      const start = cpuNow();
      parse(input);
      best = Math.min(best, cpuNow() - start);
    }
    return best;
  }

  it('keeps per-character cost flat across 20k, 100k and 200k inputs', () => {
    const builders: Record<string, (size: number) => string> = {
      mixed: adversarial,
      hashes: (n) => '#'.repeat(n),
      bangs: (n) => '!'.repeat(n),
      ats: (n) => '@'.repeat(n),
      spaced: (n) => 'in next 1 '.repeat(Math.ceil(n / 10)).slice(0, n),
      tags: (n) => '#a '.repeat(Math.ceil(n / 3)).slice(0, n),
      punctTag: (n) => '#a, '.repeat(Math.ceil(n / 4)).slice(0, n),
      punctPriority: (n) => '!high. '.repeat(Math.ceil(n / 7)).slice(0, n),
      punctSpec: (n) => '@A-1; '.repeat(Math.ceil(n / 6)).slice(0, n),
      punctMixed: (n) => 'a #a! '.repeat(Math.ceil(n / 6)).slice(0, n),
    };
    const sizes = [20000, 100000, 200000];
    parse(adversarial(100000));
    for (const [name, build] of Object.entries(builders)) {
      const perChar = sizes.map((size) => Math.max(elapsed(build(size)), 0.5) / size);
      const ratio = Math.max(...perChar) / Math.min(...perChar);
      // Linear: ratio near 1. A quadratic regression gives about 10x between 20k and 200k.
      expect(ratio, name).toBeLessThan(5);
    }
  });

  it('keeps the title of a huge input without losing characters', () => {
    const input = adversarial(100000);
    const result = parse(input);
    expect(nonSpaceChars(result.title + result.tokens.map((t) => t.raw).join(''))).toBe(nonSpaceChars(input));
  });
});

describe('parseQuickAdd throughput (NFR-01)', () => {
  it('parses a 500-character input in under 5 ms', () => {
    const input = 'review the quarterly PRs #mcp !high @ALY-57 and send notes, '.repeat(9).slice(0, 500);
    expect(input.length).toBe(500);
    for (let i = 0; i < 20; i++) parse(input);
    const runs = 50;
    const start = cpuNow();
    for (let i = 0; i < runs; i++) parse(input);
    expect((cpuNow() - start) / runs).toBeLessThan(5);
  });
});
