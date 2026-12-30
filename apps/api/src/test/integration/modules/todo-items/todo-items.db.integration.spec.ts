import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { Pool, PoolClient } from 'pg';
import request from 'supertest';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { DatabaseModule } from '../../../../database/database.module.js';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TODO_CLOCK } from '../../../../modules/todo-items/todo-clock.js';
import { withMigrationSpecTransaction } from '../../migrations/migration-spec-lock.js';
import { ProjectsDbSeed, cleanupProjectsTenant, describeDb, seedProjectsTenant } from '../projects/projects-db.harness.js';

const { testDatabaseUrl } = require('../../../../../scripts/oauth-v2/fixtures.cjs');
const { splitStatements } = require('../../../../../scripts/db/lib/directives.cjs');

/**
 * ALY-144.8 (AC-01..AC-06, AC-07, AC-08, AC-09, AC-11, AC-12, AC-14, AC-16, AC-17): the two-tenant suite on a real
 * PostgreSQL. ciOnly: skipped without OAUTH_DATABASE_URL, and a skipped suite is never evidence.
 *
 *  - The HTTP twins run the real controller, service, repository, validation pipe and exception filter on the
 *    CI database (created by `prisma db push`, so it has the columns, the cascading FK and the unique index but
 *    NO RLS, REVOKE or partial indexes). Callers are real users of two seeded tenants: A (owner), B (reviewer,
 *    same tenant and team), OTHER_TEAM (same tenant, other team), ADMIN (projects:manage) and C (other tenant).
 *    Owner-only means none of them sees or changes A's rows.
 *  - The migration SQL (db/migrations/202610181400_todos_v2_foundation) is read from disk: the pre files and
 *    verify.sql run inside a transaction that is always rolled back (this covers what the schema push cannot
 *    create: RLS and the REVOKE); the post backfill runs for real on seeded legacy rows.
 */
const FOLDER = join(__dirname, '../../../../../db/migrations/202610181400_todos_v2_foundation');
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

jest.setTimeout(120_000);

class DbAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const userId = req.headers['x-test-user'];
    if (!userId) throw new UnauthorizedException();
    req.user = {
      userId,
      tenantId: req.headers['x-test-tenant'],
      teamId: req.headers['x-test-team'],
      teamIds: [req.headers['x-test-team']],
    };
    return true;
  }
}

