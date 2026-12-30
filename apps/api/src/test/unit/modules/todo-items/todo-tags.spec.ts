import { normalizeTags, resolveTagWrite } from '../../../../modules/todo-items/todo-tags.js';

const tags = (n: number, prefix = 't') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe('todo tags (ALY-144.6, BR-05, D-14, AC-12)', () => {
  describe('normalizeTags', () => {
    it('trims, lower-cases and removes case-insensitive duplicates keeping the first position', () => {
      expect(normalizeTags(['  Work ', 'work', 'MCP', 'mcp ', 'Home'])).toEqual(['work', 'mcp', 'home']);
    });

    it('keeps unicode letters', () => {
      expect(normalizeTags(['Café', 'café', '日本語'])).toEqual(['café', '日本語']);
    });
  });

  describe('resolveTagWrite on create (stored = null)', () => {
    it('does not write when the request has no tags', () => {
      expect(resolveTagWrite(undefined, null)).toEqual({ write: false });
    });

    it('accepts exactly 20 tags of exactly 50 characters', () => {
      const result = resolveTagWrite(tags(20, 'x'.repeat(40)), null);
      expect(result.write && result.tags).toHaveLength(20);
      expect(resolveTagWrite(['a'.repeat(50)], null)).toEqual({ write: true, tags: ['a'.repeat(50)] });
    });

    it('stores duplicates differing only in case once, in lower case', () => {
      expect(resolveTagWrite(['Work', 'WORK', 'work'], null)).toEqual({ write: true, tags: ['work'] });
    });

    it.each([
      ['21 tags', tags(21), 'at most 20'],
      ['a 51-character tag', ['a'.repeat(51)], 'at most 50 characters'],
      ['a blank tag', ['ok', ''], 'blank'],
      ['a whitespace-only tag', ['ok', '   '], 'blank'],
    ])('rejects %s with VALIDATION_FAILED naming tags', (_label, sent, fragment) => {
      expect(() => resolveTagWrite(sent, null)).toThrow(
        expect.objectContaining({
          response: expect.objectContaining({
            code: 'VALIDATION_FAILED',
            details: { fields: [expect.objectContaining({ field: 'tags', messages: [expect.stringContaining(fragment)] })] },
          }),
        }),
      );
    });

    it('counts a 50-character tag by characters, not bytes', () => {
      expect(() => resolveTagWrite(['é'.repeat(50)], null)).not.toThrow();
      expect(() => resolveTagWrite(['é'.repeat(51)], null)).toThrow();
    });
  });

  describe('resolveTagWrite on update: only tags that change are validated (tolerance)', () => {
    const legacyOverCap = tags(25, 'Legacy');
    const legacyLong = ['L'.repeat(80), 'Mixed Case'];

    it('an update that does not send tags never fails because of legacy overflow', () => {
      expect(resolveTagWrite(undefined, legacyOverCap)).toEqual({ write: false });
    });

    it('re-sending unchanged legacy tags over the cap, too long or mixed case succeeds without rewriting them', () => {
      expect(resolveTagWrite([...legacyOverCap], legacyOverCap)).toEqual({ write: false });
      expect(resolveTagWrite([...legacyLong], legacyLong)).toEqual({ write: false });
      expect(resolveTagWrite([...legacyOverCap].reverse(), legacyOverCap)).toEqual({ write: false }); // order does not matter
    });

    it('changing a legacy list is validated: still over the cap fails, trimmed to the cap is normalized', () => {
      expect(() => resolveTagWrite([...legacyOverCap, 'one-more'], legacyOverCap)).toThrow();
      expect(() => resolveTagWrite(legacyOverCap.slice(0, 21), legacyOverCap)).toThrow();
      const trimmed = resolveTagWrite(legacyOverCap.slice(0, 20), legacyOverCap);
      expect(trimmed.write && trimmed.tags).toEqual(legacyOverCap.slice(0, 20).map((t) => t.toLowerCase()));
    });

    it('a case-only change of a stored mixed-case tag is a change and is lower-cased', () => {
      expect(resolveTagWrite(['mixed case'], ['Mixed Case'])).toEqual({ write: true, tags: ['mixed case'] });
    });

    it('clearing all tags is a valid change', () => {
      expect(resolveTagWrite([], ['a'])).toEqual({ write: true, tags: [] });
    });

    it('a duplicated multiset is not "unchanged"', () => {
      expect(resolveTagWrite(['a', 'a'], ['a'])).toEqual({ write: true, tags: ['a'] });
    });
  });
});
