import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoStatus, TodoPriority } from '../../../../modules/todo-items/dto/create-todo-item.dto.js';

/**
 * Owner-only harness (ALY-144.1, BR-01 / D-01). The REAL controller, service and repository run on a
 * recording Prisma double that stores rows in memory and honours only `id` and `user_id` of `where`,
 * so a query that forgets `user_id` leaks rows and the test fails.
 */
type Row = Record<string, any>;

const A = { userId: 'user-a', tenantId: 'tenant-1', teamId: 'team-1' };
const B = { userId: 'user-b', tenantId: 'tenant-1', teamId: 'team-1' }; // same tenant and team as A
const C = { userId: 'user-c', tenantId: 'tenant-2', teamId: 'team-9' }; // other tenant
const ADMIN = {
  userId: 'user-admin',
  tenantId: 'tenant-1',
  teamId: 'team-1',
  permissions: ['projects:manage', 'access_management:manage', 'projects:select', 'projects:update'],
  isAdmin: true,
};

const mkRow = (id: string, userId: string, overrides: Row = {}): Row => ({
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

function createRecordingPrisma(seed: Row[]) {
  const rows: Row[] = seed.map((r) => ({ ...r }));
  const calls: { op: string; args: any }[] = [];
  const matches = (where: Row = {}, r: Row) =>
    (where.id === undefined || where.id === r.id) && (where.user_id === undefined || where.user_id === r.user_id);
  const record = (op: string, args: any) => calls.push({ op, args });
  const todoItem = {
    create: jest.fn(async (args: any) => {
      record('create', args);
      const row = mkRow(`new-${rows.length}`, args.data.user_id, args.data);
      rows.push(row);
      return row;
    }),
    findMany: jest.fn(async (args: any) => {
      record('findMany', args);
      return rows.filter((r) => matches(args.where, r)).map((r) => ({ ...r }));
    }),
    findFirst: jest.fn(async (args: any) => {
      record('findFirst', args);
      const r = rows.find((x) => matches(args.where, x));
      return r ? { ...r } : null;
    }),
    aggregate: jest.fn(async (args: any) => {
      record('aggregate', args);
      const own = rows.filter((r) => matches(args.where, r));
      const positions = own.map((r) => r.position).filter((p) => p !== null && p !== undefined);
      return { _count: { _all: own.length }, _max: { position: positions.length ? Math.max(...positions) : null } };
    }),
    count: jest.fn(async (args: any) => {
      record('count', args);
      return rows.filter((r) => matches(args?.where, r)).length;
    }),
    update: jest.fn(async (args: any) => {
      record('update', args);
      const r = rows.find((x) => matches(args.where, x));
      if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      Object.assign(r, args.data);
      return { ...r };
    }),
    delete: jest.fn(async (args: any) => {
      record('delete', args);
      const i = rows.findIndex((x) => matches(args.where, x));
      if (i < 0) throw Object.assign(new Error('Record to delete does not exist'), { code: 'P2025' });
      return rows.splice(i, 1)[0];
    }),
  };
  const executeRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    record('$executeRaw', { sql: strings.join('?'), values });
    return 0;
  });
  const prisma: any = { todoItem, $executeRaw: executeRaw };
  prisma.$transaction = jest.fn(async (cb: (tx: any) => unknown) => cb(prisma));
  return { prisma, rows, calls, todoItem };
}

function build(seed: Row[]) {
  const db = createRecordingPrisma(seed);
  const repository = new TodoItemsRepository(db.prisma);
  const service = new TodoItemsService(repository);
  const controller = new TodoItemsController(service);
  return { ...db, repository, service, controller };
}

const SEED = () => [
  mkRow('todo-a1', A.userId, { tags: ['alpha', 'only-a'], category: 'only-a-category' }),
  mkRow('todo-a2', A.userId, { title: 'A second', due_date: new Date('2099-01-01T00:00:00Z') }),
  mkRow('todo-b1', B.userId, { title: 'B first' }),
];

const snapshot = (rows: Row[]) => JSON.stringify(rows);

