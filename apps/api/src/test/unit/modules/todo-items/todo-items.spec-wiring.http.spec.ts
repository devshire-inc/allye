import { INestApplication } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoViewsRepository } from '../../../../modules/todo-items/infrastructure/todo-views.repository.js';
import { TodoPositionService } from '../../../../modules/todo-items/todo-position.service.js';
import { TodoSpecLinkResolver } from '../../../../modules/todo-items/todo-spec-link.resolver.js';
import { TODO_CLOCK } from '../../../../modules/todo-items/todo-clock.js';
import { createProjectsHttpApp } from '../../../integration/modules/projects/projects-http.harness.js';
import { TODAY } from './todo-test-helpers.js';

/**
 * Wiring of the spec link at the HTTP boundary (ALY-145.6 correction): the REAL controller, service and view
 * repository behind the real validation pipe, with a recording resolver. It proves that every route that
 * returns a todo hands the resolver the ctx built from `req.user` (userId, tenantId, teamIds as the guard set
 * them), that `?spec=` and `specKey` are accepted and reach the builder / the write as ids, and that empty
 * teamIds stays empty (fail closed). The FakeAuthGuard user is user-1 in tenant-1; `x-test-teams` sets teamIds.
 * The HTTP twin against the real guard and database is ciOnly (ALY-145.10).
 */
const OWN = '11111111-1111-4111-8111-111111111111';
const SPEC = { state: 'ok', id: 'spec-1', key: 'ALY-145', title: 'A spec', status: 'in_progress', project_key: 'ALY' };
const row = (): Record<string, any> => ({
  id: OWN, user_id: 'user-1', title: 't', content: 'c', status: 'pending', priority: 'medium', category: null, tags: [],
  due_date: null, completed_at: null, scheduled_for: null, closed_at: null, position: 65536, spec_id: 'spec-1',
  checklist_total: 0, checklist_done: 0, _k0: 65536, _k1: OWN,
  created_at: new Date('2026-10-01T00:00:00Z'), updated_at: new Date('2026-10-01T00:00:00Z'),
});

