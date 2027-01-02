import { randomUUID } from 'node:crypto';
import { CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma, PrismaClient, TodoPriority, TodoStatus } from '@prisma/client';
import { Pool } from 'pg';
import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { applyRequestDefaults } from '../../../../config/request-defaults.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsModule } from '../../../../access/permissions/permissions.module.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { DatabaseModule } from '../../../../database/database.module.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoViewsRepository } from '../../../../modules/todo-items/infrastructure/todo-views.repository.js';
import { TodoPositionRepository } from '../../../../modules/todo-items/infrastructure/todo-position.repository.js';
import { TodoChecklistRepository } from '../../../../modules/todo-items/infrastructure/todo-checklist.repository.js';
import { TodoPositionService } from '../../../../modules/todo-items/todo-position.service.js';
import { TodoChecklistService } from '../../../../modules/todo-items/todo-checklist.service.js';
import { TodoSpecLinkResolver } from '../../../../modules/todo-items/todo-spec-link.resolver.js';
import { TodoUserThrottlerGuard } from '../../../../modules/todo-items/user-throttler.guard.js';
import { encodeCursor } from '../../../../modules/todo-items/todo-cursor.js';
import { TODO_CLOCK } from '../../../../modules/todo-items/todo-clock.js';
import { ProjectsDbSeed, cleanupProjectsTenant, describeDb, seedProjectsTenant } from '../projects/projects-db.harness.js';

const { testDatabaseUrl } = require('../../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-145.10 (AC-03, AC-06, AC-09, AC-10, AC-12, AC-13, AC-14, AC-17, AC-22): the two-tenant suite of the todo
 * views, manual order, checklist and spec link on a real PostgreSQL. ciOnly: skipped without OAUTH_DATABASE_URL,
 * and a skipped suite is never evidence.
 *
 * Same harness as todo-items.db.integration.spec.ts: the real controller, services, repositories, spec-link
 * resolver, throttle guard, validation pipe and exception filter on the CI database (created by `prisma db push`:
 * columns, the composite checklist FK, the cascades and the unique index, but NO RLS, REVOKE or partial indexes).
 * Only AuthGuard is replaced by a guard that builds `req.user` from headers, so a test chooses the user, the tenant
 * and the `teamIds` the route sees (AC-22). The real ProjectAccessService and PermissionsService decide readability.
 *
 * Callers: X tenant users A (owner of the data), B (same team, a "team member"), OTHER_TEAM (same tenant, not in the
 * spec's team), ADMIN (projects:manage) and C of tenant Y.
 */
jest.setTimeout(180_000);

const TODAY = '2026-10-18';
const NOW = Date.parse('2026-10-18T09:00:00Z');
const DAY_MS = 86_400_000;
const SPEC_NOT_FOUND = 'SPEC_NOT_FOUND_OR_UNREADABLE';

class DbAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const userId = req.headers['x-test-user'];
    if (!userId) throw new UnauthorizedException();
    const teams = req.headers['x-test-teams'];
    req.user = {
      userId,
      tenantId: req.headers['x-test-tenant'],
      teamId: req.headers['x-test-team'],
      // x-test-teams: "none" = no team on the token (AC-22), else a comma list; absent = the active team only
      teamIds: teams === undefined ? [req.headers['x-test-team']] : teams === 'none' ? [] : String(teams).split(','),
    };
    return true;
  }
}

