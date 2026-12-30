import { TodoPositionService } from '../../../../modules/todo-items/todo-position.service.js';
import { TodoPositionRepository } from '../../../../modules/todo-items/infrastructure/todo-position.repository.js';
import { TodoChecklistService } from '../../../../modules/todo-items/todo-checklist.service.js';
import { TodoChecklistRepository } from '../../../../modules/todo-items/infrastructure/todo-checklist.repository.js';
import { CreateChecklistItemDto, UpdateChecklistItemDto } from '../../../../modules/todo-items/dto/checklist-item.dto.js';
import { TodoViewQueryDto, TodoViewQueryWithSpecDto } from '../../../../modules/todo-items/dto/todo-view.dto.js';
import { TodoFilterDto } from '../../../../modules/todo-items/dto/todo-filter.dto.js';
import { TodoSearchQueryDto } from '../../../../modules/todo-items/dto/todo-query.dto.js';
import { CreateTodoItemDto } from '../../../../modules/todo-items/dto/create-todo-item.dto.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { Logger } from '@nestjs/common';
import { createRecordingPrisma, mkRow, Row, TODAY, USER_A } from './todo-test-helpers.js';

/** Final-gates hardening of ALY-145: M1 (P2025/P2003 are 404s), M2 (NUL is 400), L1 (i18n key), L2 (transaction options). */
const prismaError = (code: string) => Object.assign(new Error('secret title leaked'), { code, meta: { target: ['todo_id'] } });
const todo = (id: string, position: number): Row => mkRow(id, USER_A.userId, { position, scheduled_for: null, closed_at: null });

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('M1: Prisma not-found / FK errors inside the write paths are the 404 of an unknown id', () => {
  it.each(['P2025', 'P2003'])('todo move: %s on the position write is 404 TODO_NOT_FOUND', async (code) => {
    const h = createRecordingPrisma([todo('a1', 65536), todo('a2', 131072)]);
    h.todoItem.update.mockRejectedValueOnce(prismaError(code));
    const service = new TodoPositionService(new TodoPositionRepository(h.prisma));
    const err: any = await service.move(USER_A.userId, 'a2', { afterId: 'a1' } as any).catch((e) => e);
    expect(err.getStatus()).toBe(404);
    expect(err.getResponse()).toEqual({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
  });

  it('todo move: another Prisma code stays a generic 500 without the Prisma message', async () => {
    const h = createRecordingPrisma([todo('a1', 65536), todo('a2', 131072)]);
    h.todoItem.update.mockRejectedValueOnce(prismaError('P1001'));
    const service = new TodoPositionService(new TodoPositionRepository(h.prisma));
    const err: any = await service.move(USER_A.userId, 'a2', { afterId: 'a1' } as any).catch((e) => e);
    expect(err.getStatus()).toBe(500);
    expect(JSON.stringify(err.getResponse())).not.toContain('secret');
  });

  const failing = (code: string) =>
    new TodoChecklistService({ withChecklistScope: jest.fn(async () => { throw prismaError(code); }), list: jest.fn(async () => { throw prismaError(code); }) } as any);

  it.each([
    ['create', (s: TodoChecklistService) => s.create(USER_A.userId, 't', { text: 'x' })],
    ['update', (s: TodoChecklistService) => s.update(USER_A.userId, 't', 'i', { done: true })],
    ['remove', (s: TodoChecklistService) => s.remove(USER_A.userId, 't', 'i')],
    ['move', (s: TodoChecklistService) => s.move(USER_A.userId, 't', 'i', { afterId: 'j' } as any)],
  ])('checklist %s: P2003 is TODO_NOT_FOUND, P2025 is CHECKLIST_ITEM_NOT_FOUND', async (_name, call) => {
    const fk: any = await call(failing('P2003')).catch((e: unknown) => e);
    expect(fk.getStatus()).toBe(404);
    expect(fk.getResponse()).toEqual({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    const gone: any = await call(failing('P2025')).catch((e: unknown) => e);
    expect(gone.getStatus()).toBe(404);
    expect(gone.getResponse()).toEqual({ code: 'CHECKLIST_ITEM_NOT_FOUND', message: 'Checklist item not found' });
    const other: any = await call(failing('P2002')).catch((e: unknown) => e);
    expect(other.getStatus()).toBe(500);
  });
});

describe('L2: lock-holding transactions get explicit wait and timeout options', () => {
  const OPTIONS = { maxWait: 5000, timeout: 20000 };

  it('todo move transaction', async () => {
    const h = createRecordingPrisma([todo('a1', 65536)]);
    await new TodoPositionRepository(h.prisma).withTodoScope(USER_A.userId, async () => 'ok');
    expect((h.prisma.$transaction as jest.Mock).mock.calls[0][1]).toEqual(OPTIONS);
  });

  it('checklist write transaction', async () => {
    const h = createRecordingPrisma([todo('a1', 65536)]);
    await new TodoChecklistRepository(h.prisma).withChecklistScope(USER_A.userId, 'a1', async () => 'ok');
    expect((h.prisma.$transaction as jest.Mock).mock.calls[0][1]).toEqual(OPTIONS);
  });
});

describe('M2: NUL characters are 400 VALIDATION_FAILED (real validation pipe)', () => {
  const pipe = createValidationPipe();
  const body = (metatype: any): any => ({ type: 'body', metatype });
  const query = (metatype: any): any => ({ type: 'query', metatype });
  const NUL = 'ab\u0000cd';

  const rejects = async (value: unknown, meta: any) => {
    const err: any = await pipe.transform(value, meta).then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect(err.getStatus()).toBe(400);
    expect(JSON.stringify(err.getResponse())).toContain('VALIDATION_FAILED');
  };

  it('checklist text (create and update)', async () => {
    await rejects({ text: NUL }, body(CreateChecklistItemDto));
    await rejects({ text: NUL }, body(UpdateChecklistItemDto));
    await expect(pipe.transform({ text: 'fine' }, body(CreateChecklistItemDto))).resolves.toMatchObject({ text: 'fine' });
  });

  it.each(['q', 'tag', 'category'])('view query %s', async (field) => {
    await rejects({ today: TODAY, [field]: NUL }, query(TodoViewQueryDto));
    await rejects({ today: TODAY, [field]: NUL }, query(TodoViewQueryWithSpecDto));
    await expect(pipe.transform({ today: TODAY, [field]: 'okay' }, query(TodoViewQueryDto))).resolves.toMatchObject({ [field]: 'okay' });
  });

  it('legacy list filters (category, tags, search) and search q', async () => {
    await rejects({ category: NUL }, query(TodoFilterDto));
    await rejects({ tags: ['a', NUL] }, query(TodoFilterDto));
    await rejects({ search: NUL }, query(TodoFilterDto));
    await rejects({ q: NUL }, query(TodoSearchQueryDto));
  });

  it('create title, content and category', async () => {
    await rejects({ title: NUL, content: 'c' }, body(CreateTodoItemDto));
    await rejects({ title: 't', content: NUL }, body(CreateTodoItemDto));
    await rejects({ title: 't', content: 'c', category: NUL }, body(CreateTodoItemDto));
    await expect(pipe.transform({ title: 't', content: 'c' }, body(CreateTodoItemDto))).resolves.toMatchObject({ title: 't' });
  });
});

describe('L1: todos.rate_limited exists in every locale', () => {
  it.each(['en-US', 'pt-BR', 'es-ES'])('%s', (locale) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const d = require(`../../../../i18n/locales/${locale}.json`);
    expect(typeof d.todos?.rate_limited).toBe('string');
    expect(d.todos.rate_limited.length).toBeGreaterThan(5);
  });
});
