import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { TodoItemsRepository } from '../../../../../modules/todo-items/infrastructure/todo-items.repository.js';
import { TodoStatus, TodoPriority } from '../../../../../modules/todo-items/dto/create-todo-item.dto.js';

const TEST_USER_ID = 'user-abc-123';

const createMockTodoItem = (overrides: Record<string, any> = {}) => ({
  id: 'todo-1',
  user_id: TEST_USER_ID,
  title: 'Buy groceries',
  content: 'Milk, eggs, bread',
  status: TodoStatus.PENDING,
  priority: TodoPriority.MEDIUM,
  category: null,
  tags: [],
  due_date: null,
  completed_at: null,
  created_at: new Date('2026-01-10T10:00:00Z'),
  updated_at: new Date('2026-01-10T10:00:00Z'),
  ...overrides,
});

describe('TodoItemsRepository', () => {
  let repository: TodoItemsRepository;
  let prisma: {
    todoItem: {
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
      count: jest.Mock;
      aggregate: jest.Mock;
    };
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      todoItem: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        count: jest.fn(),
        aggregate: jest.fn().mockResolvedValue({ _count: { _all: 0 }, _max: { position: null } }),
      },
    } as any;
    prisma.$executeRaw = jest.fn().mockResolvedValue(0);
    prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TodoItemsRepository,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    repository = module.get<TodoItemsRepository>(TodoItemsRepository);
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create a todo item with dueDate converted to Date', async () => {
      const dto = {
        title: 'Deploy v2',
        content: 'Release notes ready',
        status: TodoStatus.PENDING,
        priority: TodoPriority.HIGH,
        category: 'work',
        tags: ['release'],
        dueDate: '2026-03-20T12:00:00Z',
      };
      const created = createMockTodoItem({ title: dto.title });
      prisma.todoItem.create.mockResolvedValue(created);

      const result = await repository.create(TEST_USER_ID, dto as any);

      expect(result).toEqual(created);
      expect(prisma.todoItem.create).toHaveBeenCalledWith({
        data: {
          title: 'Deploy v2',
          content: 'Release notes ready',
          status: TodoStatus.PENDING,
          priority: TodoPriority.HIGH,
          category: 'work',
          tags: ['release'],
          user_id: TEST_USER_ID,
          due_date: new Date('2026-03-20T12:00:00Z'),
          // 12:00Z can be the midnight of UTC-12: derived one day late, documented (D-04)
          scheduled_for: new Date('2026-03-21T00:00:00.000Z'),
          closed_at: null,
          completed_at: null,
          position: 65536,
        },
      });
    });

    it('should set due_date to null when dueDate is not provided', async () => {
      const dto = {
        title: 'Quick task',
        content: 'No deadline',
      };
      prisma.todoItem.create.mockResolvedValue(createMockTodoItem());

      await repository.create(TEST_USER_ID, dto as any);

      expect(prisma.todoItem.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          user_id: TEST_USER_ID,
          due_date: null,
        }),
      });
    });
  });

  // ─── findAll() ─────────────────────────────────────────────────────────

  describe('findAll()', () => {
    it('should return items for user with default pagination', async () => {
      const items = [createMockTodoItem()];
      prisma.todoItem.findMany.mockResolvedValue(items);

      const result = await repository.findAll(TEST_USER_ID);

      expect(result).toEqual(items);
      expect(prisma.todoItem.findMany).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
        orderBy: [
          { priority: 'desc' },
          { due_date: 'asc' },
          { created_at: 'desc' },
          { position: { sort: 'asc', nulls: 'last' } },
          { id: 'asc' },
        ],
        take: 100,
        skip: 0,
      });
    });

    it('should apply a single status filter directly', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      await repository.findAll(TEST_USER_ID, {
        status: [TodoStatus.PENDING],
      });

      expect(prisma.todoItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            user_id: TEST_USER_ID,
            status: TodoStatus.PENDING,
          }),
        }),
      );
    });

    it('should apply multiple status filter with "in" operator', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      await repository.findAll(TEST_USER_ID, {
        status: [TodoStatus.PENDING, TodoStatus.IN_PROGRESS],
      });

      expect(prisma.todoItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: [TodoStatus.PENDING, TodoStatus.IN_PROGRESS] },
          }),
        }),
      );
    });

    it('should apply search filter with OR condition on title and content', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      await repository.findAll(TEST_USER_ID, { search: 'deploy' });

      expect(prisma.todoItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [
              { title: { contains: 'deploy', mode: 'insensitive' } },
              { content: { contains: 'deploy', mode: 'insensitive' } },
            ],
          }),
        }),
      );
    });

    it('should apply overdue filter with AND condition', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      await repository.findAll(TEST_USER_ID, { overdue: 'true' });

      const call = prisma.todoItem.findMany.mock.calls[0][0];
      expect(call.where.AND).toEqual([
        { due_date: { lt: expect.any(Date) } },
        { status: { not: TodoStatus.COMPLETED } },
      ]);
    });

    it('should apply priority filter', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      await repository.findAll(TEST_USER_ID, {
        priority: TodoPriority.URGENT,
      });

      expect(prisma.todoItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            priority: TodoPriority.URGENT,
          }),
        }),
      );
    });

    it('should apply tags filter with hasSome operator', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      await repository.findAll(TEST_USER_ID, {
        tags: ['urgent', 'frontend'],
      });

      expect(prisma.todoItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tags: { hasSome: ['urgent', 'frontend'] },
          }),
        }),
      );
    });

    it('matches a tag filter case-insensitively: the input and its lower-case form (D-14)', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      await repository.findAll(TEST_USER_ID, { tags: ['MCP', 'api'] });

      expect(prisma.todoItem.findMany.mock.calls[0][0].where.tags).toEqual({ hasSome: ['MCP', 'api', 'mcp'] });
    });

    it('should apply custom pagination', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      await repository.findAll(TEST_USER_ID, { limit: 25, offset: 50 });

      expect(prisma.todoItem.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 25,
          skip: 50,
        }),
      );
    });
  });

  // ─── findOne() ─────────────────────────────────────────────────────────

  describe('findOne()', () => {
    it('should find item by id and userId', async () => {
      const item = createMockTodoItem();
      prisma.todoItem.findFirst.mockResolvedValue(item);

      const result = await repository.findOne(TEST_USER_ID, 'todo-1');

      expect(result).toEqual(item);
      expect(prisma.todoItem.findFirst).toHaveBeenCalledWith({
        where: { id: 'todo-1', user_id: TEST_USER_ID },
      });
    });

    it('should return null when item is not found', async () => {
      prisma.todoItem.findFirst.mockResolvedValue(null);

      const result = await repository.findOne(TEST_USER_ID, 'nonexistent');

      expect(result).toBeNull();
    });
  });

  // ─── update() ──────────────────────────────────────────────────────────

  describe('update()', () => {
    it('should set completed_at when status changes to COMPLETED', async () => {
      const updated = createMockTodoItem({ status: TodoStatus.COMPLETED });
      prisma.todoItem.update.mockResolvedValue(updated);

      await repository.update(TEST_USER_ID, 'todo-1', {
        status: TodoStatus.COMPLETED,
      } as any);

      const call = prisma.todoItem.update.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'todo-1', user_id: TEST_USER_ID });
      expect(call.data.status).toBe(TodoStatus.COMPLETED);
      expect(call.data.completed_at).toBeInstanceOf(Date);
      expect(call.data.updated_at).toBeInstanceOf(Date);
    });

    it('should clear completed_at when status changes away from COMPLETED', async () => {
      const updated = createMockTodoItem({ status: TodoStatus.IN_PROGRESS });
      prisma.todoItem.update.mockResolvedValue(updated);

      await repository.update(TEST_USER_ID, 'todo-1', {
        status: TodoStatus.IN_PROGRESS,
      } as any);

      const call = prisma.todoItem.update.mock.calls[0][0];
      expect(call.data.status).toBe(TodoStatus.IN_PROGRESS);
      expect(call.data.completed_at).toBeNull();
    });

    it('should convert dueDate string to Date object', async () => {
      prisma.todoItem.update.mockResolvedValue(createMockTodoItem());

      await repository.update(TEST_USER_ID, 'todo-1', {
        dueDate: '2026-04-01T09:00:00Z',
      } as any);

      const call = prisma.todoItem.update.mock.calls[0][0];
      expect(call.data.due_date).toEqual(new Date('2026-04-01T09:00:00Z'));
    });

    it('should not include due_date when dueDate is not in the DTO', async () => {
      prisma.todoItem.update.mockResolvedValue(createMockTodoItem());

      await repository.update(TEST_USER_ID, 'todo-1', {
        title: 'Updated title',
      } as any);

      const call = prisma.todoItem.update.mock.calls[0][0];
      expect(call.data.title).toBe('Updated title');
      expect(call.data).not.toHaveProperty('due_date');
    });
  });

  // ─── updateStatus() ───────────────────────────────────────────────────

  describe('updateStatus()', () => {
    it('should set completed_at for COMPLETED status', async () => {
      const updated = createMockTodoItem({ status: TodoStatus.COMPLETED });
      prisma.todoItem.update.mockResolvedValue(updated);

      const result = await repository.updateStatus(
        TEST_USER_ID,
        'todo-1',
        TodoStatus.COMPLETED,
      );

      expect(result).toEqual(updated);
      const call = prisma.todoItem.update.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'todo-1', user_id: TEST_USER_ID });
      expect(call.data.status).toBe(TodoStatus.COMPLETED);
      expect(call.data.completed_at).toBeInstanceOf(Date);
      expect(call.data.updated_at).toBeInstanceOf(Date);
    });

    it('should clear completed_at for non-COMPLETED status', async () => {
      const updated = createMockTodoItem({ status: TodoStatus.PENDING });
      prisma.todoItem.update.mockResolvedValue(updated);

      await repository.updateStatus(
        TEST_USER_ID,
        'todo-1',
        TodoStatus.PENDING,
      );

      const call = prisma.todoItem.update.mock.calls[0][0];
      expect(call.data.status).toBe(TodoStatus.PENDING);
      expect(call.data.completed_at).toBeNull();
    });
  });

  // ─── updatePriority() ─────────────────────────────────────────────────

  describe('updatePriority()', () => {
    it('should update priority with updated_at timestamp', async () => {
      const updated = createMockTodoItem({ priority: TodoPriority.URGENT });
      prisma.todoItem.update.mockResolvedValue(updated);

      const result = await repository.updatePriority(
        TEST_USER_ID,
        'todo-1',
        TodoPriority.URGENT,
      );

      expect(result).toEqual(updated);
      expect(prisma.todoItem.update).toHaveBeenCalledWith({
        where: { id: 'todo-1', user_id: TEST_USER_ID },
        data: {
          priority: TodoPriority.URGENT,
          updated_at: expect.any(Date),
        },
      });
    });
  });

  // ─── remove() ──────────────────────────────────────────────────────────

  describe('remove()', () => {
    it('should delete by id and userId', async () => {
      prisma.todoItem.delete.mockResolvedValue(createMockTodoItem());

      await repository.remove(TEST_USER_ID, 'todo-1');

      expect(prisma.todoItem.delete).toHaveBeenCalledWith({
        where: { id: 'todo-1', user_id: TEST_USER_ID },
      });
    });
  });

  // ─── getStats() ────────────────────────────────────────────────────────

  describe('getStats()', () => {
    it('should return aggregated stats with completionRate', async () => {
      prisma.todoItem.count
        .mockResolvedValueOnce(20)  // total
        .mockResolvedValueOnce(8)   // pending
        .mockResolvedValueOnce(4)   // inProgress
        .mockResolvedValueOnce(6)   // completed
        .mockResolvedValueOnce(2)   // cancelled
        .mockResolvedValueOnce(3);  // overdue

      const result = await repository.getStats(TEST_USER_ID);

      expect(result).toEqual({
        total: 20,
        pending: 8,
        inProgress: 4,
        completed: 6,
        cancelled: 2,
        overdue: 3,
        completionRate: 30,
      });

      // Verify count was called 6 times with correct where clauses
      expect(prisma.todoItem.count).toHaveBeenCalledTimes(6);
      expect(prisma.todoItem.count).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
      });
      expect(prisma.todoItem.count).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, status: TodoStatus.PENDING },
      });
      expect(prisma.todoItem.count).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, status: TodoStatus.IN_PROGRESS },
      });
      expect(prisma.todoItem.count).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, status: TodoStatus.COMPLETED },
      });
      expect(prisma.todoItem.count).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, status: TodoStatus.CANCELLED },
      });
      expect(prisma.todoItem.count).toHaveBeenCalledWith({
        where: {
          user_id: TEST_USER_ID,
          due_date: { lt: expect.any(Date) },
          status: { not: TodoStatus.COMPLETED },
        },
      });
    });

    it('should return 0 completionRate when total is 0', async () => {
      prisma.todoItem.count.mockResolvedValue(0);

      const result = await repository.getStats(TEST_USER_ID);

      expect(result.completionRate).toBe(0);
      expect(result.total).toBe(0);
    });
  });

  // ─── getCategories() ──────────────────────────────────────────────────

  describe('getCategories()', () => {
    it('should return distinct non-null categories', async () => {
      prisma.todoItem.findMany.mockResolvedValue([
        { category: 'work' },
        { category: 'personal' },
        { category: 'health' },
      ]);

      const result = await repository.getCategories(TEST_USER_ID);

      expect(result).toEqual(['work', 'personal', 'health']);
      expect(prisma.todoItem.findMany).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, category: { not: null } },
        select: { category: true },
        distinct: ['category'],
      });
    });

    it('should return empty array when no categories exist', async () => {
      prisma.todoItem.findMany.mockResolvedValue([]);

      const result = await repository.getCategories(TEST_USER_ID);

      expect(result).toEqual([]);
    });
  });

  // ─── getTags() ─────────────────────────────────────────────────────────

  describe('getTags()', () => {
    it('should return unique sorted tags across all items', async () => {
      prisma.todoItem.findMany.mockResolvedValue([
        { tags: ['frontend', 'bug'] },
        { tags: ['backend', 'bug'] },
        { tags: ['frontend', 'urgent'] },
      ]);

      const result = await repository.getTags(TEST_USER_ID);

      expect(result).toEqual(['backend', 'bug', 'frontend', 'urgent']);
      expect(prisma.todoItem.findMany).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
        select: { tags: true },
      });
    });

    it('should return empty array when no items have tags', async () => {
      prisma.todoItem.findMany.mockResolvedValue([
        { tags: [] },
        { tags: [] },
      ]);

      const result = await repository.getTags(TEST_USER_ID);

      expect(result).toEqual([]);
    });
  });
});

