// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import { matchDate } from '../dates';
import type { DateMatch, QuickAddWord } from '../parse';
import { cpuNow } from '@/test/cpu-time';

const TRAILING = '.,;:!?)]}>"\'…';

/** Splits on single spaces; mirrors the parser's word shape (trailing punctuation excluded from coreLength). */
function toWords(text: string): QuickAddWord[] {
  const words: QuickAddWord[] = [];
  let start = 0;
  for (const part of text.split(' ')) {
    if (part !== '') {
      let core = part.length;
      while (core > 0 && TRAILING.includes(part[core - 1])) core--;
      words.push({ start, end: start + part.length, text: part, coreLength: core });
    }
    start += part.length + 1;
  }
  return words;
}

function run(text: string, today = '2026-10-18'): DateMatch | null {
  return matchDate(toWords(text), 0, today);
}

function dateOf(text: string, today = '2026-10-18'): string | undefined {
  const match = run(text, today);
  return match?.type === 'date' ? match.scheduledFor : undefined;
}

describe('matchDate grammar (today = 2026-10-18, a Sunday)', () => {
  const rows: Array<[string, string, number]> = [
    ['today', '2026-10-18', 1],
    ['Today', '2026-10-18', 1],
    ['tomorrow', '2026-10-19', 1],
    ['TOMORROW,', '2026-10-19', 1],
    ['mon', '2026-10-19', 1],
    ['monday', '2026-10-19', 1],
    ['tue', '2026-10-20', 1],
    ['Wednesday', '2026-10-21', 1],
    ['thu', '2026-10-22', 1],
    ['friday.', '2026-10-23', 1],
    ['sat', '2026-10-24', 1],
    ['sun', '2026-10-25', 1],
    ['sunday', '2026-10-25', 1],
    ['next week', '2026-10-19', 2],
    ['Next Week.', '2026-10-19', 2],
    ['next mon', '2026-10-19', 2],
    ['next fri', '2026-10-23', 2],
    ['next sunday', '2026-10-25', 2],
    ['in 1 day', '2026-10-19', 3],
    ['in 3 days', '2026-10-21', 3],
    ['In 365 Days', '2027-10-18', 3],
    ['in 1 week', '2026-10-25', 3],
    ['in 2 weeks', '2026-11-01', 3],
    ['in 52 weeks.', '2027-10-17', 3],
    ['15 nov', '2026-11-15', 2],
    ['15 November', '2026-11-15', 2],
    ['nov 15', '2026-11-15', 2],
    ['nov 15th.', '2026-11-15', 2],
    ['sept 9', '2027-09-09', 2],
    ['march 3rd', '2027-03-03', 2],
    ['5th oct', '2027-10-05', 2],
    ['18 oct', '2026-10-18', 2],
    ['17 oct', '2027-10-17', 2],
    ['31 dec', '2026-12-31', 2],
    ['2 jan', '2027-01-02', 2],
    ['1st dec', '2026-12-01', 2],
    ['22nd december', '2026-12-22', 2],
    ['may 5', '2027-05-05', 2],
    ['5 may', '2027-05-05', 2],
    ['mar 3', '2027-03-03', 2],
    ['sep 20', '2027-09-20', 2],
    ['2026-12-01', '2026-12-01', 1],
    ['2020-01-01', '2020-01-01', 1],
    ['2026-12-01,', '2026-12-01', 1],
  ];
  it.each(rows)('%s -> %s (%i words)', (text, iso, count) => {
    expect(run(text)).toEqual({ type: 'date', wordCount: count, scheduledFor: iso });
  });

  it('matches someday', () => {
    expect(run('someday')).toEqual({ type: 'someday', wordCount: 1 });
    expect(run('Someday.')).toEqual({ type: 'someday', wordCount: 1 });
  });

  const literal = [
    "tomorrow's", 'tomorrows', 'tomorrow-ish', 'mar', 'may', 'sep', 'march', 'sun 5', 'mon 15th', 'next', 'next month',
    'next, week', 'in', 'in 3', 'in 3 fortnights', 'in three days', 'in 3, days', 'in a week', 'nov', 'nov x', 'nov 2026',
    '15', '15 foo', '15, nov', '2026-1-5', '2026-10-1', '20261001', '2026/10/01', 'amanhã', '!tomorrow', '#mon', '@sat',
    'nov !15', 'in !3 days', 'next #fri', '', 'sundayx', 'xtoday',
  ];
  it.each(literal)('%j is not a date', (text) => {
    expect(run(text)).toBeNull();
  });

  const invalid: Array<[string, 'invalid-date' | 'out-of-range-date', number]> = [
    ['in 0 days', 'out-of-range-date', 3],
    ['in 400 days', 'out-of-range-date', 3],
    ['in 366 days', 'out-of-range-date', 3],
    ['in 0 weeks', 'out-of-range-date', 3],
    ['in 53 weeks', 'out-of-range-date', 3],
    ['in 1234567 days', 'out-of-range-date', 3],
    ['32 nov', 'invalid-date', 2],
    ['nov 32', 'invalid-date', 2],
    ['0 jan', 'invalid-date', 2],
    ['feb 30', 'invalid-date', 2],
    ['31 apr', 'invalid-date', 2],
    ['29 feb', 'invalid-date', 2],
    ['2026-02-30', 'invalid-date', 1],
    ['2026-13-01', 'invalid-date', 1],
    ['2026-00-10', 'invalid-date', 1],
    ['0000-01-01', 'invalid-date', 1],
  ];
  it.each(invalid)('%s is %s', (text, reason, count) => {
    expect(run(text)).toEqual({ type: 'invalid', wordCount: count, reason });
  });

  it('reads only inside the window and only from the start index', () => {
    const words = toWords('call mom next fri please');
    expect(matchDate(words, 0, '2026-10-18')).toBeNull();
    expect(matchDate(words, 2, '2026-10-18')).toEqual({ type: 'date', wordCount: 2, scheduledFor: '2026-10-23' });
    expect(matchDate(toWords('x next'), 1, '2026-10-18')).toBeNull();
    expect(matchDate(toWords('x in 3'), 1, '2026-10-18')).toBeNull();
  });

  it('returns null for an invalid today', () => {
    expect(run('tomorrow', 'nonsense')).toBeNull();
    expect(run('tomorrow', '2026-02-30')).toBeNull();
  });
});

