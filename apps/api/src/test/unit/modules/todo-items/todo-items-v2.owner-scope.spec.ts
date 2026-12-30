import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoSpecLinkResolver } from '../../../../modules/todo-items/todo-spec-link.resolver.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoViewsRepository } from '../../../../modules/todo-items/infrastructure/todo-views.repository.js';
import { TODO_CLOCK } from '../../../../modules/todo-items/todo-clock.js';
import { createProjectsHttpApp } from '../../../integration/modules/projects/projects-http.harness.js';
import { createRecordingPrisma, ownerScopeViolations, requestFor, TestUser, TODAY, USER_A, USER_ADMIN, USER_B, USER_C } from './todo-test-helpers.js';

/**
 * Owner-only proof of the views and counts (ALY-145.3, BR-01, AC-17, AC-20). The REAL controller, service and view
 * repository run on the recording Prisma double. Its raw-SQL hook answers like a database that honours the bound
 * owner parameter: only rows of the user bound to `t.user_id` come back, so a service that passed any other id
 * (or none) would show up as foreign data or as a failed scope check.
 */
const CLOCK = { now: () => new Date(`${TODAY}T12:00:00Z`) };
const A_ROW = { id: '123e4567-e89b-42d3-a456-426614174001', user_id: USER_A.userId, title: 'A secret', content: 'c', status: 'pending', priority: 'medium', category: null, tags: [], due_date: null, completed_at: null, scheduled_for: null, closed_at: null, position: 65536, created_at: new Date('2026-10-01T00:00:00Z'), updated_at: new Date('2026-10-01T00:00:00Z'), spec_id: 'spec-secret', checklist_total: 2, checklist_done: 1, _k0: 65536, _k1: '123e4567-e89b-42d3-a456-426614174001' };
const A_COUNTS = { total: 5, today_total: 3, today_now: 1, today_overdue: 1, today_later: 1, upcoming: 1, someday: 1, logbook: 0, closed_today: 0, max_updated_at: '2026-10-01T00:00:00.000Z' };
const EMPTY_COUNTS = { ...A_COUNTS, total: 0, today_total: 0, today_now: 0, today_overdue: 0, today_later: 0, upcoming: 0, someday: 0, closed_today: 0, max_updated_at: null };

/** The stored link points at a spec that no longer exists: the resolver knows nothing, so `spec` is null. */
const NO_SPECS: any = { resolveForRead: async () => new Map(), resolveForWrite: jest.fn() };

/** The value bound to the statement's `WHERE t.user_id = $n`: the owner a database filters on. */
const ownerOf = (sql: string, values: readonly unknown[]) => values[Number(/WHERE t\.user_id = \$(\d+)/.exec(sql)![1]) - 1];
/** The values bound to every `user_id = $n` predicate of the statement. */
const ownerValues = (sql: string, values: readonly unknown[]) => [...sql.matchAll(/\b[tc]\.user_id = \$(\d+)/g)].map((m) => values[Number(m[1]) - 1]);

function harness() {
  const double = createRecordingPrisma([]);
  double.prisma.$queryRaw = jest.fn(async (query: Prisma.Sql) => {
    const { text: sql, values } = query;
    double.calls.push({ op: '$queryRaw', args: { sql, values } });
    const mine = ownerOf(sql, values) === USER_A.userId;
    if (/count\(\*\) FILTER/.test(sql)) return [mine ? A_COUNTS : EMPTY_COUNTS];
    return mine ? [A_ROW] : [];
  });
  const views = new TodoViewsRepository(double.prisma);
  const service = new TodoItemsService(new TodoItemsRepository(double.prisma), CLOCK, views, undefined, NO_SPECS);
  return { ...double, controller: new TodoItemsController(service) };
}

const viewQuery = { today: TODAY } as any;