describe('TodoItemsRepository status columns (ALY-144.5)', () => {
  let repository: TodoItemsRepository;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      todoItem: { create: jest.fn(), update: jest.fn(), aggregate: jest.fn().mockResolvedValue({ _count: { _all: 0 }, _max: { position: null } }) },
      $executeRaw: jest.fn().mockResolvedValue(0),
    };
    prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
    const module: TestingModule = await Test.createTestingModule({
      providers: [TodoItemsRepository, { provide: PrismaService, useValue: prisma }],
    }).compile();
    repository = module.get(TodoItemsRepository);
  });

  const closedAt = new Date('2026-10-18T09:00:00Z');

  it('writes the resolved status columns on updateStatus, scoped to the owner', async () => {
    await repository.updateStatus(TEST_USER_ID, 'todo-1', TodoStatus.CANCELLED, { closed_at: closedAt, completed_at: null });
    expect(prisma.todoItem.update).toHaveBeenCalledWith({
      where: { id: 'todo-1', user_id: TEST_USER_ID },
      data: { status: TodoStatus.CANCELLED, closed_at: closedAt, completed_at: null, updated_at: expect.any(Date) },
    });
  });

  it('writes the resolved status columns on update and none when the request has no status', async () => {
    await repository.update(TEST_USER_ID, 'todo-1', { status: TodoStatus.COMPLETED }, {}, { closed_at: closedAt, completed_at: closedAt });
    expect(prisma.todoItem.update.mock.calls[0][0].data).toMatchObject({ status: TodoStatus.COMPLETED, closed_at: closedAt, completed_at: closedAt });

    await repository.update(TEST_USER_ID, 'todo-1', { title: 'renamed' }, {}, {});
    const data = prisma.todoItem.update.mock.calls[1][0].data;
    expect(data).not.toHaveProperty('closed_at');
    expect(data).not.toHaveProperty('completed_at');
  });

  it('create writes the closed columns of a todo created closed', async () => {
    await repository.create(TEST_USER_ID, { title: 't', content: 'c', status: TodoStatus.COMPLETED }, {}, { closed_at: closedAt, completed_at: closedAt });
    expect(prisma.todoItem.create.mock.calls[0][0].data).toMatchObject({ user_id: TEST_USER_ID, closed_at: closedAt, completed_at: closedAt });
  });

  it('without service-resolved columns it still closes a completed todo (direct repository use)', async () => {
    await repository.updateStatus(TEST_USER_ID, 'todo-1', TodoStatus.COMPLETED);
    expect(prisma.todoItem.update.mock.calls[0][0].data).toMatchObject({ closed_at: expect.any(Date), completed_at: expect.any(Date) });
  });
});

