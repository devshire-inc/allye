import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoChecklistRepository } from '../../../../modules/todo-items/infrastructure/todo-checklist.repository.js';
import { TodoPositionService } from '../../../../modules/todo-items/todo-position.service.js';
import { TodoChecklistService } from '../../../../modules/todo-items/todo-checklist.service.js';
import { TodoSpecLinkResolver } from '../../../../modules/todo-items/todo-spec-link.resolver.js';
import { specNotFoundOrUnreadable } from '../../../../modules/todo-items/todo-errors.js';
import { createProjectsHttpApp } from '../../../integration/modules/projects/projects-http.harness.js';
import {
  compareErrors, createRecordingPrisma, mkRow, ownerScopeViolations, requestFor, TestUser, USER_A, USER_ADMIN, USER_B, USER_C,
} from './todo-test-helpers.js';

/**
 * ALY-145.7 (AC-16, AC-18, D-04): the legacy list keeps its v1 contract and only gains fields / the two new
 * query params; every new body rejects server-owned fields with nothing written; the legacy list stays owner-only.
 * Three parts: (1) v1 contract on a fixture row, (2) HTTP boundary with the real validation pipe, (3) owner scope.
 */
const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SPEC = { state: 'ok', id: 'spec-1', key: 'ALY-145', title: 'A spec', status: 'in_progress', project_key: 'ALY' };

/** The stored row as Prisma returns it today (v1 columns plus the ALY-144 ones and the stored link). */
const fixture = (): Record<string, any> => ({
  id: OWN, user_id: 'user-1', title: 'Pay rent', content: '# md', status: 'pending', priority: 'high', category: 'home',
  tags: ['a', 'b'], due_date: new Date('2026-11-01T00:00:00Z'), completed_at: null,
  created_at: new Date('2026-10-01T10:00:00Z'), updated_at: new Date('2026-10-02T10:00:00Z'),
  scheduled_for: new Date('2026-11-01T00:00:00Z'), closed_at: null, position: 65536, spec_id: 'spec-1',
});

const V1_FIELDS = ['id', 'user_id', 'title', 'content', 'status', 'priority', 'category', 'tags', 'due_date', 'completed_at', 'created_at', 'updated_at'];
const ALY144_FIELDS = ['scheduled_for', 'closed_at', 'position'];