describe('todo views: owner-only (BR-01, AC-17)', () => {
  it('the owner sees their own todos and counts', async () => {
    const h = harness();
    const page: any = await h.controller.getView(requestFor(USER_A), 'today', viewQuery);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ id: A_ROW.id, spec: null, checklist_total: 2, checklist_done: 1, scheduled_for: null, position: 65536 });
    expect(page.items[0]).not.toHaveProperty('spec_id');
    expect(page.items[0]).not.toHaveProperty('_k0');
    const counts: any = await h.controller.getViewCounts(requestFor(USER_A), { today: TODAY, utc_offset: -180 } as any);
    expect(counts.today).toEqual({ total: 3, overdue: 1, now: 1, later: 1, closed_today: 0 });
    expect(counts.version).toBe('5:2026-10-01T00:00:00.000Z');
  });

  it.each<[string, TestUser]>([
    ['user B (same tenant and team)', USER_B],
    ['user C (other tenant)', USER_C],
    ['an administrator of the same tenant', USER_ADMIN],
  ])('%s gets nothing of A on every view and on the counts', async (_name, user) => {
    const h = harness();
    for (const bucket of ['today', 'upcoming', 'someday', 'logbook'] as const) {
      const page: any = await h.controller.getView(requestFor(user), bucket, viewQuery);
      expect(page).toEqual({ items: [], next_cursor: null });
    }
    const counts: any = await h.controller.getViewCounts(requestFor(user), { today: TODAY } as any);
    expect(counts.today.total).toBe(0);
    expect(counts.upcoming + counts.someday + counts.logbook).toBe(0);
    expect(counts.version).toBe('0:');
    expect(JSON.stringify(h.calls)).not.toContain('A secret');
    // every statement is scoped to the caller: SQL text has WHERE t.user_id = $n and every user_id $n is the caller
    expect(h.calls).toHaveLength(5);
    expect(ownerScopeViolations(h.calls, user.userId)).toEqual([]);
    for (const c of h.calls) {
      expect(c.args.sql).toMatch(/WHERE t\.user_id = \$\d+/);
      expect(new Set(ownerValues(c.args.sql, c.args.values))).toEqual(new Set([user.userId]));
      expect(c.args.values).not.toContain(USER_A.userId);
    }
  });

  it('only the caller id, never a tenant, team or permission, reaches the SQL parameters', async () => {
    const h = harness();
    await h.controller.getView(requestFor(USER_ADMIN), 'today', { ...viewQuery, q: 'abc', tag: 'x' });
    await h.controller.getViewCounts(requestFor(USER_ADMIN), { today: TODAY } as any);
    for (const c of h.calls) {
      const flat = JSON.stringify(c.args.values);
      for (const secret of [USER_ADMIN.tenantId, USER_ADMIN.teamId, 'projects:manage']) expect(flat).not.toContain(secret);
    }
  });

  it('AC-20: the same todos whatever tenant the token carries (identical SQL and parameters)', async () => {
    const h = harness();
    const inTenant1 = { ...requestFor(USER_A), user: { ...USER_A, tenantId: 'tenant-1', teamIds: ['team-1'] } };
    const inTenant2 = { ...requestFor(USER_A), user: { ...USER_A, tenantId: 'tenant-2', teamId: 'team-9', teamIds: ['team-9'] } };
    const one = await h.controller.getView(inTenant1, 'today', viewQuery);
    const two = await h.controller.getView(inTenant2, 'today', viewQuery);
    await h.controller.getViewCounts(inTenant1, { today: TODAY } as any);
    await h.controller.getViewCounts(inTenant2, { today: TODAY } as any);
    expect(two).toEqual(one);
    expect(h.calls[0].args).toEqual(h.calls[1].args);
    expect(h.calls[2].args).toEqual(h.calls[3].args);
  });

  it('a cursor carries no owner: a cursor minted for A used by B still runs scoped to B', async () => {
    const h = harness();
    const first: any = await h.controller.getView(requestFor(USER_A), 'today', { ...viewQuery, limit: 1 });
    expect(first.next_cursor).toBeNull();
    const paged = { ...viewQuery, limit: 1 };
    h.prisma.$queryRaw.mockImplementationOnce(async ({ text: sql, values }: Prisma.Sql) => {
      h.calls.push({ op: '$queryRaw', args: { sql, values } });
      return [A_ROW, { ...A_ROW, id: '123e4567-e89b-42d3-a456-426614174002', _k1: '123e4567-e89b-42d3-a456-426614174002' }];
    });
    const more: any = await h.controller.getView(requestFor(USER_A), 'today', paged);
    expect(more.next_cursor).toEqual(expect.any(String));
    expect(Buffer.from(more.next_cursor, 'base64url').toString()).not.toContain(USER_A.userId);
    await h.controller.getView(requestFor(USER_B), 'today', { ...paged, cursor: more.next_cursor });
    const last = h.calls[h.calls.length - 1].args;
    expect(ownerValues(last.sql, last.values)).toEqual([USER_B.userId, USER_B.userId, USER_B.userId]);
    expect(last.sql).toMatch(/WHERE t\.user_id = \$\d+/);
  });
});