describe('todo routes hand the spec resolver the request context', () => {
  let app: INestApplication;
  const resolver = {
    resolveForWrite: jest.fn(async (_ctx: unknown, key: string) => ({ ...SPEC, key })),
    resolveForRead: jest.fn(async (_ctx: unknown, ids: Array<string | null>) => new Map(ids.filter(Boolean).map((id) => [id as string, SPEC]))),
  };
  const positions = { move: jest.fn(async () => ({ todo: { id: OWN }, renumbered: false })) };
  const todoItem = {
    create: jest.fn(async (args: any) => ({ ...row(), ...args.data })),
    findMany: jest.fn(async () => [row()]),
    findFirst: jest.fn(async (args: any): Promise<any> => (args.where.id === OWN && args.where.user_id === 'user-1' ? row() : null)),
    aggregate: jest.fn(async (): Promise<any> => ({ _count: { _all: 0 }, _max: { position: null } })),
    update: jest.fn(async (args: any) => ({ ...row(), ...args.data })),
  };
  const raw = jest.fn(async (..._args: unknown[]): Promise<any[]> => [row()]);
  const prisma: any = { todoItem, $executeRaw: jest.fn(async () => 0), $queryRaw: raw };
  prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));

  beforeAll(async () => {
    app = await createProjectsHttpApp({
      controllers: [TodoItemsController],
      providers: [
        TodoItemsService,
        TodoItemsRepository,
        TodoViewsRepository,
        { provide: TodoSpecLinkResolver, useValue: resolver },
        { provide: TodoPositionService, useValue: positions },
        { provide: TODO_CLOCK, useValue: { now: () => new Date(`${TODAY}T12:00:00Z`) } },
      ],
      prisma,
    });
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const as = (teams: string) => ({ Authorization: 'Bearer x', 'x-test-teams': teams });
  const CTX = { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-7'] };
  const send = (method: 'get' | 'post' | 'patch', url: string, teams = 'team-7', body?: object | null) => {
    const r = request(app.getHttpServer())[method](url).set(as(teams));
    return body ? r.send(body) : r;
  };

  const readRoutes: Array<[string, 'get' | 'patch', string, object | null]> = [
    ['GET :id', 'get', `/todo-items/${OWN}`, null],
    ['legacy list', 'get', '/todo-items', null],
    ['search', 'get', '/todo-items/search?q=ab', null],
    ['overdue', 'get', '/todo-items/overdue', null],
    ['upcoming', 'get', '/todo-items/upcoming', null],
    ['PATCH status', 'patch', `/todo-items/${OWN}/status`, { status: 'in_progress' }],
    ['PATCH priority', 'patch', `/todo-items/${OWN}/priority`, { priority: 'high' }],
    ['views/:bucket', 'get', `/todo-items/views/today?today=${TODAY}`, null],
  ];

  it.each(readRoutes)('%s resolves specs with exactly the request ctx and returns spec, no spec_id', async (_name, method, url, body) => {
    const res = await send(method, url, 'team-7', body).expect(200);
    expect(resolver.resolveForRead).toHaveBeenCalledTimes(1);
    expect(resolver.resolveForRead.mock.calls[0][0]).toEqual(CTX);
    const first = Array.isArray(res.body) ? res.body[0] : (res.body.items?.[0] ?? res.body);
    expect(first.spec).toEqual(SPEC);
    expect(first).not.toHaveProperty('spec_id');
  });

  it.each(readRoutes)('%s with empty teamIds passes an empty team list (fail closed)', async (_name, method, url, body) => {
    await send(method, url, '', body).expect(200);
    expect(resolver.resolveForRead.mock.calls[0][0]).toEqual({ ...CTX, teamIds: [] });
  });

  it('POST create with specKey: ctx reaches resolveForWrite, spec_id (not the key) is stored', async () => {
    const res = await send('post', '/todo-items', 'team-7', { title: 'T', content: 'c', specKey: 'ALY-145' }).expect(201);
    expect(resolver.resolveForWrite).toHaveBeenCalledWith(CTX, 'ALY-145');
    expect(todoItem.create.mock.calls[0][0].data).toMatchObject({ spec_id: 'spec-1' });
    expect(todoItem.create.mock.calls[0][0].data).not.toHaveProperty('specKey');
    expect(res.body.spec).toEqual(SPEC);
  });

  it('PATCH update with specKey and with null', async () => {
    await send('patch', `/todo-items/${OWN}`, 'team-7', { specKey: 'ALY-145' }).expect(200);
    expect(resolver.resolveForWrite).toHaveBeenCalledWith(CTX, 'ALY-145');
    expect(todoItem.update.mock.calls[0][0].data.spec_id).toBe('spec-1');
    resolver.resolveForWrite.mockClear();
    await send('patch', `/todo-items/${OWN}`, 'team-7', { specKey: null }).expect(200);
    expect(resolver.resolveForWrite).not.toHaveBeenCalled();
    expect(todoItem.update.mock.calls[1][0].data.spec_id).toBeNull();
  });

  it('POST move hands the ctx to the position service', async () => {
    await send('post', `/todo-items/${OWN}/move`, 'team-7', { afterId: '22222222-2222-4222-8222-222222222222' }).expect(200);
    expect(positions.move).toHaveBeenCalledWith('user-1', OWN, { afterId: '22222222-2222-4222-8222-222222222222' }, CTX);
  });

  it('views/:bucket?spec=ALY-145 is accepted: ctx reaches the resolver and the resolved id is a bound parameter', async () => {
    await send('get', `/todo-items/views/today?today=${TODAY}&spec=ALY-145`).expect(200);
    expect(resolver.resolveForWrite).toHaveBeenCalledWith(CTX, 'ALY-145');
    const [{ text: sql, values }] = raw.mock.calls[0] as unknown as [Prisma.Sql];
    expect(values[0]).toBe('user-1');
    expect(sql).toContain('t.spec_id =');
    expect(values).toContain('spec-1');
    expect(values).not.toContain('ALY-145');
  });

  it.each(['aly-145', 'ALY-', 'ALY-1;DROP', 'ALY-1234567'])('views/:bucket?spec=%s is 400 and nothing is queried', async (spec) => {
    await send('get', `/todo-items/views/today?today=${TODAY}&spec=${spec}`).expect(400);
    expect(raw).not.toHaveBeenCalled();
    expect(resolver.resolveForWrite).not.toHaveBeenCalled();
  });

  it('views/:bucket?spec[]= is 400', async () => {
    await send('get', `/todo-items/views/today?today=${TODAY}&spec[]=ALY-145`).expect(400);
  });

  it('counts take no ctx and no spec', async () => {
    raw.mockResolvedValueOnce([{ total: 0, today_total: 0, today_now: 0, today_overdue: 0, today_later: 0, upcoming: 0, someday: 0, logbook: 0, closed_today: null, max_updated_at: null }]);
    await send('get', `/todo-items/views?today=${TODAY}`).expect(200);
    expect(resolver.resolveForRead).not.toHaveBeenCalled();
    await send('get', `/todo-items/views?today=${TODAY}&spec=ALY-145`).expect(400);
  });

  it.each(['spec_id', 'specId', 'spec'])('body field %s is still rejected with 400 and writes nothing', async (field) => {
    await send('post', '/todo-items', 'team-7', { title: 'T', content: 'c', [field]: 'spec-1' }).expect(400);
    await send('patch', `/todo-items/${OWN}`, 'team-7', { [field]: 'spec-1' }).expect(400);
    expect(todoItem.create).not.toHaveBeenCalled();
    expect(todoItem.update).not.toHaveBeenCalled();
  });
});
