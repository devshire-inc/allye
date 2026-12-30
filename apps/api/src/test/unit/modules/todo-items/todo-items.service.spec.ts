import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { TodoItemsService } from '../../../../modules/todo-items/todo-items.service.js';
import { TODO_CLOCK } from '../../../../modules/todo-items/todo-clock.js';
import { TodoItemsRepository } from '../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoStatus, TodoPriority } from '../../../../modules/todo-items/dto/create-todo-item.dto.js';

const TEST_USER_ID = 'test-user-id';

const createMockTodoItem = (overrides: Record<string, any> = {}) => ({
  id: 'todo-1',
  user_id: TEST_USER_ID,
  title: 'Test Todo',
  description: null,
  status: 'pending',
  priority: 'medium',
  due_date: null,
  category: null,
  tags: [],
  created_at: new Date(),
  updated_at: new Date(),
  ...overrides,
});

const createMockRepo = () => ({
  create: jest.fn(),
  findAll: jest.fn(),
  findOne: jest.fn(),
  update: jest.fn(),
  updateStatus: jest.fn(),
  updatePriority: jest.fn(),
  remove: jest.fn(),
  getStats: jest.fn(),
  getCategories: jest.fn(),
  getTags: jest.fn(),
});

describe('TodoItemsService', () => {
  let service: TodoItemsService;
  let repo: ReturnType<typeof createMockRepo>;

  beforeEach(async () => {
    repo = createMockRepo();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TodoItemsService,
        { provide: TodoItemsRepository, useValue: repo },
      ],
    }).compile();

    service = module.get<TodoItemsService>(TodoItemsService);
  });

  // ─── create() ───────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create a todo item', async () => {
      const dto = { title: 'New Todo' };
      const created = createMockTodoItem({ title: 'New Todo' });
      repo.create.mockResolvedValue(created);

      const result = await service.create(TEST_USER_ID, dto as any);

      expect(result).toEqual({ ...created, spec: null }); // v1 fields unchanged, `spec` only gained
      expect(repo.create).toHaveBeenCalledWith(TEST_USER_ID, dto, {}, {});
    });

    it('should throw BadRequestException when due date is in the past', async () => {
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 3); // one day of timezone margin is accepted (AC-10)
      const dto = { title: 'Todo', dueDate: yesterday.toISOString() };

      await expect(service.create(TEST_USER_ID, dto as any)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should allow creating with future due date', async () => {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const dto = { title: 'Todo', dueDate: tomorrow.toISOString() };
      const created = createMockTodoItem({ title: 'Todo' });
      repo.create.mockResolvedValue(created);

      const result = await service.create(TEST_USER_ID, dto as any);

      expect(result).toEqual({ ...created, spec: null }); // v1 fields unchanged, `spec` only gained
    });

    it('should allow creating without due date', async () => {
      const dto = { title: 'No deadline' };
      const created = createMockTodoItem({ title: 'No deadline' });
      repo.create.mockResolvedValue(created);

      const result = await service.create(TEST_USER_ID, dto as any);

      expect(result).toEqual({ ...created, spec: null }); // v1 fields unchanged, `spec` only gained
    });
  });

  // ─── findAll() ──────────────────────────────────────────────────────────

  describe('findAll()', () => {
    it('should return all todos for user', async () => {
      const todos = [createMockTodoItem(), createMockTodoItem({ id: 'todo-2' })];
      repo.findAll.mockResolvedValue(todos);

      const result = await service.findAll(TEST_USER_ID);

      expect(result).toEqual(todos.map((t: any) => ({ ...t, spec: null }))); // v1 fields unchanged, `spec` only gained
      expect(repo.findAll).toHaveBeenCalledWith(TEST_USER_ID, {});
    });

    it('should pass filters to repository', async () => {
      repo.findAll.mockResolvedValue([]);
      const filters = { status: 'pending', priority: 'high' };

      await service.findAll(TEST_USER_ID, filters as any);

      expect(repo.findAll).toHaveBeenCalledWith(TEST_USER_ID, filters);
    });
  });

  // ─── findOne() ──────────────────────────────────────────────────────────

  describe('findOne()', () => {
    it('should return todo item when found', async () => {
      const todo = createMockTodoItem();
      repo.findOne.mockResolvedValue(todo);

      const result = await service.findOne(TEST_USER_ID, 'todo-1');

      expect(result).toEqual({ ...todo, spec: null }); // v1 fields unchanged, `spec` only gained
    });

    it('should throw TODO_NOT_FOUND when not found', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(
        service.findOne(TEST_USER_ID, 'nonexistent'),
      ).rejects.toMatchObject({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    });
  });

  // ─── update() ───────────────────────────────────────────────────────────

  describe('update()', () => {
    it('should update todo item', async () => {
      const existing = createMockTodoItem();
      const updated = createMockTodoItem({ title: 'Updated' });
      repo.findOne.mockResolvedValue(existing);
      repo.update.mockResolvedValue(updated);

      const result = await service.update(TEST_USER_ID, 'todo-1', { title: 'Updated' } as any);

      expect(result).toEqual({ ...updated, spec: null }); // v1 fields unchanged, `spec` only gained
      expect(repo.update).toHaveBeenCalledWith(TEST_USER_ID, 'todo-1', { title: 'Updated' }, {}, {});
    });

    it('should throw TODO_NOT_FOUND when item does not exist', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(
        service.update(TEST_USER_ID, 'nonexistent', { title: 'X' } as any),
      ).rejects.toMatchObject({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    });

    it('should throw BadRequestException when due date is in the past', async () => {
      const existing = createMockTodoItem();
      repo.findOne.mockResolvedValue(existing);
      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 3);

      await expect(
        service.update(TEST_USER_ID, 'todo-1', { dueDate: yesterday.toISOString() } as any),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('writes racing a delete', () => {
    it('maps a Prisma P2025 on update, status, priority and delete to the same TODO_NOT_FOUND', async () => {
      const gone = Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      repo.findOne.mockResolvedValue(createMockTodoItem());
      repo.update.mockRejectedValue(gone);
      repo.updateStatus.mockRejectedValue(gone);
      repo.updatePriority.mockRejectedValue(gone);
      repo.remove.mockRejectedValue(gone);
      const expected = { code: 'TODO_NOT_FOUND', message: 'Todo not found' };

      await expect(service.update(TEST_USER_ID, 'todo-1', { title: 'x' })).rejects.toMatchObject(expected);
      await expect(service.updateStatus(TEST_USER_ID, 'todo-1', TodoStatus.COMPLETED)).rejects.toMatchObject(expected);
      await expect(service.updatePriority(TEST_USER_ID, 'todo-1', TodoPriority.LOW)).rejects.toMatchObject(expected);
      await expect(service.remove(TEST_USER_ID, 'todo-1')).rejects.toMatchObject(expected);
    });

    it('rethrows a non-Prisma repository error untouched', async () => {
      const boom = new TypeError('boom');
      repo.findOne.mockResolvedValue(createMockTodoItem());
      repo.remove.mockRejectedValue(boom);

      await expect(service.remove(TEST_USER_ID, 'todo-1')).rejects.toBe(boom);
    });
  });

  // ─── updateStatus() ────────────────────────────────────────────────────

  describe('updateStatus()', () => {
    it('should update status', async () => {
      const existing = createMockTodoItem();
      repo.findOne.mockResolvedValue(existing);
      repo.updateStatus.mockResolvedValue({ ...existing, status: 'completed' });

      const result = await service.updateStatus(TEST_USER_ID, 'todo-1', TodoStatus.COMPLETED);

      expect(repo.updateStatus).toHaveBeenCalledWith(
        TEST_USER_ID,
        'todo-1',
        TodoStatus.COMPLETED,
        { closed_at: expect.any(Date), completed_at: expect.any(Date) },
      );
    });

    it('should throw TODO_NOT_FOUND when item does not exist', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(
        service.updateStatus(TEST_USER_ID, 'nonexistent', TodoStatus.COMPLETED),
      ).rejects.toMatchObject({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    });

    it('should log warning when completing overdue item', async () => {
      const pastDate = new Date();
      pastDate.setDate(pastDate.getDate() - 3);
      const existing = createMockTodoItem({ due_date: pastDate.toISOString() });
      repo.findOne.mockResolvedValue(existing);
      repo.updateStatus.mockResolvedValue({ ...existing, status: 'completed' });

      // Should not throw, just log warning
      await service.updateStatus(TEST_USER_ID, 'todo-1', TodoStatus.COMPLETED);

      expect(repo.updateStatus).toHaveBeenCalled();
    });
  });

  // ─── updatePriority() ──────────────────────────────────────────────────

  describe('updatePriority()', () => {
    it('should update priority', async () => {
      const existing = createMockTodoItem();
      repo.findOne.mockResolvedValue(existing);
      repo.updatePriority.mockResolvedValue({ ...existing, priority: 'high' });

      const result = await service.updatePriority(TEST_USER_ID, 'todo-1', TodoPriority.HIGH);

      expect(repo.updatePriority).toHaveBeenCalledWith(TEST_USER_ID, 'todo-1', TodoPriority.HIGH);
    });

    it('should throw TODO_NOT_FOUND when item does not exist', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(
        service.updatePriority(TEST_USER_ID, 'nonexistent', TodoPriority.HIGH),
      ).rejects.toMatchObject({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    });
  });

  // ─── remove() ───────────────────────────────────────────────────────────

  describe('remove()', () => {
    it('should remove todo item', async () => {
      const existing = createMockTodoItem();
      repo.findOne.mockResolvedValue(existing);
      repo.remove.mockResolvedValue(undefined);

      await service.remove(TEST_USER_ID, 'todo-1');

      expect(repo.remove).toHaveBeenCalledWith(TEST_USER_ID, 'todo-1');
    });

    it('should throw TODO_NOT_FOUND when item does not exist', async () => {
      repo.findOne.mockResolvedValue(null);

      await expect(
        service.remove(TEST_USER_ID, 'nonexistent'),
      ).rejects.toMatchObject({ code: 'TODO_NOT_FOUND', message: 'Todo not found' });
    });
  });

  // ─── getStats() ─────────────────────────────────────────────────────────

  describe('getStats()', () => {
    it('should delegate to repository', async () => {
      const stats = { total: 10, completed: 3, pending: 7 };
      repo.getStats.mockResolvedValue(stats);

      const result = await service.getStats(TEST_USER_ID);

      expect(result).toEqual(stats);
      expect(repo.getStats).toHaveBeenCalledWith(TEST_USER_ID);
    });
  });

  // ─── getCategories() ───────────────────────────────────────────────────

  describe('getCategories()', () => {
    it('should delegate to repository', async () => {
      const categories = ['work', 'personal'];
      repo.getCategories.mockResolvedValue(categories);

      const result = await service.getCategories(TEST_USER_ID);

      expect(result).toEqual(categories);
    });
  });

  // ─── getTags() ──────────────────────────────────────────────────────────

  describe('getTags()', () => {
    it('should delegate to repository', async () => {
      const tags = ['urgent', 'followup'];
      repo.getTags.mockResolvedValue(tags);

      const result = await service.getTags(TEST_USER_ID);

      expect(result).toEqual(tags);
    });
  });

  // ─── search() ───────────────────────────────────────────────────────────

  describe('search()', () => {
    it('should search with trimmed query', async () => {
      const todos = [createMockTodoItem()];
      repo.findAll.mockResolvedValue(todos);

      const result = await service.search(TEST_USER_ID, '  test query  ');

      expect(result).toEqual(todos.map((t: any) => ({ ...t, spec: null }))); // v1 fields unchanged, `spec` only gained
      expect(repo.findAll).toHaveBeenCalledWith(TEST_USER_ID, { search: 'test query' });
    });

    it('should throw BadRequestException for query shorter than 2 chars', async () => {
      await expect(
        service.search(TEST_USER_ID, 'a'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException for empty query', async () => {
      await expect(
        service.search(TEST_USER_ID, ''),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ─── getOverdue() ──────────────────────────────────────────────────────

  describe('getOverdue()', () => {
    it('should delegate to repository with overdue filter', async () => {
      const todos = [createMockTodoItem()];
      repo.findAll.mockResolvedValue(todos);

      const result = await service.getOverdue(TEST_USER_ID);

      expect(result).toEqual(todos.map((t: any) => ({ ...t, spec: null }))); // v1 fields unchanged, `spec` only gained
      expect(repo.findAll).toHaveBeenCalledWith(TEST_USER_ID, { overdue: 'true' });
    });
  });

  // ─── getUpcoming() ─────────────────────────────────────────────────────

  describe('getUpcoming()', () => {
    it('should return upcoming todos within default 7 days', async () => {
      const todos = [createMockTodoItem()];
      repo.findAll.mockResolvedValue(todos);

      const result = await service.getUpcoming(TEST_USER_ID);

      expect(result).toEqual(todos.map((t: any) => ({ ...t, spec: null }))); // v1 fields unchanged, `spec` only gained
      expect(repo.findAll).toHaveBeenCalledWith(TEST_USER_ID, expect.objectContaining({
        completed: 'false',
        dueDateFrom: expect.any(String),
        dueDateTo: expect.any(String),
      }));
    });

    it('should accept custom days parameter', async () => {
      repo.findAll.mockResolvedValue([]);

      await service.getUpcoming(TEST_USER_ID, 14);

      expect(repo.findAll).toHaveBeenCalledWith(TEST_USER_ID, expect.objectContaining({
        completed: 'false',
      }));
    });
  });
});

describe('TodoItemsService dates with an injected UTC clock of 2026-10-18 (ALY-144.4, AC-09, AC-10)', () => {
  let service: TodoItemsService;
  let repo: ReturnType<typeof createMockRepo>;

  beforeEach(async () => {
    repo = createMockRepo();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TodoItemsService,
        { provide: TodoItemsRepository, useValue: repo },
        { provide: TODO_CLOCK, useValue: { now: () => new Date('2026-10-18T09:00:00Z') } },
      ],
    }).compile();
    service = module.get(TodoItemsService);
    repo.create.mockImplementation(async (_u: string, _d: unknown, dates: any) => createMockTodoItem({ ...dates }));
    repo.update.mockImplementation(async (_u: string, _i: string, _d: unknown, dates: any) => createMockTodoItem({ ...dates }));
  });

  it('create with scheduledFor sets both columns', async () => {
    const result: any = await service.create(TEST_USER_ID, { title: 't', content: 'c', scheduledFor: '2026-10-20' });

    expect(repo.create).toHaveBeenCalledWith(
      TEST_USER_ID,
      expect.objectContaining({ scheduledFor: '2026-10-20' }),
      { scheduled_for: new Date('2026-10-20T00:00:00.000Z'), due_date: new Date('2026-10-20T00:00:00.000Z') },
      {},
    );
    expect(result.scheduled_for).toBe('2026-10-20'); // serialized as a calendar day
  });

  it('create accepts 2026-10-17 and rejects 2026-10-16 with TODO_DATE_IN_PAST', async () => {
    await expect(service.create(TEST_USER_ID, { title: 't', content: 'c', scheduledFor: '2026-10-17' })).resolves.toBeDefined();
    repo.create.mockClear();
    await expect(service.create(TEST_USER_ID, { title: 't', content: 'c', scheduledFor: '2026-10-16' })).rejects.toMatchObject({
      code: 'TODO_DATE_IN_PAST',
      message: 'Pick today or a later date',
    });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('update of an overdue todo with other fields, or its unchanged date, is accepted', async () => {
    const overdue = createMockTodoItem({ scheduled_for: new Date('2026-09-01T00:00:00Z'), due_date: new Date('2026-09-01T00:00:00Z') });
    repo.findOne.mockResolvedValue(overdue);

    await expect(service.update(TEST_USER_ID, 'todo-1', { title: 'renamed' })).resolves.toBeDefined();
    await expect(service.update(TEST_USER_ID, 'todo-1', { scheduledFor: '2026-09-01' })).resolves.toBeDefined();
    await expect(service.update(TEST_USER_ID, 'todo-1', { scheduledFor: '2026-09-02' })).rejects.toMatchObject({ code: 'TODO_DATE_IN_PAST' });
    expect(repo.update).toHaveBeenCalledTimes(2);
  });

  it('update with a legacy dueDate stores it verbatim and derives the day (round trip)', async () => {
    repo.findOne.mockResolvedValue(createMockTodoItem());

    const result: any = await service.update(TEST_USER_ID, 'todo-1', { dueDate: '2026-10-20T03:00:00.000Z' });

    expect(repo.update).toHaveBeenCalledWith(TEST_USER_ID, 'todo-1', { dueDate: '2026-10-20T03:00:00.000Z' }, {
      due_date: new Date('2026-10-20T03:00:00.000Z'),
      scheduled_for: new Date('2026-10-20T00:00:00.000Z'),
    }, {});
    expect(result.due_date).toEqual(new Date('2026-10-20T03:00:00.000Z'));
    expect(result.scheduled_for).toBe('2026-10-20');
  });

  it('update with null clears both and a disagreeing pair is TODO_DATE_CONFLICT', async () => {
    repo.findOne.mockResolvedValue(createMockTodoItem({ scheduled_for: new Date('2026-10-20T00:00:00Z'), due_date: new Date('2026-10-20T00:00:00Z') }));

    await service.update(TEST_USER_ID, 'todo-1', { scheduledFor: null });
    expect(repo.update).toHaveBeenLastCalledWith(TEST_USER_ID, 'todo-1', { scheduledFor: null }, { scheduled_for: null, due_date: null }, {});

    await expect(
      service.update(TEST_USER_ID, 'todo-1', { scheduledFor: '2026-10-25', dueDate: '2026-10-20T00:00:00.000Z' }),
    ).rejects.toMatchObject({ code: 'TODO_DATE_CONFLICT' });
  });

  it('reads serialize scheduled_for as YYYY-MM-DD for findOne and findAll and keep the v1 fields', async () => {
    const row = createMockTodoItem({ scheduled_for: new Date('2026-10-20T00:00:00Z'), closed_at: null, position: 65536, due_date: new Date('2026-10-20T00:00:00Z') });
    repo.findOne.mockResolvedValue(row);
    repo.findAll.mockResolvedValue([row]);

    const one: any = await service.findOne(TEST_USER_ID, 'todo-1');
    const [listed]: any = await service.findAll(TEST_USER_ID, {});

    for (const todo of [one, listed]) {
      expect(todo).toMatchObject({ scheduled_for: '2026-10-20', closed_at: null, position: 65536, title: 'Test Todo', status: 'pending' });
      expect(todo.due_date).toEqual(new Date('2026-10-20T00:00:00Z'));
    }
  });
});

describe('TodoItemsService status transitions with an injected clock (ALY-144.5, AC-11, BR-04)', () => {
  const NOW = new Date('2026-10-18T09:00:00Z');
  let service: TodoItemsService;
  let repo: ReturnType<typeof createMockRepo>;

  beforeEach(async () => {
    repo = createMockRepo();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TodoItemsService,
        { provide: TodoItemsRepository, useValue: repo },
        { provide: TODO_CLOCK, useValue: { now: () => NOW } },
      ],
    }).compile();
    service = module.get(TodoItemsService);
    repo.create.mockResolvedValue(createMockTodoItem());
    repo.update.mockResolvedValue(createMockTodoItem());
    repo.updateStatus.mockResolvedValue(createMockTodoItem());
  });

  it('create with a closed status sets closed_at (and completed_at only for completed)', async () => {
    await service.create(TEST_USER_ID, { title: 't', content: 'c', status: TodoStatus.COMPLETED });
    expect(repo.create.mock.calls[0][3]).toEqual({ closed_at: NOW, completed_at: NOW });

    await service.create(TEST_USER_ID, { title: 't', content: 'c', status: TodoStatus.CANCELLED });
    expect(repo.create.mock.calls[1][3]).toEqual({ closed_at: NOW, completed_at: null });

    await service.create(TEST_USER_ID, { title: 't', content: 'c' });
    expect(repo.create.mock.calls[2][3]).toEqual({});
  });

  it.each([
    ['PATCH :id', (s: TodoItemsService, st: TodoStatus) => s.update(TEST_USER_ID, 'todo-1', { status: st }), () => repo.update.mock.calls[0][4]],
    ['PATCH :id/status', (s: TodoItemsService, st: TodoStatus) => s.updateStatus(TEST_USER_ID, 'todo-1', st), () => repo.updateStatus.mock.calls[0][3]],
  ])('%s uses the one transition function', async (_name, call, columns) => {
    repo.findOne.mockResolvedValue(createMockTodoItem({ status: TodoStatus.PENDING }));
    await call(service, TodoStatus.COMPLETED);
    expect(columns()).toEqual({ closed_at: NOW, completed_at: NOW });
  });

  it('completed -> cancelled moves closed_at to now and clears completed_at, on both endpoints', async () => {
    repo.findOne.mockResolvedValue(createMockTodoItem({ status: TodoStatus.COMPLETED, closed_at: new Date('2026-10-01'), completed_at: new Date('2026-10-01') }));
    await service.update(TEST_USER_ID, 'todo-1', { status: TodoStatus.CANCELLED });
    await service.updateStatus(TEST_USER_ID, 'todo-1', TodoStatus.CANCELLED);
    expect(repo.update.mock.calls[0][4]).toEqual({ closed_at: NOW, completed_at: null });
    expect(repo.updateStatus.mock.calls[0][3]).toEqual({ closed_at: NOW, completed_at: null });
  });

  it('re-sending the current closed status changes neither column', async () => {
    repo.findOne.mockResolvedValue(createMockTodoItem({ status: TodoStatus.COMPLETED, closed_at: new Date('2026-10-01'), completed_at: new Date('2026-10-01') }));
    await service.update(TEST_USER_ID, 'todo-1', { status: TodoStatus.COMPLETED });
    await service.updateStatus(TEST_USER_ID, 'todo-1', TodoStatus.COMPLETED);
    expect(repo.update.mock.calls[0][4]).toEqual({});
    expect(repo.updateStatus.mock.calls[0][3]).toEqual({});
  });

  it('moving to an open status clears both; a PATCH without a status touches neither', async () => {
    repo.findOne.mockResolvedValue(createMockTodoItem({ status: TodoStatus.COMPLETED, closed_at: new Date('2026-10-01'), completed_at: new Date('2026-10-01') }));
    await service.update(TEST_USER_ID, 'todo-1', { status: TodoStatus.IN_PROGRESS });
    await service.update(TEST_USER_ID, 'todo-1', { title: 'renamed' });
    expect(repo.update.mock.calls[0][4]).toEqual({ closed_at: null, completed_at: null });
    expect(repo.update.mock.calls[1][4]).toEqual({});
  });
});

describe('TodoItemsService tags (ALY-144.6, AC-12)', () => {
  let service: TodoItemsService;
  let repo: ReturnType<typeof createMockRepo>;

  beforeEach(async () => {
    repo = createMockRepo();
    const module: TestingModule = await Test.createTestingModule({
      providers: [TodoItemsService, { provide: TodoItemsRepository, useValue: repo }],
    }).compile();
    service = module.get(TodoItemsService);
    repo.create.mockResolvedValue(createMockTodoItem());
    repo.update.mockResolvedValue(createMockTodoItem());
  });

  it('create stores normalized tags', async () => {
    await service.create(TEST_USER_ID, { title: 't', content: 'c', tags: [' Work', 'WORK', 'MCP'] });
    expect(repo.create.mock.calls[0][1].tags).toEqual(['work', 'mcp']);
  });

  it('create with 21 tags is rejected and writes nothing', async () => {
    await expect(
      service.create(TEST_USER_ID, { title: 't', content: 'c', tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }),
    ).rejects.toMatchObject({ response: { code: 'VALIDATION_FAILED' } });
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('update without tags, or with unchanged legacy tags over the cap, succeeds and does not rewrite tags', async () => {
    const legacy = Array.from({ length: 25 }, (_, i) => `Legacy${i}`);
    repo.findOne.mockResolvedValue(createMockTodoItem({ tags: legacy }));

    await service.update(TEST_USER_ID, 'todo-1', { title: 'renamed' });
    await service.update(TEST_USER_ID, 'todo-1', { title: 'renamed', tags: [...legacy] });

    for (const call of repo.update.mock.calls) {
      expect(call[2]).not.toHaveProperty('tags');
    }
  });

  it('update with changed tags writes the normalized list; an invalid change writes nothing', async () => {
    repo.findOne.mockResolvedValue(createMockTodoItem({ tags: ['a'] }));

    await service.update(TEST_USER_ID, 'todo-1', { tags: ['B', 'b', ' C '] });
    expect(repo.update.mock.calls[0][2].tags).toEqual(['b', 'c']);

    repo.update.mockClear();
    await expect(service.update(TEST_USER_ID, 'todo-1', { tags: ['x'.repeat(51)] })).rejects.toMatchObject({
      response: { code: 'VALIDATION_FAILED' },
    });
    expect(repo.update).not.toHaveBeenCalled();
  });
});

describe('TodoItemsService legacy list enrichment (ALY-145.7, AC-16, D-04)', () => {
  const OWNER = 'owner-1';
  const SPEC = { state: 'ok', id: 'spec-1', key: 'ALY-145', title: 'A spec', status: 'in_progress', project_key: 'ALY' };
  const rowsOf = (n: number) =>
    Array.from({ length: n }, (_, i) => createMockTodoItem({ id: `todo-${i}`, user_id: OWNER, spec_id: i % 2 === 0 ? 'spec-1' : null }));

  function build() {
    const repo = createMockRepo();
    const checklist = { countsForTodos: jest.fn(async (_u: string, ids: string[]) => new Map(ids.map((id) => [id, { total: 3, done: 1 }]))), list: jest.fn() };
    const resolver = {
      resolveForRead: jest.fn(async () => new Map([['spec-1', SPEC]])),
      resolveForWrite: jest.fn(async () => SPEC),
    };
    const service = new TodoItemsService(repo as any, undefined, undefined, checklist as any, resolver as any);
    return { repo, checklist, resolver, service };
  }

  it.each([1, 50])('a page of %i rows costs one count query and one spec batch', async (n) => {
    const { repo, checklist, resolver, service } = build();
    repo.findAll.mockResolvedValue(rowsOf(n));
    const out: any[] = (await service.findAll(OWNER, {}, { userId: OWNER, tenantId: 't', teamIds: ['x'] })) as any;
    expect(out).toHaveLength(n);
    expect(checklist.countsForTodos).toHaveBeenCalledTimes(1);
    expect(checklist.countsForTodos).toHaveBeenCalledWith(OWNER, out.map((r) => r.id));
    expect(resolver.resolveForRead).toHaveBeenCalledTimes(1);
    expect(out[0]).toMatchObject({ checklist_total: 3, checklist_done: 1, spec: SPEC });
    expect(out[0]).not.toHaveProperty('spec_id');
    expect(out[n > 1 ? 1 : 0]).toHaveProperty('checklist_total', 3);
  });

  it('a todo without checklist rows reads 0/0', async () => {
    const { repo, checklist, service } = build();
    checklist.countsForTodos.mockResolvedValue(new Map());
    repo.findAll.mockResolvedValue(rowsOf(1));
    const [row]: any[] = (await service.findAll(OWNER)) as any;
    expect(row).toMatchObject({ checklist_total: 0, checklist_done: 0 });
  });

  it('spec filter: the key is resolved first and only its id reaches the repository', async () => {
    const { repo, resolver, service } = build();
    repo.findAll.mockResolvedValue([]);
    const ctx = { userId: OWNER, tenantId: 't', teamIds: ['x'] };
    await service.findAll(OWNER, { spec: 'ALY-145' }, ctx);
    expect(resolver.resolveForWrite).toHaveBeenCalledWith(ctx, 'ALY-145');
    expect(repo.findAll).toHaveBeenCalledWith(OWNER, { spec: 'ALY-145' }, 'spec-1');
  });

  it('spec filter: an unreadable spec rejects before any list query', async () => {
    const { repo, resolver, service } = build();
    resolver.resolveForWrite.mockRejectedValue(new Error('SPEC_NOT_FOUND_OR_UNREADABLE'));
    await expect(service.findAll(OWNER, { spec: 'ALY-9' })).rejects.toThrow('SPEC_NOT_FOUND_OR_UNREADABLE');
    expect(repo.findAll).not.toHaveBeenCalled();
  });

  it.each([
    ['create', (s: TodoItemsService) => s.create(OWNER, { title: 'x' } as any), 'create', 0],
    ['update', (s: TodoItemsService) => s.update(OWNER, 'todo-0', { title: 'y' } as any), 'update', 3],
    ['updateStatus', (s: TodoItemsService) => s.updateStatus(OWNER, 'todo-0', TodoStatus.IN_PROGRESS), 'updateStatus', 3],
    ['updatePriority', (s: TodoItemsService) => s.updatePriority(OWNER, 'todo-0', TodoPriority.HIGH), 'updatePriority', 3],
  ])('%s response carries the checklist counts (create without a query)', async (_n, call, method, total) => {
    const { repo, checklist, service } = build();
    repo.findOne.mockResolvedValue(rowsOf(1)[0]);
    (repo as any)[method].mockResolvedValue(rowsOf(1)[0]);
    const out: any = await call(service);
    expect(out).toMatchObject({ checklist_total: total, checklist_done: total === 0 ? 0 : 1 });
    expect(checklist.countsForTodos).toHaveBeenCalledTimes(total === 0 ? 0 : 1);
  });

  it('search, overdue and upcoming rows carry the counts too', async () => {
    const { repo, checklist, service } = build();
    repo.findAll.mockResolvedValue(rowsOf(2));
    for (const call of [() => service.search(OWNER, 'ab'), () => service.getOverdue(OWNER), () => service.getUpcoming(OWNER, 7)]) {
      const out: any[] = (await call()) as any;
      expect(out.every((r) => r.checklist_total === 3)).toBe(true);
    }
    expect(checklist.countsForTodos).toHaveBeenCalledTimes(3);
  });
});
