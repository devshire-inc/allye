import { TodoPositionService, computePlacement } from '../../../../modules/todo-items/todo-position.service.js';
import { TodoPositionRepository } from '../../../../modules/todo-items/infrastructure/todo-position.repository.js';
import { MoveTodoDto } from '../../../../modules/todo-items/dto/move-todo.dto.js';
import { TodoItemsController } from '../../../../modules/todo-items/todo-items.controller.js';
import { TodoStatus } from '../../../../modules/todo-items/dto/create-todo-item.dto.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import {
  applyOrderBy,
  compareErrors,
  createRecordingPrisma,
  mkRow,
  ownerScopeViolations,
  requestFor,
  Row,
  snapshotRows,
  TODAY,
  USER_A,
  USER_ADMIN,
  USER_B,
  USER_C,
  TestUser,
} from './todo-test-helpers.js';

/**
 * Move endpoint (ALY-145.4: AC-05, AC-06, AC-07, BR-03, D-05, D-10). The REAL service and repository run on the
 * recording Prisma double. The double's raw SQL only records, so `emulateRenumber` mimics the one renumber
 * statement's effect on the in-memory rows; the SQL itself (and concurrency, 10000-row timing) is ciOnly in
 * ALY-145.10: a skipped or emulated suite is not evidence for the real statement.
 */
const GAP = 65536;
const ORDER = [{ position: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }];

const todo = (id: string, position: number | null, overrides: Row = {}, owner: string = USER_A.userId): Row =>
  mkRow(id, owner, { position, scheduled_for: null, closed_at: null, ...overrides });

const THREE = (): Row[] => [todo('a1', GAP), todo('a2', 2 * GAP), todo('a3', 3 * GAP)];

function build(seed: Row[]) {
  const h = createRecordingPrisma(seed);
  const renumberCalls: Array<{ changed: number; total: number }> = [];
  // Emulates the single renumber statement: owner rows in global order get rn * 65536; only changed rows are written.
  const original = h.executeRaw.getMockImplementation()!;
  h.executeRaw.mockImplementation(async (first: any, ...values: unknown[]) => {
    await original(first, ...values);
    const sql = Array.from(first as ArrayLike<string>).join('?');
    if (!/row_number\(\)/i.test(sql)) return 0;
    const mine = applyOrderBy(h.rows.filter((r) => r.user_id === values.find((v) => typeof v === 'string')), ORDER);
    let changed = 0;
    mine.forEach((r, i) => {
      if (r.position !== (i + 1) * GAP) {
        r.position = (i + 1) * GAP;
        changed += 1;
      }
    });
    renumberCalls.push({ changed, total: mine.length });
    return changed;
  });
  const service = new TodoPositionService(new TodoPositionRepository(h.prisma));
  const order = (owner: string = USER_A.userId): string[] =>
    applyOrderBy(h.rows.filter((r) => r.user_id === owner), ORDER).map((r) => r.id);
  const pos = (id: string): number | null => h.rows.find((r) => r.id === id)!.position;
  return { ...h, service, renumberCalls, order, pos };
}

describe('computePlacement (pure gap arithmetic, D-05)', () => {
  const at = (position: number | null) => ({ position });
  it.each<[string, any, any, any]>([
    ['empty list', null, null, { position: GAP }],
    ['start of list', null, at(GAP), { position: 32768 }],
    ['start of list, no gap left', null, at(1), { renumber: true }],
    ['start of list, NULL successor', null, at(null), { renumber: true }],
    ['end of list', at(3 * GAP), null, { position: 4 * GAP }],
    ['end of list past the maximum', at(1_999_990_000), null, { renumber: true }],
    ['end of list, NULL predecessor', at(null), null, { renumber: true }],
    ['between two', at(GAP), at(2 * GAP), { position: 98304 }],
    ['between two, odd midpoint floors', at(10), at(13), { position: 11 }],
    ['between two, no integer gap', at(10), at(11), { renumber: true }],
    ['between two, equal positions', at(10), at(10), { renumber: true }],
    ['between two, inverted bounds', at(20), at(10), { renumber: true }],
    ['between two, NULL lower', at(null), at(GAP), { renumber: true }],
    ['between two, NULL upper', at(GAP), at(null), { renumber: true }],
  ])('%s', (_n, lower, upper, expected) => {
    expect(computePlacement(lower, upper)).toEqual(expected);
  });
});

