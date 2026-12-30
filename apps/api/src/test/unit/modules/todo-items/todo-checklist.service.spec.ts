import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { TodoChecklistService } from '../../../../modules/todo-items/todo-checklist.service.js';
import { TodoChecklistRepository } from '../../../../modules/todo-items/infrastructure/todo-checklist.repository.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { CreateChecklistItemDto, UpdateChecklistItemDto } from '../../../../modules/todo-items/dto/checklist-item.dto.js';
import { MoveTodoDto } from '../../../../modules/todo-items/dto/move-todo.dto.js';
import { TodoStatus } from '../../../../modules/todo-items/dto/create-todo-item.dto.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import {
  applyOrderBy,
  compareErrors,
  createRecordingPrisma,
  matchesWhere,
  mkRow,
  ownerScopeViolations,
  rawSqlScopedTo,
  requestFor,
  Row,
  snapshotRows,
  USER_A,
  USER_ADMIN,
  USER_B,
  USER_C,
  TestUser,
} from './todo-test-helpers.js';

/**
 * Checklist service and endpoints (ALY-145.5: AC-08, AC-09, AC-10, BR-04, D-08). The REAL service and repositories
 * run on the recording Prisma double extended here with a `todoChecklistItem` model (same strict owner-scope rule,
 * plus: every checklist query must also pin todo_id). Raw SQL is only recorded by the double, so the one renumber
 * statement is emulated on the in-memory rows. NOT proven here (ciOnly, ALY-145.10): the composite FK that rejects
 * a row whose user_id differs from its todo's, the ON DELETE CASCADE of todo and user deletion, the real SQL of the
 * renumber and counts statements, and concurrency of the advisory lock.
 */
const G = 65536;
const NOW = new Date('2026-10-18T12:00:00.000Z');
const SECRET = 'buy-the-secret-milk-7731';
const TODO_A1 = 'todo-a1';
const TODO_A2 = 'todo-a2';
const TODO_B1 = 'todo-b1';
const UNKNOWN = 'todo-unknown';

const todo = (id: string, owner: string, overrides: Row = {}): Row =>
  mkRow(id, owner, { position: G, scheduled_for: null, closed_at: null, ...overrides });
const item = (id: string, owner: string, todoId: string, position: number, overrides: Row = {}): Row => ({
  id,
  user_id: owner,
  todo_id: todoId,
  text: `text of ${id}`,
  done: false,
  done_at: null,
  position,
  created_at: new Date('2026-10-01T10:00:00Z'),
  updated_at: new Date('2026-10-01T10:00:00Z'),
  ...overrides,
});