describe('matchDate calendar arithmetic', () => {
  it('leap day matrix', () => {
    expect(dateOf('29 feb', '2027-10-18')).toBe('2028-02-29');
    expect(dateOf('feb 29', '2027-03-01')).toBe('2028-02-29');
    expect(dateOf('29 feb', '2028-01-10')).toBe('2028-02-29');
    expect(dateOf('29 feb', '2028-02-29')).toBe('2028-02-29');
    expect(run('29 feb', '2027-01-10')).toEqual({ type: 'invalid', wordCount: 2, reason: 'invalid-date' });
    expect(run('feb 29', '2026-10-18')).toEqual({ type: 'invalid', wordCount: 2, reason: 'invalid-date' });
    expect(run('29 feb', '2028-03-01')).toEqual({ type: 'invalid', wordCount: 2, reason: 'invalid-date' });
    expect(dateOf('2028-02-29')).toBe('2028-02-29');
    expect(run('2027-02-29')).toEqual({ type: 'invalid', wordCount: 1, reason: 'invalid-date' });
    expect(run('2100-02-29')).toEqual({ type: 'invalid', wordCount: 1, reason: 'invalid-date' });
    expect(dateOf('2000-02-29')).toBe('2000-02-29');
  });

  it('month boundaries', () => {
    expect(dateOf('in 1 day', '2026-01-31')).toBe('2026-02-01');
    expect(dateOf('in 1 day', '2028-02-28')).toBe('2028-02-29');
    expect(dateOf('in 2 days', '2028-02-28')).toBe('2028-03-01');
    expect(dateOf('in 1 day', '2027-02-28')).toBe('2027-03-01');
    expect(dateOf('tomorrow', '2026-04-30')).toBe('2026-05-01');
    expect(dateOf('in 1 week', '2026-02-25')).toBe('2026-03-04');
    expect(dateOf('30 apr', '2026-04-30')).toBe('2026-04-30');
    expect(dateOf('29 apr', '2026-04-30')).toBe('2027-04-29');
    expect(dateOf('in 365 days', '2028-01-01')).toBe('2028-12-31');
  });

  it('year boundary run (today = 2026-12-30, a Wednesday)', () => {
    const today = '2026-12-30';
    expect(dateOf('2 jan', today)).toBe('2027-01-02');
    expect(dateOf('jan 2', today)).toBe('2027-01-02');
    expect(dateOf('mon', today)).toBe('2027-01-04');
    expect(dateOf('wed', today)).toBe('2027-01-06');
    expect(dateOf('in 3 days', today)).toBe('2027-01-02');
    expect(dateOf('next week', today)).toBe('2027-01-04');
    expect(dateOf('next fri', today)).toBe('2027-01-08');
    expect(dateOf('tomorrow', today)).toBe('2026-12-31');
    expect(dateOf('dec 30', today)).toBe('2026-12-30');
    expect(dateOf('dec 29', today)).toBe('2027-12-29');
  });

  it('next weekday never returns today and next <weekday> is in the next ISO week', () => {
    const base = Date.UTC(2026, 9, 12);
    const names = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    for (let offset = 0; offset < 7; offset++) {
      const todayDate = new Date(base + offset * 86400000);
      const today = todayDate.toISOString().slice(0, 10);
      for (let target = 0; target < 7; target++) {
        const plain = dateOf(names[target], today)!;
        const delta = (Date.parse(plain) - todayDate.getTime()) / 86400000;
        expect(delta).toBeGreaterThanOrEqual(1);
        expect(delta).toBeLessThanOrEqual(7);
        expect(new Date(Date.parse(plain)).getUTCDay()).toBe((target + 1) % 7);
        const next = dateOf(`next ${names[target]}`, today)!;
        // Monday of the following ISO week plus the target offset.
        const mondayThisWeek = base;
        const nextWeekMonday = mondayThisWeek + 7 * 86400000;
        expect(Date.parse(next)).toBe(nextWeekMonday + target * 86400000);
      }
      const nextWeek = dateOf('next week', today)!;
      expect(new Date(Date.parse(nextWeek)).getUTCDay()).toBe(1);
      expect(Date.parse(nextWeek)).toBeGreaterThan(todayDate.getTime());
    }
  });

  it('keeps years below 1000 and above 9999 sane', () => {
    expect(dateOf('0999-12-31')).toBe('0999-12-31');
    expect(run('in 365 days', '9999-12-31')).toEqual({ type: 'invalid', wordCount: 3, reason: 'out-of-range-date' });
  });
});

