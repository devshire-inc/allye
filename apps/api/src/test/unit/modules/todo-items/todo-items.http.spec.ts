import { INestApplication, Logger } from '@nestjs/common';
import request from 'supertest';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { createProjectsHttpApp } from '../../../integration/modules/projects/projects-http.harness.js';

/**
 * HTTP boundary of /todo-items (ALY-144.3, AC-04..AC-06, BR-02, BR-06): the real controller, service and
 * repository behind the real global ValidationPipe and exception filter, in the style of
 * tasks.http.integration.spec.ts. The Prisma double stores nothing: a rejected request must leave every write
 * mock untouched ("write nothing"). The authenticated user is the FakeAuthGuard user `user-1`.
 */
const OWN_ID = '11111111-1111-4111-8111-111111111111';
const FOREIGN_ID = '22222222-2222-4222-8222-222222222222';
const UNKNOWN_ID = '33333333-3333-4333-8333-333333333333';

describe('Todo items HTTP boundary', () => {
  let app: INestApplication;
  const row = (id: string): Record<string, any> => ({
    id,
    user_id: 'user-1',
    title: 't',
    content: 'c',
    status: 'pending',
    priority: 'medium',
    category: null,
    tags: [],
    due_date: null,
    completed_at: null,
    created_at: new Date('2026-10-01T00:00:00Z'),
    updated_at: new Date('2026-10-01T00:00:00Z'),
  });
  const todoItem = {
    create: jest.fn(async (args: any) => ({ ...row('new'), ...args.data })),
    findMany: jest.fn(async () => [] as unknown[]),
    // only OWN_ID belongs to user-1; FOREIGN_ID (another user) and UNKNOWN_ID are both invisible to the scoped query
    findFirst: jest.fn(async (args: any): Promise<any> => (args.where.id === OWN_ID && args.where.user_id === 'user-1' ? row(OWN_ID) : null)),
    count: jest.fn(async () => 0),
    aggregate: jest.fn(async (): Promise<any> => ({ _count: { _all: 0 }, _max: { position: null } })),
    update: jest.fn(async (args: any) => ({ ...row(args.where.id), ...args.data })),
    delete: jest.fn(async (args: any) => row(args.where.id)),
  };
  const prismaDouble: any = { todoItem, $executeRaw: jest.fn(async () => 0) };
  prismaDouble.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prismaDouble));
  const writes = () => [todoItem.create, todoItem.update, todoItem.delete];

  beforeAll(async () => {
    app = await createProjectsHttpApp({
      controllers: [TodoItemsController],
      providers: [TodoItemsService, TodoItemsRepository],
      prisma: prismaDouble,
    });
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  const http = () => {
    const agent = request(app.getHttpServer());
    const auth = (r: request.Test) => r.set('Authorization', 'Bearer x');
    return {
      get: (url: string) => auth(agent.get(url)),
      post: (url: string) => auth(agent.post(url)),
      patch: (url: string) => auth(agent.patch(url)),
      delete: (url: string) => auth(agent.delete(url)),
    };
  };
  const expectNothingWritten = () => writes().forEach((w) => expect(w).not.toHaveBeenCalled());
  const fieldsOf = (res: request.Response) => res.body.error.message.details.fields.map((f: any) => f.field);

  describe('AC-05: server-owned fields are rejected and nothing is written', () => {
    const FORBIDDEN = ['user_id', 'userId', 'id', 'position', 'closed_at', 'completed_at', 'created_at'];

    it.each(FORBIDDEN)('POST with %s answers 400 VALIDATION_FAILED', async (field) => {
      const res = await http().post('/todo-items').send({ title: 'x', content: 'y', [field]: 'smuggled' }).expect(400);
      expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(fieldsOf(res)).toContain(field);
      expectNothingWritten();
    });

    it.each(FORBIDDEN)('PATCH :id with %s answers 400 VALIDATION_FAILED', async (field) => {
      const res = await http().patch(`/todo-items/${OWN_ID}`).send({ title: 'x', [field]: 'smuggled' }).expect(400);
      expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(fieldsOf(res)).toContain(field);
      expectNothingWritten();
    });

    it('a valid create is stored for the authenticated user only', async () => {
      await http().post('/todo-items').send({ title: 'x', content: 'y' }).expect(201);
      expect(todoItem.create.mock.calls[0][0].data.user_id).toBe('user-1');
    });
  });

  describe('scheduledFor validation (AC-09)', () => {
    it.each(['2026-02-30', '2026-10-20T00:00:00Z', 'tomorrow', 20261020])('rejects scheduledFor %p with 400', async (value) => {
      const res = await http().post('/todo-items').send({ title: 'x', content: 'y', scheduledFor: value }).expect(400);
      expect(fieldsOf(res)).toEqual(['scheduledFor']);
      expectNothingWritten();
    });

    it('accepts a calendar day and null', async () => {
      await http().post('/todo-items').send({ title: 'x', content: 'y', scheduledFor: '2099-01-31' }).expect(201);
      await http().patch(`/todo-items/${OWN_ID}`).send({ scheduledFor: null }).expect(200);
    });
  });

  describe('AC-12: tag limits at the HTTP boundary', () => {
    it.each([
      ['21 tags', Array.from({ length: 21 }, (_, i) => `t${i}`)],
      ['a 51-character tag', ['a'.repeat(51)]],
      ['a blank tag', ['ok', ' ']],
    ])('POST with %s answers 400 and writes nothing', async (_label, tags) => {
      const res = await http().post('/todo-items').send({ title: 'x', content: 'y', tags }).expect(400);
      expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(fieldsOf(res)).toEqual(['tags']);
      expectNothingWritten();
    });

    it('stores case-insensitive duplicates once, in lower case', async () => {
      await http().post('/todo-items').send({ title: 'x', content: 'y', tags: ['Work', 'work', ' WORK '] }).expect(201);
      expect(todoItem.create.mock.calls[0][0].data.tags).toEqual(['work']);
    });

    it('the 10001st todo answers 409 TODO_LIMIT_REACHED and writes nothing', async () => {
      todoItem.aggregate.mockResolvedValueOnce({ _count: { _all: 10000 }, _max: { position: 5 } });
      const res = await http().post('/todo-items').send({ title: 'x', content: 'y' }).expect(409);
      expect(res.body.error.message).toEqual({
        code: 'TODO_LIMIT_REACHED',
        message: 'You reached the limit of 10000 todos. Delete completed todos to add more.',
      });
      expectNothingWritten();
    });
  });

  describe('AC-13 / AC-14: the v1 read contract', () => {
    // JSON type of every field the v1 app and the MCP read today (`array` is an object in typeof terms)
    const V1_FIELDS: Record<string, 'string' | 'string|null' | 'array'> = {
      id: 'string', user_id: 'string', title: 'string', content: 'string', status: 'string', priority: 'string',
      category: 'string|null', tags: 'array', due_date: 'string|null', completed_at: 'string|null',
      created_at: 'string', updated_at: 'string',
    };

    it('keeps every v1 field name and type and gains scheduled_for, closed_at and position', async () => {
      todoItem.findFirst.mockResolvedValueOnce({
        ...row(OWN_ID),
        category: 'work',
        tags: ['a'],
        due_date: new Date('2026-10-20T03:00:00.000Z'),
        completed_at: null,
        scheduled_for: new Date('2026-10-20T00:00:00.000Z'),
        closed_at: null,
        position: 65536,
      });
      const res = await http().get(`/todo-items/${OWN_ID}`).expect(200);
      const todo = res.body.data ?? res.body;

      for (const [field, type] of Object.entries(V1_FIELDS)) {
        expect(field in todo).toBe(true);
        if (type === 'array') expect(Array.isArray(todo[field])).toBe(true);
        else if (todo[field] !== null) expect(typeof todo[field]).toBe('string');
        else expect(type).toBe('string|null');
      }
      expect(todo.due_date).toBe('2026-10-20T03:00:00.000Z');
      expect(todo.scheduled_for).toBe('2026-10-20');
      expect(todo.closed_at).toBeNull();
      expect(todo.position).toBe(65536);
    });

    it('serves a row written by the previous build (new columns NULL) on get, list and update', async () => {
      const legacy = { ...row(OWN_ID), scheduled_for: null, closed_at: null, position: null };
      todoItem.findFirst.mockResolvedValueOnce(legacy).mockResolvedValueOnce(legacy);
      todoItem.findMany.mockResolvedValueOnce([legacy]);

      const got = await http().get(`/todo-items/${OWN_ID}`).expect(200);
      const listed = await http().get('/todo-items').expect(200);
      const patched = await http().patch(`/todo-items/${OWN_ID}`).send({ title: 'renamed' }).expect(200);

      expect((got.body.data ?? got.body)).toMatchObject({ scheduled_for: null, closed_at: null, position: null });
      expect((listed.body.data ?? listed.body)[0]).toMatchObject({ scheduled_for: null, position: null });
      expect(patched.status).toBe(200);
    });
  });

  describe('AC-06: status and priority bodies go through DTOs', () => {
    it('rejects an invalid status and lists the valid values', async () => {
      const res = await http().patch(`/todo-items/${OWN_ID}/status`).send({ status: 'done' }).expect(400);
      expect(fieldsOf(res)).toEqual(['status']);
      expect(res.body.error.message.message).toContain('pending, in_progress, completed, cancelled');
      expectNothingWritten();
    });

    it('rejects an invalid priority and lists the valid values', async () => {
      const res = await http().patch(`/todo-items/${OWN_ID}/priority`).send({ priority: 'asap' }).expect(400);
      expect(fieldsOf(res)).toEqual(['priority']);
      expect(res.body.error.message.message).toContain('low, medium, high, urgent');
      expectNothingWritten();
    });

    it.each([
      ['status', { status: 'completed', user_id: 'x' }],
      ['priority', { priority: 'high', extra: 1 }],
    ])('rejects an extra field on /%s', async (route, body) => {
      await http().patch(`/todo-items/${OWN_ID}/${route}`).send(body).expect(400);
      expectNothingWritten();
    });

    it('rejects a missing status/priority body', async () => {
      await http().patch(`/todo-items/${OWN_ID}/status`).send({}).expect(400);
      await http().patch(`/todo-items/${OWN_ID}/priority`).send({}).expect(400);
      expectNothingWritten();
    });

    it('accepts a valid status and priority for the owner', async () => {
      await http().patch(`/todo-items/${OWN_ID}/status`).send({ status: 'completed' }).expect(200);
      await http().patch(`/todo-items/${OWN_ID}/priority`).send({ priority: 'high' }).expect(200);
    });

    it.each([
      ['get', (h: ReturnType<typeof http>) => h.get('/todo-items/not-a-uuid')],
      ['patch', (h: ReturnType<typeof http>) => h.patch('/todo-items/not-a-uuid').send({ title: 'x' })],
      ['status', (h: ReturnType<typeof http>) => h.patch('/todo-items/not-a-uuid/status').send({ status: 'completed' })],
      ['priority', (h: ReturnType<typeof http>) => h.patch('/todo-items/not-a-uuid/priority').send({ priority: 'low' })],
      ['delete', (h: ReturnType<typeof http>) => h.delete('/todo-items/not-a-uuid')],
    ])('a malformed :id on %s answers 400 "id must be a UUID"', async (_name, call) => {
      const res = await call(http()).expect(400);
      expect(res.body.error.message).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(fieldsOf(res)).toEqual(['id']);
      expect(res.body.error.message.message).toContain('id must be a UUID');
      expect(todoItem.findFirst).not.toHaveBeenCalled();
      expectNothingWritten();
    });

    it('does not shadow the static routes with the :id pipe', async () => {
      for (const path of ['stats', 'categories', 'tags', 'overdue']) {
        await http().get(`/todo-items/${path}`).expect(200);
      }
    });
  });

  describe('AC-06: the legacy filter DTO is bounded', () => {
    const bad: Array<[string, string]> = [
      ['a category over 100 characters', `category=${'c'.repeat(101)}`],
      ['a search over 100 characters', `search=${'s'.repeat(101)}`],
      ['a tag over 50 characters', `tags=${'t'.repeat(51)}`],
      ['more than 20 tags', Array.from({ length: 21 }, (_, i) => `tags=t${i}`).join('&')],
      ['more than 4 statuses', 'status=pending&status=in_progress&status=completed&status=cancelled&status=pending'],
      ['an unknown status', 'status=bogus'],
      ['limit above 1000', 'limit=1001'],
      ['a non-integer limit', 'limit=abc'],
      ['an offset above the bound', 'offset=1000001'],
      ['an object where a string is expected', 'category[a]=b'],
      ['an array where a string is expected', 'category=a&category=b'],
      ['a completed flag that is not true/false', 'completed=maybe'],
    ];
    it.each(bad)('rejects %s with 400 naming the field', async (_label, query) => {
      const res = await http().get(`/todo-items?${query}`).expect(400);
      expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(fieldsOf(res).length).toBeGreaterThan(0);
      expect(todoItem.findMany).not.toHaveBeenCalled();
    });

    it('accepts the shapes the v1 app and the MCP send', async () => {
      await http().get('/todo-items?status=pending&status=in_progress&limit=500&completed=false&tags=a&tags=b').expect(200);
      await http().get('/todo-items?category=work&priority=high&limit=20&offset=0').expect(200);
      expect(todoItem.findMany).toHaveBeenCalledTimes(2);
    });

    it('bounds /search q and /upcoming days', async () => {
      await http().get(`/todo-items/search?q=${'q'.repeat(101)}`).expect(400);
      await http().get('/todo-items/search?q=a&q=b').expect(400);
      await http().get('/todo-items/search?q=a').expect(400); // still the service rule: at least 2 characters
      await http().get('/todo-items/search').expect(400);
      await http().get('/todo-items/upcoming?days=abc').expect(400);
      await http().get('/todo-items/upcoming?days=0').expect(400);
      await http().get('/todo-items/upcoming?days=366').expect(400);
      await http().get('/todo-items/search?q=ab').expect(200);
      await http().get('/todo-items/upcoming?days=14').expect(200);
      await http().get('/todo-items/upcoming').expect(200);
    });
  });

  describe('AC-04: a foreign id and a random unused id are indistinguishable', () => {
    const calls: Array<[string, (h: ReturnType<typeof http>, id: string) => request.Test]> = [
      ['get', (h, id) => h.get(`/todo-items/${id}`)],
      ['patch', (h, id) => h.patch(`/todo-items/${id}`).send({ title: 'x' })],
      ['status', (h, id) => h.patch(`/todo-items/${id}/status`).send({ status: 'completed' })],
      ['priority', (h, id) => h.patch(`/todo-items/${id}/priority`).send({ priority: 'high' })],
      ['delete', (h, id) => h.delete(`/todo-items/${id}`)],
    ];

    it.each(calls)('%s answers the same 404 TODO_NOT_FOUND body and writes nothing', async (_name, call) => {
      const foreign = await call(http(), FOREIGN_ID).expect(404);
      const unknown = await call(http(), UNKNOWN_ID).expect(404);
      expect(foreign.body.error).toEqual({ statusCode: 404, message: { code: 'TODO_NOT_FOUND', message: 'Todo not found' } });
      expect(unknown.body.error).toEqual(foreign.body.error);
      expectNothingWritten();
    });

    it('logs nothing that tells a foreign id from an unknown one', async () => {
      const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation());
      try {
        await http().get(`/todo-items/${FOREIGN_ID}`).expect(404);
        await http().delete(`/todo-items/${UNKNOWN_ID}`).expect(404);
        for (const spy of spies) {
          const logged = spy.mock.calls.map((c) => String(c[0]));
          expect(logged.filter((line) => line.includes(FOREIGN_ID) || line.includes(UNKNOWN_ID))).toEqual([]);
        }
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    });

    it('the lookup is always scoped to the authenticated user', async () => {
      await http().get(`/todo-items/${FOREIGN_ID}`).expect(404);
      expect(todoItem.findFirst).toHaveBeenCalledWith({ where: { id: FOREIGN_ID, user_id: 'user-1' } });
    });

    it('a row deleted between the lookup and the write answers the same 404', async () => {
      todoItem.delete.mockRejectedValueOnce(Object.assign(new Error('Record to delete does not exist'), { code: 'P2025' }));
      const res = await http().delete(`/todo-items/${OWN_ID}`).expect(404);
      expect(res.body.error.message).toEqual({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    });
  });
});
