import { InternalServerErrorException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoViewsRepository } from '../../../../modules/todo-items/infrastructure/todo-views.repository.js';
import { TodoPositionService } from '../../../../modules/todo-items/todo-position.service.js';
import { TodoPositionRepository } from '../../../../modules/todo-items/infrastructure/todo-position.repository.js';
import { buildTodoSpecContext, TodoSpecLinkResolver } from '../../../../modules/todo-items/todo-spec-link.resolver.js';
import { CreateTodoItemDto } from '../../../../modules/todo-items/dto/create-todo-item.dto.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import {
  compareErrors,
  createRecordingPrisma,
  matchesWhere,
  mkRow,
  requestFor,
  Row,
  TestUser,
  TODAY,
  USER_A,
  USER_ADMIN,
  USER_B,
  USER_C,
} from './todo-test-helpers.js';

/**
 * Spec link of a todo (ALY-145.6: AC-11..15, AC-20, AC-22, BR-05..08, D-06, D-07, D-11). The REAL resolver and
 * ProjectAccessService run on a recording spec double; the todo side runs on the recording Prisma double.
 * ciOnly (ALY-145.10, real Postgres): leaving a team, soft-deleting a spec on real rows, query counts in the
 * database log and the HTTP twin of `req.user.teamIds` (AC-22). A skipped or doubled suite is not evidence for them.
 */
const CLOCK = { now: () => new Date(`${TODAY}T12:00:00Z`) };
const OPEN = { deleted_at: null };
const spec = (id: string, key: string, over: Row = {}): Row => ({
  id,
  key,
  title: `Title of ${key}`,
  status: 'in_progress',
  tenant_id: USER_A.tenantId,
  deleted_at: null,
  project: { key: key.split('-')[0], team_id: USER_A.teamId, deleted_at: null, team: OPEN },
  ...over,
});
const SPECS = (): Row[] => [
  spec('s1', 'ALY-1'), // readable by team-1
  spec('s2', 'ALY-2', { project: { key: 'ALY', team_id: 'team-other', deleted_at: null, team: OPEN } }), // team A is not in
  spec('s3', 'ALY-3', { deleted_at: new Date('2026-10-01T00:00:00Z') }), // soft-deleted
  spec('s4', 'ALY-4', { tenant_id: USER_C.tenantId, project: { key: 'ALY', team_id: USER_C.teamId, deleted_at: null, team: OPEN } }), // other tenant
  spec('s5', 'ALY-5', { project: { key: 'ALY', team_id: USER_A.teamId, deleted_at: new Date('2026-10-02T00:00:00Z'), team: OPEN } }), // project soft-deleted
];
const MANAGERS = [USER_ADMIN.userId];
// users whose role lacks projects:select (the exact grant PermissionsGuard + @RequireRead(PROJECTS) demand on the spec routes)
const NO_SELECT: string[] = [];

// the double evaluates the nested relation filter the resolver uses: only the dates its `where` really asks for
const matchesSpec = ({ project, ...flat }: Row, r: Row): boolean =>
  matchesWhere(flat, r) &&
  (project?.deleted_at !== null || r.project.deleted_at === null) &&
  (project?.team?.deleted_at !== null || r.project.team.deleted_at === null);

function build(specRows: Row[] = SPECS()) {
  const log: Array<{ op: string; args: unknown }> = [];
  const specModel = {
    findFirst: jest.fn(async (args: any) => {
      log.push({ op: 'spec.findFirst', args });
      return specRows.find((r) => matchesSpec(args.where, r)) ?? null;
    }),
    findMany: jest.fn(async (args: any) => {
      log.push({ op: 'spec.findMany', args });
      return specRows.filter((r) => matchesSpec(args.where, r));
    }),
  };
  const permissions = {
    grantedActions: jest.fn(async (userId: string, tenantId: string, module: string, actions: string[]) => {
      log.push({ op: 'grantedActions', args: [userId, tenantId, module, actions] });
      // like the real guard: select is its own grant, manage does not imply it
      return new Set(actions.filter((action) => (action === 'select' ? !NO_SELECT.includes(userId) : MANAGERS.includes(userId))));
    }),
  };
  const todos = createRecordingPrisma([]);
  const prisma: any = Object.assign(todos.prisma, { spec: specModel });
  const resolver = new TodoSpecLinkResolver(prisma, new ProjectAccessService(prisma, permissions as any));
  const service = new TodoItemsService(new TodoItemsRepository(prisma), CLOCK, undefined, undefined, resolver);
  const ctx = (user: TestUser) => buildTodoSpecContext(requestFor(user));
  return { log, specModel, permissions, todos, prisma, resolver, service, ctx, rows: todos.rows };
}