describe('matchDate contract', () => {
  function mulberry32(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const VOCAB = [
    'in', 'next', 'week', 'weeks', 'day', 'days', 'mon', 'sun', 'may', 'nov', '15', '5th', '0', '400', '2026-10-01', 'today',
    'tomorrow', 'someday', 'x', '!high', '#a', '@A-1', 'in,', 'next.', '3,', 'nov.', 'amanhã', 'feb', '30', '29',
  ];

  it('always returns a wordCount in 1..4 inside the window, over clean words only', () => {
    const random = mulberry32(3);
    let matches = 0;
    for (let round = 0; round < 4000; round++) {
      const count = 1 + Math.floor(random() * 6);
      const text = Array.from({ length: count }, () => VOCAB[Math.floor(random() * VOCAB.length)]).join(' ');
      const words = toWords(text);
      for (let i = 0; i < words.length; i++) {
        const first = words[i].text[0];
        if (first === '!' || first === '#' || first === '@') continue;
        const match = matchDate(words, i, '2026-10-18');
        if (match === null) continue;
        matches++;
        expect(match.wordCount).toBeGreaterThanOrEqual(1);
        expect(match.wordCount).toBeLessThanOrEqual(4);
        expect(match.wordCount).toBeLessThanOrEqual(words.length - i);
        for (let k = 0; k < match.wordCount; k++) {
          const word = words[i + k];
          expect('!#@').not.toContain(word.text[0]);
          if (k < match.wordCount - 1) expect(word.coreLength).toBe(word.text.length);
        }
      }
    }
    expect(matches).toBeGreaterThan(200);
  });

  it('stays fast on very long words', () => {
    const word = 'a'.repeat(200000);
    const start = cpuNow();
    expect(matchDate(toWords(`${word} ${word} ${word}`), 0, '2026-10-18')).toBeNull();
    expect(cpuNow() - start).toBeLessThan(50);
  });
});

describe('parser rejects matcher contract violations in dev', () => {
  afterEach(() => {
    vi.doUnmock('../dates');
    vi.resetModules();
  });

  async function parseWithMatcher(wordCount: number): Promise<() => unknown> {
    vi.resetModules();
    vi.doMock('../dates', () => ({ matchDate: () => ({ type: 'date', wordCount, scheduledFor: '2026-10-19' }) }));
    const { parseQuickAdd } = await import('../parse');
    return () => parseQuickAdd('go now', { today: '2026-10-18' });
  }

  it.each([0, 5, -1])('throws for wordCount %i', async (count) => {
    expect(await parseWithMatcher(count)).toThrow(/wordCount/);
  });

  it('throws when wordCount exceeds the remaining words', async () => {
    vi.resetModules();
    vi.doMock('../dates', () => ({ matchDate: () => ({ type: 'date', wordCount: 3, scheduledFor: '2026-10-19' }) }));
    const { parseQuickAdd } = await import('../parse');
    expect(() => parseQuickAdd('go now', { today: '2026-10-18' })).toThrow(/wordCount/);
  });

  it('accepts a valid wordCount', async () => {
    expect((await parseWithMatcher(1))()).toMatchObject({ scheduledFor: '2026-10-19', title: 'now' });
  });
});
