import { Prisma } from '@prisma/client';
import {
  BUCKET_CLAUSES,
  bucketsOf,
  buildViewCountsQuery,
  buildViewListQuery,
  escapeLike,
  KeyDef,
  keysetDisjuncts,
  keysFor,
  localDayWindow,
  resolveUtcOffset,
  resolveViewDay,
  TODO_BUCKETS,
  TodoBucket,
  TodoViewSort,
  OPEN_SORTS,
} from '../../../../modules/todo-items/todo-view-query.js';
import { CursorValue, encodeCursor } from '../../../../modules/todo-items/todo-cursor.js';
import { buildTodayFixture, TODAY } from './todo-test-helpers.js';

/** Pure query builder of the todo views (ALY-145 D-03, D-04, D-09; AC-01..AC-04). */
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = new Date('2026-10-18T12:00:00Z');
const fieldsOf = (e: any) => e.getResponse().details.fields.map((f: any) => f.field);
/** The value bound to the `$n` captured by group 1 of `re` in the Postgres text of `q`. */
const boundAt = (q: Prisma.Sql, re: RegExp) => q.values[Number(re.exec(q.text)![1]) - 1];
/** The values bound to every `user_id = $n` predicate of the statement. */
const ownerValues = (q: Prisma.Sql) => [...q.text.matchAll(/\b[tc]\.user_id = \$(\d+)/g)].map((m) => q.values[Number(m[1]) - 1]);

describe('today and utc_offset (BR-09, AC-02)', () => {
  it('accepts the UTC date and 2 days either side', () => {
    for (const d of ['2026-10-16', '2026-10-17', '2026-10-18', '2026-10-19', '2026-10-20']) expect(resolveViewDay(d, NOW)).toBe(d);
  });

  it.each([undefined, null, '', '2026-02-30', '2026-10-21', '2026-10-15', '18-10-2026', '2026-10-18T00:00:00Z', ['2026-10-18'], { a: 1 }, 20261018])(
    'rejects today = %p with the exact message',
    (today) => {
      try {
        resolveViewDay(today, NOW);
        throw new Error('no error');
      } catch (e: any) {
        expect(e.getStatus()).toBe(400);
        expect(e.getResponse().code).toBe('VALIDATION_FAILED');
        expect(e.getResponse().message).toContain('today must be a real date within 2 days of now, as YYYY-MM-DD');
      }
    },
  );

  it.each([undefined, null])('no utc_offset (%p) leaves closed_today null', (v) => expect(resolveUtcOffset(v)).toBeNull());
  it.each([-840, -180, 0, 330, 840])('accepts %p', (v) => expect(resolveUtcOffset(v)).toBe(v));
  it.each([-841, 841, 1.5, NaN, '60', [60], 'abc'])('rejects %p', (v) => {
    expect(() => resolveUtcOffset(v)).toThrow();
  });

  it('local day starts at 00:00Z minus the offset and lasts 24h (minutes EAST of UTC)', () => {
    expect(localDayWindow('2026-10-18', -180)).toEqual({ start: '2026-10-18T03:00:00.000Z', end: '2026-10-19T03:00:00.000Z' });
    expect(localDayWindow('2026-10-18', 330)).toEqual({ start: '2026-10-17T18:30:00.000Z', end: '2026-10-18T18:30:00.000Z' });
  });

  it('counts query: -180 puts 02:30Z outside and 03:30Z inside the bound window; no offset gives NULL', () => {
    const q = buildViewCountsQuery('user-a', TODAY, -180);
    const start = boundAt(q, /closed_at >= \$(\d+)::timestamp AND t\.closed_at < \$\d+::timestamp/) as string;
    const end = boundAt(q, /closed_at >= \$\d+::timestamp AND t\.closed_at < \$(\d+)::timestamp/) as string;
    const inWindow = (iso: string) => iso >= start && iso < end;
    expect(inWindow('2026-10-18T02:30:00.000Z')).toBe(false);
    expect(inWindow('2026-10-18T03:30:00.000Z')).toBe(true);
    expect(q.text).toMatch(/closed_at >= \$\d+::timestamp AND t\.closed_at < \$\d+::timestamp/);
    expect(buildViewCountsQuery('user-a', TODAY, null).text).toContain('NULL::int AS closed_today');
  });
});

