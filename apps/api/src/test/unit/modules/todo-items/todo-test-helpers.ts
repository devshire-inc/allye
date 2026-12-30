import { TodoStatus, TodoPriority } from '../../../../modules/todo-items/dto/create-todo-item.dto.js';

/**
 * Shared helpers for the todos v2 views surface (ALY-145.1, BR-01 / AC-17). Per-user ownership only.
 * The recording Prisma double evaluates simple filters (so view tests can prove filtering), rejects
 * calls that are not scoped to one owner (strict mode, default) and records raw SQL.
 */
export type Row = Record<string, any>;

export interface TestUser {
  userId: string;
  tenantId: string;
  teamId: string;
  teamIds: string[];
  permissions: string[];
  isAdmin?: boolean;
}

const makeUser = (u: TestUser): TestUser => ({ ...u, teamIds: [...u.teamIds], permissions: [...u.permissions] });

export const USER_A: TestUser = {
  userId: 'user-a',
  tenantId: 'tenant-1',
  teamId: 'team-1',
  teamIds: ['team-1'],
  permissions: ['projects:select'],
};
/** Same tenant and team as A. */
export const USER_B: TestUser = makeUser({ ...USER_A, userId: 'user-b' });
/** Other tenant and team. */
export const USER_C: TestUser = {
  userId: 'user-c',
  tenantId: 'tenant-2',
  teamId: 'team-9',
  teamIds: ['team-9'],
  permissions: ['projects:select'],
};
/** Administrator of A's tenant with every admin-like permission. */
export const USER_ADMIN: TestUser = {
  userId: 'user-admin',
  tenantId: 'tenant-1',
  teamId: 'team-1',
  teamIds: ['team-1'],
  permissions: ['projects:manage', 'access_management:manage', 'projects:select', 'projects:update'],
  isAdmin: true,
};

/** Fake request as the controllers receive it (`req.user`). */
export const requestFor = (user: TestUser): { user: TestUser } => ({ user: makeUser(user) });

export const TODAY = '2026-10-18';

const day = (iso: string): Date => new Date(`${iso}T00:00:00.000Z`);

export const mkRow = (id: string, userId: string, overrides: Row = {}): Row => ({
  id,
  user_id: userId,
  title: `title of ${id}`,
  content: 'secret content',
  status: TodoStatus.PENDING,
  priority: TodoPriority.MEDIUM,
  category: 'work',
  tags: ['alpha'],
  due_date: null,
  completed_at: null,
  created_at: new Date('2026-10-01T10:00:00Z'),
  updated_at: new Date('2026-10-01T10:00:00Z'),
  ...overrides,
});

/**
 * The AC-01 set for one owner, with today = 2026-10-18 (injected, never read from the clock):
 * pending {old date, 17th, 18th, 19th, none}, in_progress {none, past, future}, completed and
 * cancelled with a future date. Ids are `<prefix>-<key>`; the prefix defaults to the owner id so owners never share ids.
 */
export function buildTodayFixture(userId: string, today: string = TODAY, prefix: string = userId): Row[] {
  const shift = (n: number): string => {
    const d = day(today);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const spec: Array<[string, TodoStatus, string | null]> = [
    ['pending-old', TodoStatus.PENDING, shift(-90)],
    ['pending-yesterday', TodoStatus.PENDING, shift(-1)],
    ['pending-today', TodoStatus.PENDING, today],
    ['pending-tomorrow', TodoStatus.PENDING, shift(1)],
    ['pending-none', TodoStatus.PENDING, null],
    ['progress-none', TodoStatus.IN_PROGRESS, null],
    ['progress-past', TodoStatus.IN_PROGRESS, shift(-8)],
    ['progress-future', TodoStatus.IN_PROGRESS, shift(7)],
    ['completed-future', TodoStatus.COMPLETED, shift(7)],
    ['cancelled-future', TodoStatus.CANCELLED, shift(7)],
  ];
  return spec.map(([key, status, due]) =>
    mkRow(`${prefix}-${key}`, userId, {
      status,
      due_date: due ? day(due) : null,
      completed_at: status === TodoStatus.COMPLETED ? day(shift(-1)) : null,
    }),
  );
}

const VOLATILE_KEYS = new Set(['requestId', 'request_id', 'timestamp', 'traceId', 'trace_id', 'path']);

/** Deep copy without request id / timestamp so two error bodies can be compared. */
export function stripVolatile(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripVolatile);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Row)
        .filter(([k]) => !VOLATILE_KEYS.has(k))
        .map(([k, v]) => [k, stripVolatile(v)]),
    );
  }
  return value;
}