describe('legacy GET /todo-items contract (AC-16, D-04)', () => {
  function build() {
    const findMany = jest.fn(async (_args: any): Promise<any[]> => [fixture()]);
    const prisma: any = {
      todoItem: { findMany, findFirst: jest.fn(async () => fixture()) },
      $queryRaw: jest.fn(async () => [{ todo_id: OWN, total: 4, done: 3 }]),
    };
    const resolver: any = {
      resolveForRead: jest.fn(async () => new Map([['spec-1', SPEC]])),
      resolveForWrite: jest.fn(async () => SPEC),
    };
    const service = new TodoItemsService(new TodoItemsRepository(prisma), undefined, undefined, new TodoChecklistRepository(prisma), resolver);
    return { service, findMany, prisma, resolver };
  }
  const ctx = { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'] };

  it.each([
    ['list', (s: TodoItemsService) => s.findAll('user-1', {}, ctx)],
    ['search', (s: TodoItemsService) => s.search('user-1', 'ab', ctx)],
    ['overdue', (s: TodoItemsService) => s.getOverdue('user-1', ctx)],
    ['upcoming', (s: TodoItemsService) => s.getUpcoming('user-1', 7, ctx)],
  ])('%s: every v1 field keeps its name, type and value; fields are only gained; spec_id never appears', async (_n, call) => {
    const { service } = build();
    const [row]: any[] = (await call(service)) as any;
    const stored = fixture();
    for (const key of V1_FIELDS) {
      expect([key, typeof row[key], row[key]]).toEqual([key, typeof stored[key], stored[key]]);
    }
    expect(row.tags).toEqual(['a', 'b']);
    expect(row.due_date).toBeInstanceOf(Date);
    expect(row.created_at).toBeInstanceOf(Date);
    expect(row.completed_at).toBeNull();
    // ALY-144 fields: scheduled_for as YYYY-MM-DD, closed_at and position as stored
    expect(ALY144_FIELDS.map((k) => row[k])).toEqual(['2026-11-01', null, 65536]);
    // gained fields
    expect(row).toMatchObject({ checklist_total: 4, checklist_done: 3, spec: SPEC });
    expect(row).not.toHaveProperty('spec_id');
    expect(Object.keys(row).sort()).toEqual([...V1_FIELDS, ...ALY144_FIELDS, 'checklist_total', 'checklist_done', 'spec'].sort());
  });

  it('GET :id keeps the v1 fields and adds counts, spec and the ordered checklist', async () => {
    const { service, prisma } = build();
    prisma.todoChecklistItem = { findMany: jest.fn(async () => []) };
    const out: any = await service.findOne('user-1', OWN, ctx);
    for (const key of V1_FIELDS) expect(out[key]).toEqual(fixture()[key]);
    expect(out).not.toHaveProperty('spec_id');
    expect(out).toMatchObject({ spec: SPEC, checklist: [], checklist_total: 0, checklist_done: 0 });
  });

  it('without order the legacy ordering is unchanged; order=position sorts by position ASC NULLS LAST then id', async () => {
    const { service, findMany } = build();
    await service.findAll('user-1', {}, ctx);
    expect(findMany.mock.calls[0][0].orderBy).toEqual([
      { priority: 'desc' },
      { due_date: 'asc' },
      { created_at: 'desc' },
      { position: { sort: 'asc', nulls: 'last' } },
      { id: 'asc' },
    ]);
    await service.findAll('user-1', { order: 'position' }, ctx);
    expect(findMany.mock.calls[1][0].orderBy).toEqual([{ position: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }]);
  });

  it('without spec/order the where is the v1 where (no spec_id, no status restriction)', async () => {
    const { service, findMany, resolver } = build();
    await service.findAll('user-1', { priority: 'high' as any }, ctx);
    expect(findMany.mock.calls[0][0].where).toEqual({ user_id: 'user-1', priority: 'high' });
    expect(resolver.resolveForWrite).not.toHaveBeenCalled();
  });

  it('spec filter: owner and resolved spec id are bound together, only open statuses; the key never reaches the query', async () => {
    const { service, findMany } = build();
    await service.findAll('user-1', { spec: 'ALY-145' }, ctx);
    const where = findMany.mock.calls[0][0].where;
    expect(where).toEqual({ user_id: 'user-1', spec_id: 'spec-1', AND: [{ status: { in: ['pending', 'in_progress'] } }] });
    expect(JSON.stringify(findMany.mock.calls[0][0])).not.toContain('ALY-145');
  });
});

describe('legacy list query validation and AC-18 mass assignment (HTTP, real validation pipe)', () => {
  let app: INestApplication;
  const row = (): Record<string, any> => ({ ...fixture(), checklist_total: 0 });
  const writeMock = () => jest.fn(async (..._a: unknown[]): Promise<any> => row());
  const todoItem: Record<string, jest.Mock> = {
    create: writeMock(), update: writeMock(), updateMany: writeMock(), delete: writeMock(), deleteMany: writeMock(),
    findMany: jest.fn(async () => []), findFirst: jest.fn(async (a: any) => (a.where.id === OWN ? row() : null)),
    aggregate: jest.fn(async () => ({ _count: { _all: 0 }, _max: { position: null } })),
  };
  const checklistModel: Record<string, jest.Mock> = {
    create: writeMock(), update: writeMock(), updateMany: writeMock(), delete: writeMock(), deleteMany: writeMock(), findMany: jest.fn(async () => []),
  };
  const prisma: any = { todoItem, todoChecklistItem: checklistModel, $executeRaw: jest.fn(async () => 0), $queryRaw: jest.fn(async () => []) };
  prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
  const resolver = { resolveForWrite: jest.fn(async () => SPEC), resolveForRead: jest.fn(async () => new Map([['spec-1', SPEC]])) };
  const positions = { move: jest.fn(async () => ({})) };
  const checklistService = { create: jest.fn(async () => ({})), update: jest.fn(async () => ({})), move: jest.fn(async () => ({})), remove: jest.fn(async () => undefined) };
  const serviceCalls = () => [...Object.values(positions), ...Object.values(checklistService)];
  const everyWrite = () => [...Object.values(todoItem).slice(0, 5), ...Object.values(checklistModel).slice(0, 5), prisma.$executeRaw, ...serviceCalls()];

  beforeAll(async () => {
    app = await createProjectsHttpApp({
      controllers: [TodoItemsController],
      providers: [
        TodoItemsService, TodoItemsRepository, TodoChecklistRepository,
        { provide: TodoSpecLinkResolver, useValue: resolver },
        { provide: TodoPositionService, useValue: positions },
        { provide: TodoChecklistService, useValue: checklistService },
      ],
      prisma,
    });
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());
  const http = (method: 'get' | 'post' | 'patch', url: string) => request(app.getHttpServer())[method](url).set('Authorization', 'Bearer x');

  it('order=position and spec=KEY-NN are accepted; order reaches the query, the spec as a resolved id', async () => {
    await http('get', '/todo-items?order=position&spec=ALY-145').expect(200);
    const args = todoItem.findMany.mock.calls[0][0] as any;
    expect(args.orderBy).toEqual([{ position: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }]);
    expect(args.where).toMatchObject({ user_id: 'user-1', spec_id: 'spec-1' });
  });

  it.each(['order=id', 'order=position;DROP', 'order[]=position', 'order[a]=position', 'order=position&order=position', 'spec=aly-145', 'spec=ALY-', 'spec[]=ALY-145', 'spec[a]=ALY-145', 'spec=ALY-145&spec=ALY-146'])(
    'GET /todo-items?%s is 400 and nothing is queried',
    async (qs) => {
      const res = await http('get', `/todo-items?${qs}`).expect(400);
      expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(todoItem.findMany).not.toHaveBeenCalled();
      expect(resolver.resolveForWrite).not.toHaveBeenCalled();
    },
  );

  const FORBIDDEN = ['user_id', 'id', 'position', 'user', 'todo_id', 'userId', 'spec_id', 'specId', 'spec', 'closed_at', 'done_at', 'unknown'];
  const routes: Array<[string, 'post' | 'patch', string, Record<string, unknown>]> = [
    ['POST :id/move', 'post', `/todo-items/${OWN}/move`, { afterId: OTHER }],
    ['POST :id/checklist', 'post', `/todo-items/${OWN}/checklist`, { text: 'item' }],
    ['PATCH :id/checklist/:itemId', 'patch', `/todo-items/${OWN}/checklist/${OTHER}`, { text: 'item' }],
    ['POST :id/checklist/:itemId/move', 'post', `/todo-items/${OWN}/checklist/${OTHER}/move`, { afterId: OWN }],
    ['POST create (specKey)', 'post', '/todo-items', { title: 'T', content: 'c', specKey: 'ALY-145' }],
    ['PATCH update (specKey)', 'patch', `/todo-items/${OWN}`, { specKey: 'ALY-145' }],
  ];

  describe.each(routes)('%s', (_name, method, url, base) => {
    it('positive control: the base body alone is accepted (2xx)', async () => {
      const res = await http(method, url).send(base);
      expect([res.status, res.status >= 200 && res.status < 300]).toEqual([res.status, true]);
    });

    it.each(FORBIDDEN)('a body with %s answers 400 VALIDATION_FAILED naming that field and writes nothing', async (field) => {
      const res = await http(method, url).send({ ...base, [field]: field === 'position' ? 1 : 'smuggled' }).expect(400);
      expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.message.details.fields.map((f: any) => f.field)).toContain(field);
      everyWrite().forEach((w) => expect(w).not.toHaveBeenCalled());
      expect(resolver.resolveForWrite).not.toHaveBeenCalled();
    });
  });
});

describe('legacy list: owner-only with order=position and the spec filter (BR-01, AC-17)', () => {
  const rowsSeed = () => [
    mkRow('a1', 'user-a', { position: 200, spec_id: 's-1' }),
    mkRow('a2', 'user-a', { position: 100, spec_id: 's-1', status: 'in_progress' }),
    mkRow('a3', 'user-a', { position: null, spec_id: 's-1' }),
    mkRow('a4', 'user-a', { position: 50, spec_id: 's-1', status: 'completed' }),
    mkRow('a5', 'user-a', { position: 10, spec_id: null }),
    mkRow('b1', 'user-b', { position: 5, spec_id: 's-1' }),
  ];
  const readableBy = (user: TestUser) => user.userId === USER_A.userId;
  function harness(readable: (u: TestUser) => boolean = readableBy) {
    const db = createRecordingPrisma(rowsSeed());
    const resolver: any = {
      resolveForRead: jest.fn(async () => new Map()),
      resolveForWrite: jest.fn(async (ctx: { userId: string }, key: string) => {
        const user = [USER_A, USER_B, USER_C, USER_ADMIN].find((u) => u.userId === ctx.userId)!;
        if (key !== 'ALY-1' || !readable(user)) throw specNotFoundOrUnreadable(key);
        return { ...SPEC, id: 's-1' };
      }),
    };
    const service = new TodoItemsService(new TodoItemsRepository(db.prisma), undefined, undefined, new TodoChecklistRepository(db.prisma), resolver);
    return { ...db, resolver, controller: new TodoItemsController(service) };
  }
  const ids = (list: any) => (list as any[]).map((r) => r.id);

  it('the owner gets only their open todos of the spec in position order (NULL last), all scoped by user_id', async () => {
    const h = harness();
    const out = await h.controller.findAll(requestFor(USER_A), { spec: 'ALY-1', order: 'position' });
    expect(ids(out)).toEqual(['a2', 'a1', 'a3']);
    expect((out as any[])[0]).toMatchObject({ checklist_total: 0, checklist_done: 0 });
    expect(ownerScopeViolations(h.calls, USER_A.userId)).toEqual([]);
    expect(h.calls.some((c) => c.op === '$queryRaw')).toBe(true);
  });

  it.each<[string, TestUser, string[]]>([
    ['B (same tenant and team)', USER_B, ['b1']],
    ['C (other tenant)', USER_C, []],
    ['an administrator of the same tenant', USER_ADMIN, []],
  ])('%s sees only their own rows and nothing of A', async (_n, user, expected) => {
    const h = harness();
    const out = await h.controller.findAll(requestFor(user), { order: 'position' });
    expect(ids(out)).toEqual(expected);
    expect(ownerScopeViolations(h.calls, user.userId)).toEqual([]);
  });

  it('spec combined with status=completed is empty by design (the open statuses are ANDed)', async () => {
    const h = harness();
    expect(await h.controller.findAll(requestFor(USER_A), { spec: 'ALY-1', status: ['completed'] as any })).toEqual([]);
  });

  it.each<[string, TestUser]>([['B', USER_B], ['C', USER_C], ['an administrator', USER_ADMIN]])(
    'the spec filter of A with %s answers the identical 404 as a missing spec and lists nothing',
    async (_n, user) => {
      const h = harness();
      const missing = harness(() => false);
      const cmp = await compareErrors(
        () => h.controller.findAll(requestFor(user), { spec: 'ALY-1', order: 'position' }),
        () => missing.controller.findAll(requestFor(USER_A), { spec: 'ALY-1', order: 'position' }),
      );
      expect(cmp.identical).toBe(true);
      expect(cmp.first).toMatchObject({ status: 404 });
      expect(h.calls.filter((c) => c.op === 'findMany')).toEqual([]);
    },
  );
});