function build(todos: Row[], items: Row[] = []) {
  const h = createRecordingPrisma(todos);
  const rows: Row[] = items.map((r) => ({ ...r }));
  let counter = 0;
  const owned = (op: string, args: any) => {
    h.calls.push({ op: `checklist.${op}`, args });
    if (typeof args?.where?.user_id !== 'string' || typeof args?.where?.todo_id !== 'string' && op !== 'count') {
      // count for the per-user cap is the only query that is allowed to omit todo_id
      throw new Error(`checklist double: ${op} must pin user_id and todo_id`);
    }
  };
  const mine = (where: Row) => rows.filter((r) => matchesWhere(where, r));
  const checklist = {
    create: jest.fn(async (args: any) => {
      h.calls.push({ op: 'checklist.create', args });
      if (typeof args.data.user_id !== 'string' || typeof args.data.todo_id !== 'string') throw new Error('create without owner/todo');
      const row = item(`item-${++counter}`, args.data.user_id, args.data.todo_id, args.data.position, { text: args.data.text });
      rows.push(row);
      return { ...row };
    }),
    findFirst: jest.fn(async (args: any) => {
      owned('findFirst', args);
      const r = applyOrderBy(mine(args.where), args.orderBy)[0];
      return r ? { ...r } : null;
    }),
    findMany: jest.fn(async (args: any) => {
      owned('findMany', args);
      return applyOrderBy(mine(args.where), args.orderBy).map((r) => ({ ...r }));
    }),
    count: jest.fn(async (args: any) => {
      owned('count', args);
      return mine(args.where).length;
    }),
    aggregate: jest.fn(async (args: any) => {
      owned('aggregate', args);
      const positions = mine(args.where).map((r) => r.position);
      return { _max: { position: positions.length ? Math.max(...positions) : null } };
    }),
    update: jest.fn(async (args: any) => {
      owned('update', args);
      const r = mine(args.where)[0];
      if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      Object.assign(r, args.data);
      return { ...r };
    }),
    deleteMany: jest.fn(async (args: any) => {
      owned('deleteMany', args);
      const hit = mine(args.where);
      hit.forEach((r) => rows.splice(rows.indexOf(r), 1));
      return { count: hit.length };
    }),
  };
  h.prisma.todoChecklistItem = checklist;

  // Emulates the single renumber statement of one todo's checklist (values: userId, todoId, ...).
  const original = h.executeRaw.getMockImplementation()!;
  const renumberCalls: number[] = [];
  h.executeRaw.mockImplementation(async (first: any, ...values: unknown[]) => {
    await original(first, ...values);
    const sql = Array.from(first as ArrayLike<string>).join('?');
    if (!/todo_checklist_items/.test(sql) || !/row_number\(\)/i.test(sql)) return 0;
    const [userId, todoId] = values;
    const list = applyOrderBy(rows.filter((r) => r.user_id === userId && r.todo_id === todoId), [{ position: 'asc' }, { id: 'asc' }]);
    let changed = 0;
    list.forEach((r, i) => {
      if (r.position !== (i + 1) * G) {
        r.position = (i + 1) * G;
        changed += 1;
      }
    });
    renumberCalls.push(changed);
    return changed;
  });

  const repository = new TodoChecklistRepository(h.prisma);
  const service = new TodoChecklistService(repository, { now: () => NOW });
  const order = (owner: string, todoId: string): string[] =>
    applyOrderBy(rows.filter((r) => r.user_id === owner && r.todo_id === todoId), [{ position: 'asc' }, { id: 'asc' }]).map((r) => r.id);
  const pos = (id: string): number => rows.find((r) => r.id === id)!.position;
  const todoRow = (id: string): Row => h.rows.find((r) => r.id === id)!;
  return { ...h, checklist, itemRows: rows, repository, service, renumberCalls, order, pos, todoRow };
}

const base = (): Row[] => [todo(TODO_A1, USER_A.userId), todo(TODO_A2, USER_A.userId), todo(TODO_B1, USER_B.userId)];
const A_ITEMS = (): Row[] => [
  item('i1', USER_A.userId, TODO_A1, G),
  item('i2', USER_A.userId, TODO_A1, 2 * G),
  item('i3', USER_A.userId, TODO_A1, 3 * G),
  item('j1', USER_A.userId, TODO_A2, G),
  item('b1', USER_B.userId, TODO_B1, G),
];