const describeError = (e: any) => ({
  ctor: e?.constructor?.name,
  status: typeof e?.getStatus === 'function' ? e.getStatus() : undefined,
  body: stripVolatile(typeof e?.getResponse === 'function' ? e.getResponse() : { message: e?.message, code: e?.code }),
});

/** Runs both actions and reports whether they failed with the identical error (class, status, body). */
export async function compareErrors(
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<{ identical: boolean; first: unknown; second: unknown }> {
  const capture = async (fn: () => Promise<unknown>) =>
    fn().then(
      (value) => ({ threw: false as const, value }),
      (error: unknown) => ({ threw: true as const, error }),
    );
  const [a, b] = [await capture(first), await capture(second)];
  if (!a.threw || !b.threw) {
    return { identical: false, first: a.threw ? describeError(a.error) : 'resolved', second: b.threw ? describeError(b.error) : 'resolved' };
  }
  const da = describeError(a.error);
  const db = describeError(b.error);
  return { identical: JSON.stringify(da) === JSON.stringify(db), first: da, second: db };
}

export interface RecordedCall {
  op: string;
  args: any;
}

// ---- filter evaluation -------------------------------------------------------------------------

const unsupported = (what: string): never => {
  throw new Error(`recording Prisma double: unsupported ${what}`);
};

const norm = (v: unknown): unknown => (v instanceof Date ? v.getTime() : v);
const isPlainObject = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
const isNil = (v: unknown): boolean => v === null || v === undefined;

function matchesField(rowValue: unknown, cond: unknown): boolean {
  if (cond === null) return isNil(rowValue);
  if (!isPlainObject(cond)) {
    if (Array.isArray(cond)) return unsupported('array equality in where');
    return norm(rowValue) === norm(cond);
  }
  for (const [op, arg] of Object.entries(cond)) {
    const a = norm(arg);
    const r = norm(rowValue);
    switch (op) {
      case 'equals':
        if (!(a === null ? isNil(rowValue) : r === a)) return false;
        break;
      case 'in':
        if (!Array.isArray(arg)) return unsupported('non-array "in"');
        if (isNil(rowValue) || !arg.map(norm).includes(r)) return false;
        break;
      case 'notIn':
        if (!Array.isArray(arg)) return unsupported('non-array "notIn"');
        if (isNil(rowValue) || arg.map(norm).includes(r)) return false;
        break;
      case 'not':
        // SQL semantics: `not: value` is false for NULL rows; `not: null` means IS NOT NULL
        if (arg === null) {
          if (isNil(rowValue)) return false;
        } else if (isPlainObject(arg)) {
          if (matchesField(rowValue, arg)) return false;
        } else if (isNil(rowValue) || r === a) return false;
        break;
      case 'gt':
        if (isNil(rowValue) || !((r as number) > (a as number))) return false;
        break;
      case 'gte':
        if (isNil(rowValue) || !((r as number) >= (a as number))) return false;
        break;
      case 'lt':
        if (isNil(rowValue) || !((r as number) < (a as number))) return false;
        break;
      case 'lte':
        if (isNil(rowValue) || !((r as number) <= (a as number))) return false;
        break;
      default:
        return unsupported(`where operator "${op}"`);
    }
  }
  return true;
}

const asList = (v: unknown): Row[] => (Array.isArray(v) ? v : [v as Row]);

/** Supports field equality/operators and AND / OR / NOT; throws on anything else. */
export function matchesWhere(where: Row | undefined, row: Row): boolean {
  for (const [key, cond] of Object.entries(where ?? {})) {
    if (cond === undefined) continue;
    if (key === 'AND') {
      if (!asList(cond).every((w) => matchesWhere(w, row))) return false;
    } else if (key === 'OR') {
      if (!Array.isArray(cond)) return unsupported('non-array OR');
      if (!cond.some((w) => matchesWhere(w, row))) return false;
    } else if (key === 'NOT') {
      if (asList(cond).some((w) => matchesWhere(w, row))) return false;
    } else if (!matchesField(row[key], cond)) return false;
  }
  return true;
}

/** Sorts a copy by orderBy (object or array); NULLs last unless `{ sort, nulls: 'first' }`. Stable. */
export function applyOrderBy(list: Row[], orderBy: unknown): Row[] {
  if (orderBy === undefined) return [...list];
  const keys: Array<{ field: string; dir: 1 | -1; nullsFirst: boolean }> = [];
  for (const entry of asList(orderBy)) {
    for (const [field, spec] of Object.entries(entry)) {
      const sort = isPlainObject(spec) ? spec.sort : spec;
      const nulls = isPlainObject(spec) ? spec.nulls : undefined;
      if (sort !== 'asc' && sort !== 'desc') unsupported(`orderBy for "${field}"`);
      keys.push({ field, dir: sort === 'asc' ? 1 : -1, nullsFirst: nulls === 'first' });
    }
  }
  return [...list].sort((x, y) => {
    for (const k of keys) {
      const a = norm(x[k.field]) as any;
      const b = norm(y[k.field]) as any;
      if (isNil(a) && isNil(b)) continue;
      if (isNil(a)) return k.nullsFirst ? -1 : 1;
      if (isNil(b)) return k.nullsFirst ? 1 : -1;
      if (a !== b) return (a < b ? -1 : 1) * k.dir;
    }
    return 0;
  });
}

// ---- owner scope -------------------------------------------------------------------------------

const ownerOf = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : isPlainObject(v) && typeof v.equals === 'string' && Object.keys(v).length === 1 ? v.equals : undefined;

/**
 * True when `where` pins exactly one owner at the top level (`user_id: X` or `{ equals: X }`, equal to
 * `ownerId` when given) and has no OR / NOT beside it (nest such filters under AND).
 */
export function isOwnerScoped(where: Row | undefined, ownerId?: string): boolean {
  const owner = ownerOf(where?.user_id);
  if (owner === undefined || (ownerId !== undefined && owner !== ownerId)) return false;
  return !('OR' in (where as Row)) && !('NOT' in (where as Row));
}

/**
 * Raw SQL scope check. A tagged template is recorded with `?` for each placeholder, `*Unsafe` calls keep
 * their `$n`. Requires a `user_id = <placeholder>` predicate whose bound value is the owner. Limits: this
 * is textual (a `?` operator inside the SQL shifts the index); it does not prove the predicate guards every
 * table of the statement; the double returns [] / 0 so row-level behaviour of raw SQL is not simulated.
 */
export function rawSqlScopedTo(sql: string, values: unknown[], ownerId: string): boolean {
  const re = /\buser_id"?\s*=\s*(?:\?|\$(\d+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql))) {
    const idx = m[1] ? Number(m[1]) - 1 : (sql.slice(0, m.index + m[0].length).match(/\?/g) ?? []).length - 1;
    if (values[idx] === ownerId) return true;
  }
  return false;
}

