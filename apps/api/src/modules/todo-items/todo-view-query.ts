import { Prisma } from '@prisma/client';
import { validationFailed } from '../../common/http/api-error.js';
import { CursorKeySpec, CursorKeyType, CursorValue, decodeCursor } from './todo-cursor.js';
import { isCalendarDate, utcDay } from './todo-dates.js';

/**
 * Pure builder of the todo view SQL (ALY-145 D-03, D-04, D-09, D-12). It only produces a `Prisma.Sql`: every
 * user-supplied value is a bound parameter (a `Prisma.sql` interpolation), every identifier, expression and
 * direction comes from the constants below (`Prisma.raw`), and every statement is scoped `t.user_id` to the caller
 * (BR-01). No Prisma client, no clock: "today" is an argument.
 */
export const TODO_BUCKETS = ['today', 'upcoming', 'someday', 'logbook'] as const;
export type TodoBucket = (typeof TODO_BUCKETS)[number];

export const OPEN_SORTS = ['manual', 'priority', 'date', 'created', 'title'] as const;
export const LOGBOOK_SORT = 'closed_at';
export const VIEW_SORTS = [...OPEN_SORTS, LOGBOOK_SORT] as const;
export type TodoViewSort = (typeof VIEW_SORTS)[number];

export const DEFAULT_VIEW_LIMIT = 50;
export const MAX_OPEN_VIEW_LIMIT = 200;
export const MAX_LOGBOOK_LIMIT = 100;
export const TODAY_MESSAGE = 'today must be a real date within 2 days of now, as YYYY-MM-DD';
export const UTC_OFFSET_MESSAGE = 'utc_offset must be an integer between -840 and 840 (minutes east of UTC)';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

// ---- today and the local day ----------------------------------------------------------------------

/** "today" sent by the client: a real calendar date within 2 days of the UTC date of `now` (BR-09). */
export function resolveViewDay(today: unknown, now: Date): string {
  if (!isCalendarDate(today)) throw badField('today', TODAY_MESSAGE);
  const days = Math.abs(Date.parse(`${today}T00:00:00.000Z`) - Date.parse(`${utcDay(now)}T00:00:00.000Z`)) / DAY_MS;
  if (days > 2) throw badField('today', TODAY_MESSAGE);
  return today;
}

export function resolveUtcOffset(offset: unknown): number | null {
  if (offset === undefined || offset === null) return null;
  if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < -840 || offset > 840) {
    throw badField('utc_offset', UTC_OFFSET_MESSAGE);
  }
  return offset;
}

/** The local day of `today` for an offset in minutes EAST of UTC: starts at 00:00Z minus the offset, lasts 24 h. */
export function localDayWindow(today: string, utcOffset: number): { start: string; end: string } {
  const start = Date.parse(`${today}T00:00:00.000Z`) - utcOffset * MINUTE_MS;
  return { start: new Date(start).toISOString(), end: new Date(start + DAY_MS).toISOString() };
}

function badField(field: string, message: string) {
  return validationFailed([{ field, constraints: [`invalid_${field}`], messages: [message] }]);
}

// ---- buckets (D-03): one definition, rendered to SQL and evaluated in memory ------------------------------

type Schedule = 'lt' | 'eq' | 'lte' | 'gt' | 'null';
interface Clause {
  status: readonly string[];
  schedule?: Schedule;
}

/** Each bucket is an OR of clauses; partition = the four buckets cover every status/date once. */
export const BUCKET_CLAUSES: Record<TodoBucket, readonly Clause[]> = {
  today: [{ status: ['in_progress'] }, { status: ['pending'], schedule: 'lte' }],
  upcoming: [{ status: ['pending'], schedule: 'gt' }],
  someday: [{ status: ['pending'], schedule: 'null' }],
  logbook: [{ status: ['completed', 'cancelled'] }],
};

/** The groups inside Today (D-03). */
export const TODAY_GROUPS = {
  now: { status: ['in_progress'] },
  overdue: { status: ['pending'], schedule: 'lt' },
  later: { status: ['pending'], schedule: 'eq' },
} as const satisfies Record<string, Clause>;

