import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  TODAY,
  USER_A,
  USER_ADMIN,
  USER_B,
  USER_C,
  buildTodayFixture,
  compareErrors,
  createRecordingPrisma,
  matchesWhere,
  mkRow,
  applyOrderBy,
  rawSqlScopedTo,
  ownerScopeViolations,
  requestFor,
  stripVolatile,
} from './todo-test-helpers.js';

describe('todo test helpers (ALY-145.1)', () => {
  it('provides users A and B in the same team, C in another tenant and an admin with admin-like permissions', () => {
    expect([USER_A.tenantId, USER_A.teamIds]).toEqual([USER_B.tenantId, USER_B.teamIds]);
    expect(USER_C.tenantId).not.toBe(USER_A.tenantId);
    expect(new Set([USER_A, USER_B, USER_C, USER_ADMIN].map((u) => u.userId)).size).toBe(4);
    expect(USER_ADMIN.permissions).toEqual(expect.arrayContaining(['projects:manage', 'access_management:manage']));
    expect(requestFor(USER_A).user).toEqual(USER_A);
    expect(requestFor(USER_A).user).not.toBe(USER_A);
  });

  it('builds the AC-01 fixture around the injected today', () => {
    const rows = buildTodayFixture(USER_A.userId);
    const by = (id: string) => rows.find((r) => r.id === `${USER_A.userId}-${id}`)!;
    expect(rows).toHaveLength(10);
    expect(by('pending-yesterday').due_date.toISOString()).toBe('2026-10-17T00:00:00.000Z');
    expect(by('pending-today').due_date.toISOString()).toBe(`${TODAY}T00:00:00.000Z`);
    expect(by('pending-tomorrow').due_date.toISOString()).toBe('2026-10-19T00:00:00.000Z');
    expect(by('pending-old').due_date < by('pending-yesterday').due_date).toBe(true);
    expect(by('pending-none').due_date).toBeNull();
    expect(by('progress-none').due_date).toBeNull();
    expect(by('progress-past').status).toBe('in_progress');
    expect(by('completed-future').due_date > by('pending-today').due_date).toBe(true);
    expect(by('cancelled-future').status).toBe('cancelled');
    expect(rows.every((r) => r.user_id === USER_A.userId)).toBe(true);
  });

  it('moves the fixture with another today and prefix', () => {
    const rows = buildTodayFixture(USER_B.userId, '2027-03-01', 'z');
    expect(rows.find((r) => r.id === 'z-pending-yesterday')!.due_date.toISOString()).toBe('2027-02-28T00:00:00.000Z');
  });

  describe('compareErrors', () => {
    const notFound = (extra: object) => new NotFoundException({ code: 'TODO_NOT_FOUND', message: 'Todo not found', ...extra });

    it('treats errors differing only by request id and timestamp as identical', async () => {
      const r = await compareErrors(
        async () => { throw notFound({ requestId: 'r1', timestamp: '2026-10-18T10:00:00Z' }); },
        async () => { throw notFound({ requestId: 'r2', timestamp: '2026-10-18T10:00:05Z' }); },
      );
      expect(r.identical).toBe(true);
    });

    it('detects a different body, class or a resolved call', async () => {
      const boom = (e: Error) => async () => { throw e; };
      expect((await compareErrors(boom(notFound({})), boom(new NotFoundException({ code: 'OTHER' })))).identical).toBe(false);
      expect((await compareErrors(boom(notFound({})), boom(new BadRequestException({ code: 'TODO_NOT_FOUND', message: 'Todo not found' })))).identical).toBe(false);
      expect((await compareErrors(boom(notFound({})), async () => 1)).identical).toBe(false);
    });

    it('strips volatile keys recursively', () => {
      expect(stripVolatile({ a: 1, requestId: 'x', n: [{ timestamp: 't', k: 2 }] })).toEqual({ a: 1, n: [{ k: 2 }] });
    });
  });

  describe('recording Prisma double', () => {
    const seed = () => [mkRow('a1', USER_A.userId), mkRow('b1', USER_B.userId)];

    it('honours user_id and id and records calls', async () => {
      const { todoItem, calls } = createRecordingPrisma(seed());
      expect(await todoItem.findFirst({ where: { id: 'a1', user_id: USER_B.userId } })).toBeNull();
      expect((await todoItem.findFirst({ where: { id: 'a1', user_id: USER_A.userId } }))!.id).toBe('a1');
      expect(calls.map((c) => c.op)).toEqual(['findFirst', 'findFirst']);
    });

    it('supports updateMany, deleteMany and createMany scoped by owner', async () => {
      const { todoItem, rows } = createRecordingPrisma(seed());
      expect(await todoItem.updateMany({ where: { user_id: USER_A.userId }, data: { title: 'x' } })).toEqual({ count: 1 });
      expect(rows.find((r) => r.id === 'b1')!.title).not.toBe('x');
      await todoItem.createMany({ data: [{ user_id: USER_A.userId, title: 'n' }] });
      expect(rows).toHaveLength(3);
      expect(await todoItem.deleteMany({ where: { user_id: USER_B.userId } })).toEqual({ count: 1 });
      expect(rows.map((r) => r.id)).not.toContain('b1');
    });

    it('records raw SQL text and values, tagged, array transaction and Unsafe forms', async () => {
      const { prisma, calls } = createRecordingPrisma([]);
      await prisma.$queryRaw`SELECT 1 WHERE user_id = ${USER_A.userId}`;
      await prisma.$transaction((tx: any) => tx.$executeRaw`UPDATE t SET x = 1 WHERE user_id = ${USER_A.userId}`);
      await prisma.$transaction([prisma.$executeRawUnsafe('DELETE FROM t WHERE user_id = $1', USER_A.userId)]);
      await prisma.$queryRawUnsafe('SELECT 1 WHERE user_id = $1', USER_A.userId);
      expect(calls[0]).toEqual({ op: '$queryRaw', args: { sql: 'SELECT 1 WHERE user_id = ?', values: [USER_A.userId] } });
      expect(calls.map((c) => c.op)).toEqual(['$queryRaw', '$executeRaw', '$executeRawUnsafe', '$queryRawUnsafe']);
      expect(ownerScopeViolations(calls, USER_A.userId)).toEqual([]);
    });

    it('generates distinct counter-based ids', async () => {
      const { todoItem, rows } = createRecordingPrisma([]);
      await todoItem.create({ data: { user_id: USER_A.userId } });
      await todoItem.createMany({ data: [{ user_id: USER_A.userId }, { user_id: USER_A.userId }] });
      expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    });
  });

  describe('filter evaluation (AC-01 view proof)', () => {
    const rows = buildTodayFixture(USER_A.userId);
    const ids = (where: any) => rows.filter((r) => matchesWhere(where, r)).map((r) => r.id.replace(`${USER_A.userId}-`, ''));

    it('equality, in, notIn, not, null and equals', () => {
      expect(ids({ status: 'in_progress' })).toEqual(['progress-none', 'progress-past', 'progress-future']);
      expect(ids({ status: { in: ['completed', 'cancelled'] } })).toEqual(['completed-future', 'cancelled-future']);
      expect(ids({ status: { notIn: ['pending', 'in_progress', 'completed'] } })).toEqual(['cancelled-future']);
      expect(ids({ status: { not: 'pending' } })).toHaveLength(5);
      expect(ids({ status: 'pending', due_date: null })).toEqual(['pending-none']);
      expect(ids({ status: 'pending', due_date: { not: null } })).toHaveLength(4);
      expect(ids({ status: { equals: 'cancelled' } })).toEqual(['cancelled-future']);
      expect(ids({ due_date: new Date('2026-10-18T00:00:00Z') })).toEqual(['pending-today']);
    });

    it('gt / gte / lt / lte on dates leave NULL rows out', () => {
      const d = new Date('2026-10-18T00:00:00Z');
      expect(ids({ status: 'pending', due_date: { lt: d } })).toEqual(['pending-old', 'pending-yesterday']);
      expect(ids({ status: 'pending', due_date: { lte: d } })).toHaveLength(3);
      expect(ids({ status: 'pending', due_date: { gt: d } })).toEqual(['pending-tomorrow']);
      expect(ids({ status: 'pending', due_date: { gte: d } })).toEqual(['pending-today', 'pending-tomorrow']);
    });

    it('AND / OR / NOT', () => {
      expect(ids({ OR: [{ status: 'completed' }, { due_date: null, status: 'pending' }] })).toEqual(['pending-none', 'completed-future']);
      expect(ids({ AND: [{ status: 'pending' }, { due_date: null }] })).toEqual(['pending-none']);
      expect(ids({ status: 'pending', NOT: [{ due_date: null }, { status: 'completed' }] })).toHaveLength(4);
    });

    it('throws on unsupported operators instead of ignoring them', () => {
      expect(() => matchesWhere({ title: { contains: 'x' } }, rows[0])).toThrow(/unsupported where operator "contains"/);
      expect(() => matchesWhere({ tags: ['a'] }, rows[0])).toThrow(/unsupported/);
      expect(() => matchesWhere({ OR: { status: 'x' } }, rows[0])).toThrow(/unsupported/);
    });

    it('orderBy (object, array, desc, nulls last / first), take and skip through findMany', async () => {
      const { todoItem } = createRecordingPrisma(rows);
      const where = { user_id: USER_A.userId, status: 'pending' };
      const due = async (args: any) => (await todoItem.findMany({ where, ...args })).map((r: any) => r.id.replace('user-a-', ''));
      expect(await due({ orderBy: { due_date: 'asc' } })).toEqual(['pending-old', 'pending-yesterday', 'pending-today', 'pending-tomorrow', 'pending-none']);
      expect(await due({ orderBy: { due_date: 'desc' } })).toEqual(['pending-tomorrow', 'pending-today', 'pending-yesterday', 'pending-old', 'pending-none']);
      expect((await due({ orderBy: { due_date: { sort: 'asc', nulls: 'first' } } }))[0]).toBe('pending-none');
      expect(await due({ orderBy: [{ due_date: 'asc' }, { id: 'desc' }], skip: 1, take: 2 })).toEqual(['pending-yesterday', 'pending-today']);
      expect(() => applyOrderBy(rows, { due_date: 'sideways' })).toThrow(/unsupported orderBy/);
    });
  });

  describe('owner scope enforcement (BR-01)', () => {
    const seed = () => [mkRow('a1', USER_A.userId), mkRow('b1', USER_B.userId)];

    it('throws on unscoped model calls (strict default) and records them', async () => {
      const { todoItem, rows, calls } = createRecordingPrisma(seed());
      const before = JSON.stringify(rows);
      await expect(todoItem.findMany({ where: {} })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.findFirst({ where: { id: 'a1' } })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.count({})).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.aggregate({ where: { status: 'pending' } })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.groupBy({ by: ['status'] })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.update({ where: { id: 'a1' }, data: { title: 'x' } })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.delete({ where: { id: 'a1' } })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.updateMany({ where: { status: 'pending' }, data: { title: 'x' } })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.deleteMany({ where: {} })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.create({ data: { title: 't' } })).rejects.toThrow(/data.user_id/);
      await expect(todoItem.createMany({ data: [{ user_id: USER_A.userId }, { title: 'x' }] })).rejects.toThrow(/data.user_id/);
      expect(JSON.stringify(rows)).toBe(before);
      expect(calls).toHaveLength(11);
      expect(ownerScopeViolations(calls, USER_A.userId)).toHaveLength(11);
    });

    it('rejects an OR / NOT beside user_id but accepts {equals} and AND', async () => {
      const { todoItem } = createRecordingPrisma(seed());
      await expect(todoItem.findMany({ where: { user_id: USER_A.userId, OR: [{ id: 'b1' }] } })).rejects.toThrow(/not owner-scoped/);
      await expect(todoItem.findMany({ where: { user_id: USER_A.userId, NOT: { id: 'a1' } } })).rejects.toThrow(/not owner-scoped/);
      expect(await todoItem.findMany({ where: { user_id: { equals: USER_A.userId }, AND: [{ OR: [{ id: 'a1' }, { id: 'b1' }] }] } })).toHaveLength(1);
    });

    it('opt-out lets a deliberate probe through and the violations helper flags it', async () => {
      const { todoItem, calls } = createRecordingPrisma(seed(), { strict: false });
      expect(await todoItem.findMany({ where: {} })).toHaveLength(2);
      await todoItem.findMany({ where: { user_id: USER_A.userId, OR: [{ id: 'x' }] } });
      await todoItem.findMany({ where: { user_id: { equals: USER_A.userId } } });
      await todoItem.findMany({ where: { user_id: USER_B.userId } });
      expect(ownerScopeViolations(calls, USER_A.userId)).toEqual(['findMany', 'findMany', 'findMany']);
      await todoItem.createMany({ data: [{ user_id: USER_B.userId }] });
      expect(ownerScopeViolations(calls.slice(-1), USER_A.userId)).toEqual(['createMany']);
    });

    it('scoped update / delete on a foreign id throw record-not-found and leave the foreign row unchanged', async () => {
      const { todoItem, rows } = createRecordingPrisma(seed());
      const before = JSON.stringify(rows);
      await expect(todoItem.update({ where: { id: 'b1', user_id: USER_A.userId }, data: { title: 'hijack' } })).rejects.toMatchObject({ code: 'P2025' });
      await expect(todoItem.delete({ where: { id: 'b1', user_id: USER_A.userId } })).rejects.toMatchObject({ code: 'P2025' });
      expect(await todoItem.updateMany({ where: { id: 'b1', user_id: USER_A.userId }, data: { title: 'x' } })).toEqual({ count: 0 });
      expect(await todoItem.deleteMany({ where: { id: 'b1', user_id: USER_A.userId } })).toEqual({ count: 0 });
      expect(JSON.stringify(rows)).toBe(before);
    });

    it('raw SQL needs a user_id predicate bound to the owner, not just the id among the values', async () => {
      expect(rawSqlScopedTo('SELECT 1 WHERE user_id = ?', ['user-a'], 'user-a')).toBe(true);
      expect(rawSqlScopedTo('SELECT 1 WHERE x = ? AND t.user_id = ?', ['q', 'user-a'], 'user-a')).toBe(true);
      expect(rawSqlScopedTo('SELECT 1 WHERE user_id = $2 AND x = $1', ['q', 'user-a'], 'user-a')).toBe(true);
      expect(rawSqlScopedTo('SELECT 1 WHERE x = ?', ['user-a'], 'user-a')).toBe(false); // owner bound, no predicate
      expect(rawSqlScopedTo('SELECT 1 WHERE user_id = ? AND x = ?', ['q', 'user-a'], 'user-a')).toBe(false); // predicate bound to another value
      expect(rawSqlScopedTo('SELECT 1 WHERE user_id = ?', ['user-b'], 'user-a')).toBe(false);
      const { prisma, calls } = createRecordingPrisma([]);
      await prisma.$queryRaw`SELECT 1 WHERE id = ${USER_A.userId}`;
      await prisma.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${USER_A.userId}))`;
      await prisma.$queryRaw({ strings: ['SELECT 1 WHERE user_id = ', ''], values: [USER_A.userId] });
      expect(ownerScopeViolations(calls, USER_A.userId)).toEqual(['$queryRaw', '$executeRaw']);
      expect(ownerScopeViolations(calls, USER_A.userId, { allowAdvisoryLocks: true })).toEqual(['$queryRaw']);
    });
  });
});