describe('create, edit, toggle, delete (AC-08)', () => {
  it('creates the item at the end, in order, with the 5-field shape (201 body)', async () => {
    const h = build(base(), A_ITEMS());
    const created = await h.service.create(USER_A.userId, TODO_A1, { text: 'new one' });
    expect(created).toEqual({ id: expect.any(String), text: 'new one', done: false, done_at: null, position: 4 * G });
    expect(Object.keys(created).sort()).toEqual(['done', 'done_at', 'id', 'position', 'text']);
    expect(h.order(USER_A.userId, TODO_A1)).toEqual(['i1', 'i2', 'i3', created.id]);
    const first = await h.service.create(USER_A.userId, TODO_A2 + '', { text: 'x' });
    expect(first.position).toBe(2 * G);
    expect(h.itemRows.find((r) => r.id === created.id)).toMatchObject({ user_id: USER_A.userId, todo_id: TODO_A1 });
  });

  it('the first item of an empty todo is at 65536', async () => {
    const h = build([todo(TODO_A1, USER_A.userId)]);
    expect((await h.service.create(USER_A.userId, TODO_A1, { text: 'only' })).position).toBe(G);
  });

  it('append past the maximum position renumbers the todo list in one statement, then appends', async () => {
    const h = build(base(), [item('i1', USER_A.userId, TODO_A1, 1_999_990_000), item('i2', USER_A.userId, TODO_A1, 1_999_995_000)]);
    const created = await h.service.create(USER_A.userId, TODO_A1, { text: 'tail' });
    expect(h.renumberCalls).toEqual([2]);
    expect(h.pos('i1')).toBe(G);
    expect(h.pos('i2')).toBe(2 * G);
    expect(created.position).toBe(3 * G);
  });

  it('edits the text and leaves done alone', async () => {
    const h = build(base(), [item('i1', USER_A.userId, TODO_A1, G, { done: true, done_at: NOW })]);
    const out = await h.service.update(USER_A.userId, TODO_A1, 'i1', { text: 'renamed' });
    expect(out).toEqual({ id: 'i1', text: 'renamed', done: true, done_at: NOW.toISOString(), position: G });
  });

  it('done=true sets done_at, done=false clears it, and an explicit repeat is retry-safe', async () => {
    const h = build(base(), A_ITEMS());
    const on = await h.service.update(USER_A.userId, TODO_A1, 'i1', { done: true });
    expect(on).toMatchObject({ done: true, done_at: NOW.toISOString() });
    const again = new TodoChecklistService(h.repository, { now: () => new Date('2026-10-19T00:00:00Z') });
    expect(await again.update(USER_A.userId, TODO_A1, 'i1', { done: true })).toMatchObject({ done: true, done_at: NOW.toISOString() });
    const off = await h.service.update(USER_A.userId, TODO_A1, 'i1', { done: false });
    expect(off).toMatchObject({ done: false, done_at: null });
    expect(await h.service.update(USER_A.userId, TODO_A1, 'i1', { done: false })).toMatchObject({ done: false, done_at: null });
  });

  it('PATCH with neither text nor done is 400 VALIDATION_FAILED and writes nothing', async () => {
    const h = build(base(), A_ITEMS());
    const before = snapshotRows(h.itemRows);
    const err: any = await h.service.update(USER_A.userId, TODO_A1, 'i1', {}).catch((e) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(snapshotRows(h.itemRows)).toBe(before);
    expect(h.calls).toEqual([]);
  });

  it('deletes the item (void for the 204) and a second delete is 404 CHECKLIST_ITEM_NOT_FOUND', async () => {
    const h = build(base(), A_ITEMS());
    await expect(h.service.remove(USER_A.userId, TODO_A1, 'i2')).resolves.toBeUndefined();
    expect(h.order(USER_A.userId, TODO_A1)).toEqual(['i1', 'i3']);
    const err: any = await h.service.remove(USER_A.userId, TODO_A1, 'i2').catch((e) => e);
    expect(err.getStatus()).toBe(404);
    expect(err.getResponse()).toEqual({ code: 'CHECKLIST_ITEM_NOT_FOUND', message: 'Checklist item not found' });
  });

  it('every write bumps only the parent todo updated_at (views version) and nothing else of it', async () => {
    const h = build(base(), A_ITEMS());
    const before = { ...h.todoRow(TODO_A1) };
    const other = { ...h.todoRow(TODO_A2) };
    await h.service.create(USER_A.userId, TODO_A1, { text: 'a' });
    expect(h.todoRow(TODO_A1).updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
    const stamp = (id: string) => h.todoRow(id).updated_at.getTime();
    for (const act of [
      () => h.service.update(USER_A.userId, TODO_A1, 'i1', { done: true }),
      () => h.service.move(USER_A.userId, TODO_A1, 'i3', { beforeId: 'i1' }),
      () => h.service.remove(USER_A.userId, TODO_A1, 'i2'),
    ]) {
      h.todoRow(TODO_A1).updated_at = new Date(0);
      await act();
      expect(stamp(TODO_A1)).toBeGreaterThan(0);
    }
    expect({ ...h.todoRow(TODO_A1), updated_at: before.updated_at }).toEqual(before);
    expect(h.todoRow(TODO_A2)).toEqual(other);
  });

  it('writes on a closed todo are allowed and do not touch its status or the other items', async () => {
    const closed = todo(TODO_A1, USER_A.userId, { status: TodoStatus.COMPLETED, closed_at: NOW });
    const h = build([closed], [item('i1', USER_A.userId, TODO_A1, G, { done: false })]);
    await h.service.create(USER_A.userId, TODO_A1, { text: 'late' });
    await h.service.update(USER_A.userId, TODO_A1, 'i1', { done: true });
    expect(h.todoRow(TODO_A1)).toMatchObject({ status: TodoStatus.COMPLETED, closed_at: NOW });
    expect(h.itemRows.find((r) => r.id === 'i1')!.done).toBe(true);
  });
});

describe('move (AC-08)', () => {
  it('moves between neighbours, persists the order and answers { item, order, renumbered }', async () => {
    const h = build(base(), A_ITEMS());
    const out = await h.service.move(USER_A.userId, TODO_A1, 'i3', { beforeId: 'i1' });
    expect(out).toEqual({ item: { id: 'i3', text: 'text of i3', done: false, done_at: null, position: 32768 }, order: ['i3', 'i1', 'i2'], renumbered: false });
    expect(h.order(USER_A.userId, TODO_A1)).toEqual(['i3', 'i1', 'i2']);
    const after = await h.service.move(USER_A.userId, TODO_A1, 'i3', { afterId: 'i2' });
    expect(after.order).toEqual(['i1', 'i2', 'i3']);
    expect(after.item.position).toBe(3 * G);
  });

  it('renumbers the todo list in one bounded statement when there is no room, and says so', async () => {
    const h = build(base(), [item('i1', USER_A.userId, TODO_A1, 10), item('i2', USER_A.userId, TODO_A1, 11), item('i3', USER_A.userId, TODO_A1, 500)]);
    const out = await h.service.move(USER_A.userId, TODO_A1, 'i3', { afterId: 'i1' });
    expect(out.renumbered).toBe(true);
    expect(out.order).toEqual(['i1', 'i3', 'i2']);
    expect(h.renumberCalls).toHaveLength(1);
    const sql = h.executeRaw.mock.calls.map((c: any[]) => Array.from(c[0]).join('?')).find((s: string) => /row_number/.test(s))!;
    expect(rawSqlScopedTo(sql, h.calls.find((c) => /row_number/.test(c.args.sql ?? ''))!.args.values, USER_A.userId)).toBe(true);
    expect(sql).toMatch(/todo_id = \?/);
    expect(h.executeRaw.mock.calls.filter((c: any[]) => /row_number/.test(Array.from(c[0]).join('?')))).toHaveLength(1);
  });

  it.each([
    ['no neighbour', {}],
    ['the same id twice', { beforeId: 'i1', afterId: 'i1' }],
    ['the item as its own neighbour', { afterId: 'i3' }],
  ])('400 VALIDATION_FAILED for %s, before any query', async (_n, dto) => {
    const h = build(base(), A_ITEMS());
    const err: any = await h.service.move(USER_A.userId, TODO_A1, 'i3', dto as MoveTodoDto).catch((e) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(h.calls).toEqual([]);
  });

  it('a neighbour of another todo, another user, or an unknown id is the one 404 CHECKLIST_ITEM_NOT_FOUND', async () => {
    const h = build(base(), A_ITEMS());
    const before = snapshotRows(h.itemRows);
    const results = await Promise.all(
      ['j1', 'b1', 'nope'].map((n) => compareErrors(() => h.service.move(USER_A.userId, TODO_A1, 'i3', { afterId: n }), () => h.service.move(USER_A.userId, TODO_A1, 'i3', { afterId: 'also-nope' }))),
    );
    results.forEach((r) => expect(r.identical).toBe(true));
    expect((results[0].first as any).body).toEqual({ code: 'CHECKLIST_ITEM_NOT_FOUND', message: 'Checklist item not found' });
    expect(snapshotRows(h.itemRows)).toBe(before);
  });

  it('takes the owner lock first and runs inside one transaction', async () => {
    const h = build(base(), A_ITEMS());
    await h.service.move(USER_A.userId, TODO_A1, 'i3', { beforeId: 'i1' });
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.calls[0].op).toBe('$executeRaw');
    expect(h.calls[0].args.sql).toMatch(/pg_advisory_xact_lock\(hashtextextended\(\?, 0\)\)/);
    expect(h.calls[0].args.values).toEqual([USER_A.userId]);
  });
});

describe('caps (AC-10, BR-04)', () => {
  const fill = (n: number): Row[] => Array.from({ length: n }, (_v, i) => item(`f${i}`, USER_A.userId, TODO_A1, (i + 1) * G));

  it('the 50th item is accepted and the 51st is 409 CHECKLIST_LIMIT_REACHED with nothing written', async () => {
    const h = build(base(), fill(49));
    await expect(h.service.create(USER_A.userId, TODO_A1, { text: 'fiftieth' })).resolves.toMatchObject({ position: 50 * G });
    const before = snapshotRows(h.itemRows);
    const err: any = await h.service.create(USER_A.userId, TODO_A1, { text: 'fifty-first' }).catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual({ code: 'CHECKLIST_LIMIT_REACHED', message: 'A todo can have at most 50 checklist items.' });
    expect(snapshotRows(h.itemRows)).toBe(before);
  });

  it('another todo of the same owner is not affected by a full todo', async () => {
    const h = build(base(), fill(50));
    await expect(h.service.create(USER_A.userId, TODO_A2, { text: 'fine' })).resolves.toBeDefined();
  });

  it('the 20001st item of a user is 409 with the per-user message (count mocked at 20000)', async () => {
    const h = build(base(), A_ITEMS());
    h.checklist.count.mockImplementation(async (args: any) => (args.where.todo_id ? 3 : 20000));
    const err: any = await h.service.create(USER_A.userId, TODO_A1, { text: 'one too many' }).catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual({ code: 'CHECKLIST_LIMIT_REACHED', message: 'You reached the limit of 20000 checklist items.' });
    expect(h.itemRows).toHaveLength(5);
    h.checklist.count.mockImplementation(async (args: any) => (args.where.todo_id ? 3 : 19999));
    await expect(h.service.create(USER_A.userId, TODO_A1, { text: 'last allowed' })).resolves.toBeDefined();
  });

  it('the caps are checked after the lock, inside the same transaction', async () => {
    const h = build(base(), fill(50));
    await h.service.create(USER_A.userId, TODO_A1, { text: 'x' }).catch(() => undefined);
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(h.calls[0].args.sql).toMatch(/pg_advisory_xact_lock/);
    expect(h.calls.map((c) => c.op).indexOf('checklist.count')).toBeGreaterThan(0);
  });
});

describe('DTOs (AC-10, whitelist)', () => {
  const pipe = createValidationPipe();
  const create = (body: unknown) => pipe.transform(body, { type: 'body', metatype: CreateChecklistItemDto });
  const update = (body: unknown) => pipe.transform(body, { type: 'body', metatype: UpdateChecklistItemDto });
  const fails = async (p: Promise<unknown>) => {
    const err: any = await p.catch((e: any) => e);
    expect(err.getStatus?.()).toBe(400);
    expect(err.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
  };

  it('trims the text and accepts 1 to 200 characters', async () => {
    await expect(create({ text: '  hello  ' })).resolves.toMatchObject({ text: 'hello' });
    await expect(create({ text: 'a' })).resolves.toBeDefined();
    await expect(create({ text: 'a'.repeat(200) })).resolves.toBeDefined();
    await expect(update({ text: ' x ', done: true })).resolves.toMatchObject({ text: 'x', done: true });
    await expect(update({ done: false })).resolves.toBeDefined();
  });

  it.each([
    ['a 201-character text', { text: 'a'.repeat(201) }],
    ['an empty text', { text: '' }],
    ['a whitespace-only text', { text: '   \n\t ' }],
    ['a missing text', {}],
    ['a number', { text: 5 }],
    ['an array', { text: ['a'] }],
    ['an object', { text: { a: 1 } }],
    ['null', { text: null }],
    ...['user_id', 'todo_id', 'id', 'position', 'done_at', 'created_at'].map((k) => [`unknown field ${k}`, { text: 'ok', [k]: 'x' }] as [string, unknown]),
  ])('create: 400 VALIDATION_FAILED for %s', async (_n, body) => fails(create(body)));

  it.each([
    ['a 201-character text', { text: 'a'.repeat(201) }],
    ['a whitespace-only text', { text: '  ' }],
    ['a null text', { text: null }],
    ['a non-boolean done', { done: 'yes' }],
    ['a null done', { done: null }],
    ['user_id', { done: true, user_id: 'user-b' }],
    ['position', { text: 'ok', position: 3 }],
    ['done_at', { done: true, done_at: '2026-01-01' }],
  ])('update: 400 VALIDATION_FAILED for %s', async (_n, body) => fails(update(body)));
});

describe('ownership and indistinguishable 404s (AC-09, BR-02)', () => {
  const ACTORS: Array<[string, TestUser]> = [
    ['user B (same tenant)', USER_B],
    ['user C (other tenant)', USER_C],
    ['the administrator', USER_ADMIN],
  ];
  const ops: Array<[string, (h: ReturnType<typeof build>, who: string, todoId: string, itemId: string) => Promise<unknown>]> = [
    ['create', (h, who, t) => h.service.create(who, t, { text: 'intruder' })],
    ['update', (h, who, t, i) => h.service.update(who, t, i, { text: 'intruder', done: true })],
    ['remove', (h, who, t, i) => h.service.remove(who, t, i)],
    ['move', (h, who, t, i) => h.service.move(who, t, i, { beforeId: 'i1' })],
    ['list', (h, who, t) => h.service.list(who, t).then((l) => { if (l.length) throw new Error('leak'); return l; })],
  ];

  describe.each(ACTORS)('%s', (_label, actor) => {
    it.each(ops.filter(([n]) => n !== 'list'))("%s with A's todo and A's item answers exactly like unknown ids; nothing changes", async (_n, op) => {
      const h = build(base(), A_ITEMS());
      const rows = snapshotRows(h.itemRows);
      const todos = snapshotRows(h.rows);
      const verdict = await compareErrors(() => op(h, actor.userId, TODO_A1, 'i2'), () => op(h, actor.userId, UNKNOWN, 'nope'));
      expect(verdict.identical).toBe(true);
      expect((verdict.first as any).status).toBe(404);
      expect((verdict.first as any).body).toEqual({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
      expect(snapshotRows(h.itemRows)).toBe(rows);
      expect(snapshotRows(h.rows)).toBe(todos);
      expect(ownerScopeViolations(h.calls, actor.userId, { allowAdvisoryLocks: true })).toEqual([]);
    });

    it('lists nothing of the owner (read path scoped by user_id and todo_id)', async () => {
      const h = build(base(), A_ITEMS());
      await expect(h.service.list(actor.userId, TODO_A1)).resolves.toEqual([]);
      expect(ownerScopeViolations(h.calls, actor.userId, { allowAdvisoryLocks: true })).toEqual([]);
    });
  });

  it("the owner with an item id of a different todo of hers gets CHECKLIST_ITEM_NOT_FOUND, identical to an unknown item", async () => {
    for (const run of [
      (h: ReturnType<typeof build>, id: string) => h.service.update(USER_A.userId, TODO_A1, id, { done: true }),
      (h: ReturnType<typeof build>, id: string) => h.service.remove(USER_A.userId, TODO_A1, id),
      (h: ReturnType<typeof build>, id: string) => h.service.move(USER_A.userId, TODO_A1, id, { beforeId: 'i1' }),
    ]) {
      const h = build(base(), A_ITEMS());
      const rows = snapshotRows(h.itemRows);
      const verdict = await compareErrors(() => run(h, 'j1'), () => run(h, 'unknown-item'));
      expect(verdict.identical).toBe(true);
      expect((verdict.first as any).body).toEqual({ code: 'CHECKLIST_ITEM_NOT_FOUND', message: 'Checklist item not found' });
      expect(snapshotRows(h.itemRows)).toBe(rows);
      expect(ownerScopeViolations(h.calls, USER_A.userId, { allowAdvisoryLocks: true })).toEqual([]);
    }
  });

  it("a foreign item id under the actor's own todo is the same CHECKLIST_ITEM_NOT_FOUND (B's todo, A's item)", async () => {
    const h = build(base(), A_ITEMS());
    const verdict = await compareErrors(() => h.service.remove(USER_B.userId, TODO_B1, 'i1'), () => h.service.remove(USER_B.userId, TODO_B1, 'nope'));
    expect(verdict.identical).toBe(true);
    expect(h.itemRows.some((r) => r.id === 'i1')).toBe(true);
  });

  it('the owner path is itself fully scoped: every query of every operation pins user_id', async () => {
    const h = build(base(), A_ITEMS());
    await h.service.create(USER_A.userId, TODO_A1, { text: 'a' });
    await h.service.update(USER_A.userId, TODO_A1, 'i1', { done: true });
    await h.service.move(USER_A.userId, TODO_A1, 'i3', { beforeId: 'i1' });
    await h.service.remove(USER_A.userId, TODO_A1, 'i2');
    await h.service.list(USER_A.userId, TODO_A1);
    const checklistCalls = h.calls.filter((c) => c.op.startsWith('checklist.'));
    expect(checklistCalls.length).toBeGreaterThan(5);
    for (const c of checklistCalls) {
      if (c.op === 'checklist.create') expect(c.args.data).toMatchObject({ user_id: USER_A.userId, todo_id: TODO_A1 });
      else if (!(c.op === 'checklist.count' && c.args.where.todo_id === undefined)) expect(c.args.where).toMatchObject({ user_id: USER_A.userId, todo_id: TODO_A1 });
      else expect(c.args.where).toEqual({ user_id: USER_A.userId });
    }
    const raw = h.calls.filter((c) => c.op === '$executeRaw' && !/pg_advisory_xact_lock/.test(c.args.sql));
    expect(h.calls.filter((c) => /pg_advisory_xact_lock/.test(c.args.sql ?? ''))).toHaveLength(4);
    raw.forEach((c) => expect(rawSqlScopedTo(c.args.sql, c.args.values, USER_A.userId)).toBe(true));
    expect(ownerScopeViolations(h.calls.filter((c) => !c.op.startsWith('checklist.')), USER_A.userId, { allowAdvisoryLocks: true })).toEqual([]);
  });
});

describe('GET :id checklist and counts helper (AC-08)', () => {
  it('GET :id returns the v1 todo plus the full ordered checklist and its counts', async () => {
    const h = build(base(), [...A_ITEMS(), item('i0', USER_A.userId, TODO_A1, 0, { done: true, done_at: NOW })]);
    const service = new TodoItemsService(new TodoItemsRepository(h.prisma), undefined, undefined, h.repository);
    const out: any = await service.findOne(USER_A.userId, TODO_A1);
    expect(out.checklist.map((i: Row) => i.id)).toEqual(['i0', 'i1', 'i2', 'i3']);
    expect(out.checklist[0]).toEqual({ id: 'i0', text: 'text of i0', done: true, done_at: NOW.toISOString(), position: 0 });
    expect(out).toMatchObject({ id: TODO_A1, checklist_total: 4, checklist_done: 1 });
    expect(out.checklist[0]).not.toHaveProperty('user_id');
  });

  it("GET :id of another user's todo is TODO_NOT_FOUND and reads no checklist", async () => {
    const h = build(base(), A_ITEMS());
    const service = new TodoItemsService(new TodoItemsRepository(h.prisma), undefined, undefined, h.repository);
    const err: any = await service.findOne(USER_B.userId, TODO_A1).catch((e) => e);
    expect(err.getResponse()).toEqual({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    expect(h.calls.some((c) => c.op.startsWith('checklist.'))).toBe(false);
  });

  it('countsForTodos is ONE grouped query scoped by user_id and bound by parameters', async () => {
    const h = build(base(), A_ITEMS());
    h.queryRaw.mockImplementation(async (first: any, ...values: unknown[]) => {
      h.calls.push({ op: '$queryRaw', args: { sql: Array.from(first as ArrayLike<string>).join('?'), values } });
      return [{ todo_id: TODO_A1, total: 3, done: 1 }, { todo_id: TODO_A2, total: BigInt(2), done: BigInt(0) }];
    });
    const counts = await h.repository.countsForTodos(USER_A.userId, [TODO_A1, TODO_A2, 'todo-empty']);
    expect([...counts.entries()]).toEqual([[TODO_A1, { total: 3, done: 1 }], [TODO_A2, { total: 2, done: 0 }]]);
    const raw = h.calls.filter((c) => c.op === '$queryRaw');
    expect(raw).toHaveLength(1);
    expect(raw[0].args.sql).toMatch(/GROUP BY todo_id/);
    expect(rawSqlScopedTo(raw[0].args.sql, raw[0].args.values, USER_A.userId)).toBe(true);
    expect(raw[0].args.values).toEqual([USER_A.userId, [TODO_A1, TODO_A2, 'todo-empty']]);
    expect(counts.get('todo-empty')).toBeUndefined();
  });

  it('countsForTodos with no ids runs no query', async () => {
    const h = build(base());
    expect((await h.repository.countsForTodos(USER_A.userId, [])).size).toBe(0);
    expect(h.queryRaw).not.toHaveBeenCalled();
  });
});

describe('deleting a todo and logging (AC-10, BR-09)', () => {
  it('deleting a todo has no manual checklist path: the FK cascade is the only mechanism (DB proof is ciOnly)', async () => {
    const h = build(base(), A_ITEMS());
    const service = new TodoItemsService(new TodoItemsRepository(h.prisma), undefined, undefined, h.repository);
    await service.remove(USER_A.userId, TODO_A1);
    expect(h.calls.filter((c) => c.op.startsWith('checklist.'))).toEqual([]);
    const schema = readFileSync(join(__dirname, '../../../../../prisma/schema.prisma'), 'utf8');
    const model = schema.slice(schema.indexOf('model TodoChecklistItem'));
    expect(model.slice(0, model.indexOf('\n}'))).toMatch(/todo\s+TodoItem\s+@relation\(fields: \[todo_id, user_id\], references: \[id, user_id\], onDelete: Cascade\)/);
    expect(model.slice(0, model.indexOf('\n}'))).toMatch(/user\s+User\s+@relation\(fields: \[user_id\], references: \[id\], onDelete: Cascade\)/);
  });

  it('never logs the item text, on success or on a Prisma failure (only code and target)', async () => {
    const spies = (['log', 'error', 'warn', 'debug', 'verbose'] as const).map((m) => jest.spyOn(Logger.prototype, m).mockImplementation(() => undefined));
    try {
      const h = build(base(), A_ITEMS());
      await h.service.create(USER_A.userId, TODO_A1, { text: SECRET });
      await h.service.update(USER_A.userId, TODO_A1, 'i1', { text: SECRET });
      h.checklist.create.mockRejectedValueOnce(Object.assign(new Error(`Invalid value for text: ${SECRET}`), { code: 'P2002', meta: { target: ['text'] } }));
      const err: any = await h.service.create(USER_A.userId, TODO_A1, { text: SECRET }).catch((e) => e);
      expect(err.getStatus()).toBe(500);
      expect(JSON.stringify(err.getResponse())).not.toContain(SECRET);
      const logged = spies.flatMap((s) => s.mock.calls).map((c) => JSON.stringify(c)).join('\n');
      expect(logged).toContain('code=P2002');
      expect(logged).not.toContain(SECRET);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});

describe('controller wiring', () => {
  const UUID = '123e4567-e89b-42d3-a456-426614174001';
  const ITEM = '123e4567-e89b-42d3-a456-426614174002';

  it('delegates with the token user id only and returns void for the delete', async () => {
    const svc = {
      create: jest.fn(async () => ({ id: ITEM })),
      update: jest.fn(async () => ({ id: ITEM })),
      remove: jest.fn(async () => undefined),
      move: jest.fn(async () => ({ item: {}, order: [], renumbered: false })),
    };
    const controller = new TodoItemsController({} as any, undefined, svc as any);
    const req = requestFor(USER_A);
    await controller.addChecklistItem(req, UUID, { text: 'x' });
    await controller.updateChecklistItem(req, UUID, ITEM, { done: true });
    await expect(controller.removeChecklistItem(req, UUID, ITEM)).resolves.toBeUndefined();
    await controller.moveChecklistItem(req, UUID, ITEM, { afterId: UUID });
    expect(svc.create).toHaveBeenCalledWith(USER_A.userId, UUID, { text: 'x' });
    expect(svc.update).toHaveBeenCalledWith(USER_A.userId, UUID, ITEM, { done: true });
    expect(svc.remove).toHaveBeenCalledWith(USER_A.userId, UUID, ITEM);
    expect(svc.move).toHaveBeenCalledWith(USER_A.userId, UUID, ITEM, { afterId: UUID });
  });

  it('declares 201, 204 and 200 for the four routes', () => {
    const proto = TodoItemsController.prototype as any;
    const code = (name: string) => Reflect.getMetadata('__httpCode__', proto[name]);
    expect(code('addChecklistItem')).toBeUndefined(); // POST default is 201
    expect(code('removeChecklistItem')).toBe(204);
    expect(code('moveChecklistItem')).toBe(200);
  });
});