const STATUS_LITERAL = /^[a-z_]+$/;
const SCHEDULE_SQL: Record<Schedule, (day: string) => Prisma.Sql> = {
  lt: (d) => Prisma.sql`t.scheduled_for < ${d}::date`,
  eq: (d) => Prisma.sql`t.scheduled_for = ${d}::date`,
  lte: (d) => Prisma.sql`t.scheduled_for <= ${d}::date`,
  gt: (d) => Prisma.sql`t.scheduled_for > ${d}::date`,
  null: () => Prisma.sql`t.scheduled_for IS NULL`,
};

function clauseSql(clause: Clause, day: string): Prisma.Sql {
  const statuses = clause.status.map((s) => {
    if (!STATUS_LITERAL.test(s)) throw new Error('invalid status constant');
    return `'${s}'`;
  });
  const status = Prisma.raw(`t.status::text IN (${statuses.join(', ')})`);
  return clause.schedule ? Prisma.sql`(${status} AND ${SCHEDULE_SQL[clause.schedule](day)})` : Prisma.sql`(${status})`;
}

/** The day is bound only where a clause compares the date, so no bound parameter is left unused. */
export function bucketSql(bucket: TodoBucket, day: string): Prisma.Sql {
  return Prisma.sql`(${Prisma.join(BUCKET_CLAUSES[bucket].map((c) => clauseSql(c, day)), ' OR ')})`;
}

function clauseMatches(clause: Clause, status: string, scheduled: string | null, today: string): boolean {
  if (!clause.status.includes(status)) return false;
  switch (clause.schedule) {
    case undefined:
      return true;
    case 'null':
      return scheduled === null;
    case 'lt':
      return scheduled !== null && scheduled < today;
    case 'eq':
      return scheduled !== null && scheduled === today;
    case 'lte':
      return scheduled !== null && scheduled <= today;
    case 'gt':
      return scheduled !== null && scheduled > today;
  }
}

/** In-memory twin of `bucketSql` (same clause data): the buckets a stored row belongs to. */
export function bucketsOf(row: { status: string; scheduled_for: Date | string | null }, today: string): TodoBucket[] {
  const scheduled = row.scheduled_for === null ? null : row.scheduled_for instanceof Date ? utcDay(row.scheduled_for) : row.scheduled_for.slice(0, 10);
  return TODO_BUCKETS.filter((b) => BUCKET_CLAUSES[b].some((c) => clauseMatches(c, row.status, scheduled, today)));
}

// ---- keys, sorts and the keyset predicate (D-09) --------------------------------------------------------

export interface KeyDef extends CursorKeySpec {
  /** SQL expression, from this table only. */
  expr: string;
  dir: 'asc' | 'desc';
}

const ID: KeyDef = { expr: 't.id', type: 'uuid', nullable: false, dir: 'asc' };
const POSITION: KeyDef = { expr: 't.position', type: 'int', nullable: true, dir: 'asc' };
const SCHEDULED: KeyDef = { expr: 't.scheduled_for', type: 'date', nullable: true, dir: 'asc' };
const PRIORITY_RANK: KeyDef = {
  expr: "(CASE t.priority::text WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END)",
  type: 'int',
  nullable: false,
  dir: 'desc',
};
const CREATED: KeyDef = { expr: 't.created_at', type: 'timestamp', nullable: false, dir: 'desc' };
const TITLE: KeyDef = { expr: 'lower(t.title)', type: 'text', nullable: false, dir: 'asc' };
const CLOSED: KeyDef = { expr: 't.closed_at', type: 'timestamp', nullable: true, dir: 'desc' };

/** The ordering of a bucket and sort; NULLs always last; the id closes every tuple so the order is total. */
export function keysFor(bucket: TodoBucket, sort: TodoViewSort): readonly KeyDef[] {
  switch (sort) {
    case 'manual':
      return bucket === 'upcoming' ? [SCHEDULED, POSITION, ID] : [POSITION, ID];
    case 'date':
      return [SCHEDULED, POSITION, ID];
    case 'priority':
      return [PRIORITY_RANK, POSITION, ID];
    case 'created':
      return [CREATED, ID];
    case 'title':
      return [TITLE, ID];
    case 'closed_at':
      return [CLOSED, ID];
  }
}

const SQL_CAST: Record<CursorKeyType, string> = { uuid: 'text', int: 'int', timestamp: 'timestamp', date: 'date', text: 'text' };
const TS_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