describe('TodoItemsRepository append position and cap (ALY-144.6, BR-05, BR-08, AC-12, AC-14)', () => {
  let repository: TodoItemsRepository;
  let prisma: any;

  beforeEach(async () => {
    prisma = {
      todoItem: { create: jest.fn(async (a: any) => a.data), aggregate: jest.fn() },
      $executeRaw: jest.fn().mockResolvedValue(0),
    };
    prisma.$transaction = jest.fn(async (cb: (tx: unknown) => unknown) => cb(prisma));
    const module: TestingModule = await Test.createTestingModule({
      providers: [TodoItemsRepository, { provide: PrismaService, useValue: prisma }],
    }).compile();
    repository = module.get(TodoItemsRepository);
  });

  const owned = (count: number, max: number | null) =>
    prisma.todoItem.aggregate.mockResolvedValue({ _count: { _all: count }, _max: { position: max } });

  it('takes the per-user advisory lock before it counts, inside one transaction', async () => {
    owned(0, null);
    await repository.create(TEST_USER_ID, { title: 't', content: 'c' });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const lockCall = prisma.$executeRaw.mock.calls[0];
    expect(lockCall[0].join('?')).toContain('pg_advisory_xact_lock(hashtextextended(');
    expect(lockCall[1]).toBe(TEST_USER_ID);
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.todoItem.aggregate.mock.invocationCallOrder[0]);
    expect(prisma.todoItem.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: { user_id: TEST_USER_ID } }));
  });

  it('appends after the owner maximum with a gap of 65536, first todo at 65536', async () => {
    owned(0, null);
    await repository.create(TEST_USER_ID, { title: 'first', content: 'c' });
    owned(3, 196608);
    await repository.create(TEST_USER_ID, { title: 'fourth', content: 'c' });

    expect(prisma.todoItem.create.mock.calls[0][0].data.position).toBe(65536);
    expect(prisma.todoItem.create.mock.calls[1][0].data.position).toBe(262144);
  });

  it('numbers after a NULL-only (not backfilled) owner as the first todo', async () => {
    owned(5, null); // five legacy rows, none numbered yet
    await repository.create(TEST_USER_ID, { title: 't', content: 'c' });
    expect(prisma.todoItem.create.mock.calls[0][0].data.position).toBe(65536);
  });

  it('allows the 10000th todo and rejects the 10001st with TODO_LIMIT_REACHED, writing nothing', async () => {
    owned(9999, 1000);
    await expect(repository.create(TEST_USER_ID, { title: 't', content: 'c' })).resolves.toBeDefined();

    prisma.todoItem.create.mockClear();
    owned(10000, 1000);
    await expect(repository.create(TEST_USER_ID, { title: 't', content: 'c' })).rejects.toMatchObject({
      code: 'TODO_LIMIT_REACHED',
      message: 'You reached the limit of 10000 todos. Delete completed todos to add more.',
    });
    expect(prisma.todoItem.create).not.toHaveBeenCalled();
  });

  it('renumbers the owner rows inside the lock when the append would pass 2,000,000,000', async () => {
    owned(300, 1_999_990_000);
    await repository.create(TEST_USER_ID, { title: 't', content: 'c' });

    const renumber = prisma.$executeRaw.mock.calls[1];
    expect(renumber[0].join('?')).toContain('row_number() OVER');
    expect(renumber.slice(1)).toEqual([65536, TEST_USER_ID, TEST_USER_ID]);
    expect(prisma.todoItem.create.mock.calls[0][0].data.position).toBe(301 * 65536);
  });
});
