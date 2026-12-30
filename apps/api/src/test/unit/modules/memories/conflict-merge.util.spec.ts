import {
  appendDatedUpdate,
  mergeDatedUpdate,
} from '../../../../modules/memories/conflict-merge.util';
import { MEMORY_CONTENT_CAP } from '../../../../modules/memories/domain/limits';
import { codePointLength } from '../../../../modules/memories/domain/normalize';

describe('appendDatedUpdate()', () => {
  it('preserves the old content verbatim and appends the new content in a dated section', () => {
    const merged = appendDatedUpdate(
      'Original decision: use Postgres.',
      'We also enabled pgvector.',
      new Date('2026-07-02T15:30:00Z'),
    );

    expect(merged.startsWith('Original decision: use Postgres.')).toBe(true);
    expect(merged).toContain('**Update (2026-07-02)**: We also enabled pgvector.');
    expect(merged).toContain('\n\n---\n');
  });

  it('defaults to the current date when none is given', () => {
    const merged = appendDatedUpdate('old', 'new');

    expect(merged).toMatch(/\*\*Update \(\d{4}-\d{2}-\d{2}\)\*\*: new$/);
  });
});

describe('mergeDatedUpdate() (ALY-36.7: containment -> cap -> merge)', () => {
  const d1 = new Date('2026-07-02T00:00:00Z');
  const d2 = new Date('2026-07-03T00:00:00Z');
  const HEADER_LEN = '\n\n---\n**Update (2026-07-02)**: '.length;

  it('merges: full existing content kept, addendum appended in a dated section', () => {
    const r = mergeDatedUpdate('base text', 'new fact', d1);
    expect(r).toEqual({
      kind: 'merged',
      content: 'base text\n\n---\n**Update (2026-07-02)**: new fact',
    });
  });

  describe('containment (AC-12 first, AC-13)', () => {
    it('is contained when the normalized addendum is in the base text', () => {
      expect(mergeDatedUpdate('The  sky\r\nis blue today', 'sky is   blue', d1).kind).toBe('contained');
    });

    it('is contained across NFKC differences', () => {
      expect(mergeDatedUpdate('The ABC fact is stored here', 'ＡＢＣ fact is', d1).kind).toBe('contained');
    });

    it('retry of A right after A is a noop (compared on the body, never the dated header)', () => {
      const a = mergeDatedUpdate('base', 'fact A', d1);
      if (a.kind !== 'merged') throw new Error('expected merged');
      // retry on another day: header differs, body equal
      expect(mergeDatedUpdate(a.content, 'fact A', d2).kind).toBe('contained');
      // CRLF / spacing variant of the same body
      expect(mergeDatedUpdate(a.content, '  fact   A\r\n', d2).kind).toBe('contained');
    });

    it('A, B, then A again appends a NEW section', () => {
      const a = mergeDatedUpdate('base', 'fact A', d1);
      if (a.kind !== 'merged') throw new Error('expected merged');
      const b = mergeDatedUpdate(a.content, 'fact B', d1);
      if (b.kind !== 'merged') throw new Error('expected merged');
      const again = mergeDatedUpdate(b.content, 'fact A', d2);
      expect(again.kind).toBe('merged');
      if (again.kind === 'merged') {
        expect(again.content.endsWith('**Update (2026-07-03)**: fact A')).toBe(true);
        expect(again.content.startsWith(b.content)).toBe(true);
      }
    });

    it('the header literal never counts as addendum content', () => {
      const a = mergeDatedUpdate('base', 'fact A', d1);
      if (a.kind !== 'merged') throw new Error('expected merged');
      expect(mergeDatedUpdate(a.content, 'Update (2026-07-02)', d2).kind).toBe('merged');
    });

    it('a base text that contains the header literal does not break the merge', () => {
      const base = 'intro\n\n---\n**Update (2020-01-01)**: pasted section';
      expect(mergeDatedUpdate(base, 'other', d1).kind).toBe('merged');
      expect(mergeDatedUpdate(base, 'pasted section', d1).kind).toBe('contained');
    });

    describe('base containment needs substance and word boundaries (user decision)', () => {
      const longBase = 'We use Redis for caching and version 25 of the client, no exceptions at all.';

      it('a short word inside a long base appends a section', () => {
        for (const short of ['no', 'v2', 'Redis', '5', 'caching']) {
          expect(mergeDatedUpdate(longBase, short, d1).kind).toBe('merged');
        }
      });

      it('a 3-word phrase contained at word boundaries is a noop', () => {
        expect(mergeDatedUpdate(longBase, 'for caching and', d1).kind).toBe('contained');
      });

      it('a 20-character single token contained at boundaries is a noop', () => {
        const token = 'abcdefghijklmnopqrst';
        expect(token).toHaveLength(20);
        expect(mergeDatedUpdate(`prefix, ${token}. suffix`, token, d1).kind).toBe('contained');
        expect(mergeDatedUpdate(`prefix, ${token.slice(0, 19)}. suffix`, token.slice(0, 19), d1).kind).toBe('merged');
      });

      it('an unbounded match (tail of a longer word) appends', () => {
        expect(mergeDatedUpdate('the superlongwordhere is fine', 'longwordhere is', d1).kind).toBe('merged');
        expect(mergeDatedUpdate('the abcdefghijklmnopqrstuvw tail', 'abcdefghijklmnopqrst', d1).kind).toBe('merged');
      });

      it('a bounded second occurrence after an unbounded first is a noop', () => {
        expect(mergeDatedUpdate('xred fox runs, then a red fox runs', 'red fox runs', d1).kind).toBe('contained');
      });

      it('A, A is still a noop through the last-section check even when A is one short word', () => {
        const a = mergeDatedUpdate(longBase, 'no', d1);
        if (a.kind !== 'merged') throw new Error('expected merged');
        expect(mergeDatedUpdate(a.content, 'no', d2).kind).toBe('contained');
        const b = mergeDatedUpdate(a.content, 'v2', d1);
        if (b.kind !== 'merged') throw new Error('expected merged');
        expect(mergeDatedUpdate(b.content, 'no', d2).kind).toBe('merged'); // A, B, A
      });

      it('an empty or whitespace-only addendum is a noop (nothing to store)', () => {
        expect(mergeDatedUpdate(longBase, '', d1).kind).toBe('contained');
        expect(mergeDatedUpdate(longBase, ' \r\n\t ', d1).kind).toBe('contained');
      });
    });

    it('containment wins over the cap: a full row with a contained addendum is a noop', () => {
      const existing = 'a'.repeat(MEMORY_CONTENT_CAP - 16) + ' one two three four';
      expect(mergeDatedUpdate(existing, 'one two three', d1).kind).toBe('contained');
    });
  });

  describe('cap (AC-12): code points, inclusive, whole result including the header', () => {
    const addendum = 'add';
    const build = (total: number, fill: string) => {
      // total code points of the merged result
      const existingLen = total - HEADER_LEN - addendum.length;
      return fill.repeat(existingLen);
    };

    it.each([
      ['9999', 9999, 'merged'],
      ['10000', 10000, 'merged'],
      ['10001', 10001, 'over_cap'],
    ] as const)('%s ASCII code points -> %s', (_n, total, kind) => {
      const r = mergeDatedUpdate(build(total, 'a'), addendum, d1);
      expect(r.kind).toBe(kind);
      if (r.kind === 'merged') expect(codePointLength(r.content)).toBe(total);
    });

    it.each([
      ['9999', 9999, 'merged'],
      ['10000', 10000, 'merged'],
      ['10001', 10001, 'over_cap'],
    ] as const)('%s with astral characters (1 code point, 2 UTF-16 units) -> %s', (_n, total, kind) => {
      const existing = build(total, '\u{1F600}');
      const r = mergeDatedUpdate(existing, addendum, d1);
      expect(r.kind).toBe(kind);
      if (r.kind === 'merged') {
        expect(codePointLength(r.content)).toBe(total);
        expect(r.content.length).toBeGreaterThan(total); // UTF-16 units exceed the cap, still accepted
      }
    });

    it('an existing row already at or over the cap is over_cap', () => {
      expect(mergeDatedUpdate('a'.repeat(MEMORY_CONTENT_CAP), 'x', d1).kind).toBe('over_cap');
      expect(mergeDatedUpdate('a'.repeat(MEMORY_CONTENT_CAP + 5), 'x', d1).kind).toBe('over_cap');
    });
  });
});