describeDb('todo-items v2 on PostgreSQL: views, manual order, checklist, spec link (two tenants)', () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let app: NestExpressApplication;
  let seedX: ProjectsDbSeed;
  let seedY: ProjectsDbSeed;
  const extraUsers: string[] = [];
  const queries: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  type Who = { id: string; tenant: string; team: string };
  type Over = { tenant?: string; team?: string; teams?: string[] | 'none' };
  let A: Who, B: Who, OTHER_TEAM: Who, ADMIN: Who, C: Who;
  let S1: { id: string }, S2: { id: string }, S3: { id: string }, S4: { id: string }, SW: { id: string };
  let projectW: { id: string };

  const as = (who: Who, over: Over = {}) => {
    const agent = request(app.getHttpServer());
    const wrap = (r: request.Test) => {
      r.set('x-test-user', who.id).set('x-test-tenant', over.tenant ?? who.tenant).set('x-test-team', over.team ?? who.team);
      if (over.teams) r.set('x-test-teams', over.teams === 'none' ? 'none' : over.teams.join(','));
      return r;
    };
    return {
      get: (url: string) => wrap(agent.get(url)),
      post: (url: string) => wrap(agent.post(url)),
      patch: (url: string) => wrap(agent.patch(url)),
      delete: (url: string) => wrap(agent.delete(url)),
    };
  };
  const errorOf = (res: request.Response) => res.body.error.message;
  const todosOf = (userId: string) => prisma.todoItem.findMany({ where: { user_id: userId }, orderBy: { id: 'asc' } });
  const itemsOf = (userId: string) => prisma.todoChecklistItem.findMany({ where: { user_id: userId }, orderBy: { id: 'asc' } });
  const orderedIds = async (userId: string) =>
    (await prisma.todoItem.findMany({ where: { user_id: userId }, orderBy: [{ position: 'asc' }, { id: 'asc' }], select: { id: true } })).map((r) => r.id);
  const newUser = async (label: string) => {
    const id = randomUUID();
    await prisma.user.create({ data: { id, email: `todos2-${label}-${id.slice(0, 8)}@example.invalid`, name: label, type: 'enterprise' } });
    extraUsers.push(id);
    return id;
  };
  const asNew = async (label: string): Promise<Who> => ({ id: await newUser(label), tenant: A.tenant, team: A.team });
  const resetCallers = () => prisma.todoItem.deleteMany({ where: { user_id: { in: [A.id, B.id, OTHER_TEAM.id, ADMIN.id, C.id] } } });
  const midnight = (day: string) => new Date(`${day}T00:00:00.000Z`);
  const dayAt = (offset: number) => new Date(Date.parse(`${TODAY}T00:00:00.000Z`) + offset * DAY_MS).toISOString().slice(0, 10);
  const create = async (who: Who, body: Record<string, unknown>, over: Over = {}) =>
    (await as(who, over).post('/todo-items').send({ title: 't', content: 'c', ...body }).expect(201)).body;
  const sanitized = (res: request.Response) => {
    const { timestamp: _t, requestId: _r, correlationId: _c, ...rest } = res.body;
    return rest;
  };

  beforeAll(async () => {
    const url = testDatabaseUrl();
    prisma = new PrismaClient({ datasources: { db: { url } } });
    pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000, max: 4 });
    seedX = await seedProjectsTenant(prisma);
    seedY = await seedProjectsTenant(prisma);
    A = { id: seedX.owner, tenant: seedX.tenantId, team: seedX.teamA };
    B = { id: seedX.reviewer, tenant: seedX.tenantId, team: seedX.teamA };
    OTHER_TEAM = { id: seedX.otherTeamUser, tenant: seedX.tenantId, team: seedX.teamB };
    ADMIN = { id: seedX.manager, tenant: seedX.tenantId, team: seedX.teamB };
    C = { id: seedY.owner, tenant: seedY.tenantId, team: seedY.teamA };

    // projects TDV (team A) and TDW (team A, soft-deleted by a test) and TDB (team B): readable by team A members only / team B only
    const project = (key: string, team: string) =>
      prisma.project.create({ data: { tenant_id: seedX.tenantId, team_id: team, name: `Project ${key}`, key, created_by: A.id } });
    const spec = (projectId: string, key: string, title: string) =>
      prisma.spec.create({ data: { tenant_id: seedX.tenantId, project_id: projectId, key, title, owner_id: A.id, created_by: A.id } });
    const pV = await project('TDV', seedX.teamA);
    projectW = await project('TDW', seedX.teamA);
    const pB = await project('TDB', seedX.teamB);
    S1 = await spec(pV.id, 'TDV-1', 'Linked spec title ZQX');
    S2 = await spec(pV.id, 'TDV-2', 'Spec to soft-delete');
    S3 = await spec(pV.id, 'TDV-3', 'Spec to hard-delete');
    S4 = await spec(pV.id, 'TDV-4', 'Spec for query counts');
    SW = await spec(projectW.id, 'TDW-1', 'Spec of a deleted project');
    await spec(pB.id, 'TDB-1', 'Spec of team B');

    for (const key of ['PRISMA_LOG_QUERIES']) savedEnv[key] = process.env[key];
    process.env.PRISMA_LOG_QUERIES = 'true'; // PrismaService then emits 'query' events (AC-14)

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, PermissionsModule],
      controllers: [TodoItemsController],
      // the providers of TodoItemsModule plus the ProjectAccessService it gets from ProjectsModule
      providers: [
        TodoItemsService,
        TodoItemsRepository,
        TodoViewsRepository,
        TodoPositionRepository,
        TodoPositionService,
        TodoChecklistRepository,
        TodoChecklistService,
        TodoSpecLinkResolver,
        TodoUserThrottlerGuard,
        ProjectAccessService,
        { provide: TODO_CLOCK, useValue: { now: () => new Date(NOW) } },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(DbAuthGuard)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyRequestDefaults(app);
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
    (app.get(PrismaService, { strict: false }) as any).$on('query', (e: { query: string }) => queries.push(e.query));
  });

  afterAll(async () => {
    await app?.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const everyone = [A?.id, B?.id, OTHER_TEAM?.id, ADMIN?.id, C?.id, ...extraUsers].filter(Boolean);
    await prisma?.todoItem.deleteMany({ where: { user_id: { in: everyone } } }); // checklist rows follow through the FK
    await prisma?.user.deleteMany({ where: { id: { in: extraUsers } } });
    await cleanupProjectsTenant(prisma, seedX);
    await cleanupProjectsTenant(prisma, seedY);
    await pool?.end();
    await prisma?.$disconnect();
  });

  // ------------------------------------------------------------------------------------------------------
  // AC-03: keyset paging over equal keys and NULL positions
  // ------------------------------------------------------------------------------------------------------
  describe('AC-03: every todo exactly once, in the specified order, whatever the page boundaries', () => {
    interface Seeded {
      id: string;
      title: string;
      status: TodoStatus;
      priority: TodoPriority;
      scheduled: string | null;
      position: number | null;
      created: Date;
      closed: Date | null;
    }
    type Bucket = 'today' | 'upcoming' | 'someday' | 'logbook';
    type Key = string | number | null;
    type SortKeys = Array<[Key, 'asc' | 'desc']>;

    const PRIORITIES: TodoPriority[] = ['low', 'medium', 'high', 'urgent'];
    const RANK: Record<string, number> = { low: 1, medium: 2, high: 3, urgent: 4 };
    const CREATED_BASE = Date.parse('2026-10-01T10:00:00Z');
    const CLOSED_AT = Date.parse('2026-10-18T08:00:00.000Z');
    const pad = (n: number) => String(n).padStart(3, '0');
    const N = 120;

    const row = (i: number, over: Partial<Seeded>): Seeded => ({
      id: randomUUID(),
      // 'Item' and 'item' sort together under lower(), so ties are resolved by the id
      title: `${i % 2 ? 'Item' : 'item'} ${pad(Math.floor(i / 2) % 30)}`,
      status: 'pending',
      priority: PRIORITIES[i % 4],
      scheduled: null,
      position: i % 7 === 0 ? null : (i % 13) * 65536 + 1, // NULLs and many equal positions
      created: new Date(CREATED_BASE + (i % 17) * 1000), // many equal creation times
      closed: null,
      ...over,
    });
    const range = (n: number) => Array.from({ length: n }, (_, i) => i);

    const DATA: Record<Bucket, Seeded[]> = {
      today: range(N).map((i) =>
        i % 3 === 0
          ? row(i, { status: 'in_progress', scheduled: [null, dayAt(5), dayAt(-3)][Math.floor(i / 3) % 3] })
          : row(i, { scheduled: [dayAt(0), dayAt(-1), dayAt(-8), dayAt(-30)][i % 4] }),
      ),
      upcoming: range(N).map((i) => row(i, { scheduled: dayAt(1 + (i % 9)), position: i % 5 === 0 ? null : (i % 11) * 10 })),
      someday: range(N).map((i) => row(i, {})),
      logbook: range(N).map((i) =>
        row(i, {
          status: i % 2 ? 'completed' : 'cancelled',
          // 100 closed at the very same instant, 17 at other instants, 3 legacy rows without a close time
          closed: i % 40 === 39 ? null : new Date(i < 100 ? CLOSED_AT : CLOSED_AT - (i - 99) * 60_000),
        }),
      ),
    };

    const keysOf = (bucket: Bucket, sort: string, r: Seeded): SortKeys => {
      switch (sort) {
        case 'manual':
          return bucket === 'upcoming' ? [[r.scheduled, 'asc'], [r.position, 'asc'], [r.id, 'asc']] : [[r.position, 'asc'], [r.id, 'asc']];
        case 'date':
          return [[r.scheduled, 'asc'], [r.position, 'asc'], [r.id, 'asc']];
        case 'priority':
          return [[RANK[r.priority], 'desc'], [r.position, 'asc'], [r.id, 'asc']];
        case 'created':
          return [[r.created.toISOString(), 'desc'], [r.id, 'asc']];
        case 'title':
          return [[r.title.toLowerCase(), 'asc'], [r.id, 'asc']];
        default:
          return [[r.closed ? r.closed.toISOString() : null, 'desc'], [r.id, 'asc']]; // closed_at
      }
    };
    /** NULLs last in every direction, as the SQL says (NULLS LAST); the id closes every tuple. */
    const compare = (a: SortKeys, b: SortKeys): number => {
      for (let i = 0; i < a.length; i += 1) {
        const [x, dir] = a[i];
        const [y] = b[i];
        if (x === y) continue;
        if (x === null) return 1;
        if (y === null) return -1;
        const c = x < y ? -1 : 1;
        return dir === 'asc' ? c : -c;
      }
      return 0;
    };
    const expectedOrder = (bucket: Bucket, sort: string) =>
      [...DATA[bucket]].sort((p, q) => compare(keysOf(bucket, sort, p), keysOf(bucket, sort, q))).map((r) => r.id);

    let pager: Who;

    const fetchPage = (who: Who, bucket: string, query: Record<string, string | number> = {}) =>
      as(who).get(`/todo-items/views/${bucket}`).query({ today: TODAY, ...query });
    const pageAll = async (bucket: Bucket, query: Record<string, string | number>) => {
      const ids: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const res = await fetchPage(pager, bucket, { ...query, ...(cursor ? { cursor } : {}) }).expect(200);
        ids.push(...res.body.items.map((i: { id: string }) => i.id));
        cursor = res.body.next_cursor ?? undefined;
        pages += 1;
      } while (cursor && pages < 60);
      expect(cursor).toBeUndefined(); // the last page has no next_cursor
      return ids;
    };

    beforeAll(async () => {
      pager = await asNew('pager');
      for (const bucket of Object.keys(DATA) as Bucket[]) {
        await prisma.todoItem.createMany({
          data: DATA[bucket].map((r) => ({
            id: r.id,
            user_id: pager.id,
            title: r.title,
            content: 'c',
            status: r.status,
            priority: r.priority,
            scheduled_for: r.scheduled ? midnight(r.scheduled) : null,
            position: r.position,
            created_at: r.created,
            updated_at: r.created,
            closed_at: r.closed,
          })),
        });
      }
    });

    const CASES: Array<[Bucket, string]> = [
      ['today', 'manual'],
      ['today', 'date'],
      ['today', 'priority'],
      ['today', 'created'],
      ['today', 'title'],
      ['upcoming', 'manual'],
      ['upcoming', 'date'],
      ['upcoming', 'priority'],
      ['someday', 'manual'],
      ['someday', 'title'],
      ['logbook', 'closed_at'],
    ];

    it.each(CASES)('%s sorted by %s, 25 per page: every todo once and in order', async (bucket, sort) => {
      const ids = await pageAll(bucket, { sort, limit: 25 });
      expect(new Set(ids).size).toBe(N);
      expect(ids).toEqual(expectedOrder(bucket, sort));
    });

    it.each(['today', 'upcoming', 'someday', 'logbook'] as Bucket[])('%s with the default sort and page size gives the same order', async (bucket) => {
      const ids = await pageAll(bucket, {});
      expect(ids).toEqual(expectedOrder(bucket, bucket === 'logbook' ? 'closed_at' : 'manual'));
    });

    it('the Logbook at its maximum page size (100) and a page of 1 row never repeats or skips a todo', async () => {
      const big = await fetchPage(pager, 'logbook', { limit: 100 }).expect(200);
      expect(big.body.items).toHaveLength(100);
      expect(big.body.next_cursor).toEqual(expect.any(String));
      const rest = await fetchPage(pager, 'logbook', { limit: 100, cursor: big.body.next_cursor }).expect(200);
      expect(rest.body.items).toHaveLength(20);
      expect(rest.body.next_cursor).toBeNull();
      expect([...big.body.items, ...rest.body.items].map((i: { id: string }) => i.id)).toEqual(expectedOrder('logbook', 'closed_at'));

      let cursor: string | undefined;
      const seen: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const page = await fetchPage(pager, 'logbook', { limit: 1, ...(cursor ? { cursor } : {}) }).expect(200);
        seen.push(...page.body.items.map((r: { id: string }) => r.id));
        cursor = page.body.next_cursor;
      }
      expect(seen).toEqual(expectedOrder('logbook', 'closed_at').slice(0, 6));
    });

    it('the view counts agree with the rows that were paged', async () => {
      const res = await as(pager).get('/todo-items/views').query({ today: TODAY, utc_offset: 0 }).expect(200);
      const today = res.body.today;
      expect(today.total).toBe(N);
      expect(today.now + today.overdue + today.later).toBe(N);
      expect([res.body.upcoming, res.body.someday, res.body.logbook]).toEqual([N, N, N]);
      expect(today.closed_today).toBe(DATA.logbook.filter((r) => r.closed !== null).length); // all closed on 2026-10-18 UTC
    });

    it('sorts outside the bucket are 400 VALIDATION_FAILED: closed_at only for the Logbook, the others only for open views', async () => {
      for (const [bucket, sort] of [['today', 'closed_at'], ['upcoming', 'closed_at'], ['someday', 'closed_at'], ['logbook', 'priority'], ['logbook', 'title'], ['logbook', 'manual'], ['logbook', 'date'], ['logbook', 'created'], ['today', 'priority;DROP TABLE todo_items']]) {
        const res = await fetchPage(pager, bucket, { sort }).expect(400);
        expect(errorOf(res).code).toBe('VALIDATION_FAILED');
      }
      for (const [bucket, limit] of [['today', 201], ['logbook', 101], ['today', 0]] as const) {
        await fetchPage(pager, bucket, { limit }).expect(400);
      }
      await as(pager).get('/todo-items/views/today').expect(400); // today is required
      await as(pager).get('/todo-items/views/yesterday').query({ today: TODAY }).expect(400);
    });

    describe('cursors', () => {
      const uuid = () => randomUUID();
      const b64 = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
      // [name, cursor, sort of the request]: the well-formed-looking ones are built for the sort they break
      const MALFORMED: Array<[string, string, string]> = [
        ['empty', '', 'manual'],
        ['not base64url', 'not base64!', 'manual'],
        ['quote and comment', "' OR 1=1 --", 'manual'],
        ['stacked statement', '1; DROP TABLE todo_items;--', 'manual'],
        ['url-encoded payload', '%27%3B%20DELETE%20FROM%20todo_items', 'manual'],
        ['valid base64url of text that is not JSON', Buffer.from("x'; DROP TABLE todo_items;--").toString('base64url'), 'manual'],
        ['JSON null', b64(null), 'manual'],
        ['JSON array', b64([]), 'manual'],
        ['empty object', b64({}), 'manual'],
        ['an extra field', b64({ b: 'today', s: 'manual', k: [1, uuid()], x: 1 }), 'manual'],
        ['wrong tuple length', b64({ b: 'today', s: 'manual', k: [1] }), 'manual'],
        ['position as text', b64({ b: 'today', s: 'manual', k: ['1 OR 1=1', uuid()] }), 'manual'],
        ['id that is not a uuid', b64({ b: 'today', s: 'manual', k: [1, "x' OR '1'='1"] }), 'manual'],
        ['position past int range', b64({ b: 'today', s: 'manual', k: [2 ** 40, uuid()] }), 'manual'],
        ['bucket of another view', encodeCursor('someday', 'manual', [1, uuid()]), 'manual'],
        ['sort of another order', encodeCursor('today', 'title', ['a', uuid()]), 'manual'],
        ['NUL in a text key', encodeCursor('today', 'title', ['a\u0000b', uuid()]), 'title'],
        ['non-date in a date key', encodeCursor('today', 'date', ['2026-02-31', 1, uuid()]), 'date'],
        ['non-timestamp in a time key', encodeCursor('today', 'created', ['yesterday', uuid()]), 'created'],
      ];

      it.each(MALFORMED)('%s -> 400 INVALID_CURSOR', async (_name, cursor, sort) => {
        const res = await fetchPage(pager, 'today', { cursor, sort }).expect(400);
        expect(errorOf(res).code).toBe('INVALID_CURSOR');
      });

      it('a cursor of the Today view on another bucket or another sort is INVALID_CURSOR', async () => {
        const first = await fetchPage(pager, 'today', { limit: 5 }).expect(200);
        const cursor = first.body.next_cursor;
        expect(cursor).toEqual(expect.any(String));
        expect(errorOf(await fetchPage(pager, 'someday', { cursor }).expect(400)).code).toBe('INVALID_CURSOR');
        expect(errorOf(await fetchPage(pager, 'today', { cursor, sort: 'title' }).expect(400)).code).toBe('INVALID_CURSOR');
        await fetchPage(pager, 'today', { cursor }).expect(200); // control: the same view and sort
      });

      it('array and object cursors and an over-long cursor are 400 and never reach SQL', async () => {
        await as(pager).get(`/todo-items/views/today?today=${TODAY}&cursor[]=a&cursor[]=b`).expect(400);
        await as(pager).get(`/todo-items/views/today?today=${TODAY}&cursor[a]=b`).expect(400);
        await fetchPage(pager, 'today', { cursor: 'A'.repeat(3000) }).expect(400);
      });

      it('injection-shaped TEXT inside a well-formed title cursor is just a bound value: 200, only own rows, table intact', async () => {
        const before = await prisma.todoItem.count();
        const cursor = encodeCursor('today', 'title', ["a' OR '1'='1'; DELETE FROM todo_items; --", uuid()]);
        const res = await fetchPage(pager, 'today', { sort: 'title', cursor, limit: 200 }).expect(200);
        expect(res.body.items.every((i: { user_id: string }) => i.user_id === pager.id)).toBe(true);
        expect(await prisma.todoItem.count()).toBe(before);
      });
    });
  });

  // ------------------------------------------------------------------------------------------------------
  // AC-17 (plus AC-09 / AC-12 / AC-22 on the same fixtures): nobody else touches A's data
  // ------------------------------------------------------------------------------------------------------
  describe('AC-17: B, C, OTHER_TEAM and the administrator see and change nothing of A', () => {
    let aOpen: string;
    let aClosed: string;
    let aSomeday: string;
    let aItems: string[];
    const own = new Map<string, string>(); // caller id -> own todo id
    const FOREIGN: Array<[string, () => Who, Over]> = [
      ['B (same team)', () => B, {}],
      ['OTHER_TEAM (same tenant, another team)', () => OTHER_TEAM, {}],
      ['ADMIN (projects:manage)', () => ADMIN, {}],
      ['C (other tenant)', () => C, {}],
    ];
    // the spec filter: B may read TDV-1 and ADMIN has manage (both get their own, empty, list); the others get the one 404
    const SPEC_FILTER_STATUS = [200, 404, 200, 404];
    const unknown = () => randomUUID();

    beforeAll(async () => {
      await resetCallers();
      aOpen = (await create(A, { title: 'A-secret-title', content: 'A private content', scheduledFor: TODAY, specKey: 'TDV-1', tags: ['only-a'] })).id;
      aClosed = (await create(A, { title: 'A closed', status: 'completed' })).id;
      aSomeday = (await create(A, { title: 'A someday' })).id;
      aItems = [];
      for (const text of ['A item 1', 'A item 2']) {
        aItems.push((await as(A).post(`/todo-items/${aOpen}/checklist`).send({ text }).expect(201)).body.id);
      }
      for (const who of [B, OTHER_TEAM, ADMIN, C]) own.set(who.id, (await create(who, { title: `own of ${who.id.slice(0, 4)}`, scheduledFor: TODAY })).id);
    });

    it.each([0, 1, 2, 3])('caller %# views, counts and lists hold only their own todo', async (i) => {
      const [, get, over] = FOREIGN[i];
      const who = get();
      for (const bucket of ['today', 'upcoming', 'someday', 'logbook']) {
        const res = await as(who, over).get(`/todo-items/views/${bucket}`).query({ today: TODAY }).expect(200);
        const ids = res.body.items.map((r: { id: string }) => r.id);
        expect(ids).toEqual(bucket === 'today' ? [own.get(who.id)] : []);
        expect(JSON.stringify(res.body)).not.toMatch(/A-secret-title|A private content|only-a|A closed|A someday|Linked spec title/);
      }
      const counts = (await as(who, over).get('/todo-items/views').query({ today: TODAY, utc_offset: 0 }).expect(200)).body;
      expect(counts).toMatchObject({ today: { total: 1, now: 0, overdue: 0, later: 1, closed_today: 0 }, upcoming: 0, someday: 0, logbook: 0 });
      expect(counts.version.startsWith('1:')).toBe(true);

      const list = (await as(who, over).get('/todo-items').query({ order: 'position', limit: 1000 }).expect(200)).body;
      expect(list.map((r: { id: string }) => r.id)).toEqual([own.get(who.id)]);
      expect(list.every((r: { checklist_total: number; spec: unknown }) => r.checklist_total === 0 && r.spec === null)).toBe(true);
    });

    it.each([0, 1, 2, 3])('caller %# gets the same 404 for A todo ids as for unused ids on every new write', async (i) => {
      const [, get, over] = FOREIGN[i];
      const who = get();
      const mine = own.get(who.id)!;
      const attempts: Array<[string, (id: string) => request.Test]> = [
        ['move', (id) => as(who, over).post(`/todo-items/${id}/move`).send({ afterId: mine })],
        ['checklist add', (id) => as(who, over).post(`/todo-items/${id}/checklist`).send({ text: 'hijack' })],
        ['checklist edit', (id) => as(who, over).patch(`/todo-items/${id}/checklist/${aItems[0]}`).send({ text: 'hijack' })],
        ['checklist toggle', (id) => as(who, over).patch(`/todo-items/${id}/checklist/${aItems[0]}`).send({ done: true })],
        ['checklist delete', (id) => as(who, over).delete(`/todo-items/${id}/checklist/${aItems[0]}`)],
        ['checklist move', (id) => as(who, over).post(`/todo-items/${id}/checklist/${aItems[0]}/move`).send({ afterId: aItems[1] })],
      ];
      for (const [, attempt] of attempts) {
        const foreign = await attempt(aOpen).expect(404);
        const absent = await attempt(unknown()).expect(404);
        expect(errorOf(foreign)).toEqual({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
        expect(foreign.body.error).toEqual(absent.body.error);
      }
    });

    it.each([0, 1, 2, 3])('caller %# cannot use A todos as neighbours, nor A checklist items on their own todo', async (i) => {
      const [, get, over] = FOREIGN[i];
      const who = get();
      const mine = own.get(who.id)!;
      const control = await as(who, over).post(`/todo-items/${mine}/move`).send({ afterId: unknown() }).expect(404);
      for (const neighbour of [{ afterId: aOpen }, { beforeId: aClosed }, { afterId: aSomeday }]) {
        const res = await as(who, over).post(`/todo-items/${mine}/move`).send(neighbour).expect(404);
        expect(res.body.error).toEqual(control.body.error);
      }
      // the item ids of A on the caller's OWN todo: the item is not in this todo
      for (const attempt of [
        () => as(who, over).patch(`/todo-items/${mine}/checklist/${aItems[0]}`).send({ done: true }),
        () => as(who, over).delete(`/todo-items/${mine}/checklist/${aItems[0]}`),
        () => as(who, over).post(`/todo-items/${mine}/checklist/${aItems[0]}/move`).send({ afterId: aItems[1] }),
      ]) {
        expect(errorOf(await attempt().expect(404))).toEqual({ code: 'CHECKLIST_ITEM_NOT_FOUND', message: 'Checklist item not found' });
      }
      const detail = (await as(who, over).get(`/todo-items/${mine}`).expect(200)).body;
      expect(detail.checklist).toEqual([]);
    });

    it.each([0, 1, 2, 3])('caller %# spec filter: own todos only, or the one 404 (status per caller)', async (i) => {
      const [, get, over] = FOREIGN[i];
      const who = get();
      const status = SPEC_FILTER_STATUS[i];
      const list = await as(who, over).get('/todo-items').query({ spec: 'TDV-1' }).expect(status);
      const view = await as(who, over).get('/todo-items/views/today').query({ today: TODAY, spec: 'TDV-1' }).expect(status);
      if (status === 200) {
        expect(list.body).toEqual([]);
        expect(view.body.items).toEqual([]);
      } else {
        expect(errorOf(list).code).toBe(SPEC_NOT_FOUND);
        expect(errorOf(view).code).toBe(SPEC_NOT_FOUND);
      }
    });

    it('nothing of A changed: todos, checklist items and the caller own rows are as seeded', async () => {
      const aTodosBefore = JSON.stringify(await todosOf(A.id));
      const aItemsBefore = JSON.stringify(await itemsOf(A.id));
      const ownBefore = JSON.stringify(await Promise.all([B, OTHER_TEAM, ADMIN, C].map((w) => todosOf(w.id))));
      // run the whole battery again, then compare
      for (const [, get, over] of FOREIGN) {
        const who = get();
        const mine = own.get(who.id)!;
        await as(who, over).post(`/todo-items/${aOpen}/move`).send({ afterId: mine }).expect(404);
        await as(who, over).post(`/todo-items/${aOpen}/checklist`).send({ text: 'x' }).expect(404);
        await as(who, over).patch(`/todo-items/${mine}/checklist/${aItems[1]}`).send({ done: true }).expect(404);
        await as(who, over).delete(`/todo-items/${mine}/checklist/${aItems[1]}`).expect(404);
      }
      expect(JSON.stringify(await todosOf(A.id))).toBe(aTodosBefore);
      expect(JSON.stringify(await itemsOf(A.id))).toBe(aItemsBefore);
      expect(JSON.stringify(await Promise.all([B, OTHER_TEAM, ADMIN, C].map((w) => todosOf(w.id))))).toBe(ownBefore);
      expect(await prisma.todoChecklistItem.count({ where: { user_id: { in: [B.id, OTHER_TEAM.id, ADMIN.id, C.id] } } })).toBe(0);
      expect((await prisma.todoItem.findUniqueOrThrow({ where: { id: aOpen } })).spec_id).toBe(S1.id);
    });

    it('the owner still reads and moves their own data (control)', async () => {
      const detail = (await as(A).get(`/todo-items/${aOpen}`).expect(200)).body;
      expect(detail.checklist.map((c: { id: string }) => c.id)).toEqual(aItems);
      expect(detail).toMatchObject({ checklist_total: 2, checklist_done: 0 });
      const moved = await as(A).post(`/todo-items/${aSomeday}/move`).send({ beforeId: aOpen }).expect(200);
      expect(moved.body.todo.id).toBe(aSomeday);
    });

    it('AC-09: the composite FK refuses a checklist row whose user differs from its todo (23503), the others are unchanged', async () => {
      const insert = (todoId: string, userId: string) =>
        pool.query(
          `INSERT INTO todo_checklist_items (id, todo_id, user_id, text, position) VALUES (gen_random_uuid()::text, $1::text, $2::text, 'raw', 1)`,
          [todoId, userId],
        );
      const before = await prisma.todoChecklistItem.count();
      for (const other of [B.id, C.id, ADMIN.id, OTHER_TEAM.id]) {
        await expect(insert(aOpen, other)).rejects.toMatchObject({ code: '23503', constraint: expect.stringMatching(/todo_id_user_id_fkey$/) });
      }
      expect(await prisma.todoChecklistItem.count()).toBe(before);
      await insert(aOpen, A.id); // control: the matching pair is accepted
      expect(await prisma.todoChecklistItem.count({ where: { todo_id: aOpen } })).toBe(3);
      await prisma.todoChecklistItem.deleteMany({ where: { todo_id: aOpen, text: 'raw' } });
    });

    it('AC-09: an item of another todo of the SAME owner is CHECKLIST_ITEM_NOT_FOUND on every item route', async () => {
      const other = (await create(A, { title: 'A second todo' })).id;
      const own404 = { code: 'CHECKLIST_ITEM_NOT_FOUND', message: 'Checklist item not found' };
      expect(errorOf(await as(A).patch(`/todo-items/${other}/checklist/${aItems[0]}`).send({ text: 'x' }).expect(404))).toEqual(own404);
      expect(errorOf(await as(A).delete(`/todo-items/${other}/checklist/${aItems[0]}`).expect(404))).toEqual(own404);
      expect(errorOf(await as(A).post(`/todo-items/${other}/checklist/${aItems[0]}/move`).send({ afterId: aItems[1] }).expect(404))).toEqual(own404);
      const mine = (await as(A).post(`/todo-items/${other}/checklist`).send({ text: 'its own' }).expect(201)).body.id;
      // a neighbour from another todo is not in this todo either
      expect(errorOf(await as(A).post(`/todo-items/${other}/checklist/${mine}/move`).send({ afterId: aItems[0] }).expect(404))).toEqual(own404);
      expect(await prisma.todoChecklistItem.count({ where: { todo_id: aOpen } })).toBe(2);
    });
  });

  // ------------------------------------------------------------------------------------------------------
  // AC-06: manual order under concurrency and renumbering
  // ------------------------------------------------------------------------------------------------------
  describe('AC-06: moves serialize per owner, renumbering keeps the order and writes few rows', () => {
    const seedList = async (who: Who, count: number, over: (i: number) => Partial<Prisma.TodoItemCreateManyInput> = () => ({})) => {
      const ids: string[] = Array.from({ length: count }, () => randomUUID());
      await prisma.todoItem.createMany({
        data: ids.map((id, i) => ({ id, user_id: who.id, title: `m${i}`, content: 'c', position: (i + 1) * 65536, ...over(i) })),
      });
      return ids;
    };
    /** `count` rows in ONE statement; `positionSql` uses g (1..count). Returns ids in position order. */
    const bulkSeed = async (userId: string, count: number, positionSql: string) => {
      await pool.query(
        `INSERT INTO todo_items (id, user_id, title, content, tags, position)
         SELECT gen_random_uuid()::text, $1::text, 'bulk ' || g, 'c', ARRAY[]::text[], ${positionSql} FROM generate_series(1, $2::int) g`,
        [userId, count],
      );
      return (await pool.query(`SELECT id FROM todo_items WHERE user_id = $1 ORDER BY position ASC, id ASC`, [userId])).rows.map((r) => r.id as string);
    };
    const xmins = async (userId: string) => {
      const { rows } = await pool.query(`SELECT id, xmin::text AS xmin FROM todo_items WHERE user_id = $1`, [userId]);
      return new Map<string, string>(rows.map((r) => [r.id as string, r.xmin as string]));
    };
    const changedRows = (before: Map<string, string>, after: Map<string, string>) =>
      [...after].filter(([id, xmin]) => before.get(id) !== xmin).length;

    it('two moves of one owner at the same time both succeed and leave a valid, unique order', async () => {
      const who = await asNew('race');
      const [t1, t2, t3, t4, t5, t6] = await seedList(who, 6);
      const [r1, r2] = await Promise.all([
        as(who).post(`/todo-items/${t1}/move`).send({ afterId: t5 }),
        as(who).post(`/todo-items/${t6}/move`).send({ beforeId: t2 }),
      ]);
      expect([r1.status, r2.status]).toEqual([200, 200]);
      // either serialization order gives the same final list
      expect(await orderedIds(who.id)).toEqual([t6, t2, t3, t4, t5, t1]);
      const positions = (await todosOf(who.id)).map((r) => r.position);
      expect(positions.every((p) => p !== null)).toBe(true);
      expect(new Set(positions).size).toBe(6);
    });

    it('many simultaneous moves of one owner: no error, every todo kept, positions unique and numbered', async () => {
      const who = await asNew('race-many');
      const ids = await seedList(who, 8);
      const moves = ids.map((id, i) => {
        const neighbour = ids[(i + 3) % ids.length];
        return as(who).post(`/todo-items/${id}/move`).send(i % 2 ? { afterId: neighbour } : { beforeId: neighbour });
      });
      const results = await Promise.all(moves);
      expect(results.map((r) => r.status)).toEqual(ids.map(() => 200));
      const rows = await todosOf(who.id);
      expect(rows).toHaveLength(8);
      expect(new Set(rows.map((r) => r.position)).size).toBe(8);
      expect(rows.every((r) => r.position !== null && r.position > 0)).toBe(true);
      expect([...(await orderedIds(who.id))].sort()).toEqual([...ids].sort());
    });

    it('10000 rows with no room: renumbered=true, the order is kept and the moved todo lands where asked', async () => {
      const who = await asNew('renumber');
      const ids = await bulkSeed(who.id, 10_000, 'g'); // consecutive positions: no integer between neighbours
      const before = await xmins(who.id);
      const [anchor, moved] = [ids[99], ids[4999]];

      const res = await as(who).post(`/todo-items/${moved}/move`).send({ afterId: anchor }).expect(200);
      expect(res.body.renumbered).toBe(true);
      expect(res.body.todo.id).toBe(moved);

      const expected = ids.filter((id) => id !== moved);
      expected.splice(expected.indexOf(anchor) + 1, 0, moved);
      const after = await orderedIds(who.id);
      expect(after).toHaveLength(10_000);
      expect(after).toEqual(expected);
      const rows = await prisma.todoItem.findMany({ where: { user_id: who.id }, select: { position: true } });
      expect(new Set(rows.map((r) => r.position)).size).toBe(10_000);
      expect(rows.every((r) => r.position !== null && r.position <= 2_000_000_000)).toBe(true);
      // one statement for the owner (at most the 10000-todo cap) plus the moved row
      expect(changedRows(before, await xmins(who.id))).toBeLessThanOrEqual(10_001);

      // after the renumber there is room again: the next move writes exactly one row and does not renumber
      const settled = await xmins(who.id);
      const again = await as(who).post(`/todo-items/${ids[8000]}/move`).send({ beforeId: ids[7000] }).expect(200);
      expect(again.body.renumbered).toBe(false);
      expect(changedRows(settled, await xmins(who.id))).toBe(1);
    });

    it('10000 rows where only one needs a new number: the renumber writes just the rows whose value changes', async () => {
      const who = await asNew('renumber-min');
      // positions are already 65536 apart, except row 5001 which sits right after row 5000 (no room between them)
      const ids = await bulkSeed(who.id, 10_000, `CASE WHEN g = 5001 THEN 5000 * 65536 + 1 ELSE g * 65536 END`);
      const before = await xmins(who.id);

      const res = await as(who).post(`/todo-items/${ids[6999]}/move`).send({ afterId: ids[4999] }).expect(200);
      expect(res.body.renumbered).toBe(true);
      // the renumber wrote row 5001 only (every other row already had its target); then the moved row was written
      expect(changedRows(before, await xmins(who.id))).toBe(2);

      const expected = ids.filter((id) => id !== ids[6999]);
      expected.splice(expected.indexOf(ids[4999]) + 1, 0, ids[6999]);
      expect(await orderedIds(who.id)).toEqual(expected);
    });

    it('a move inside Today leaves the relative order of every todo outside Today unchanged', async () => {
      const who = await asNew('today-move');
      const bucketOf = (i: number) => ['today', 'someday', 'upcoming', 'logbook'][i % 4];
      const ids = await seedList(who, 40, (i) => {
        const bucket = bucketOf(i);
        return {
          position: i + 1, // consecutive: the move below needs a renumber
          ...(bucket === 'today' ? { scheduled_for: midnight(TODAY) } : {}),
          ...(bucket === 'upcoming' ? { scheduled_for: midnight('2026-11-01') } : {}),
          ...(bucket === 'logbook' ? { status: 'completed' as TodoStatus, closed_at: new Date(NOW - i * 1000) } : {}),
        };
      });
      const todayIds = ids.filter((_, i) => bucketOf(i) === 'today');
      const outside = ids.filter((_, i) => bucketOf(i) !== 'today');
      expect(await orderedIds(who.id)).toEqual(ids);

      const res = await as(who).post(`/todo-items/${todayIds[5]}/move`).send({ afterId: todayIds[1] }).expect(200);
      expect(res.body.renumbered).toBe(true);

      const after = await orderedIds(who.id);
      expect(after.filter((id) => !todayIds.includes(id))).toEqual(outside);
      const expectedToday = todayIds.filter((id) => id !== todayIds[5]);
      expectedToday.splice(1 + 1, 0, todayIds[5]);
      const view = await as(who).get('/todo-items/views/today').query({ today: TODAY, limit: 200 }).expect(200);
      expect(view.body.items.map((r: { id: string }) => r.id)).toEqual(expectedToday);
      expect(after.filter((id) => todayIds.includes(id))).toEqual(expectedToday);
    });

    it('a closed todo cannot be moved (409 TODO_CLOSED) and nothing is written', async () => {
      const who = await asNew('closed-move');
      const [open, closed] = await seedList(who, 2, (i) => (i === 1 ? { status: 'completed' as TodoStatus, closed_at: new Date(NOW) } : {}));
      const before = JSON.stringify(await todosOf(who.id));
      const res = await as(who).post(`/todo-items/${closed}/move`).send({ afterId: open }).expect(409);
      expect(errorOf(res).code).toBe('TODO_CLOSED');
      expect(JSON.stringify(await todosOf(who.id))).toBe(before);
    });
  });

  // ------------------------------------------------------------------------------------------------------
  // AC-10 (and AC-09): checklist limits and cascades
  // ------------------------------------------------------------------------------------------------------
  describe('AC-10: checklist limits, text bounds and cascades', () => {
    it('the 51st item of a todo is 409 CHECKLIST_LIMIT_REACHED and nothing is written', async () => {
      const who = await asNew('cap50');
      const todo = (await create(who, { title: 'full' })).id;
      await prisma.todoChecklistItem.createMany({
        data: Array.from({ length: 50 }, (_, i) => ({ todo_id: todo, user_id: who.id, text: `i${i}`, position: (i + 1) * 65536 })),
      });
      const res = await as(who).post(`/todo-items/${todo}/checklist`).send({ text: 'one too many' }).expect(409);
      expect(errorOf(res).code).toBe('CHECKLIST_LIMIT_REACHED');
      expect(await prisma.todoChecklistItem.count({ where: { todo_id: todo } })).toBe(50);

      const other = (await create(who, { title: 'another todo' })).id; // the cap is per todo
      const ok = await as(who).post(`/todo-items/${other}/checklist`).send({ text: 'fits' }).expect(201);
      expect(ok.body).toEqual({ id: expect.any(String), text: 'fits', done: false, done_at: null, position: 65536 });

      const removed = await prisma.todoChecklistItem.findFirstOrThrow({ where: { todo_id: todo } });
      await as(who).delete(`/todo-items/${todo}/checklist/${removed.id}`).expect(204);
      await as(who).post(`/todo-items/${todo}/checklist`).send({ text: 'room again' }).expect(201);
    });

    it('the 20001st item of a user is 409 CHECKLIST_LIMIT_REACHED even on a todo with room', async () => {
      const who = await asNew('cap20000');
      await pool.query(
        `INSERT INTO todo_items (id, user_id, title, content, tags, position)
         SELECT gen_random_uuid()::text, $1::text, 'cap ' || g, 'c', ARRAY[]::text[], g * 65536 FROM generate_series(1, 400) g`,
        [who.id],
      );
      await pool.query(
        `INSERT INTO todo_checklist_items (id, todo_id, user_id, text, position)
         SELECT gen_random_uuid()::text, t.id, t.user_id, 'item ' || n, n * 65536
           FROM todo_items t CROSS JOIN generate_series(1, 50) n WHERE t.user_id = $1::text`,
        [who.id],
      );
      expect(await prisma.todoChecklistItem.count({ where: { user_id: who.id } })).toBe(20_000);

      const empty = (await create(who, { title: 'no items yet' })).id;
      const res = await as(who).post(`/todo-items/${empty}/checklist`).send({ text: 'the 20001st' }).expect(409);
      expect(errorOf(res).code).toBe('CHECKLIST_LIMIT_REACHED');
      expect(await prisma.todoChecklistItem.count({ where: { user_id: who.id } })).toBe(20_000);

      const one = await prisma.todoChecklistItem.findFirstOrThrow({ where: { user_id: who.id } });
      await prisma.todoChecklistItem.delete({ where: { id: one.id } });
      await as(who).post(`/todo-items/${empty}/checklist`).send({ text: 'the 20000th' }).expect(201);
    });

    it('text bounds: 200 characters are accepted (trimmed), 201, blank, non-string and unknown fields are 400', async () => {
      const who = await asNew('text');
      const todo = (await create(who, { title: 'text bounds' })).id;
      const post = (body: Record<string, unknown>) => as(who).post(`/todo-items/${todo}/checklist`).send(body);
      expect(errorOf(await post({ text: 'a'.repeat(201) }).expect(400)).code).toBe('VALIDATION_FAILED');
      for (const body of [{ text: '' }, { text: '   ' }, { text: 5 }, { text: ['a'] }, {}, { text: 'ok', user_id: B.id }, { text: 'ok', todo_id: randomUUID() }, { text: 'ok', position: 1 }]) {
        await post(body).expect(400);
      }
      expect(await prisma.todoChecklistItem.count({ where: { todo_id: todo } })).toBe(0);
      const ok = await post({ text: `  ${'b'.repeat(200)}  ` }).expect(201);
      expect(ok.body.text).toBe('b'.repeat(200));
      const toggled = await as(who).patch(`/todo-items/${todo}/checklist/${ok.body.id}`).send({ text: 'c'.repeat(201) }).expect(400);
      expect(errorOf(toggled).code).toBe('VALIDATION_FAILED');
    });

    it('deleting a todo leaves no checklist row', async () => {
      const who = await asNew('del-todo');
      const todo = (await create(who, { title: 'with items' })).id;
      for (const text of ['one', 'two', 'three']) await as(who).post(`/todo-items/${todo}/checklist`).send({ text }).expect(201);
      expect(await prisma.todoChecklistItem.count({ where: { todo_id: todo } })).toBe(3);
      await as(who).delete(`/todo-items/${todo}`).expect(200);
      expect(await prisma.todoChecklistItem.count({ where: { todo_id: todo } })).toBe(0);
      expect(await prisma.todoChecklistItem.count({ where: { user_id: who.id } })).toBe(0);
    });

    it('deleting the user leaves no todo and no checklist row', async () => {
      const who = await asNew('del-user');
      const todo = (await create(who, { title: 'with items' })).id;
      for (const text of ['one', 'two']) await as(who).post(`/todo-items/${todo}/checklist`).send({ text }).expect(201);
      expect(await prisma.todoChecklistItem.count({ where: { user_id: who.id } })).toBe(2);
      await prisma.user.delete({ where: { id: who.id } });
      extraUsers.splice(extraUsers.indexOf(who.id), 1);
      expect(await prisma.todoChecklistItem.count({ where: { user_id: who.id } })).toBe(0);
      expect(await prisma.todoChecklistItem.count({ where: { todo_id: todo } })).toBe(0);
      expect(await prisma.todoItem.count({ where: { user_id: who.id } })).toBe(0);
    });
  });

  // ------------------------------------------------------------------------------------------------------
  // AC-12: missing and unreadable specs are indistinguishable
  // ------------------------------------------------------------------------------------------------------
  describe('AC-12: a missing spec key and a spec the caller cannot read answer identically', () => {
    const keyOf = (res: request.Response, key: string) => JSON.parse(JSON.stringify(sanitized(res)).split(key).join('<KEY>'));

    beforeAll(resetCallers);

    it.each([
      ['A -> a spec of team B (A is not in team B)', () => A, 'TDB-1', 'TDV-999'],
      ['OTHER_TEAM -> a spec of team A', () => OTHER_TEAM, 'TDV-1', 'TDV-998'],
      ['C (other tenant) -> a spec that exists in tenant X', () => C, 'TDV-1', 'TDV-997'],
    ])('%s: same status and body on create, update, the legacy list and the views (the key itself aside)', async (_name, who, unreadable, missing) => {
      const caller = who();
      const mine = (await create(caller, { title: 'for update' })).id;
      const before = await prisma.todoItem.count({ where: { user_id: caller.id } });
      const attempts: Array<(key: string) => request.Test> = [
        (key) => as(caller).post('/todo-items').send({ title: 'x', content: 'c', specKey: key }),
        (key) => as(caller).patch(`/todo-items/${mine}`).send({ specKey: key }),
        (key) => as(caller).get('/todo-items').query({ spec: key }),
        (key) => as(caller).get('/todo-items/views/today').query({ today: TODAY, spec: key }),
      ];
      for (const attempt of attempts) {
        const a = await attempt(unreadable).expect(404);
        const b = await attempt(missing).expect(404);
        expect(errorOf(a).code).toBe(SPEC_NOT_FOUND);
        expect(errorOf(a).message).toBe(`No spec with key ${unreadable} that you can read.`);
        expect(keyOf(a, unreadable)).toEqual(keyOf(b, missing));
        expect(JSON.stringify(a.body)).not.toMatch(/Spec of team B|Linked spec title|Spec to soft-delete/); // no title, id or project of the spec
      }
      expect(await prisma.todoItem.count({ where: { user_id: caller.id } })).toBe(before);
      expect((await prisma.todoItem.findUniqueOrThrow({ where: { id: mine } })).spec_id).toBeNull();
    });

    it('a soft-deleted spec and a spec of a soft-deleted project are as missing for a write as an unknown key', async () => {
      await prisma.spec.update({ where: { id: S2.id }, data: { deleted_at: new Date() } });
      await prisma.project.update({ where: { id: projectW.id }, data: { deleted_at: new Date() } });
      try {
        const missing = await as(B).post('/todo-items').send({ title: 'x', content: 'c', specKey: 'TDV-996' }).expect(404);
        for (const key of ['TDV-2', 'TDW-1']) {
          const res = await as(B).post('/todo-items').send({ title: 'x', content: 'c', specKey: key }).expect(404);
          expect(keyOf(res, key)).toEqual(keyOf(missing, 'TDV-996'));
        }
      } finally {
        await prisma.spec.update({ where: { id: S2.id }, data: { deleted_at: null } });
        await prisma.project.update({ where: { id: projectW.id }, data: { deleted_at: null } });
      }
    });

    it('a team member and the administrator can link what the others cannot', async () => {
      const b = await create(B, { title: 'member link', specKey: 'TDV-1' });
      expect(b.spec).toEqual({ state: 'ok', id: S1.id, key: 'TDV-1', title: 'Linked spec title ZQX', status: 'draft', project_key: 'TDV' });
      const admin = await create(ADMIN, { title: 'admin link', specKey: 'TDV-1' }, { teams: [ADMIN.team] }); // manage overrides the team rule
      expect(admin.spec).toMatchObject({ state: 'ok', key: 'TDV-1' });
      const other = await create(OTHER_TEAM, { title: 'team B link', specKey: 'TDB-1' });
      expect(other.spec).toMatchObject({ state: 'ok', key: 'TDB-1' });
    });
  });

  // ------------------------------------------------------------------------------------------------------
  // AC-13: the link reads `unavailable` and comes back
  // ------------------------------------------------------------------------------------------------------
  describe('AC-13: transitions of a linked todo', () => {
    const unavailable = { state: 'unavailable' };
    /** The `spec` of one todo as every surface that shows it reports it. */
    const specSeen = async (who: Who, id: string, over: Over = {}) => {
      const one = (await as(who, over).get(`/todo-items/${id}`).expect(200)).body;
      const list = (await as(who, over).get('/todo-items').query({ limit: 1000 }).expect(200)).body.find((r: { id: string }) => r.id === id);
      const view = (await as(who, over).get('/todo-items/views/today').query({ today: TODAY, limit: 200 }).expect(200)).body.items.find(
        (r: { id: string }) => r.id === id,
      );
      const patched = (await as(who, over).patch(`/todo-items/${id}/priority`).send({ priority: 'medium' }).expect(200)).body;
      return { one: one.spec, list: list.spec, view: view.spec, patched: patched.spec, bodies: JSON.stringify([one, list, view, patched]) };
    };
    const expectUnavailable = (seen: Awaited<ReturnType<typeof specSeen>>) => {
      for (const spec of [seen.one, seen.list, seen.view, seen.patched]) {
        expect(spec).toEqual(unavailable);
        expect(Object.keys(spec)).toEqual(['state']);
      }
      expect(seen.bodies).not.toMatch(/Linked spec title|ZQX|TDV-|TDW-|Spec to|Spec of|project_key/);
      expect(seen.bodies).not.toContain(S1.id);
    };
    const expectOk = (seen: Awaited<ReturnType<typeof specSeen>>, spec: Record<string, unknown>) => {
      for (const s of [seen.one, seen.list, seen.view, seen.patched]) expect(s).toEqual(spec);
    };
    const OK_S1 = () => ({ state: 'ok', id: S1.id, key: 'TDV-1', title: 'Linked spec title ZQX', status: 'draft', project_key: 'TDV' });

    beforeAll(resetCallers);

    it('leaving the team reads unavailable (exactly one key), access returning reads the full object again', async () => {
      const id = (await create(B, { title: 'L1', scheduledFor: TODAY, specKey: 'TDV-1' })).id;
      expectOk(await specSeen(B, id), OK_S1());
      expectUnavailable(await specSeen(B, id, { teams: [seedX.teamB] }));
      expect((await prisma.todoItem.findUniqueOrThrow({ where: { id } })).spec_id).toBe(S1.id); // the stored link is untouched
      expectOk(await specSeen(B, id), OK_S1());
      expectOk(await specSeen(B, id, { teams: [seedX.teamB, seedX.teamA] }), OK_S1());
    });

    it('switching tenant reads unavailable and switching back reads the spec; the todo itself stays readable', async () => {
      const id = (await create(B, { title: 'L2', scheduledFor: TODAY, specKey: 'TDV-1' })).id;
      expectUnavailable(await specSeen(B, id, { tenant: seedY.tenantId, team: seedY.teamA, teams: [seedY.teamA] }));
      expectOk(await specSeen(B, id, { tenant: seedX.tenantId }), OK_S1());
    });

    it('a soft-deleted spec reads unavailable, cannot be linked again, and reads the spec once restored', async () => {
      const id = (await create(B, { title: 'L3', scheduledFor: TODAY, specKey: 'TDV-2' })).id;
      const okS2 = { state: 'ok', id: S2.id, key: 'TDV-2', title: 'Spec to soft-delete', status: 'draft', project_key: 'TDV' };
      expectOk(await specSeen(B, id), okS2);
      await prisma.spec.update({ where: { id: S2.id }, data: { deleted_at: new Date() } });
      try {
        expectUnavailable(await specSeen(B, id));
        expect(errorOf(await as(B).patch(`/todo-items/${id}`).send({ specKey: 'TDV-2' }).expect(404)).code).toBe(SPEC_NOT_FOUND);
      } finally {
        await prisma.spec.update({ where: { id: S2.id }, data: { deleted_at: null } });
      }
      expectOk(await specSeen(B, id), okS2);
    });

    it('a soft-deleted project reads unavailable', async () => {
      const id = (await create(B, { title: 'L4', scheduledFor: TODAY, specKey: 'TDW-1' })).id;
      await prisma.project.update({ where: { id: projectW.id }, data: { deleted_at: new Date() } });
      try {
        expectUnavailable(await specSeen(B, id));
      } finally {
        await prisma.project.update({ where: { id: projectW.id }, data: { deleted_at: null } });
      }
      expectOk(await specSeen(B, id), { state: 'ok', id: SW.id, key: 'TDW-1', title: 'Spec of a deleted project', status: 'draft', project_key: 'TDW' });
    });

    it('a hard-deleted spec clears the link: spec is null and spec_id is NULL (ON DELETE SET NULL)', async () => {
      const id = (await create(B, { title: 'L5', scheduledFor: TODAY, specKey: 'TDV-3' })).id;
      expect((await prisma.todoItem.findUniqueOrThrow({ where: { id } })).spec_id).toBe(S3.id);
      await prisma.spec.delete({ where: { id: S3.id } });
      expect((await prisma.todoItem.findUniqueOrThrow({ where: { id } })).spec_id).toBeNull();
      const seen = await specSeen(B, id);
      expect([seen.one, seen.list, seen.view, seen.patched]).toEqual([null, null, null, null]);
    });

    it('unlinking with specKey null and relinking works for the owner; another user cannot reach the todo', async () => {
      const id = (await create(B, { title: 'L6', specKey: 'TDV-1' })).id;
      expect((await as(B).patch(`/todo-items/${id}`).send({ specKey: null }).expect(200)).body.spec).toBeNull();
      expect((await prisma.todoItem.findUniqueOrThrow({ where: { id } })).spec_id).toBeNull();
      expect((await as(B).patch(`/todo-items/${id}`).send({ specKey: 'TDV-1' }).expect(200)).body.spec).toEqual(OK_S1());
      await as(ADMIN, { teams: [ADMIN.team] }).patch(`/todo-items/${id}`).send({ specKey: 'TDV-1' }).expect(404); // not ADMIN's todo
    });
  });

  // ------------------------------------------------------------------------------------------------------
  // AC-22: the route uses the teams of the token, nothing else
  // ------------------------------------------------------------------------------------------------------
  describe('AC-22: req.user.teamIds decides readability; no teams fails closed', () => {
    let linked: string;

    beforeAll(async () => {
      await resetCallers();
      linked = (await create(B, { title: 'L22', scheduledFor: TODAY, specKey: 'TDV-1' })).id;
    });

    it('without teams on the token every link write is 404, for the member and for the administrator', async () => {
      for (const [who, over] of [[B, { teams: 'none' }], [ADMIN, { teams: 'none' }]] as Array<[Who, Over]>) {
        const before = await prisma.todoItem.count({ where: { user_id: who.id } });
        const mine = (await create(who, { title: 'plain' }, { teams: [who.team] })).id;
        expect(errorOf(await as(who, over).post('/todo-items').send({ title: 'x', content: 'c', specKey: 'TDV-1' }).expect(404)).code).toBe(SPEC_NOT_FOUND);
        expect(errorOf(await as(who, over).patch(`/todo-items/${mine}`).send({ specKey: 'TDV-1' }).expect(404)).code).toBe(SPEC_NOT_FOUND);
        expect(errorOf(await as(who, over).get('/todo-items').query({ spec: 'TDV-1' }).expect(404)).code).toBe(SPEC_NOT_FOUND);
        expect(errorOf(await as(who, over).get('/todo-items/views/today').query({ today: TODAY, spec: 'TDV-1' }).expect(404)).code).toBe(SPEC_NOT_FOUND);
        expect(await prisma.todoItem.count({ where: { user_id: who.id } })).toBe(before + 1);
        expect((await prisma.todoItem.findUniqueOrThrow({ where: { id: mine } })).spec_id).toBeNull();
      }
    });

    it('without teams on the token a linked todo reads unavailable, although the active team is a member team', async () => {
      const none: Over = { teams: 'none' };
      const reads = [
        (await as(B, none).get(`/todo-items/${linked}`).expect(200)).body.spec,
        (await as(B, none).get('/todo-items').expect(200)).body.find((r: { id: string }) => r.id === linked).spec,
        (await as(B, none).get('/todo-items/views/today').query({ today: TODAY }).expect(200)).body.items.find((r: { id: string }) => r.id === linked).spec,
      ];
      for (const spec of reads) expect(spec).toEqual({ state: 'unavailable' });
    });

    it('with the team on the token the same calls work', async () => {
      const over: Over = { teams: [B.team] };
      expect((await as(B, over).get(`/todo-items/${linked}`).expect(200)).body.spec).toMatchObject({ state: 'ok', key: 'TDV-1' });
      const list = await as(B, over).get('/todo-items').query({ spec: 'TDV-1' }).expect(200);
      expect(list.body.map((r: { id: string }) => r.id)).toContain(linked);
      const view = await as(B, over).get('/todo-items/views/today').query({ today: TODAY, spec: 'TDV-1' }).expect(200);
      expect(view.body.items.map((r: { id: string }) => r.id)).toContain(linked);
      const created = await create(B, { title: 'works', specKey: 'TDV-1' }, over);
      expect(created.spec).toMatchObject({ state: 'ok', key: 'TDV-1' });
    });

    it('the active team is not consulted: a token with only another team cannot read or link', async () => {
      const over: Over = { team: B.team, teams: [seedX.teamB] };
      await as(B, over).post('/todo-items').send({ title: 'x', content: 'c', specKey: 'TDV-1' }).expect(404);
      expect((await as(B, over).get(`/todo-items/${linked}`).expect(200)).body.spec).toEqual({ state: 'unavailable' });
    });
  });

  // ------------------------------------------------------------------------------------------------------
  // AC-14 / NFR-01: the number of queries does not grow with the page
  // ------------------------------------------------------------------------------------------------------
  describe('AC-14: a views page costs the same queries for 1 and for 50 linked todos', () => {
    const measure = async (run: () => request.Test) => {
      queries.length = 0;
      await run().expect(200);
      const all = [...queries];
      const page = all.filter((q) => q.includes('FROM todo_items t'));
      return { page: page.length, extra: all.length - page.length };
    };

    beforeAll(resetCallers);

    it('checklist counts and specs are resolved per page, not per row (at most 3 queries beyond the page query)', async () => {
      const view = () => as(B).get('/todo-items/views/today').query({ today: TODAY, limit: 50 });
      const none = await measure(view); // empty page
      const first = await create(B, { title: 'q0', scheduledFor: TODAY, specKey: 'TDV-4' });
      await as(B).post(`/todo-items/${first.id}/checklist`).send({ text: 'one' }).expect(201);
      const one = await measure(view);

      await prisma.todoItem.createMany({
        data: Array.from({ length: 49 }, (_, i) => ({
          user_id: B.id,
          title: `q${i + 1}`,
          content: 'c',
          scheduled_for: midnight(TODAY),
          spec_id: S4.id,
          position: (i + 2) * 65536,
        })),
      });
      const items = await prisma.todoItem.findMany({ where: { user_id: B.id }, select: { id: true } });
      await prisma.todoChecklistItem.createMany({
        data: items.filter((t) => t.id !== first.id).map((t, i) => ({ todo_id: t.id, user_id: B.id, text: 'c', position: 65536, done: i % 2 === 0 })),
      });
      const many = await measure(view);

      const res = await view().expect(200);
      expect(res.body.items).toHaveLength(50);
      expect(res.body.items.every((r: { spec: { state: string } }) => r.spec.state === 'ok')).toBe(true);
      expect(res.body.items.every((r: { checklist_total: number }) => r.checklist_total === 1)).toBe(true);

      expect([none.page, one.page, many.page]).toEqual([1, 1, 1]);
      expect(many.extra).toBe(one.extra); // 50 linked todos cost the same as 1
      expect(one.extra).toBeLessThanOrEqual(3); // NFR-01
      expect(none.extra).toBeLessThanOrEqual(one.extra);
    });

    it('the legacy list batches too: 1 and 50 rows cost the same queries', async () => {
      const list = await measure(() => as(B).get('/todo-items').query({ limit: 1000 }));
      const small = await measure(() => as(B).get('/todo-items').query({ limit: 1 }));
      expect(list.extra).toBe(small.extra);
    });
  });
});