describeDb('todo-items on PostgreSQL: owner-only twins, dates, status, limits, backfill, cascade', () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let app: INestApplication;
  let seedA: ProjectsDbSeed;
  let seedC: ProjectsDbSeed;
  const extraUsers: string[] = [];
  let nowMs = Date.parse('2026-10-18T09:00:00Z');

  type Who = { id: string; tenant: string; team: string };
  let A: Who, B: Who, OTHER_TEAM: Who, ADMIN: Who, C: Who;

  const as = (who: Who) => {
    const agent = request(app.getHttpServer());
    const wrap = (r: request.Test) =>
      r.set('x-test-user', who.id).set('x-test-tenant', who.tenant).set('x-test-team', who.team);
    return {
      get: (url: string) => wrap(agent.get(url)),
      post: (url: string) => wrap(agent.post(url)),
      patch: (url: string) => wrap(agent.patch(url)),
      delete: (url: string) => wrap(agent.delete(url)),
    };
  };
  const errorOf = (res: request.Response) => res.body.error.message;
  const rowsOf = (userId: string) => prisma.todoItem.findMany({ where: { user_id: userId }, orderBy: { id: 'asc' } });
  const newUser = async (label: string) => {
    const id = randomUUID();
    await prisma.user.create({ data: { id, email: `todos-${label}-${id.slice(0, 8)}@example.invalid`, name: label, type: 'enterprise' } });
    extraUsers.push(id);
    return id;
  };

  beforeAll(async () => {
    const url = testDatabaseUrl();
    prisma = new PrismaClient({ datasources: { db: { url } } });
    pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
    seedA = await seedProjectsTenant(prisma);
    seedC = await seedProjectsTenant(prisma);
    A = { id: seedA.owner, tenant: seedA.tenantId, team: seedA.teamA };
    B = { id: seedA.reviewer, tenant: seedA.tenantId, team: seedA.teamA };
    OTHER_TEAM = { id: seedA.otherTeamUser, tenant: seedA.tenantId, team: seedA.teamB };
    ADMIN = { id: seedA.manager, tenant: seedA.tenantId, team: seedA.teamB };
    C = { id: seedC.owner, tenant: seedC.tenantId, team: seedC.teamA };

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule],
      controllers: [TodoItemsController],
      providers: [TodoItemsService, TodoItemsRepository, { provide: TODO_CLOCK, useValue: { now: () => new Date(nowMs) } }],
    })
      .overrideGuard(AuthGuard)
      .useClass(DbAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.todoItem.deleteMany({ where: { user_id: { in: [A.id, B.id, OTHER_TEAM.id, ADMIN.id, C.id, ...extraUsers] } } });
    await prisma?.user.deleteMany({ where: { id: { in: extraUsers } } });
    await cleanupProjectsTenant(prisma, seedA);
    await cleanupProjectsTenant(prisma, seedC);
    await pool?.end();
    await prisma?.$disconnect();
  });

  describe('AC-01..AC-04, AC-17: another user sees and changes none of A data', () => {
    let aTodo: string;
    let aClosed: string;
    let bTodo: string;
    const FOREIGN_CALLERS = (): Array<[string, Who]> => [
      ['B (same tenant and team)', B],
      ['a member of another team in the tenant', OTHER_TEAM],
      ['an administrator with projects:manage', ADMIN],
      ['C (other tenant)', C],
    ];

    beforeAll(async () => {
      const created = await as(A)
        .post('/todo-items')
        .send({ title: 'A-private-title', content: 'A private content', category: 'only-a-category', tags: ['only-a'], scheduledFor: '2026-10-20', priority: 'high' })
        .expect(201);
      aTodo = created.body.id;
      aClosed = (await as(A).post('/todo-items').send({ title: 'A closed', content: 'c', status: 'completed' }).expect(201)).body.id;
      bTodo = (await as(B).post('/todo-items').send({ title: 'B own', content: 'c', tags: ['only-b'] }).expect(201)).body.id;
    });

    it.each([0, 1, 2, 3])('caller %# gets none of A rows from list, stats, categories, tags, search, overdue and upcoming', async (i) => {
      const [, who] = FOREIGN_CALLERS()[i];
      const ownIds = (await rowsOf(who.id)).map((r) => r.id).sort();

      const list = await as(who).get('/todo-items').expect(200);
      expect(list.body.map((r: any) => r.id).sort()).toEqual(ownIds);
      expect((await as(who).get('/todo-items/stats').expect(200)).body.total).toBe(ownIds.length);
      expect((await as(who).get('/todo-items/categories').expect(200)).body).not.toContain('only-a-category');
      expect((await as(who).get('/todo-items/tags').expect(200)).body).not.toContain('only-a');
      expect((await as(who).get('/todo-items/search?q=private').expect(200)).body).toEqual([]);
      for (const path of ['/todo-items/overdue', '/todo-items/upcoming?days=365']) {
        const res = await as(who).get(path).expect(200);
        expect(res.body.some((r: any) => r.user_id === A.id)).toBe(false);
      }
      expect((await as(who).get('/todo-items?status=completed&status=pending&limit=1000').expect(200)).body.every((r: any) => r.user_id === who.id)).toBe(true);
    });

    it.each([0, 1, 2, 3])('caller %# gets the same 404 for A ids as for an unused id and A rows stay unchanged', async (i) => {
      const [, who] = FOREIGN_CALLERS()[i];
      const before = JSON.stringify(await rowsOf(A.id));
      const unused = randomUUID();
      const attempts: Array<(id: string) => request.Test> = [
        (id) => as(who).get(`/todo-items/${id}`),
        (id) => as(who).patch(`/todo-items/${id}`).send({ title: 'hijacked' }),
        (id) => as(who).patch(`/todo-items/${id}/status`).send({ status: 'completed' }),
        (id) => as(who).patch(`/todo-items/${id}/priority`).send({ priority: 'urgent' }),
        (id) => as(who).delete(`/todo-items/${id}`),
      ];
      for (const attempt of attempts) {
        const foreign = await attempt(aTodo).expect(404);
        const absent = await attempt(unused).expect(404);
        expect(errorOf(foreign)).toEqual({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
        expect(foreign.body.error).toEqual(absent.body.error);
      }
      await as(who).delete(`/todo-items/${aClosed}`).expect(404);
      expect(JSON.stringify(await rowsOf(A.id))).toBe(before);
      expect(bTodo).toBeDefined();
    });

    it('AC-18: the owner gets the same todos whatever tenant the token carries', async () => {
      const first = await as(A).get('/todo-items').expect(200);
      const second = await as({ ...A, tenant: C.tenant, team: C.team }).get('/todo-items').expect(200);
      expect(second.body.map((r: any) => r.id)).toEqual(first.body.map((r: any) => r.id));
    });

    it('the owner reads and changes their own row (control)', async () => {
      await as(A).get(`/todo-items/${aTodo}`).expect(200);
      await as(A).patch(`/todo-items/${aTodo}/priority`).send({ priority: 'low' }).expect(200);
      expect((await prisma.todoItem.findUniqueOrThrow({ where: { id: aTodo } })).priority).toBe('low');
    });

    it('AC-05: server-owned fields are rejected with 400 and nothing is written', async () => {
      const before = await prisma.todoItem.count({ where: { user_id: A.id } });
      for (const field of ['user_id', 'userId', 'id', 'position', 'closed_at', 'completed_at', 'created_at']) {
        const post = await as(A).post('/todo-items').send({ title: 'x', content: 'y', [field]: B.id }).expect(400);
        expect(errorOf(post).code).toBe('VALIDATION_FAILED');
        await as(A).patch(`/todo-items/${aTodo}`).send({ [field]: B.id }).expect(400);
      }
      expect(await prisma.todoItem.count({ where: { user_id: A.id } })).toBe(before);
      expect(await prisma.todoItem.count({ where: { user_id: B.id, title: 'x' } })).toBe(0);
    });

    it('AC-06: invalid status, priority, id and bounds are 400', async () => {
      await as(A).patch(`/todo-items/${aTodo}/status`).send({ status: 'done' }).expect(400);
      await as(A).patch(`/todo-items/${aTodo}/priority`).send({ priority: 'asap', extra: 1 }).expect(400);
      await as(A).patch('/todo-items/not-a-uuid/status').send({ status: 'completed' }).expect(400);
      await as(A).get('/todo-items?limit=1001').expect(400);
      await as(A).get(`/todo-items?category=${'c'.repeat(101)}`).expect(400);
    });
  });

  describe('AC-09, AC-10: scheduledFor and the legacy dueDate on real columns (injected clock 2026-10-18)', () => {
    beforeEach(() => {
      nowMs = Date.parse('2026-10-18T09:00:00Z');
    });

    it('scheduledFor sets scheduled_for and due_date at 00:00:00Z', async () => {
      const id = (await as(A).post('/todo-items').send({ title: 'd1', content: 'c', scheduledFor: '2026-10-20' }).expect(201)).body.id;
      const got = (await as(A).get(`/todo-items/${id}`).expect(200)).body;
      expect(got.scheduled_for).toBe('2026-10-20');
      expect(got.due_date).toBe('2026-10-20T00:00:00.000Z');
    });

    it('legacy dueDate round trip: stored verbatim, scheduled_for derived', async () => {
      const id = (await as(A).post('/todo-items').send({ title: 'd2', content: 'c' }).expect(201)).body.id;
      await as(A).patch(`/todo-items/${id}`).send({ dueDate: '2026-10-20T03:00:00.000Z' }).expect(200);
      const got = (await as(A).get(`/todo-items/${id}`).expect(200)).body;
      expect(got.due_date).toBe('2026-10-20T03:00:00.000Z');
      expect(got.scheduled_for).toBe('2026-10-20');
    });

    it('a disagreeing pair is TODO_DATE_CONFLICT and null clears both', async () => {
      const id = (await as(A).post('/todo-items').send({ title: 'd3', content: 'c', scheduledFor: '2026-10-20' }).expect(201)).body.id;
      const conflict = await as(A).patch(`/todo-items/${id}`).send({ scheduledFor: '2026-10-25', dueDate: '2026-10-20T00:00:00.000Z' }).expect(400);
      expect(errorOf(conflict).code).toBe('TODO_DATE_CONFLICT');
      await as(A).patch(`/todo-items/${id}`).send({ scheduledFor: null }).expect(200);
      const got = (await as(A).get(`/todo-items/${id}`).expect(200)).body;
      expect([got.scheduled_for, got.due_date]).toEqual([null, null]);
    });

    it('accepts 2026-10-17, rejects 2026-10-16, and keeps an overdue todo editable', async () => {
      await as(A).post('/todo-items').send({ title: 'p1', content: 'c', scheduledFor: '2026-10-17' }).expect(201);
      const rejected = await as(A).post('/todo-items').send({ title: 'p2', content: 'c', scheduledFor: '2026-10-16' }).expect(400);
      expect(errorOf(rejected).code).toBe('TODO_DATE_IN_PAST');

      const id = (await as(A).post('/todo-items').send({ title: 'p3', content: 'c', scheduledFor: '2026-10-18' }).expect(201)).body.id;
      nowMs = Date.parse('2026-11-30T09:00:00Z'); // the todo is now overdue
      await as(A).patch(`/todo-items/${id}`).send({ title: 'still editable' }).expect(200);
      await as(A).patch(`/todo-items/${id}`).send({ scheduledFor: '2026-10-18' }).expect(200);
      await as(A).patch(`/todo-items/${id}`).send({ scheduledFor: '2026-10-19' }).expect(400);
    });
  });

  describe('AC-11: closed_at and completed_at follow the status on every endpoint', () => {
    const read = async (id: string) => prisma.todoItem.findUniqueOrThrow({ where: { id } });

    it('sets, keeps, moves and clears the close time', async () => {
      nowMs = Date.parse('2026-10-18T09:00:00Z');
      const done = (await as(A).post('/todo-items').send({ title: 's0', content: 'c', status: 'completed' }).expect(201)).body.id;
      expect((await read(done)).closed_at).toEqual(new Date(nowMs));

      const id = (await as(A).post('/todo-items').send({ title: 's1', content: 'c' }).expect(201)).body.id;
      expect(await read(id)).toMatchObject({ closed_at: null, completed_at: null });

      nowMs += 60_000;
      await as(A).patch(`/todo-items/${id}/status`).send({ status: 'completed' }).expect(200);
      const first = await read(id);
      expect([first.closed_at, first.completed_at]).toEqual([new Date(nowMs), new Date(nowMs)]);

      nowMs += 60_000; // re-sending the same status through both endpoints changes nothing
      await as(A).patch(`/todo-items/${id}/status`).send({ status: 'completed' }).expect(200);
      await as(A).patch(`/todo-items/${id}`).send({ status: 'completed' }).expect(200);
      const resent = await read(id);
      expect([resent.closed_at, resent.completed_at]).toEqual([first.closed_at, first.completed_at]);

      await as(A).patch(`/todo-items/${id}`).send({ status: 'cancelled' }).expect(200);
      const cancelled = await read(id);
      expect([cancelled.closed_at, cancelled.completed_at]).toEqual([new Date(nowMs), null]);

      await as(A).patch(`/todo-items/${id}`).send({ status: 'in_progress' }).expect(200);
      expect(await read(id)).toMatchObject({ closed_at: null, completed_at: null });
    });
  });

  describe('AC-12, AC-14: limits, append position and rows from the previous build', () => {
    it('answers the 10001st todo with 409 TODO_LIMIT_REACHED and writes nothing', async () => {
      const userId = await newUser('cap');
      const who: Who = { id: userId, tenant: A.tenant, team: A.team };
      await prisma.todoItem.createMany({
        data: Array.from({ length: 10000 }, (_, i) => ({ user_id: userId, title: `t${i}`, content: 'c', position: (i + 1) * 65536 })),
      });
      const res = await as(who).post('/todo-items').send({ title: 'one too many', content: 'c' }).expect(409);
      expect(errorOf(res).code).toBe('TODO_LIMIT_REACHED');
      expect(await prisma.todoItem.count({ where: { user_id: userId } })).toBe(10000);

      await prisma.todoItem.deleteMany({ where: { user_id: userId, title: 't0' } });
      const ok = await as(who).post('/todo-items').send({ title: 'fits now', content: 'c' }).expect(201);
      expect(ok.body.position).toBe(10000 * 65536 + 65536);
    });

    it('rejects 21 tags, a 51-character tag and a blank tag; stores duplicates once in lower case', async () => {
      const before = await prisma.todoItem.count({ where: { user_id: A.id } });
      for (const tags of [Array.from({ length: 21 }, (_, i) => `t${i}`), ['a'.repeat(51)], ['ok', ' ']]) {
        await as(A).post('/todo-items').send({ title: 'tags', content: 'c', tags }).expect(400);
      }
      expect(await prisma.todoItem.count({ where: { user_id: A.id } })).toBe(before);
      const stored = await as(A).post('/todo-items').send({ title: 'tags ok', content: 'c', tags: ['Work', 'WORK', ' work '] }).expect(201);
      expect(stored.body.tags).toEqual(['work']);
    });

    it('serves, updates and appends after rows of the previous build (new columns NULL)', async () => {
      const userId = await newUser('legacy');
      const who: Who = { id: userId, tenant: A.tenant, team: A.team };
      const legacy = await prisma.todoItem.create({ data: { user_id: userId, title: 'legacy', content: 'c', tags: ['Mixed Case'] } });
      expect(legacy).toMatchObject({ scheduled_for: null, closed_at: null, position: null });

      const got = await as(who).get(`/todo-items/${legacy.id}`).expect(200);
      expect(got.body).toMatchObject({ scheduled_for: null, closed_at: null, position: null });
      expect((await as(who).get('/todo-items').expect(200)).body).toHaveLength(1);
      await as(who).patch(`/todo-items/${legacy.id}`).send({ title: 'renamed', tags: ['Mixed Case'] }).expect(200);
      expect((await prisma.todoItem.findUniqueOrThrow({ where: { id: legacy.id } })).tags).toEqual(['Mixed Case']); // tolerated, not rewritten

      const created = await as(who).post('/todo-items').send({ title: 'new build', content: 'c' }).expect(201);
      expect(created.body.position).toBe(65536);
    });
  });

  describe('AC-08, AC-14: the backfill (20_backfill.post.sql) on seeded legacy rows', () => {
    const runBackfill = async () => {
      const client = await pool.connect();
      try {
        // the runner sends a no-transaction file statement by statement, in autocommit
        for (const statement of splitStatements(sqlOf('20_backfill.post.sql')) as string[]) await client.query(statement);
      } finally {
        client.release();
      }
    };
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    const RANK: Record<string, number> = { low: 0, medium: 1, high: 2, urgent: 3 };

    it('derives scheduled_for and closed_at, numbers positions after the owner maximum, and is idempotent', async () => {
      const userId = await newUser('backfill');
      const base = (title: string, extra: Record<string, unknown>) => ({
        user_id: userId,
        title,
        content: 'c',
        created_at: new Date('2026-10-01T10:00:00Z'),
        updated_at: new Date('2026-10-02T10:00:00Z'),
        ...extra,
      });
      const legacyRows = [
        base('utc-midnight', { due_date: new Date('2026-10-20T00:00:00Z'), priority: 'medium' }),
        base('utc+2', { due_date: new Date('2026-10-19T22:00:00Z'), priority: 'high' }),
        base('utc-3', { due_date: new Date('2026-10-20T03:00:00Z'), priority: 'high', created_at: new Date('2026-10-03T10:00:00Z') }),
        base('utc+12', { due_date: new Date('2026-10-19T12:00:00Z'), priority: 'urgent' }),
        base('utc-12', { due_date: new Date('2026-10-20T12:00:00Z'), priority: 'low' }),
        base('not-midnight', { due_date: new Date('2026-10-20T15:07:00Z'), priority: 'medium' }),
        base('nepal', { due_date: new Date('2026-10-19T18:15:00Z'), priority: 'medium' }),
        base('no-date', { due_date: null, priority: 'medium' }),
        base('completed', { status: 'completed', completed_at: new Date('2026-10-05T08:00:00Z'), priority: 'medium' }),
        base('completed-no-stamp', { status: 'completed', completed_at: null, priority: 'medium' }),
        base('cancelled', { status: 'cancelled', priority: 'medium' }),
      ];
      await prisma.todoItem.createMany({ data: legacyRows as any });
      // a todo created by the new build before the backfill ran: it keeps its position
      const created = await prisma.todoItem.create({ data: { user_id: userId, title: 'new build', content: 'c', position: 65536, scheduled_for: new Date('2026-10-30T00:00:00Z') } });
      const before = await rowsOf(userId);

      await runBackfill();
      const after = await rowsOf(userId);
      const by = (title: string) => after.find((r) => r.title === title)!;

      expect(day(by('utc-midnight').scheduled_for)).toBe('2026-10-20');
      expect(day(by('utc+2').scheduled_for)).toBe('2026-10-20');
      expect(day(by('utc-3').scheduled_for)).toBe('2026-10-20');
      expect(day(by('utc+12').scheduled_for)).toBe('2026-10-20');
      expect(day(by('utc-12').scheduled_for)).toBe('2026-10-21');
      expect(day(by('not-midnight').scheduled_for)).toBe('2026-10-20');
      expect(day(by('nepal').scheduled_for)).toBe('2026-10-20');
      expect(by('no-date').scheduled_for).toBeNull();
      expect(day(after.find((r) => r.id === created.id)!.scheduled_for)).toBe('2026-10-30'); // already set: untouched

      expect(iso(by('completed').closed_at)).toBe('2026-10-05T08:00:00.000Z');
      expect(iso(by('completed-no-stamp').closed_at)).toBe('2026-10-02T10:00:00.000Z'); // updated_at
      expect(iso(by('cancelled').closed_at)).toBe('2026-10-02T10:00:00.000Z');
      expect(by('utc-midnight').closed_at).toBeNull();

      // positions: the new build's row keeps 65536; legacy rows follow in the legacy order, gaps of 65536
      expect(after.find((r) => r.id === created.id)!.position).toBe(65536);
      const numbered = after.filter((r) => r.id !== created.id);
      const oracle = [...before.filter((r) => r.id !== created.id)].sort(
        (a, b) =>
          RANK[b.priority] - RANK[a.priority] ||
          (a.due_date === null ? 1 : 0) - (b.due_date === null ? 1 : 0) ||
          (a.due_date && b.due_date ? a.due_date.getTime() - b.due_date.getTime() : 0) ||
          b.created_at.getTime() - a.created_at.getTime() ||
          (a.id < b.id ? -1 : 1),
      );
      expect(oracle.map((r) => by(r.title).position)).toEqual(oracle.map((_, i) => 65536 + (i + 1) * 65536));
      expect(numbered.every((r) => r.position !== null)).toBe(true);

      // legacy columns are never written
      for (const r of before) {
        const a = after.find((x) => x.id === r.id)!;
        expect([a.due_date, a.completed_at, a.status, a.priority, a.updated_at, a.title]).toEqual([r.due_date, r.completed_at, r.status, r.priority, r.updated_at, r.title]);
      }

      await runBackfill(); // idempotent
      expect(JSON.stringify(await rowsOf(userId))).toBe(JSON.stringify(after));
    });
  });

  describe('AC-16: deleting a user deletes their todos', () => {
    it('leaves no todo row behind', async () => {
      const userId = await newUser('cascade');
      await prisma.todoItem.createMany({ data: [1, 2, 3].map((i) => ({ user_id: userId, title: `c${i}`, content: 'c' })) });
      expect(await prisma.todoItem.count({ where: { user_id: userId } })).toBe(3);
      await prisma.user.delete({ where: { id: userId } });
      expect(await prisma.todoItem.count({ where: { user_id: userId } })).toBe(0);
      extraUsers.splice(extraUsers.indexOf(userId), 1);
    });
  });

  describe('AC-07: the pre files and verify.sql on the pushed schema (rolled back)', () => {
    /** The pre files as the runner applies them; CONCURRENTLY is dropped because this runs in a transaction. */
    const applyPre = async (client: PoolClient) => {
      await client.query(sqlOf('00_columns_rls.sql'));
      await client.query(sqlOf('05_user_fk.sql'));
      for (const statement of splitStatements(sqlOf('10_indexes.sql')) as string[]) {
        await client.query(statement.replace(/ CONCURRENTLY/g, ''));
      }
    };
    const verify = (client: PoolClient) => client.query(sqlOf('verify.sql'));
    const expectVerifyFails = async (client: PoolClient, fragment: RegExp, breakIt: string) => {
      await client.query('SAVEPOINT broken');
      await client.query(breakIt);
      await expect(verify(client)).rejects.toThrow(fragment);
      await client.query('ROLLBACK TO SAVEPOINT broken');
    };

    it('applies idempotently and verify.sql passes: RLS on, no policy, no PostgREST privileges, one cascading FK, valid indexes', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await applyPre(client);
        await applyPre(client); // idempotent
        await verify(client);
        const rls = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.todo_items'::regclass`);
        expect(rls.rows[0].relrowsecurity).toBe(true);
      });
    });

    it('verify.sql fails on each broken invariant', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await applyPre(client);
        await expectVerifyFails(client, /row level security is not enabled/, 'ALTER TABLE public.todo_items DISABLE ROW LEVEL SECURITY');
        await expectVerifyFails(client, /must have no policy/, 'CREATE POLICY todo_items_open ON public.todo_items USING (true)');
        await expectVerifyFails(client, /missing or mistyped nullable columns/, 'ALTER TABLE public.todo_items DROP COLUMN position');
        await expectVerifyFails(client, /missing or invalid indexes/, 'DROP INDEX public.todo_items_user_id_position_id_idx');
        await expectVerifyFails(
          client,
          /ON DELETE CASCADE/,
          `ALTER TABLE public.todo_items DROP CONSTRAINT todo_items_user_id_fkey;
           ALTER TABLE public.todo_items ADD CONSTRAINT todo_items_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE NO ACTION`,
        );
      });
    });

    it('05_user_fk.sql turns a non-cascading, differently named user FK into the single cascading one', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await client.query(`ALTER TABLE public.todo_items DROP CONSTRAINT todo_items_user_id_fkey`);
        await client.query(
          `ALTER TABLE public.todo_items ADD CONSTRAINT todo_items_legacy_fk FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE RESTRICT`,
        );
        await applyPre(client);
        const fks = await client.query(
          `SELECT conname, confdeltype, convalidated FROM pg_constraint
            WHERE conrelid = 'public.todo_items'::regclass AND contype = 'f' AND confrelid = 'public.users'::regclass`,
        );
        expect(fks.rows).toEqual([{ conname: 'todo_items_user_id_fkey', confdeltype: 'c', convalidated: true }]);
        await verify(client);
      });
    });

    it('00_columns_rls.sql revokes privileges that PostgREST roles hold, whatever the current state', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        const { rows } = await client.query(`SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')`);
        const present = new Set(rows.map((r) => r.rolname as string));
        for (const role of ['anon', 'authenticated']) if (!present.has(role)) await client.query(`CREATE ROLE ${role} NOLOGIN`); // rolled back
        await applyPre(client);
        await client.query('GRANT SELECT, INSERT ON public.todo_items TO anon, authenticated');
        await client.query('SAVEPOINT after_grant'); // a RAISE in verify.sql aborts the transaction; keep the grant, drop the abort
        await expect(verify(client)).rejects.toThrow(/PostgREST roles still hold privileges/);
        await client.query('ROLLBACK TO SAVEPOINT after_grant');
        await client.query(sqlOf('00_columns_rls.sql'));
        await verify(client);
      });
    });
  });
});