describe('bucket predicates (D-03, BR-02, AC-01)', () => {
  const dayRow = (status: string, scheduled: string | null) => ({ status, scheduled_for: scheduled ? new Date(`${scheduled}T00:00:00Z`) : null });

  it('classifies the AC-01 fixture', () => {
    const rows: Array<{ id: string; status: string; scheduled_for: Date | null }> = buildTodayFixture('user-a').map((r) => ({
      id: r.id,
      status: r.status,
      scheduled_for: r.due_date,
    }));
    const bucketOf = (key: string) => bucketsOf(rows.find((r) => r.id === `user-a-${key}`)!, TODAY);
    for (const k of ['pending-old', 'pending-yesterday', 'pending-today', 'progress-none', 'progress-past', 'progress-future']) {
      expect(bucketOf(k)).toEqual(['today']);
    }
    expect(bucketOf('pending-tomorrow')).toEqual(['upcoming']);
    expect(bucketOf('pending-none')).toEqual(['someday']);
    expect(bucketOf('completed-future')).toEqual(['logbook']);
    expect(bucketOf('cancelled-future')).toEqual(['logbook']);
  });

  it('property: for any status and date, across many injected todays, a todo is in exactly one bucket', () => {
    let seed = 12345;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    const statuses = ['pending', 'in_progress', 'completed', 'cancelled'];
    const owned = Array.from({ length: 400 }, (_, i) => ({
      id: `r${i}`,
      ...dayRow(statuses[rnd(4)], rnd(5) === 0 ? null : `2026-${String(1 + rnd(12)).padStart(2, '0')}-${String(1 + rnd(28)).padStart(2, '0')}`),
    }));
    for (const today of ['2026-01-01', '2026-02-28', '2026-06-15', '2026-10-18', '2026-12-31']) {
      const lists = Object.fromEntries(TODO_BUCKETS.map((b) => [b, owned.filter((r) => bucketsOf(r, today).includes(b)).map((r) => r.id)]));
      const union = TODO_BUCKETS.flatMap((b) => lists[b]);
      expect(union.length).toBe(owned.length);
      expect(new Set(union)).toEqual(new Set(owned.map((r) => r.id)));
    }
  });

  it('the SQL of the four buckets comes from the same clause data', () => {
    expect(Object.keys(BUCKET_CLAUSES)).toEqual([...TODO_BUCKETS]);
    const q = buildViewListQuery('user-a', { bucket: 'today', today: TODAY }).query;
    expect(q.text).toContain("t.status::text IN ('in_progress')");
    expect(boundAt(q, /t\.status::text IN \('pending'\) AND t\.scheduled_for <= \$(\d+)::date/)).toBe(TODAY);
  });
});