/** The select expression that returns a key in cursor form (timestamps as ms ISO text, dates as YYYY-MM-DD). */
function keySelect(key: KeyDef): string {
  if (key.type === 'timestamp') return `to_char(${key.expr}, ${TS_FORMAT})`;
  if (key.type === 'date') return `to_char(${key.expr}, 'YYYY-MM-DD')`;
  return key.expr;
}

/** One condition on one key, as data so it can be rendered to SQL and evaluated in memory. */
export type KeyTerm =
  | { key: number; kind: 'eq' }
  | { key: number; kind: 'isnull' }
  | { key: number; kind: 'after'; orNull: boolean };

/**
 * Lexicographic "strictly after the cursor" as an OR of conjunctions: (k0 after) OR (k0 = v0 AND k1 after) ...
 * NULLs sort last, so after a non-null value comes a greater value or NULL, and nothing comes after NULL.
 */
export function keysetDisjuncts(keys: readonly KeyDef[], values: readonly CursorValue[]): KeyTerm[][] {
  const out: KeyTerm[][] = [];
  for (let i = 0; i < keys.length; i += 1) {
    if (values[i] === null) continue; // nothing is after NULL on this key
    const prefix: KeyTerm[] = [];
    for (let j = 0; j < i; j += 1) prefix.push(values[j] === null ? { key: j, kind: 'isnull' } : { key: j, kind: 'eq' });
    out.push([...prefix, { key: i, kind: 'after', orNull: keys[i].nullable }]);
  }
  return out;
}

function termSql(term: KeyTerm, keys: readonly KeyDef[], cursor: readonly CursorValue[]): Prisma.Sql {
  const key = keys[term.key];
  const expr = Prisma.raw(key.expr);
  const cast = Prisma.raw(SQL_CAST[key.type]);
  switch (term.kind) {
    case 'isnull':
      return Prisma.sql`${expr} IS NULL`;
    case 'eq':
      return Prisma.sql`${expr} = ${cursor[term.key]}::${cast}`;
    case 'after': {
      const cmp = Prisma.sql`${expr} ${Prisma.raw(key.dir === 'asc' ? '>' : '<')} ${cursor[term.key]}::${cast}`;
      return term.orNull ? Prisma.sql`(${cmp} OR ${expr} IS NULL)` : cmp;
    }
  }
}

// ---- LIKE and filters -------------------------------------------------------------------------------------

/** Escapes `\`, `%` and `_` so user text is matched literally (the SQL says ESCAPE '\'). */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export interface ViewFilters {
  q?: string;
  priority?: string;
  tag?: string;
  category?: string;
  /** Spec id resolved by the spec-link resolver (ALY-145.6); the builder never sees a key. */
  specId?: string;
}

export interface ViewListInput {
  bucket: TodoBucket;
  today: string;
  sort?: string;
  limit?: number;
  cursor?: string;
  filters?: ViewFilters;
}

export interface BuiltListQuery {
  query: Prisma.Sql;
  keys: readonly KeyDef[];
  sort: TodoViewSort;
  limit: number;
}

export function resolveSort(bucket: TodoBucket, sort: unknown): TodoViewSort {
  const allowed: readonly string[] = bucket === 'logbook' ? [LOGBOOK_SORT] : OPEN_SORTS;
  if (sort === undefined) return bucket === 'logbook' ? LOGBOOK_SORT : 'manual';
  if (typeof sort !== 'string' || !allowed.includes(sort)) {
    throw badField('sort', `sort must be one of ${allowed.join(', ')} for the ${bucket} view`);
  }
  return sort as TodoViewSort;
}

export function resolveLimit(bucket: TodoBucket, limit: unknown): number {
  if (limit === undefined) return DEFAULT_VIEW_LIMIT;
  const max = bucket === 'logbook' ? MAX_LOGBOOK_LIMIT : MAX_OPEN_VIEW_LIMIT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > max) {
    throw badField('limit', `limit must be an integer between 1 and ${max}`);
  }
  return limit;
}