describe('todo views HTTP boundary (real validation pipe)', () => {
  let app: INestApplication;
  const double = createRecordingPrisma([]);
  const raw = jest.fn(async (..._args: unknown[]): Promise<any[]> => []);
  double.prisma.$queryRaw = raw;

  beforeAll(async () => {
    app = await createProjectsHttpApp({
      controllers: [TodoItemsController],
      providers: [TodoItemsService, TodoItemsRepository, TodoViewsRepository, { provide: TODO_CLOCK, useValue: CLOCK }, { provide: TodoSpecLinkResolver, useValue: NO_SPECS }],
      prisma: double.prisma,
    });
  });
  afterAll(async () => app.close());
  beforeEach(() => raw.mockClear());

  const get = (url: string) => request(app.getHttpServer()).get(url).set('Authorization', 'Bearer x');
  const fields = (res: request.Response) => res.body.error.message.details.fields.map((f: any) => f.field);

  it('GET views and GET views/:bucket are registered before :id', async () => {
    raw.mockResolvedValueOnce([A_COUNTS]);
    const counts = await get(`/todo-items/views?today=${TODAY}&utc_offset=-180`).expect(200);
    expect(counts.body.today).toEqual({ total: 3, overdue: 1, now: 1, later: 1, closed_today: 0 });
    const page = await get(`/todo-items/views/logbook?today=${TODAY}&limit=100`).expect(200);
    expect(page.body).toEqual({ items: [], next_cursor: null });
    const [{ text, values }] = raw.mock.calls[1] as [Prisma.Sql];
    expect(ownerOf(text, values)).toBe('user-1');
  });

  it.each([
    ['limit[]=1', 'limit'],
    ['limit[a]=1', 'limit'],
    ['limit=1&limit=2', 'limit'],
    ['limit=0', 'limit'],
    ['limit=201', 'limit'],
    ['limit=1e2', 'limit'],
    ['q[]=ab', 'q'],
    ['q[a]=b', 'q'],
    ['q=a', 'q'],
    [`q=${'x'.repeat(101)}`, 'q'],
    ['sort[]=title', 'sort'],
    ['sort=name', 'sort'],
    ['tag[]=a', 'tag'],
    ['category[]=a', 'category'],
    ['priority[]=high', 'priority'],
    ['priority=huge', 'priority'],
    ['cursor[]=abc', 'cursor'],
    ['spec[]=ALY-145', 'spec'],
    ['spec=aly-145', 'spec'],
    ['spec=ALY-1%3BDROP', 'spec'],
    ['user_id=user-2', 'user_id'],
    ['tenant_id=t', 'tenant_id'],
  ])('rejects ?%s with VALIDATION_FAILED and runs no query', async (qs, field) => {
    const res = await get(`/todo-items/views/today?today=${TODAY}&${qs}`).expect(400);
    expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
    expect(fields(res)).toContain(field);
    expect(raw).not.toHaveBeenCalled();
  });

  it.each(['today[]=2026-10-18', 'today=2026-02-30', 'today=2026-10-21', ''])('counts reject today (%p)', async (qs) => {
    const res = await get(`/todo-items/views?${qs}`).expect(400);
    expect(res.body.error.message.message).toContain('today must be a real date within 2 days of now, as YYYY-MM-DD');
    expect(raw).not.toHaveBeenCalled();
  });

  it.each(['utc_offset=841', 'utc_offset=-841', 'utc_offset=1.5', 'utc_offset=abc', 'utc_offset[]=60', 'utc_offset=%2B60'])('counts reject ?%s', async (qs) => {
    const res = await get(`/todo-items/views?today=${TODAY}&${qs}`).expect(400);
    expect(fields(res)).toEqual(['utc_offset']);
    expect(raw).not.toHaveBeenCalled();
  });

  it('an unknown bucket is VALIDATION_FAILED, not an id lookup', async () => {
    const res = await get(`/todo-items/views/inbox?today=${TODAY}`).expect(400);
    expect(fields(res)).toEqual(['bucket']);
  });

  it('Logbook accepts closed_at only and at most 100 items; open views reject closed_at', async () => {
    await get(`/todo-items/views/logbook?today=${TODAY}&sort=title`).expect(400);
    await get(`/todo-items/views/logbook?today=${TODAY}&limit=101`).expect(400);
    await get(`/todo-items/views/today?today=${TODAY}&sort=closed_at`).expect(400);
    await get(`/todo-items/views/logbook?today=${TODAY}&sort=closed_at`).expect(200);
    await get(`/todo-items/views/today?today=${TODAY}&sort=priority&limit=200`).expect(200);
  });

  it.each(['not-a-cursor', 'e30', Buffer.from('{"b":"today","s":"manual","k":["1; DROP TABLE x",1]}').toString('base64url')])(
    'malformed or injection-shaped cursor %p answers 400 INVALID_CURSOR before any query',
    async (cursor) => {
      const res = await get(`/todo-items/views/today?today=${TODAY}&cursor=${cursor}`).expect(400);
      expect(res.body.error.message.code).toBe('INVALID_CURSOR');
      expect(raw).not.toHaveBeenCalled();
    },
  );

  it('valid filters become bound parameters, not SQL text', async () => {
    await get(`/todo-items/views/someday?today=${TODAY}&q=${encodeURIComponent("50%_'; --")}&tag=Work&category=home&priority=high`).expect(200);
    const [{ text: sql, values: params }] = raw.mock.calls[0] as [Prisma.Sql];
    expect(sql).not.toContain('50%');
    expect(sql).not.toContain('DROP');
    expect(params).toEqual(expect.arrayContaining(["%50\\%\\_'; --%", 'Work', 'home', 'high']));
  });
});
