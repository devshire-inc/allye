import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { ActivityEventsRepository } from '../../../../../modules/activity-events/infrastructure/activity-events.repository.js';

const mockDb = {
  activityEvent: {
    create: jest.fn(),
    createMany: jest.fn(),
    findMany: jest.fn(),
  },
  epic: { findMany: jest.fn() },
  spec: { findMany: jest.fn() },
  task: { findMany: jest.fn() },
};

describe('ActivityEventsRepository', () => {
  let repository: ActivityEventsRepository;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ActivityEventsRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<ActivityEventsRepository>(ActivityEventsRepository);
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create a single activity event', async () => {
      const data = {
        tenant_id: 'tenant-1',
        team_id: 'team-1',
        entity_type: 'task',
        entity_id: 'wi-1',
        user_id: 'user-1',
        event_type: 'field_change',
        field: 'status',
        old_value: 'todo',
        new_value: 'in_progress',
      };

      const created = { id: 'event-1', ...data, created_at: new Date() };
      mockDb.activityEvent.create.mockResolvedValue(created);

      const result = await repository.create(data as any);

      expect(result).toEqual(created);
      expect(mockDb.activityEvent.create).toHaveBeenCalledWith({ data });
    });
  });

  // ─── createMany() ─────────────────────────────────────────────────────

  describe('createMany()', () => {
    it('should batch insert multiple activity events', async () => {
      const data = [
        {
          tenant_id: 'tenant-1',
          team_id: 'team-1',
          entity_type: 'task',
          entity_id: 'wi-1',
          user_id: 'user-1',
          event_type: 'field_change',
          field: 'status',
          old_value: 'todo',
          new_value: 'in_progress',
        },
        {
          tenant_id: 'tenant-1',
          team_id: 'team-1',
          entity_type: 'task',
          entity_id: 'wi-1',
          user_id: 'user-1',
          event_type: 'field_change',
          field: 'assignee_id',
          old_value: null,
          new_value: 'user-2',
        },
      ];

      mockDb.activityEvent.createMany.mockResolvedValue({ count: 2 });

      const result = await repository.createMany(data as any);

      expect(result).toEqual({ count: 2 });
      expect(mockDb.activityEvent.createMany).toHaveBeenCalledWith({ data });
    });
  });

  // ─── findByEntity() ───────────────────────────────────────────────────

  describe('findByEntity()', () => {
    it('should find events by entity with default pagination and include user', async () => {
      const events = [
        {
          id: 'event-1',
          entity_type: 'task',
          entity_id: 'wi-1',
          tenant_id: 'tenant-1',
          event_type: 'field_change',
          user: { id: 'user-1', name: 'John', email: 'john@test.com' },
          created_at: new Date('2026-01-15T10:00:00Z'),
        },
      ];

      mockDb.activityEvent.findMany.mockResolvedValue(events);

      const result = await repository.findByEntity(
        'task' as any,
        'wi-1',
        'tenant-1',
      );

      expect(result).toEqual(events);
      expect(mockDb.activityEvent.findMany).toHaveBeenCalledWith({
        where: {
          entity_type: 'task',
          entity_id: 'wi-1',
          tenant_id: 'tenant-1',
        },
        include: {
          user: {
            select: { id: true, name: true, email: true },
          },
        },
        orderBy: { created_at: 'desc' },
        take: 50,
        skip: 0,
      });
    });

    it('should apply eventTypes filter and custom pagination when provided', async () => {
      mockDb.activityEvent.findMany.mockResolvedValue([]);

      await repository.findByEntity(
        'task' as any,
        'wi-1',
        'tenant-1',
        {
          eventTypes: ['field_change', 'comment_added'] as any,
          limit: 20,
          offset: 10,
        },
      );

      expect(mockDb.activityEvent.findMany).toHaveBeenCalledWith({
        where: {
          entity_type: 'task',
          entity_id: 'wi-1',
          tenant_id: 'tenant-1',
          event_type: { in: ['field_change', 'comment_added'] },
        },
        include: {
          user: {
            select: { id: true, name: true, email: true },
          },
        },
        orderBy: { created_at: 'desc' },
        take: 20,
        skip: 10,
      });
    });
  });

  // ─── findRecentByTeam() ───────────────────────────────────────────────

  describe('findRecentByTeam()', () => {
    it('should find recent epic/spec/task events by team and tenant, include user, order desc, take limit', async () => {
      const events = [
        {
          id: 'event-1',
          entity_type: 'task',
          entity_id: 'wi-1',
          team_id: 'team-1',
          tenant_id: 'tenant-1',
          event_type: 'created',
          user: { id: 'user-1', name: 'John' },
          created_at: new Date('2026-05-01T10:00:00Z'),
        },
      ];

      mockDb.activityEvent.findMany.mockResolvedValue(events);

      const result = await repository.findRecentByTeam('team-1', 'tenant-1', {
        limit: 8,
      });

      expect(result).toEqual(events);
      expect(mockDb.activityEvent.findMany).toHaveBeenCalledWith({
        where: {
          team_id: 'team-1',
          team: { deleted_at: null },
          tenant_id: 'tenant-1',
          entity_type: { in: ['epic', 'spec', 'task'] },
        },
        include: {
          user: {
            select: { id: true, name: true },
          },
        },
        orderBy: { created_at: 'desc' },
        take: 8,
      });
    });
  });

  // ─── findItemSummaries() ──────────────────────────────────────────────

  describe('findItemSummaries()', () => {
    const select = {
      id: true,
      key: true,
      title: true,
      status: true,
      project: { select: { id: true, key: true } },
    };

    it('should query each Projects table by id and tenant', async () => {
      const task = { id: 't-1', key: 'ALY-T1', title: 'T', status: 'todo', project: { id: 'p-1', key: 'ALY' } };
      mockDb.epic.findMany.mockResolvedValue([]);
      mockDb.spec.findMany.mockResolvedValue([]);
      mockDb.task.findMany.mockResolvedValue([task]);

      const result = await repository.findItemSummaries('tenant-1', {
        epic: ['ep-1'],
        spec: ['s-1'],
        task: ['t-1'],
      });

      expect(result).toEqual({ epic: [], spec: [], task: [task] });
      expect(mockDb.epic.findMany).toHaveBeenCalledWith({ where: { id: { in: ['ep-1'] }, tenant_id: 'tenant-1', project: { deleted_at: null, team: { deleted_at: null } } }, select });
      expect(mockDb.spec.findMany).toHaveBeenCalledWith({ where: { id: { in: ['s-1'] }, tenant_id: 'tenant-1', project: { deleted_at: null, team: { deleted_at: null } } }, select });
      expect(mockDb.task.findMany).toHaveBeenCalledWith({ where: { id: { in: ['t-1'] }, tenant_id: 'tenant-1', project: { deleted_at: null, team: { deleted_at: null } } }, select });
    });

    it('should skip tables without ids', async () => {
      mockDb.task.findMany.mockResolvedValue([]);

      const result = await repository.findItemSummaries('tenant-1', { epic: [], spec: [], task: ['t-1'] });

      expect(result).toEqual({ epic: [], spec: [], task: [] });
      expect(mockDb.epic.findMany).not.toHaveBeenCalled();
      expect(mockDb.spec.findMany).not.toHaveBeenCalled();
    });
  });
});