const todoOf = (id: string, owner: TestUser, over: Row = {}): Row => mkRow(id, owner.userId, { position: 65536, scheduled_for: null, closed_at: null, spec_id: null, ...over });
const KEY = /^(spec_id|specId)$/;

beforeEach(() => {
  NO_SELECT.length = 0;
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('ProjectAccessService.readableSpecIds (same rule as assertCanRead)', () => {
  // select granted, manage not (per action)
  const grantedBy = (grant: (action: string) => boolean) => async (_u: string, _t: string, _m: string, actions: string[]) => new Set(actions.filter(grant));
  const permissions = { grantedActions: jest.fn(grantedBy((action) => action === 'select')) };
  const access = new ProjectAccessService({} as any, permissions as any);
  const ctx = { tenantId: 't1', userId: 'u', teamIds: ['team-1'] };
  const row = (id: string, over: Row = {}) => ({ id, tenant_id: 't1', deleted_at: null, project: { team_id: 'team-1', deleted_at: null, team: OPEN }, ...over }) as any;

  it('keeps live specs of the tenant whose project team the caller belongs to', async () => {
    const ids = await access.readableSpecIds(ctx, [
      row('ok'),
      row('other-team', { project: { team_id: 'team-2', deleted_at: null, team: OPEN } }),
      row('deleted', { deleted_at: new Date() }),
      row('other-tenant', { tenant_id: 't2' }),
      row('project-deleted', { project: { team_id: 'team-1', deleted_at: new Date(), team: OPEN } }),
    ]);
    expect([...ids]).toEqual(['ok']);
  });

  it('projects:manage widens the team rule but never the tenant or the soft-delete rule; one permission query per call', async () => {
    permissions.grantedActions.mockClear();
    permissions.grantedActions.mockImplementation(grantedBy(() => true));
    const ids = await access.readableSpecIds(ctx, [row('a', { project: { team_id: 'x', deleted_at: null, team: OPEN } }), row('b', { tenant_id: 't2' }), row('c', { deleted_at: new Date() }), row('d', { project: { team_id: 'x', deleted_at: new Date(), team: OPEN } })]);
    expect([...ids]).toEqual(['a']);
    expect(permissions.grantedActions).toHaveBeenCalledTimes(1); // select and manage together
    permissions.grantedActions.mockImplementation(grantedBy((action) => action === 'select'));
  });

  it('ALY-361: a deleted team is closed for a manager, and so is a row that did not read its team', async () => {
    const manager = new ProjectAccessService({} as any, { grantedActions: jest.fn(grantedBy(() => true)) } as any);
    const inTeam = (project: Row) => ({ project: { team_id: 'team-1', deleted_at: null, ...project } });
    const ids = await manager.readableSpecIds(ctx, [
      row('open'),
      row('team-deleted', inTeam({ team: { deleted_at: new Date() } })),
      row('no-team', inTeam({})),
      row('no-date', inTeam({ team: {} })),
    ]);
    expect([...ids]).toEqual(['open']);
  });

  it('H1: without projects:select nothing is readable (manage does not imply select); both checks always run', async () => {
    const calls: string[] = [];
    const noSelect = new ProjectAccessService({} as any, { grantedActions: jest.fn(async (_u: string, _t: string, _m: string, actions: string[]) => { calls.push(...actions); return new Set(actions.filter((action) => action === 'manage')); }) } as any);
    expect([...(await noSelect.readableSpecIds(ctx, [row('a'), row('b', { project: { team_id: 'x', deleted_at: null, team: OPEN } })]))]).toEqual([]);
    expect(calls).toEqual(['select', 'manage']);
    calls.length = 0;
    await noSelect.readableSpecIds(ctx, []);
    expect(calls).toEqual(['select', 'manage']);
  });
});

describe('resolveForWrite (AC-11, AC-12, BR-05, BR-07, D-06)', () => {
  it('returns the readable spec with its project key', async () => {
    const h = build();
    await expect(h.resolver.resolveForWrite(h.ctx(USER_A), 'ALY-1')).resolves.toEqual({
      state: 'ok',
      id: 's1',
      key: 'ALY-1',
      title: 'Title of ALY-1',
      status: 'in_progress',
      project_key: 'ALY',
    });
  });

  it('missing and unreadable keys: identical 404 SPEC_NOT_FOUND_OR_UNREADABLE and identical recorded calls (same key, two worlds)', async () => {
    const unreadable = build(SPECS()); // ALY-2 exists in a team the caller is not in
    const missing = build(SPECS().filter((r) => r.key !== 'ALY-2')); // ALY-2 does not exist
    const outcome = await compareErrors(
      () => unreadable.resolver.resolveForWrite(unreadable.ctx(USER_A), 'ALY-2'),
      () => missing.resolver.resolveForWrite(missing.ctx(USER_A), 'ALY-2'),
    );
    expect(outcome.identical).toBe(true);
    expect(outcome.first).toMatchObject({
      status: 404,
      body: { code: 'SPEC_NOT_FOUND_OR_UNREADABLE', message: 'No spec with key ALY-2 that you can read.' },
    });
    expect(JSON.stringify(unreadable.log)).toBe(JSON.stringify(missing.log));
    expect(unreadable.log.map((c) => c.op)).toEqual(['spec.findFirst', 'grantedActions']);
  });

  it.each([
    ['soft-deleted', 'ALY-3'],
    ['other tenant', 'ALY-4'],
    ['project soft-deleted', 'ALY-5'],
    ['unknown', 'ALY-99'],
  ])('%s spec: the same error and the same calls as an unreadable one', async (_label, key) => {
    const a = build();
    const b = build();
    const outcome = await compareErrors(
      () => a.resolver.resolveForWrite(a.ctx(USER_A), key),
      () => b.resolver.resolveForWrite(b.ctx(USER_A), key),
    );
    expect(outcome.identical).toBe(true);
    expect((outcome.first as any).body.message).toBe(`No spec with key ${key} that you can read.`);
    // the lookup is by (tenant, key, live): the call shape never depends on whether the spec exists
    expect(a.log.map((c) => c.op)).toEqual(['spec.findFirst', 'grantedActions']);
    expect(a.specModel.findFirst.mock.calls[0][0].where).toEqual({ tenant_id: USER_A.tenantId, key, deleted_at: null, project: { deleted_at: null, team: { deleted_at: null } } });
  });

  it('logs nothing about an unreadable key', async () => {
    const h = build();
    const logs = [jest.spyOn(Logger.prototype, 'log'), jest.spyOn(Logger.prototype, 'warn'), jest.spyOn(Logger.prototype, 'error'), jest.spyOn(Logger.prototype, 'debug')];
    await h.resolver.resolveForWrite(h.ctx(USER_A), 'ALY-2').catch(() => undefined);
    for (const l of logs) expect(l).not.toHaveBeenCalled();
  });

  it('projects:manage widens spec READ only: the administrator resolves a spec of a team they are not in', async () => {
    const h = build();
    await expect(h.resolver.resolveForWrite({ ...h.ctx(USER_ADMIN) }, 'ALY-2')).resolves.toMatchObject({ state: 'ok', id: 's2' });
    // ...but never across tenants or soft-deleted
    await expect(h.resolver.resolveForWrite(h.ctx(USER_ADMIN), 'ALY-4')).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    await expect(h.resolver.resolveForWrite(h.ctx(USER_ADMIN), 'ALY-3')).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    await expect(h.resolver.resolveForWrite(h.ctx(USER_ADMIN), 'ALY-5')).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
  });

  it.each([
    ['absent teamIds', { user: { userId: USER_ADMIN.userId, tenantId: USER_ADMIN.tenantId } }],
    ['empty teamIds', { user: { userId: USER_ADMIN.userId, tenantId: USER_ADMIN.tenantId, teamIds: [] } }],
    ['non-array teamIds', { user: { userId: USER_ADMIN.userId, tenantId: USER_ADMIN.tenantId, teamIds: 'team-1', teamId: 'team-1' } }],
  ])('AC-22: %s fails closed, even for a projects:manage caller and with an active team set', async (_label, req) => {
    const h = build();
    const ctx = buildTodoSpecContext(req);
    expect(ctx.teamIds).toEqual([]);
    await expect(h.resolver.resolveForWrite(ctx, 'ALY-1')).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    expect(await h.resolver.resolveForRead(ctx, ['s1'])).toEqual(new Map([['s1', { state: 'unavailable' }]]));
  });

  it('a resolver database error is a generic 500 without the Prisma message or any partial spec', async () => {
    const h = build();
    h.specModel.findFirst.mockRejectedValueOnce(Object.assign(new Error('secret ALY-2 title'), { code: 'P1001' }));
    const error: any = await h.resolver.resolveForWrite(h.ctx(USER_A), 'ALY-1').catch((e) => e);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(JSON.stringify(error.getResponse())).not.toContain('secret');
    expect(JSON.stringify((Logger.prototype.error as jest.Mock).mock.calls)).not.toContain('secret');
  });
});

describe('resolveForRead (AC-13, AC-14, AC-22, BR-06, D-07)', () => {
  it('ok / unavailable per id; unavailable has exactly one key', async () => {
    const h = build();
    const out = await h.resolver.resolveForRead(h.ctx(USER_A), ['s1', 's2', 's3', 's4', 's5', 'no-row', null, undefined]);
    expect(out.get('s1')).toMatchObject({ state: 'ok', key: 'ALY-1' });
    for (const id of ['s2', 's3', 's4', 's5', 'no-row']) {
      expect(out.get(id)).toEqual({ state: 'unavailable' });
      expect(Object.keys(out.get(id) as object)).toEqual(['state']);
    }
    expect(out.size).toBe(6);
  });

  it('ALY-361: the spec of a deleted team is unavailable, for a manager too, and cannot be linked', async () => {
    const h = build([spec('s1', 'ALY-1', { project: { key: 'ALY', team_id: USER_A.teamId, deleted_at: null, team: { deleted_at: new Date() } } })]);
    for (const user of [USER_A, USER_ADMIN]) {
      expect(await h.resolver.resolveForRead(h.ctx(user), ['s1'])).toEqual(new Map([['s1', { state: 'unavailable' }]]));
      await expect(h.resolver.resolveForWrite(h.ctx(user), 'ALY-1')).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    }
  });

  it('a constant number of calls for 1 and for 50 linked todos', async () => {
    const one = build();
    await one.resolver.resolveForRead(one.ctx(USER_A), ['s1']);
    const many = build();
    await many.resolver.resolveForRead(many.ctx(USER_A), Array.from<string>({ length: 50 }).map((_, i): string => (i % 2 ? 's1' : 's2')).concat(Array.from({ length: 48 }, (_, i) => `gone-${i}`)));
    expect(many.log.map((c) => c.op)).toEqual(one.log.map((c) => c.op));
    expect(many.specModel.findMany).toHaveBeenCalledTimes(1);
    expect(many.permissions.grantedActions).toHaveBeenCalledTimes(1); // select + manage in one query
  });

  it('makes no call when no todo is linked', async () => {
    const h = build();
    await h.resolver.resolveForRead(h.ctx(USER_A), [null, undefined]);
    expect(h.log).toEqual([]);
  });

  it('never trusts the stored id: another tenant and soft-deleted specs are unavailable, not shown', async () => {
    const h = build();
    const out = await h.resolver.resolveForRead(h.ctx(USER_A), ['s3', 's4', 's5']);
    expect(JSON.stringify([...out.values()])).not.toMatch(/ALY-|Title of/);
  });

  it('a resolver database error is a generic 500, never a partial map', async () => {
    const h = build();
    h.specModel.findMany.mockRejectedValueOnce(Object.assign(new Error('boom'), { code: 'P2024' }));
    await expect(h.resolver.resolveForRead(h.ctx(USER_A), ['s1'])).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('todo responses carry the resolved spec, never spec_id (mapper is the single shape)', () => {
  it('GET :id: ok for a readable spec, unavailable for an unreadable one, null without a link (a hard delete empties it)', async () => {
    const h = build();
    h.rows.push(todoOf('t-ok', USER_A, { spec_id: 's1' }), todoOf('t-no', USER_A, { spec_id: 's2' }), todoOf('t-none', USER_A));
    const get = async (id: string): Promise<any> => h.service.findOne(USER_A.userId, id, h.ctx(USER_A));
    expect((await get('t-ok')).spec).toMatchObject({ state: 'ok', id: 's1', key: 'ALY-1', title: 'Title of ALY-1', status: 'in_progress', project_key: 'ALY' });
    expect((await get('t-no')).spec).toEqual({ state: 'unavailable' });
    expect((await get('t-none')).spec).toBeNull();
    for (const id of ['t-ok', 't-no', 't-none']) expect(Object.keys(await get(id)).filter((k) => KEY.test(k))).toEqual([]);
  });

  it('legacy list and the single-row writes carry spec and no spec_id; a list of N linked todos costs a constant number of spec calls', async () => {
    const one = build();
    one.rows.push(todoOf('t1', USER_A, { spec_id: 's1' }));
    const list1: any[] = (await one.service.findAll(USER_A.userId, {}, one.ctx(USER_A))) as any;
    const many = build();
    for (let i = 0; i < 50; i++) many.rows.push(todoOf(`t${i}`, USER_A, { spec_id: i % 2 ? 's1' : 's2', position: i }));
    const list50: any[] = (await many.service.findAll(USER_A.userId, {}, many.ctx(USER_A))) as any;
    expect(list50).toHaveLength(50);
    expect(many.log.map((c) => c.op)).toEqual(one.log.map((c) => c.op));
    for (const r of [...list1, ...list50]) expect(r).not.toHaveProperty('spec_id');
    expect(list1[0].spec.state).toBe('ok');

    const status: any = await one.service.updateStatus(USER_A.userId, 't1', 'in_progress' as any, one.ctx(USER_A));
    const priority: any = await one.service.updatePriority(USER_A.userId, 't1', 'high' as any, one.ctx(USER_A));
    for (const r of [status, priority]) {
      expect(r.spec).toMatchObject({ state: 'ok', key: 'ALY-1' });
      expect(r).not.toHaveProperty('spec_id');
    }
  });

  it('move response of a linked todo carries its spec (carry-over from ALY-145.4)', async () => {
    const h = build();
    h.rows.push(todoOf('a1', USER_A, { position: 65536 }), todoOf('a2', USER_A, { position: 131072, spec_id: 's1' }), todoOf('a3', USER_A, { position: 196608, spec_id: 's2' }));
    const moves = new TodoPositionService(new TodoPositionRepository(h.prisma), h.resolver);
    const linked = await moves.move(USER_A.userId, 'a2', { afterId: 'a3' }, h.ctx(USER_A));
    expect(linked.todo.spec).toMatchObject({ state: 'ok', id: 's1', key: 'ALY-1' });
    expect(linked.todo).not.toHaveProperty('spec_id');
    const hidden = await moves.move(USER_A.userId, 'a3', { beforeId: 'a1' }, h.ctx(USER_A));
    expect(hidden.todo.spec).toEqual({ state: 'unavailable' });
    expect((await moves.move(USER_A.userId, 'a1', { afterId: 'a2' }, h.ctx(USER_A))).todo.spec).toBeNull();
  });

  it('view pages: spec per item in one resolver batch, spec_id never leaves', async () => {
    const h = build();
    const rows = [1, 2, 3].map((n) => ({ ...todoOf(`v${n}`, USER_A, { spec_id: n === 1 ? 's1' : n === 2 ? 's2' : null, checklist_total: 0, checklist_done: 0 }), _k0: n, _k1: `v${n}` }));
    h.prisma.$queryRaw = jest.fn(async () => rows);
    const views = new TodoViewsRepository(h.prisma);
    const service = new TodoItemsService(new TodoItemsRepository(h.prisma), CLOCK, views, undefined, h.resolver);
    const page: any = await service.getView(USER_A.userId, 'today', { today: TODAY } as any, h.ctx(USER_A));
    expect(page.items.map((i: any) => i.spec)).toEqual([expect.objectContaining({ state: 'ok', key: 'ALY-1' }), { state: 'unavailable' }, null]);
    for (const i of page.items) expect(i).not.toHaveProperty('spec_id');
    expect(h.specModel.findMany).toHaveBeenCalledTimes(1);
  });
});

describe('create and update with specKey (AC-11, AC-12, D-06)', () => {
  const dto = (specKey?: string | null): CreateTodoItemDto => ({ title: 'T', content: 'c', ...(specKey === undefined ? {} : { specKey }) }) as CreateTodoItemDto;

  it('create stores spec_id (never specKey) in the same write and returns the spec', async () => {
    const h = build();
    const created: any = await h.service.create(USER_A.userId, dto('ALY-1'), h.ctx(USER_A));
    expect(h.todos.todoItem.create).toHaveBeenCalledTimes(1);
    const data = h.todos.todoItem.create.mock.calls[0][0].data;
    expect(data.spec_id).toBe('s1');
    expect(data).not.toHaveProperty('specKey');
    expect(created.spec).toMatchObject({ state: 'ok', key: 'ALY-1' });
    expect(created).not.toHaveProperty('spec_id');
  });

  it('create without specKey is the v1 call: no spec lookup at all, spec null', async () => {
    const h = build();
    const created: any = await h.service.create(USER_A.userId, dto(), h.ctx(USER_A));
    expect(h.log).toEqual([]);
    expect(created.spec).toBeNull();
    expect(h.todos.todoItem.create.mock.calls[0][0].data).not.toHaveProperty('spec_id');
  });

  it.each(['ALY-2', 'ALY-3', 'ALY-4', 'ALY-5', 'ALY-99'])('create with specKey %s: 404 and nothing is written', async (key) => {
    const h = build();
    await expect(h.service.create(USER_A.userId, dto(key), h.ctx(USER_A))).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    expect(h.todos.todoItem.create).not.toHaveBeenCalled();
  });

  it('update: absent keeps the link, null removes it, a key sets it in the one update; unreadable writes nothing', async () => {
    const h = build();
    h.rows.push(todoOf('t1', USER_A, { spec_id: 's1' }));
    const update = (d: Row) => h.service.update(USER_A.userId, 't1', d as any, h.ctx(USER_A)) as Promise<any>;
    await update({ title: 'x' });
    expect(h.todos.todoItem.update.mock.calls[0][0].data).not.toHaveProperty('spec_id');
    expect((await update({ specKey: null })).spec).toBeNull();
    expect(h.todos.todoItem.update.mock.calls[1][0].data.spec_id).toBeNull();
    expect((await update({ specKey: 'ALY-1', title: 'y' })).spec).toMatchObject({ key: 'ALY-1' });
    expect(h.todos.todoItem.update.mock.calls[2][0].data).toMatchObject({ spec_id: 's1', title: 'y' });
    expect(h.todos.todoItem.update.mock.calls[2][0].data).not.toHaveProperty('specKey');
    const before = h.todos.todoItem.update.mock.calls.length;
    await expect(update({ specKey: 'ALY-2', title: 'z' })).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    expect(h.todos.todoItem.update.mock.calls.length).toBe(before);
  });

  it('a foreign todo id with a specKey is the identical TODO_NOT_FOUND of an unknown id and never reaches the spec lookup', async () => {
    const h = build();
    h.rows.push(todoOf('t-a', USER_A, { spec_id: 's1' }));
    const out = await compareErrors(
      () => h.service.update(USER_B.userId, 't-a', { specKey: 'ALY-1' } as any, h.ctx(USER_B)),
      () => h.service.update(USER_B.userId, 'unknown-id', { specKey: 'ALY-1' } as any, h.ctx(USER_B)),
    );
    expect(out.identical).toBe(true);
    expect(out.first).toMatchObject({ status: 404, body: { code: 'TODO_NOT_FOUND' } });
    expect(h.log).toEqual([]);
    expect(h.rows[0].spec_id).toBe('s1');
  });
});

describe('specKey DTO (real validation pipe)', () => {
  const pipe = createValidationPipe();
  const meta: any = { type: 'body', metatype: CreateTodoItemDto };
  const base = { title: 'T', content: 'c' };

  it.each(['ALY-1', 'A1-123456', 'AB-9', null])('accepts %p', async (specKey) => {
    await expect(pipe.transform({ ...base, specKey }, meta)).resolves.toMatchObject({ specKey });
  });

  it.each([['aly-1'], ['ALY-'], ['ALY-1234567'], ['A-1'], ['ALY1'], ['ALY-1; DROP'], [['ALY-1']], [{ a: 1 }], [5], [true], [''], ['ALY-1\nX']])(
    'rejects %p with 400',
    async (specKey) => {
      await expect(pipe.transform({ ...base, specKey }, meta)).rejects.toMatchObject({ status: 400 });
    },
  );

  it.each(['spec_id', 'specId', 'spec', 'user_id'])('still rejects the unknown field %s', async (field) => {
    await expect(pipe.transform({ ...base, [field]: 's1' }, meta)).rejects.toMatchObject({ status: 400 });
  });
});

describe('spec filter on views (AC-04, AC-17, BR-07)', () => {
  function viewHarness() {
    const h = build();
    h.rows.push(todoOf('t-a', USER_A, { spec_id: 's1' }));
    const raw = jest.fn(async ({ text: sql, values }: Prisma.Sql) => {
      h.log.push({ op: 'raw', args: { sql, values } });
      return [];
    });
    h.prisma.$queryRaw = raw;
    const service = new TodoItemsService(new TodoItemsRepository(h.prisma), CLOCK, new TodoViewsRepository(h.prisma), undefined, h.resolver);
    return { ...h, raw, service };
  }

  it('a readable spec becomes a bound id in the owner-scoped query (never the key)', async () => {
    const h = viewHarness();
    await h.service.getView(USER_A.userId, 'today', { today: TODAY, spec: 'ALY-1' } as any, h.ctx(USER_A));
    const [{ text: sql, values }] = h.raw.mock.calls[0] as unknown as [Prisma.Sql];
    expect(values[0]).toBe(USER_A.userId);
    expect(values[Number(/WHERE t\.user_id = \$(\d+)/.exec(sql)![1]) - 1]).toBe(USER_A.userId);
    expect(values).toContain('s1');
    expect(values).not.toContain('ALY-1');
  });

  it('an unreadable spec is the same 404 as a missing one and runs no page query', async () => {
    const a = viewHarness();
    const b = viewHarness();
    const out = await compareErrors(
      () => a.service.getView(USER_A.userId, 'today', { today: TODAY, spec: 'ALY-2' } as any, a.ctx(USER_A)),
      () => b.service.getView(USER_A.userId, 'today', { today: TODAY, spec: 'ALY-2' } as any, b.ctx({ ...USER_A })),
    );
    expect(out.identical).toBe(true);
    expect(out.first).toMatchObject({ status: 404, body: { code: 'SPEC_NOT_FOUND_OR_UNREADABLE' } });
    expect(a.raw).not.toHaveBeenCalled();
    const missing = viewHarness();
    await expect(missing.service.getView(USER_A.userId, 'today', { today: TODAY, spec: 'ALY-99' } as any, missing.ctx(USER_A))).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    expect(missing.log.map((c) => c.op)).toEqual(a.log.map((c) => c.op));
  });

  it('without ctx the filter fails closed', async () => {
    const h = viewHarness();
    await expect(h.service.getView(USER_A.userId, 'today', { today: TODAY, spec: 'ALY-1' } as any)).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
  });
});

describe('owner-only is untouched by the spec link (BR-01, AC-17)', () => {
  it.each([
    ['B (same team)', USER_B],
    ['C (other tenant)', USER_C],
    ['administrator (projects:manage)', USER_ADMIN],
  ])('%s sees none of A\'s todos or spec', async (_label, other) => {
    const h = build();
    h.rows.push(todoOf('t-a', USER_A, { spec_id: 's1' }));
    expect(await h.service.findAll(other.userId, {}, h.ctx(other))).toEqual([]);
    const out = await compareErrors(
      () => h.service.findOne(other.userId, 't-a', h.ctx(other)),
      () => h.service.findOne(other.userId, 'unknown-id', h.ctx(other)),
    );
    expect(out.identical).toBe(true);
    expect(out.first).toMatchObject({ status: 404, body: { code: 'TODO_NOT_FOUND' } });
    expect(h.specModel.findFirst).not.toHaveBeenCalled();
    expect(h.specModel.findMany).not.toHaveBeenCalled();
  });
});

describe('AC-20 / D-11: spec resolves per request tenant, todos do not', () => {
  it('same user, token switches tenant: same todos, spec unavailable in the other tenant and back', async () => {
    const h = build();
    h.rows.push(todoOf('t1', USER_A, { spec_id: 's1' }), todoOf('t2', USER_A, { spec_id: 's4', position: 2 }));
    const inTenantB = buildTodoSpecContext({ user: { userId: USER_A.userId, tenantId: USER_C.tenantId, teamIds: [USER_C.teamId] } });
    const list = async (ctx: any) => ((await h.service.findAll(USER_A.userId, {}, ctx)) as any[]).map((r) => ({ id: r.id, spec: r.spec })).sort((x, y) => x.id.localeCompare(y.id));
    const first = await list(h.ctx(USER_A));
    const switched = await list(inTenantB);
    const back = await list(h.ctx(USER_A));
    expect(switched.map((r) => r.id)).toEqual(['t1', 't2']);
    expect(first).toEqual([
      { id: 't1', spec: expect.objectContaining({ state: 'ok', key: 'ALY-1' }) },
      { id: 't2', spec: { state: 'unavailable' } },
    ]);
    expect(switched).toEqual([
      { id: 't1', spec: { state: 'unavailable' } },
      { id: 't2', spec: expect.objectContaining({ state: 'ok', key: 'ALY-4' }) },
    ]);
    expect(back).toEqual(first);
  });
});

describe('unavailable specs come and go with access (AC-13)', () => {
  it('soft-deleted -> unavailable; restored -> full again; losing then regaining the team likewise', async () => {
    const specRows = SPECS();
    const h = build(specRows);
    h.rows.push(todoOf('t1', USER_A, { spec_id: 's1' }));
    const read = async (user: TestUser = USER_A) => ((await h.service.findOne(USER_A.userId, 't1', h.ctx(user))) as any).spec;
    expect(await read()).toMatchObject({ state: 'ok' });
    specRows[0].deleted_at = new Date();
    expect(await read()).toEqual({ state: 'unavailable' });
    specRows[0].deleted_at = null;
    expect(await read()).toMatchObject({ state: 'ok' });
    expect(await read({ ...USER_A, teamIds: ['team-left'] })).toEqual({ state: 'unavailable' });
    expect(await read()).toMatchObject({ state: 'ok' });
  });
});

describe('H1: the spec link needs projects:select like the spec routes (PermissionsGuard + @RequireRead(PROJECTS))', () => {
  const noSelect = () => NO_SELECT.push(USER_A.userId);
  const select = (log: Array<{ op: string; args: any }>) =>
    log.filter((c) => c.op === 'grantedActions').flatMap((c) => c.args[3]);

  it('write: a team member without select gets the 404 of a missing spec, with the same recorded calls (select then manage)', async () => {
    noSelect();
    const denied = build();
    const missing = build(SPECS().filter((r) => r.key !== 'ALY-1'));
    const out = await compareErrors(
      () => denied.resolver.resolveForWrite(denied.ctx(USER_A), 'ALY-1'),
      () => missing.resolver.resolveForWrite(missing.ctx(USER_A), 'ALY-1'),
    );
    expect(out.identical).toBe(true);
    expect(out.first).toMatchObject({ status: 404, body: { code: 'SPEC_NOT_FOUND_OR_UNREADABLE' } });
    expect(JSON.stringify(denied.log)).toBe(JSON.stringify(missing.log));
    expect(select(denied.log as any)).toEqual(['select', 'manage']);
  });

  it('create and update with specKey: 404, nothing written', async () => {
    noSelect();
    const h = build();
    h.rows.push(todoOf('t1', USER_A));
    await expect(h.service.create(USER_A.userId, { title: 'T', content: 'c', specKey: 'ALY-1' } as any, h.ctx(USER_A))).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    await expect(h.service.update(USER_A.userId, 't1', { specKey: 'ALY-1' } as any, h.ctx(USER_A))).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    expect(h.todos.todoItem.create).not.toHaveBeenCalled();
    expect(h.todos.todoItem.update).not.toHaveBeenCalled();
  });

  it('legacy list spec filter: 404 SPEC_NOT_FOUND_OR_UNREADABLE', async () => {
    noSelect();
    const h = build();
    await expect(h.service.findAll(USER_A.userId, { spec: 'ALY-1' } as any, h.ctx(USER_A))).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
  });

  it('views spec filter: 404 and no page query', async () => {
    noSelect();
    const h = build();
    h.prisma.$queryRaw = jest.fn(async () => []);
    const service = new TodoItemsService(new TodoItemsRepository(h.prisma), CLOCK, new TodoViewsRepository(h.prisma), undefined, h.resolver);
    await expect(service.getView(USER_A.userId, 'today', { today: TODAY, spec: 'ALY-1' } as any, h.ctx(USER_A))).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
    expect(h.prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('read: a linked spec reads { state: unavailable } and leaks no field, same calls as an unreadable spec', async () => {
    const withSelect = build();
    const ok = await withSelect.resolver.resolveForRead(withSelect.ctx(USER_A), ['s1']);
    expect(ok.get('s1')).toMatchObject({ state: 'ok', key: 'ALY-1' });
    noSelect();
    const h = build();
    h.rows.push(todoOf('t1', USER_A, { spec_id: 's1' }));
    const out = await h.resolver.resolveForRead(h.ctx(USER_A), ['s1']);
    expect(out.get('s1')).toEqual({ state: 'unavailable' });
    expect(h.log.map((c) => c.op)).toEqual(withSelect.log.map((c) => c.op));
    const todo: any = await h.service.findOne(USER_A.userId, 't1', h.ctx(USER_A));
    expect(todo.spec).toEqual({ state: 'unavailable' });
    expect(JSON.stringify(todo)).not.toMatch(/ALY-1|Title of/);
  });

  it('select + membership reads fine; a manage holder without select reads nothing (guard needs the exact grant)', async () => {
    const h = build();
    await expect(h.resolver.resolveForWrite(h.ctx(USER_A), 'ALY-1')).resolves.toMatchObject({ id: 's1' });
    NO_SELECT.push(USER_ADMIN.userId);
    await expect(h.resolver.resolveForWrite(h.ctx(USER_ADMIN), 'ALY-2')).rejects.toMatchObject({ code: 'SPEC_NOT_FOUND_OR_UNREADABLE' });
  });

  it('an empty tenant on the request reads nothing', async () => {
    const h = build();
    expect(await h.resolver.resolveForRead({ userId: USER_A.userId, tenantId: '', teamIds: [USER_A.teamId] }, ['s1'])).toEqual(new Map([['s1', { state: 'unavailable' }]]));
  });
});