describe('list query is parameterized and scoped (BR-01, AC-04)', () => {
  const hostile = {
    q: "x'; DROP TABLE todo_items;-- %_\\",
    tag: "T'AG\") OR 1=1 --",
    category: "c'; SELECT 1;--",
  };

  const allCombos: Array<[TodoBucket, TodoViewSort]> = [
    ...(['today', 'upcoming', 'someday'] as TodoBucket[]).flatMap((b) => OPEN_SORTS.map((s) => [b, s] as [TodoBucket, TodoViewSort])),
    ['logbook', 'closed_at'],
  ];

  it.each(allCombos)('%s / %s: every user_id bound to the caller, ORDER BY from constants, no unused or missing parameter', (bucket, sort) => {
    const q = buildViewListQuery('user-a', { bucket, today: TODAY, sort, limit: 7, filters: { ...hostile, priority: 'high' } }).query;
    expect(q.text).toMatch(/ WHERE t\.user_id = \$\d+ AND /);
    expect(ownerValues(q)).toEqual(['user-a', 'user-a', 'user-a']);
    const orderBy = /ORDER BY (.+) LIMIT/.exec(q.text)![1];
    expect(orderBy).not.toMatch(/\$\d/);
    expect(orderBy.split(', ').every((c) => / (ASC|DESC) NULLS LAST$/.test(c))).toBe(true);
    expect(orderBy.split(', ').length).toBe(keysFor(bucket, sort).length);
    // user text never reaches the SQL text, only the parameters
    for (const text of [hostile.q, hostile.tag, hostile.category, 'DROP TABLE', 'OR 1=1']) expect(q.text).not.toContain(text);
    expect(q.values).toEqual(expect.arrayContaining([`%${escapeLike(hostile.q)}%`, hostile.tag, hostile.category, 'high', 8]));
    const used = new Set([...q.text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    expect([...used].sort((a, b) => a - b)).toEqual(q.values.map((_, i) => i + 1));
  });

  it('the checklist counts repeat the owner predicate and ride in the page query (constant queries)', () => {
    const q = buildViewListQuery('user-a', { bucket: 'today', today: TODAY }).query;
    const checklist = [...q.text.matchAll(/FROM todo_checklist_items c WHERE c\.user_id = \$(\d+) AND c\.todo_id = t\.id/g)];
    expect(checklist.map((m) => q.values[Number(m[1]) - 1])).toEqual(['user-a', 'user-a']);
    expect(q.text.match(/\bSELECT\b/g)).toHaveLength(3);
  });

  it('q is escaped with ESCAPE and % _ \\ are literal', () => {
    expect(escapeLike('100%_a\\b')).toBe('100\\%\\_a\\\\b');
    const q = buildViewListQuery('user-a', { bucket: 'someday', today: TODAY, filters: { q: '50%_' } }).query;
    expect(boundAt(q, /t\.title ILIKE \$(\d+) ESCAPE '\\'/)).toBe('%50\\%\\_%');
    expect(boundAt(q, /t\.content ILIKE \$(\d+) ESCAPE '\\'/)).toBe('%50\\%\\_%');
  });

  it('tag filter is case-insensitive through unnest and lower', () => {
    const q = buildViewListQuery('user-a', { bucket: 'today', today: TODAY, filters: { tag: 'WORK' } }).query;
    expect(q.text).toContain('unnest(t.tags)');
    expect(q.text).toContain('lower(tg.tag) = lower($');
  });

  it('the spec filter takes an id (resolved by ALY-145.6), never a key', () => {
    const q = buildViewListQuery('user-a', { bucket: 'today', today: TODAY, filters: { specId: 'spec-id-1' } }).query;
    expect(q.text).toContain('t.spec_id = $');
    expect(q.values).toContain('spec-id-1');
  });

  it('the Logbook does not bind today (no unused parameter)', () => {
    expect(buildViewListQuery('user-a', { bucket: 'logbook', today: TODAY }).query.values).not.toContain(TODAY);
  });

  it('sort and limit rules', () => {
    for (const [bucket, sort] of [['logbook', 'title'], ['today', 'closed_at'], ['today', 'name; DROP'], ['someday', 'ID']] as const) {
      try {
        buildViewListQuery('user-a', { bucket, today: TODAY, sort });
        throw new Error('no error');
      } catch (e: any) {
        expect(fieldsOf(e)).toEqual(['sort']);
      }
    }
    expect(buildViewListQuery('user-a', { bucket: 'logbook', today: TODAY }).sort).toBe('closed_at');
    expect(buildViewListQuery('user-a', { bucket: 'today', today: TODAY }).sort).toBe('manual');
    expect(buildViewListQuery('user-a', { bucket: 'today', today: TODAY }).query.values).toContain(51);
    expect(() => buildViewListQuery('user-a', { bucket: 'logbook', today: TODAY, limit: 101 })).toThrow();
    expect(() => buildViewListQuery('user-a', { bucket: 'today', today: TODAY, limit: 201 })).toThrow();
    expect(() => buildViewListQuery('user-a', { bucket: 'today', today: TODAY, limit: 0 })).toThrow();
    expect(buildViewListQuery('user-a', { bucket: 'logbook', today: TODAY, limit: 100 }).limit).toBe(100);
  });

  it('a cursor adds only bound parameters; one for another sort or bucket is INVALID_CURSOR', () => {
    const cursor = encodeCursor('today', 'manual', [65536, ID(1)]);
    const q = buildViewCountsQuery('user-a', TODAY, null); // sanity: counts has no cursor (the day once per date clause, then the owner)
    expect(q.values).toEqual([TODAY, TODAY, TODAY, TODAY, 'user-a']);
    const paged = buildViewListQuery('user-a', { bucket: 'today', today: TODAY, cursor }).query;
    expect(paged.values).toEqual(expect.arrayContaining([65536, ID(1)]));
    expect(paged.text).toMatch(/t\.position > \$\d+::int OR t\.position IS NULL/);
    for (const [bucket, sort] of [['today', 'title'], ['upcoming', 'manual'], ['logbook', undefined]] as const) {
      try {
        buildViewListQuery('user-a', { bucket, today: TODAY, sort, cursor });
        throw new Error('no error');
      } catch (e: any) {
        expect(e.code).toBe('INVALID_CURSOR');
      }
    }
  });

  it('a NULL-position cursor continues only with the id tiebreak among NULLs', () => {
    const cursor = encodeCursor('today', 'manual', [null, ID(5)]);
    const q = buildViewListQuery('user-a', { bucket: 'today', today: TODAY, cursor }).query;
    expect(q.text).toMatch(/t\.position IS NULL AND t\.id > \$\d+::text/);
    expect(q.text).not.toMatch(/t\.position > /);
  });
});

// ---- in-memory reference of the keyset comparison (the real-SQL paging twin is ciOnly, ALY-145.10) ----------

describe('keyset reference (AC-03): paging 120 rows with ties and NULLs visits every row exactly once', () => {
  type Tuple = CursorValue[];

  const cmp = (key: KeyDef, a: CursorValue, b: CursorValue): number => {
    if (a === null && b === null) return 0;
    if (a === null) return 1; // NULLS LAST in both directions
    if (b === null) return -1;
    return (a < b ? -1 : a > b ? 1 : 0) * (key.dir === 'asc' ? 1 : -1);
  };
  const order = (keys: readonly KeyDef[]) => (x: Tuple, y: Tuple) => {
    for (let i = 0; i < keys.length; i += 1) {
      const c = cmp(keys[i], x[i], y[i]);
      if (c !== 0) return c;
    }
    return 0;
  };
  /** Evaluates the generated disjuncts the way the SQL does (NULL comparisons are not true). */
  const after = (keys: readonly KeyDef[], cursor: Tuple, row: Tuple): boolean =>
    keysetDisjuncts(keys, cursor).some((terms) =>
      terms.every((t) => {
        const v = row[t.key];
        if (t.kind === 'isnull') return v === null;
        if (t.kind === 'eq') return v !== null && v === cursor[t.key];
        const c = cursor[t.key] as string | number;
        const gt = keys[t.key].dir === 'asc' ? v !== null && v > c : v !== null && v < c;
        return gt || (t.orNull && v === null);
      }),
    );

  const domain = (key: KeyDef, i: number): CursorValue => {
    // few distinct values so ties are common; NULL for some rows when nullable; the id (last key) is unique
    if (key.expr === 't.id') return ID(i);
    if (key.nullable && i % 5 === 0) return null;
    switch (key.type) {
      case 'int':
        return 65536 * (1 + (i % 4));
      case 'date':
        return `2026-10-${String(10 + (i % 3)).padStart(2, '0')}`;
      case 'timestamp':
        return `2026-10-0${1 + (i % 3)}T10:00:00.000Z`;
      default:
        return `t${i % 6}`;
    }
  };

  const combos: Array<[TodoBucket, TodoViewSort]> = [
    ...(['today', 'upcoming'] as TodoBucket[]).flatMap((b) => OPEN_SORTS.map((s) => [b, s] as [TodoBucket, TodoViewSort])),
    ['logbook', 'closed_at'],
  ];

  it.each(combos)('%s / %s', (bucket, sort) => {
    const keys = keysFor(bucket, sort);
    const rows: Tuple[] = Array.from({ length: 120 }, (_, i) => keys.map((k) => domain(k, i)));
    const expected = [...rows].sort(order(keys));
    expect(new Set(expected.map((r) => String(r[r.length - 1]))).size).toBe(120);

    for (const pageSize of [1, 7, 50, 119, 120]) {
      const seen: Tuple[] = [];
      let cursor: Tuple | null = null;
      for (let guard = 0; guard < 200; guard += 1) {
        const candidates: Tuple[] = (cursor === null ? rows : rows.filter((r) => after(keys, cursor as Tuple, r))).sort(order(keys));
        const page: Tuple[] = candidates.slice(0, pageSize);
        seen.push(...page);
        if (candidates.length <= pageSize) break;
        cursor = page[page.length - 1];
      }
      expect(seen).toEqual(expected);
    }
  });
});