describe('todo-items owner scope (BR-01, D-01)', () => {
  describe('repository: every Prisma call carries the caller user_id in where', () => {
    it('covers every public repository method', async () => {
      const { repository, calls } = build(SEED());
      const exercised: Record<string, () => Promise<unknown>> = {
        create: () => repository.create(A.userId, { title: 't', content: 'c' }),
        findAll: () => repository.findAll(A.userId, {}),
        findOne: () => repository.findOne(A.userId, 'todo-a1'),
        update: () => repository.update(A.userId, 'todo-a1', { title: 'x' }),
        updateStatus: () => repository.updateStatus(A.userId, 'todo-a1', TodoStatus.COMPLETED),
        updatePriority: () => repository.updatePriority(A.userId, 'todo-a1', TodoPriority.HIGH),
        remove: () => repository.remove(A.userId, 'todo-a2'),
        getStats: () => repository.getStats(A.userId),
        getCategories: () => repository.getCategories(A.userId),
        getTags: () => repository.getTags(A.userId),
      };
      const publicMethods = Object.getOwnPropertyNames(TodoItemsRepository.prototype).filter((m) => m !== 'constructor');
      // A new repository method must be added to `exercised`, otherwise this harness would not see it.
      expect(Object.keys(exercised).sort()).toEqual(publicMethods.sort());

      for (const name of publicMethods) {
        calls.length = 0;
        await exercised[name]();
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) {
          if (call.op === 'create') {
            expect(call.args.data.user_id).toBe(A.userId);
          } else if (call.op === '$executeRaw') {
            // raw SQL (advisory lock, renumber) is parameterised with the owner id and no other user id
            expect([name, call.args.values.includes(A.userId)]).toEqual([name, true]);
          } else {
            expect([name, call.op, call.args.where?.user_id]).toEqual([name, call.op, A.userId]);
          }
        }
      }
    });

    it('takes the user id as the first parameter of every method', () => {
      const methods = Object.getOwnPropertyNames(TodoItemsRepository.prototype).filter((m) => m !== 'constructor');
      for (const m of methods) {
        const src = (TodoItemsRepository.prototype as any)[m].toString();
        expect([m, /^(async\s+)?[\w$]*\(\s*userId\b/.test(src)]).toEqual([m, true]);
      }
    });

    it('does not let a body field override the owner on create', async () => {
      const { repository, rows } = build(SEED());
      await repository.create(A.userId, { title: 't', content: 'c', user_id: B.userId } as any);
      expect(rows[rows.length - 1].user_id).toBe(A.userId);
    });
  });

  describe.each([
    ['B (same tenant and team)', B],
    ['C (other tenant)', C],
    ['an administrator with every permission', ADMIN],
  ])('%s calling with user A ids and data (AC-01..03)', (_label, caller) => {
    const req = { user: caller };

    it('list, stats, categories, tags, search, overdue and upcoming return none of A data', async () => {
      const { controller } = build(SEED());
      const expectedOwn = caller.userId === B.userId ? 1 : 0;
      const list = await controller.findAll(req, {});
      expect(list.every((r: Row) => r.user_id === caller.userId)).toBe(true);
      expect(list).toHaveLength(expectedOwn);
      expect((await controller.getStats(req)).total).toBe(expectedOwn);
      expect(await controller.getCategories(req)).not.toContain('only-a-category');
      expect(await controller.getTags(req)).not.toContain('only-a');
      for (const result of [
        await controller.search(req, { q: 'second' }),
        await controller.getOverdue(req),
        await controller.getUpcoming(req, { days: 365 }),
      ]) {
        expect((result as Row[]).some((r) => r.user_id === A.userId)).toBe(false);
      }
    });

    it('get, patch, status, priority and delete answer 404 for A ids and leave A rows unchanged', async () => {
      const { controller, rows } = build(SEED());
      const before = snapshot(rows.filter((r) => r.user_id === A.userId));
      const attempts: Array<() => Promise<unknown>> = [
        () => controller.findOne(req, 'todo-a1'),
        () => controller.update(req, 'todo-a1', { title: 'hijacked' }),
        () => controller.updateStatus(req, 'todo-a1', { status: TodoStatus.COMPLETED }),
        () => controller.updatePriority(req, 'todo-a1', { priority: TodoPriority.URGENT }),
        () => controller.remove(req, 'todo-a1'),
      ];
      for (const attempt of attempts) {
        await expect(attempt()).rejects.toMatchObject({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
      }
      expect(snapshot(rows.filter((r) => r.user_id === A.userId))).toBe(before);
    });
  });

  it('a foreign id and an unknown id fail with the same class, status and body on every id-based call', async () => {
    const { controller } = build(SEED());
    const req = { user: B };
    const calls: Array<(id: string) => Promise<unknown>> = [
      (id) => controller.findOne(req, id),
      (id) => controller.update(req, id, { title: 'x' }),
      (id) => controller.updateStatus(req, id, { status: TodoStatus.COMPLETED }),
      (id) => controller.updatePriority(req, id, { priority: TodoPriority.LOW }),
      (id) => controller.remove(req, id),
    ];
    for (const call of calls) {
      const foreign: any = await call('todo-a1').catch((e: any) => e);
      const unknown: any = await call('ffffffff-ffff-4fff-8fff-ffffffffffff').catch((e: any) => e);
      expect(foreign.constructor).toBe(unknown.constructor);
      expect(foreign.getStatus()).toBe(unknown.getStatus());
      expect(foreign.getResponse()).toEqual(unknown.getResponse());
    }
  });

  it('keeps the owner row reachable for the owner (control)', async () => {
    const { controller } = build(SEED());
    expect((await controller.findOne({ user: A }, 'todo-a1')).id).toBe('todo-a1');
    expect((await controller.findAll({ user: A }, {})).map((r: Row) => r.id).sort()).toEqual(['todo-a1', 'todo-a2']);
  });

  describe('AC-18: the token tenant does not change the query', () => {
    it('issues the same owner-scoped query and returns the same todos when the tenant changes', async () => {
      const { controller, todoItem } = build(SEED());
      const first = await controller.findAll({ user: { ...A, tenantId: 'tenant-1', teamId: 'team-1' } }, {});
      const second = await controller.findAll({ user: { ...A, tenantId: 'tenant-2', teamId: undefined } }, {});
      expect(second).toEqual(first);
      expect(todoItem.findMany.mock.calls[1][0]).toEqual(todoItem.findMany.mock.calls[0][0]);
    });
  });

  describe('not-found parity body (flipped from it.failing by ALY-144.3)', () => {
    it('answers a foreign id with code TODO_NOT_FOUND and the message "Todo not found"', async () => {
      const { controller } = build(SEED());
      const err: any = await controller.findOne({ user: B }, 'todo-a1').catch((e: any) => e);
      expect(err.getResponse()).toMatchObject({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    });
  });
});