function filterSql(filters: ViewFilters): Prisma.Sql[] {
  const out: Prisma.Sql[] = [];
  if (filters.q !== undefined) {
    const like = `%${escapeLike(filters.q)}%`;
    out.push(Prisma.sql`(t.title ILIKE ${like} ESCAPE '\\' OR t.content ILIKE ${like} ESCAPE '\\')`);
  }
  if (filters.priority !== undefined) out.push(Prisma.sql`t.priority::text = ${filters.priority}::text`);
  if (filters.category !== undefined) out.push(Prisma.sql`t.category = ${filters.category}::text`);
  if (filters.tag !== undefined) {
    out.push(Prisma.sql`EXISTS (SELECT 1 FROM unnest(t.tags) AS tg(tag) WHERE lower(tg.tag) = lower(${filters.tag}::text))`);
  }
  if (filters.specId !== undefined) out.push(Prisma.sql`t.spec_id = ${filters.specId}::text`);
  return out;
}

/** The page query: the bucket's rows of ONE user, filtered, keyset-positioned, ordered, `limit + 1` rows. */
export function buildViewListQuery(userId: string, input: ViewListInput): BuiltListQuery {
  const sort = resolveSort(input.bucket, input.sort);
  const limit = resolveLimit(input.bucket, input.limit);
  const keys = keysFor(input.bucket, sort);
  const cursor = input.cursor === undefined ? null : decodeCursor(input.cursor, input.bucket, sort, keys);

  const where = [Prisma.sql`t.user_id = ${userId}`, bucketSql(input.bucket, input.today), ...filterSql(input.filters ?? {})];

  if (cursor) {
    const disjuncts = keysetDisjuncts(keys, cursor).map((terms) => Prisma.sql`(${Prisma.join(terms.map((t) => termSql(t, keys, cursor)), ' AND ')})`);
    where.push(Prisma.sql`(${Prisma.join(disjuncts, ' OR ')})`);
  }

  const keyColumns = Prisma.raw(keys.map((k, i) => `${keySelect(k)} AS _k${i}`).join(', '));
  const orderBy = Prisma.raw(keys.map((k) => `${k.expr} ${k.dir === 'asc' ? 'ASC' : 'DESC'} NULLS LAST`).join(', '));
  const query = Prisma.join(
    [
      Prisma.sql`SELECT t.*, `,
      Prisma.sql`(SELECT count(*)::int FROM todo_checklist_items c WHERE c.user_id = ${userId} AND c.todo_id = t.id) AS checklist_total, `,
      Prisma.sql`(SELECT count(*)::int FROM todo_checklist_items c WHERE c.user_id = ${userId} AND c.todo_id = t.id AND c.done) AS checklist_done, `,
      Prisma.sql`${keyColumns} `,
      Prisma.sql`FROM todo_items t WHERE ${Prisma.join(where, ' AND ')} ORDER BY ${orderBy} LIMIT ${limit + 1}`,
    ],
    '',
  );
  return { query, keys, sort, limit };
}

/** The counts query: one pass over the user's rows (D-04). `utcOffset` null leaves closed_today NULL. */
export function buildViewCountsQuery(userId: string, today: string, utcOffset: number | null): Prisma.Sql {
  const filter = (name: string, cond: Prisma.Sql) => Prisma.sql`count(*) FILTER (WHERE ${cond})::int AS ${Prisma.raw(name)}`;
  const columns = [
    filter('total', Prisma.sql`true`),
    filter('today_total', bucketSql('today', today)),
    filter('today_now', clauseSql(TODAY_GROUPS.now, today)),
    filter('today_overdue', clauseSql(TODAY_GROUPS.overdue, today)),
    filter('today_later', clauseSql(TODAY_GROUPS.later, today)),
    filter('upcoming', bucketSql('upcoming', today)),
    filter('someday', bucketSql('someday', today)),
    filter('logbook', bucketSql('logbook', today)),
  ];
  if (utcOffset === null) {
    columns.push(Prisma.sql`NULL::int AS closed_today`);
  } else {
    const { start, end } = localDayWindow(today, utcOffset);
    const closed = Prisma.sql`${bucketSql('logbook', today)} AND t.closed_at >= ${start}::timestamp AND t.closed_at < ${end}::timestamp`;
    columns.push(filter('closed_today', closed));
  }
  columns.push(Prisma.sql`to_char(max(t.updated_at), ${Prisma.raw(TS_FORMAT)}) AS max_updated_at`);
  return Prisma.sql`SELECT ${Prisma.join(columns, ', ')} FROM todo_items t WHERE t.user_id = ${userId}`;
}