const RAW_OPS = new Set(['$queryRaw', '$executeRaw', '$queryRawUnsafe', '$executeRawUnsafe']);
const ADVISORY_LOCK = /pg_(try_)?advisory(_xact)?_lock/i;

export interface OwnerScopeOptions {
  /** Accept `pg_advisory_*lock` statements that merely bind the owner id (no user_id predicate). */
  allowAdvisoryLocks?: boolean;
}

/** Names the recorded ops that are not scoped to `ownerId` (empty = all scoped). */
export function ownerScopeViolations(calls: RecordedCall[], ownerId: string, options: OwnerScopeOptions = {}): string[] {
  const bad: string[] = [];
  for (const c of calls) {
    if (c.op === 'create') {
      if (c.args.data?.user_id !== ownerId) bad.push(c.op);
    } else if (c.op === 'createMany') {
      if (!asList(c.args.data).every((d: Row) => d.user_id === ownerId)) bad.push(c.op);
    } else if (RAW_OPS.has(c.op)) {
      const { sql, values } = c.args;
      const ok =
        rawSqlScopedTo(sql, values, ownerId) ||
        (options.allowAdvisoryLocks === true && ADVISORY_LOCK.test(sql) && values.includes(ownerId));
      if (!ok) bad.push(c.op);
    } else if (!isOwnerScoped(c.args?.where, ownerId)) {
      bad.push(c.op);
    }
  }
  return bad;
}