describe('POST :id/move placement (AC-05)', () => {
  it.each<[string, string, { beforeId?: string; afterId?: string }, string[], number, boolean]>([
    ['afterId = first only: between the first and its true successor', 'a3', { afterId: 'a1' }, ['a1', 'a3', 'a2'], 98304, false],
    ['beforeId = first only: before the first (no predecessor)', 'a3', { beforeId: 'a1' }, ['a3', 'a1', 'a2'], 32768, false],
    ['beforeId = second only: between its true predecessor and it', 'a3', { beforeId: 'a2' }, ['a1', 'a3', 'a2'], 98304, false],
    ['afterId = last only: last position plus one gap', 'a1', { afterId: 'a3' }, ['a2', 'a3', 'a1'], 4 * GAP, false],
    ['both, afterId lower', 'a3', { afterId: 'a1', beforeId: 'a2' }, ['a1', 'a3', 'a2'], 98304, false],
    ['both, afterId higher (normalized to lower/higher)', 'a3', { afterId: 'a2', beforeId: 'a1' }, ['a1', 'a3', 'a2'], 98304, false],
  ])('%s', async (_name, id, body, expectedOrder, expectedPosition, renumbered) => {
    const h = build(THREE());
    const result = await h.service.move(USER_A.userId, id, body);
    expect(result.renumbered).toBe(renumbered);
    expect(result.todo).toMatchObject({ id, position: expectedPosition });
    expect(h.pos(id)).toBe(expectedPosition);
    expect(h.order()).toEqual(expectedOrder);
    expect(h.renumberCalls).toHaveLength(0);
  });

  it('uses the TRUE successor looked up at move time, so a stale client never errors', async () => {
    const h = build([todo('a1', GAP), todo('x', 100000), todo('a2', 2 * GAP), todo('a3', 3 * GAP)]);
    const result = await h.service.move(USER_A.userId, 'a3', { afterId: 'a1' });
    expect(h.pos('a3')).toBe(Math.floor((GAP + 100000) / 2));
    expect(h.order()).toEqual(['a1', 'a3', 'x', 'a2']);
    expect(result.renumbered).toBe(false);
  });

  it('skips the moved todo itself when it is the neighbour in the order', async () => {
    const h = build(THREE());
    await h.service.move(USER_A.userId, 'a2', { afterId: 'a1' });
    expect(h.order()).toEqual(['a1', 'a2', 'a3']);
    expect(h.pos('a2')).toBe(Math.floor((GAP + 3 * GAP) / 2));
  });

  it('a NULL-position neighbour renumbers the owner list first, then places', async () => {
    const h = build([todo('a1', GAP), todo('a2', 2 * GAP), todo('n1', null), todo('n2', null)]);
    const result = await h.service.move(USER_A.userId, 'a1', { afterId: 'n1' });
    expect(result.renumbered).toBe(true);
    expect(h.renumberCalls).toHaveLength(1);
    expect(h.order()).toEqual(['a2', 'n1', 'a1', 'n2']);
    expect(h.pos('n1')).toBe(3 * GAP);
    expect(h.pos('a1')).toBe((3 * GAP + 4 * GAP) / 2);
  });

  it('an exhausted gap renumbers first (relative order kept), then places', async () => {
    const h = build([todo('a1', 10), todo('a2', 11), todo('a3', 100)]);
    const result = await h.service.move(USER_A.userId, 'a3', { afterId: 'a1' });
    expect(result.renumbered).toBe(true);
    expect(h.order()).toEqual(['a1', 'a3', 'a2']);
    expect(h.pos('a3')).toBe((GAP + 2 * GAP) / 2);
    expect(h.pos('a1')).toBe(GAP);
  });

  it('no room before the first position renumbers, then places at the start', async () => {
    const h = build([todo('a1', 1), todo('a2', GAP)]);
    const result = await h.service.move(USER_A.userId, 'a2', { beforeId: 'a1' });
    expect(result.renumbered).toBe(true);
    expect(h.order()).toEqual(['a2', 'a1']);
    expect(h.pos('a2')).toBe(GAP / 2);
  });

  it('a closed neighbour is a valid anchor (the global order includes closed todos)', async () => {
    const h = build([todo('a1', GAP, { status: TodoStatus.COMPLETED }), todo('a2', 2 * GAP), todo('a3', 3 * GAP)]);
    await h.service.move(USER_A.userId, 'a3', { afterId: 'a1' });
    expect(h.order()).toEqual(['a1', 'a3', 'a2']);
  });

  it('moves an in_progress todo and returns the full resource with checklist counts', async () => {
    const h = build([todo('a1', GAP), todo('a2', 2 * GAP, { status: TodoStatus.IN_PROGRESS })]);
    h.queryRaw.mockImplementationOnce(async () => [{ total: 3, done: 1 }]);
    const result = await h.service.move(USER_A.userId, 'a2', { beforeId: 'a1' });
    expect(Object.keys(result).sort()).toEqual(['renumbered', 'todo']);
    expect(result.todo).toMatchObject({ id: 'a2', checklist_total: 3, checklist_done: 1, spec: null, scheduled_for: null, closed_at: null });
    expect(result.todo).not.toHaveProperty('spec_id');
  });

  it('renumber is ONE statement, parameterized, scoped to the owner and writes only the rows that change', async () => {
    const h = build([todo('a1', GAP), todo('a2', 2 * GAP), todo('n1', null), todo('n2', null), todo('b1', 7, {}, USER_B.userId)]);
    await h.service.move(USER_A.userId, 'a1', { afterId: 'n1' });
    const renumbers = h.calls.filter((c) => c.op === '$executeRaw' && /row_number\(\)/i.test(c.args.sql));
    expect(renumbers).toHaveLength(1);
    const { sql, values } = renumbers[0].args;
    expect(values.filter((v: unknown) => typeof v === 'string')).toEqual([USER_A.userId, USER_A.userId]);
    expect(values.filter((v: unknown) => typeof v === 'number')).toEqual([GAP, GAP]);
    expect(sql).toMatch(/user_id = \?/);
    expect(sql).toMatch(/IS DISTINCT FROM/);
    expect(sql).not.toMatch(/user-a/);
    expect(h.renumberCalls[0].changed).toBeLessThanOrEqual(h.renumberCalls[0].total);
    expect(h.renumberCalls[0].changed).toBe(2); // only n1 and n2 change; a1 and a2 are already in place
    expect(h.pos('b1')).toBe(7); // another owner's row is untouched
  });

  it('logs a renumber with ids and counts only, never titles', async () => {
    const h = build([todo('a1', 10, { title: 'TOP SECRET TITLE' }), todo('a2', 11), todo('a3', 100)]);
    const logs: string[] = [];
    const spy = jest.spyOn((h.service as any).logger, 'log').mockImplementation((m: any) => void logs.push(String(m)));
    await h.service.move(USER_A.userId, 'a3', { afterId: 'a1' });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/renumber/i);
    expect(logs.join(' ')).not.toMatch(/SECRET/);
    spy.mockRestore();
  });
});

