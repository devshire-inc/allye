import { buildHunks, diffLines, diffSpecVersions } from '../../../../../modules/specs/domain/spec-diff.js';

const v = (version: number, content: string, title = 'Title') => ({ version, title, content });

/** Applies hunks to the old text to prove they are consistent. */
function applyHunks(oldText: string, diff: ReturnType<typeof diffSpecVersions>): string {
  const oldLines = oldText === '' ? [] : oldText.split('\n');
  const out: string[] = [];
  let cursor = 0; // 0-based index into oldLines
  for (const hunk of diff.hunks) {
    const start = hunk.old_lines === 0 ? hunk.old_start : hunk.old_start - 1;
    out.push(...oldLines.slice(cursor, start));
    cursor = start;
    for (const line of hunk.lines) {
      if (line.type === 'context') {
        expect(oldLines[cursor]).toBe(line.text);
        out.push(line.text);
        cursor++;
      } else if (line.type === 'del') {
        expect(oldLines[cursor]).toBe(line.text);
        cursor++;
      } else {
        out.push(line.text);
      }
    }
  }
  out.push(...oldLines.slice(cursor));
  return out.join('\n');
}

describe('diffSpecVersions', () => {
  it('returns empty hunks for identical versions', () => {
    const diff = diffSpecVersions(v(1, 'a\nb\nc'), v(2, 'a\nb\nc'));
    expect(diff).toEqual({ from: 1, to: 2, title_changed: false, hunks: [], stats: { additions: 0, deletions: 0 } });
  });

  it('counts additions and deletions', () => {
    const diff = diffSpecVersions(v(1, 'a\nb\nc\nd'), v(2, 'a\nB\nc\nd\ne'));
    expect(diff.stats).toEqual({ additions: 2, deletions: 1 });
    expect(diff.hunks).toEqual([
      {
        old_start: 1,
        old_lines: 4,
        new_start: 1,
        new_lines: 5,
        lines: [
          { type: 'context', text: 'a' },
          { type: 'del', text: 'b' },
          { type: 'add', text: 'B' },
          { type: 'context', text: 'c' },
          { type: 'context', text: 'd' },
          { type: 'add', text: 'e' },
        ],
      },
    ]);
  });

  it('flags title change', () => {
    const diff = diffSpecVersions(v(1, 'x', 'Old'), v(3, 'x', 'New'));
    expect(diff).toMatchObject({ from: 1, to: 3, title_changed: true, title: { from: 'Old', to: 'New' }, hunks: [] });
  });

  it('splits distant changes into separate hunks with 3 context lines', () => {
    const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    const changed = [...base];
    changed[1] = 'changed 2';
    changed[17] = 'changed 18';
    const diff = diffSpecVersions(v(1, base.join('\n')), v(2, changed.join('\n')));
    expect(diff.hunks).toHaveLength(2);
    expect(diff.hunks[0]).toMatchObject({ old_start: 1, old_lines: 5, new_start: 1, new_lines: 5 });
    expect(diff.hunks[1]).toMatchObject({ old_start: 15, old_lines: 6, new_start: 15, new_lines: 6 });
    expect(applyHunks(base.join('\n'), diff)).toBe(changed.join('\n'));
  });

  it('handles empty sides', () => {
    const added = diffSpecVersions(v(1, ''), v(2, 'a\nb'));
    expect(added.hunks).toEqual([
      { old_start: 0, old_lines: 0, new_start: 1, new_lines: 2, lines: [{ type: 'add', text: 'a' }, { type: 'add', text: 'b' }] },
    ]);
    const removed = diffSpecVersions(v(1, 'a\nb\n'), v(2, ''));
    expect(removed.hunks).toEqual([
      { old_start: 1, old_lines: 2, new_start: 0, new_lines: 0, lines: [{ type: 'del', text: 'a' }, { type: 'del', text: 'b' }] },
    ]);
  });

  it('produces hunks that rebuild the new text (randomized)', () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let round = 0; round < 50; round++) {
      const a = Array.from({ length: Math.floor(rand() * 30) }, () => `l${Math.floor(rand() * 8)}`);
      const b = a.filter(() => rand() > 0.2).flatMap((line) => (rand() > 0.8 ? [line, `n${Math.floor(rand() * 8)}`] : [line]));
      const diff = diffSpecVersions(v(1, a.join('\n')), v(2, b.join('\n')));
      expect(applyHunks(a.join('\n'), diff)).toBe(b.join('\n'));
      expect(diff.stats.additions - diff.stats.deletions).toBe(b.length - a.length);
    }
  });

  it('falls back to a coarse block above the edit-distance cap', () => {
    const ops = diffLines('a\nb\nc', 'x\ny\nz', 1);
    expect(ops.map((op) => op.type)).toEqual(['del', 'del', 'del', 'add', 'add', 'add']);
    expect(buildHunks([])).toEqual([]);
  });

  it('normalizes CRLF', () => {
    expect(diffSpecVersions(v(1, 'a\r\nb'), v(2, 'a\nb')).hunks).toEqual([]);
  });
});