// ---- recording double --------------------------------------------------------------------------

export interface RecordingPrismaOptions {
  /**
   * Default true: a model call without a top-level `where.user_id` (or `data.user_id` on create) throws,
   * so a forgotten owner scope fails loudly. Pass false only for tests that deliberately probe that.
   */
  strict?: boolean;
}

/**
 * In-memory Prisma double with call recording (foundation harness + filters, ordering, paging,
 * updateMany / deleteMany / createMany, raw SQL recording). `select` / `include` are ignored; unsupported
 * where operators, orderBy shapes and groupBy throw. Every call is recorded before it can throw.
 */
export function createRecordingPrisma(seed: Row[], options: RecordingPrismaOptions = {}) {
  const strict = options.strict !== false;
  const rows: Row[] = seed.map((r) => ({ ...r }));
  const calls: RecordedCall[] = [];
  let counter = 0;
  const record = (op: string, args: any) => calls.push({ op, args });
  const guardWhere = (op: string, args: any) => {
    record(op, args);
    if (strict && !isOwnerScoped(args?.where)) {
      throw new Error(`recording Prisma double: ${op} is not owner-scoped (needs top-level where.user_id, no OR/NOT beside it)`);
    }
  };
  const guardData = (op: string, args: any) => {
    record(op, args);
    if (strict && !asList(args?.data).every((d) => typeof d?.user_id === 'string')) {
      throw new Error(`recording Prisma double: ${op} without data.user_id`);
    }
  };
  const notFound = (what: string) => Object.assign(new Error(`Record to ${what} not found`), { code: 'P2025' });
  const own = (where: Row | undefined) => rows.filter((r) => matchesWhere(where, r));
  const applyData = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      if (isPlainObject(v)) {
        const keys = Object.keys(v);
        if (keys.length === 1 && keys[0] === 'set') row[k] = v.set;
        else if (keys.length === 1 && keys[0] === 'increment') row[k] = (row[k] ?? 0) + v.increment;
        else if (keys.length === 1 && keys[0] === 'decrement') row[k] = (row[k] ?? 0) - v.decrement;
        else unsupported(`update operator on "${k}"`);
      } else row[k] = v;
    }
  };
  const newRow = (data: Row) => mkRow(`new-${++counter}`, data.user_id, data);
  const todoItem = {
    create: jest.fn(async (args: any) => {
      guardData('create', args);
      const row = newRow(args.data);
      rows.push(row);
      return row;
    }),
    createMany: jest.fn(async (args: any) => {
      guardData('createMany', args);
      for (const data of asList(args.data)) rows.push(newRow(data));
      return { count: asList(args.data).length };
    }),
    findMany: jest.fn(async (args: any) => {
      guardWhere('findMany', args);
      if (args.take !== undefined && args.take < 0) unsupported('negative take');
      const sorted = applyOrderBy(own(args.where), args.orderBy);
      const skip = args.skip ?? 0;
      const page = args.take === undefined ? sorted.slice(skip) : sorted.slice(skip, skip + args.take);
      return page.map((r) => ({ ...r }));
    }),
    findFirst: jest.fn(async (args: any) => {
      guardWhere('findFirst', args);
      const r = applyOrderBy(own(args.where), args.orderBy)[args.skip ?? 0];
      return r ? { ...r } : null;
    }),
    aggregate: jest.fn(async (args: any) => {
      guardWhere('aggregate', args);
      const mine = own(args.where);
      const positions = mine.map((r) => r.position).filter((p) => p !== null && p !== undefined);
      return { _count: { _all: mine.length }, _max: { position: positions.length ? Math.max(...positions) : null } };
    }),
    count: jest.fn(async (args: any) => {
      guardWhere('count', args);
      return own(args?.where).length;
    }),
    groupBy: jest.fn(async (args: any) => {
      guardWhere('groupBy', args);
      return unsupported('groupBy');
    }),
    update: jest.fn(async (args: any) => {
      guardWhere('update', args);
      const r = own(args.where)[0];
      if (!r) throw notFound('update');
      applyData(r, args.data);
      return { ...r };
    }),
    updateMany: jest.fn(async (args: any) => {
      guardWhere('updateMany', args);
      const hit = own(args.where);
      hit.forEach((r) => applyData(r, args.data));
      return { count: hit.length };
    }),
    delete: jest.fn(async (args: any) => {
      guardWhere('delete', args);
      const target = own(args.where)[0];
      if (!target) throw notFound('delete');
      rows.splice(rows.indexOf(target), 1);
      return target;
    }),
    deleteMany: jest.fn(async (args: any) => {
      guardWhere('deleteMany', args);
      const hit = own(args.where);
      for (const r of hit) rows.splice(rows.indexOf(r), 1);
      return { count: hit.length };
    }),
  };
  // Tagged templates (`strings` array or a Prisma.sql-like { strings, values }) and the *Unsafe(sql, ...values) form.
  const templateRecorder = (op: string, result: unknown) =>
    jest.fn(async (first: any, ...values: unknown[]) => {
      if (first && !Array.isArray(first) && Array.isArray(first.strings)) {
        record(op, { sql: first.strings.join('?'), values: first.values ?? [] });
      } else {
        record(op, { sql: Array.from(first as ArrayLike<string>).join('?'), values });
      }
      return result;
    });
  const unsafeRecorder = (op: string, result: unknown) =>
    jest.fn(async (sql: string, ...values: unknown[]) => {
      record(op, { sql, values });
      return result;
    });
  const executeRaw = templateRecorder('$executeRaw', 0);
  const queryRaw = templateRecorder('$queryRaw', []);
  const executeRawUnsafe = unsafeRecorder('$executeRawUnsafe', 0);
  const queryRawUnsafe = unsafeRecorder('$queryRawUnsafe', []);
  const prisma: any = { todoItem, $executeRaw: executeRaw, $queryRaw: queryRaw, $executeRawUnsafe: executeRawUnsafe, $queryRawUnsafe: queryRawUnsafe };
  prisma.$transaction = jest.fn(async (arg: ((tx: any) => unknown) | Array<Promise<unknown>>) => {
    if (Array.isArray(arg)) {
      const out: unknown[] = [];
      for (const p of arg) out.push(await p);
      return out;
    }
    return arg(prisma);
  });
  return { prisma, rows, calls, todoItem, executeRaw, queryRaw, executeRawUnsafe, queryRawUnsafe };
}

export const snapshotRows = (rows: Row[]): string => JSON.stringify(rows);