describe('POST :id/move errors and nothing written (AC-07, BR-03, D-10)', () => {
  const untouched = (h: ReturnType<typeof build>, before: string) => {
    expect(snapshotRows(h.rows)).toBe(before);
    expect(h.todoItem.update).not.toHaveBeenCalled();
    expect(h.renumberCalls).toHaveLength(0);
  };
  const seed = (): Row[] => [...THREE(), todo('b1', GAP, {}, USER_B.userId), todo('b2', 2 * GAP, {}, USER_B.userId)];

  it('answers one identical 404 for a foreign neighbour, an unknown neighbour and the todo itself being foreign or unknown', async () => {
    const h = build(seed());
    const before = snapshotRows(h.rows);
    const foreignNeighbour = () => h.service.move(USER_A.userId, 'a1', { afterId: 'b1' });
    const unknownNeighbour = () => h.service.move(USER_A.userId, 'a1', { afterId: 'nope' });
    const foreignBefore = () => h.service.move(USER_A.userId, 'a1', { beforeId: 'b2' });
    const foreignTodo = () => h.service.move(USER_A.userId, 'b1', { afterId: 'a1' });
    const unknownTodo = () => h.service.move(USER_A.userId, 'nope', { afterId: 'a1' });
    for (const other of [unknownNeighbour, foreignBefore, foreignTodo, unknownTodo]) {
      const cmp = await compareErrors(foreignNeighbour, other);
      expect(cmp.identical).toBe(true);
      expect(cmp.first).toMatchObject({ status: 404, body: { code: 'TODO_NOT_FOUND' } });
    }
    untouched(h, before);
  });

  it.each<[string, Row]>([
    ['completed', { status: TodoStatus.COMPLETED }],
    ['cancelled', { status: TodoStatus.CANCELLED }],
  ])('a %s todo cannot be moved: 409 TODO_CLOSED', async (_n, overrides) => {
    const h = build([todo('a1', GAP), todo('a2', 2 * GAP, overrides)]);
    const before = snapshotRows(h.rows);
    const err: any = await h.service.move(USER_A.userId, 'a2', { afterId: 'a1' }).catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toEqual({ code: 'TODO_CLOSED', message: 'Reopen the todo before moving it.' });
    untouched(h, before);
  });

  it('a closed todo with a foreign neighbour still answers 409 and a foreign closed todo answers 404 (nothing leaks)', async () => {
    const h = build([todo('a1', GAP, { status: TodoStatus.COMPLETED }), todo('b1', GAP, { status: TodoStatus.COMPLETED }, USER_B.userId)]);
    const mine: any = await h.service.move(USER_A.userId, 'a1', { afterId: 'b1' }).catch((e) => e);
    const theirs: any = await h.service.move(USER_A.userId, 'b1', { afterId: 'a1' }).catch((e) => e);
    expect(mine.getResponse().code).toBe('TODO_CLOSED');
    expect(theirs.getResponse().code).toBe('TODO_NOT_FOUND');
  });

  it.each<[string, { beforeId?: string; afterId?: string }]>([
    ['neither neighbour', {}],
    ['the same id twice', { beforeId: 'a1', afterId: 'a1' }],
    ['the todo as its own afterId', { afterId: 'a2' }],
    ['the todo as its own beforeId', { beforeId: 'a2' }],
    ['the todo as one of two neighbours', { beforeId: 'a1', afterId: 'a2' }],
  ])('400 VALIDATION_FAILED for %s, before any transaction', async (_n, body) => {
    const h = build(THREE());
    const before = snapshotRows(h.rows);
    const err: any = await h.service.move(USER_A.userId, 'a2', body).catch((e) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    untouched(h, before);
  });
});

describe('locking and owner scope (BR-01, D-05, AC-17)', () => {
  it('the per-owner advisory lock is the first statement of the transaction and binds the owner id', async () => {
    const h = build(THREE());
    await h.service.move(USER_A.userId, 'a3', { afterId: 'a1' });
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(1);
    const first = h.calls[0];
    expect(first.op).toBe('$executeRaw');
    expect(first.args.sql).toMatch(/pg_advisory_xact_lock\(hashtextextended\(\?, 0\)\)/);
    expect(first.args.values).toEqual([USER_A.userId]);
  });

  it('takes the lock before reading neighbours even when the todo turns out unknown', async () => {
    const h = build(THREE());
    await h.service.move(USER_A.userId, 'nope', { afterId: 'a1' }).catch(() => undefined);
    expect(h.calls[0].op).toBe('$executeRaw');
    expect(h.calls[0].args.values).toEqual([USER_A.userId]);
  });

  it('the owner id is the first parameter of every repository method', () => {
    for (const m of Object.getOwnPropertyNames(TodoPositionRepository.prototype).filter((n) => n !== 'constructor')) {
      expect([m, /^(async\s+)?[\w$]*\(\s*userId\b/.test((TodoPositionRepository.prototype as any)[m].toString())]).toEqual([m, true]);
    }
  });

  it('the owner moves with every op scoped to them', async () => {
    const h = build([...THREE(), todo('b1', GAP, {}, USER_B.userId)]);
    await h.service.move(USER_A.userId, 'a3', { afterId: 'a1' });
    expect(ownerScopeViolations(h.calls, USER_A.userId, { allowAdvisoryLocks: true })).toEqual([]);
    const withNull = build([todo('a1', GAP), todo('n1', null), todo('a2', 5)]);
    await withNull.service.move(USER_A.userId, 'a2', { afterId: 'n1' });
    expect(ownerScopeViolations(withNull.calls, USER_A.userId, { allowAdvisoryLocks: true })).toEqual([]);
  });

  it.each<[string, TestUser]>([
    ['user B (same tenant and team)', USER_B],
    ['user C (other tenant)', USER_C],
    ['an administrator', USER_ADMIN],
  ])('%s cannot move A\'s todo, nor use A\'s todo as neighbour: 404 and nothing changes', async (_n, user) => {
    const h = build([...THREE(), todo('c1', GAP, {}, user.userId)]);
    const before = snapshotRows(h.rows);
    const asTodo: any = await h.service.move(requestFor(user).user.userId, 'a1', { afterId: 'c1' }).catch((e) => e);
    const asNeighbour: any = await h.service.move(user.userId, 'c1', { afterId: 'a1' }).catch((e) => e);
    expect(asTodo.getResponse().code).toBe('TODO_NOT_FOUND');
    expect(asNeighbour.getResponse().code).toBe('TODO_NOT_FOUND');
    expect(ownerScopeViolations(h.calls, user.userId, { allowAdvisoryLocks: true })).toEqual([]);
    expect(snapshotRows(h.rows)).toBe(before);
    expect(h.todoItem.update).not.toHaveBeenCalled();
    expect(h.renumberCalls).toHaveLength(0);
  });
});

describe('MoveTodoDto and controller (AC-18, AC-07)', () => {
  const pipe = createValidationPipe();
  const run = (body: unknown) => pipe.transform(body, { type: 'body', metatype: MoveTodoDto });
  const UUID = '123e4567-e89b-42d3-a456-426614174001';

  it('accepts beforeId and/or afterId UUIDs', async () => {
    await expect(run({ afterId: UUID })).resolves.toMatchObject({ afterId: UUID });
    await expect(run({ beforeId: UUID, afterId: UUID.replace('1001', '1002') })).resolves.toBeDefined();
  });

  it.each([
    ['a user_id', { afterId: UUID, user_id: 'user-b' }],
    ['an id', { afterId: UUID, id: UUID }],
    ['a position', { afterId: UUID, position: 5 }],
    ['a non-UUID afterId', { afterId: 'abc' }],
    ['a null beforeId', { beforeId: null }],
    ['an array beforeId', { beforeId: [UUID] }],
  ])('400 VALIDATION_FAILED for %s', async (_n, body) => {
    const err: any = await run(body).catch((e: any) => e);
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('the controller delegates to the position service with the token user id only', async () => {
    const move = jest.fn(async () => ({ todo: {}, renumbered: false }));
    const controller = new TodoItemsController({} as any, { move } as any);
    await controller.move(requestFor(USER_A), UUID, { afterId: UUID } as any);
    expect(move).toHaveBeenCalledWith(USER_A.userId, UUID, { afterId: UUID }, { userId: USER_A.userId, tenantId: USER_A.tenantId, teamIds: USER_A.teamIds });
  });
});

describe('AC-06: random moves keep the global order equal to a model', () => {
  const mulberry32 = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const inToday = (r: Row): boolean =>
    r.status === TodoStatus.IN_PROGRESS || (r.status === TodoStatus.PENDING && !!r.due_date && r.due_date.toISOString().slice(0, 10) <= TODAY);
  const isOpen = (r: Row): boolean => r.status === TodoStatus.PENDING || r.status === TodoStatus.IN_PROGRESS;

  function seedRows(rand: () => number, gap: number): Row[] {
    const statuses = [TodoStatus.PENDING, TodoStatus.PENDING, TodoStatus.IN_PROGRESS, TodoStatus.COMPLETED, TodoStatus.CANCELLED];
    return Array.from({ length: 12 }, (_, i) => {
      const status = statuses[Math.floor(rand() * statuses.length)];
      const due = status === TodoStatus.PENDING && rand() < 0.5 ? new Date(rand() < 0.5 ? '2026-10-10T00:00:00Z' : '2026-12-01T00:00:00Z') : null;
      return todo(`r${String(i).padStart(2, '0')}`, i % 5 === 4 ? null : (i + 1) * gap, { status, due_date: due });
    });
  }

  it.each([
    [1, 65536],
    [2, 65536],
    [3, 2], // tiny gaps: nearly every move renumbers
    [4, 3],
    [5, 65536],
  ])('seed %i, gap %i: 250 random moves', async (seed, gap) => {
    const rand = mulberry32(seed);
    const h = build(seedRows(rand, gap));
    const list = (): Row[] => applyOrderBy(h.rows, ORDER);
    let model = list().map((r) => r.id);
    let renumbers = 0;
    const openIds = h.rows.filter(isOpen).map((r) => r.id);
    for (let step = 0; step < 250; step += 1) {
      const id = openIds[Math.floor(rand() * openIds.length)];
      const others = model.filter((x) => x !== id);
      const mode = Math.floor(rand() * 3);
      const k = Math.floor(rand() * others.length);
      const outside = list().filter((r) => !inToday(r)).map((r) => r.id);
      const moving = h.rows.find((r) => r.id === id)!;
      let body: { beforeId?: string; afterId?: string };
      let index: number; // insertion index into `others`
      if (mode === 0) { body = { afterId: others[k] }; index = k + 1; }
      else if (mode === 1) { body = { beforeId: others[k] }; index = k; }
      else if (k + 1 < others.length) { body = rand() < 0.5 ? { afterId: others[k], beforeId: others[k + 1] } : { afterId: others[k + 1], beforeId: others[k] }; index = k + 1; }
      else { body = { afterId: others[k] }; index = k + 1; }
      const result = await h.service.move(USER_A.userId, id, body);
      if (result.renumbered) renumbers += 1;
      model = [...others.slice(0, index), id, ...others.slice(index)];
      expect(list().map((r) => r.id)).toEqual(model);
      if (inToday(moving)) expect(list().filter((r) => !inToday(r)).map((r) => r.id)).toEqual(outside);
    }
    expect(h.renumberCalls.length).toBe(renumbers);
    for (const c of h.renumberCalls) expect(c.changed).toBeLessThanOrEqual(c.total);
    if (gap < 10) expect(renumbers).toBeGreaterThan(0);
  });

  it('forced exhaustion by repeated halving renumbers and keeps the order', async () => {
    const h = build([todo('a1', GAP), todo('a2', 2 * GAP), todo('a3', 3 * GAP)]);
    let renumbered = 0;
    for (let i = 0; i < 40; i += 1) {
      // a3 and a2 alternately wedge in right after a1: the gap after a1 halves each time
      const r = await h.service.move(USER_A.userId, i % 2 ? 'a2' : 'a3', { afterId: 'a1' });
      if (r.renumbered) renumbered += 1;
      expect(new Set(h.order().slice(1))).toEqual(new Set(['a2', 'a3']));
      expect(h.order()[0]).toBe('a1');
    }
    expect(renumbered).toBeGreaterThan(0);
  });
});
