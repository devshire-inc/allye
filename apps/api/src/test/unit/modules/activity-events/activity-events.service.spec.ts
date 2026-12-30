import { Test, TestingModule } from '@nestjs/testing';
import { ActivityEventsService } from '../../../../modules/activity-events/activity-events.service.js';
import { ActivityEventsRepository } from '../../../../modules/activity-events/infrastructure/activity-events.repository.js';
import { EventsService } from '../../../../modules/events/events.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { ClientModule, ModuleAction } from '@prisma/client';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { ProjectsRequestContext } from '../../../../modules/projects/shared/projects-request-context.js';
import { createMockProject } from '../../../factories.js';

// Mock LoggerService static methods
jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

// Mock crypto.randomUUID
jest.mock('crypto', () => ({
  ...jest.requireActual('crypto'),
  randomUUID: () => 'batch-uuid-1',
}));

describe('ActivityEventsService', () => {
  let service: ActivityEventsService;
  let mockRepository: Record<string, jest.Mock>;
  let mockEventsService: Record<string, jest.Mock>;

  const tenantId = 'tenant-1';
  const teamId = 'team-1';
  const entityId = 'entity-1';
  const userId = 'user-1';
  const ctx = (overrides: Partial<ProjectsRequestContext> = {}): ProjectsRequestContext => ({
    tenantId,
    userId,
    teamId,
    teamIds: [teamId],
    source: 'web',
    ...overrides,
  });
  let prisma: Record<string, any>;
  let grants: Set<string>;
  beforeEach(async () => {
    // Every project target lives in a project of teamId.
    const target = () => jest.fn(async () => ({ project: createMockProject({ team_id: teamId }) }));
    prisma = {
      project: { findFirst: jest.fn(async () => createMockProject({ team_id: teamId })) },
      epic: { findFirst: target() },
      spec: { findFirst: target() },
      task: { findFirst: target() },
    };
    grants = new Set([`${ClientModule.projects}:${ModuleAction.select}`]);
    const permissions = new PermissionsService({} as any);
    jest
      .spyOn(permissions, 'hasPermission')
      .mockImplementation(async (_u: string, _t: string, m: ClientModule, a: ModuleAction) => grants.has(`${m}:${a}`));

    mockRepository = {
      findByEntity: jest.fn(),
      findRecentByTeam: jest.fn(),
      findItemSummaries: jest.fn(),
      create: jest.fn(),
      createMany: jest.fn(),
    };

    mockEventsService = {
      emitEvent: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ActivityEventsService,
        { provide: ActivityEventsRepository, useValue: mockRepository },
        { provide: EventsService, useValue: mockEventsService },
        { provide: ProjectAccessService, useValue: new ProjectAccessService(prisma as any, permissions) },
      ],
    }).compile();

    service = module.get<ActivityEventsService>(ActivityEventsService);
  });

  describe('getActivity', () => {
    it('should delegate to repository with default limit and offset', async () => {
      const filter = { entity_type: 'task', entity_id: entityId } as any;
      mockRepository.findByEntity.mockResolvedValue([]);
      await service.getActivity(filter, ctx());
      expect(mockRepository.findByEntity).toHaveBeenCalledWith(
        'task',
        entityId,
        tenantId,
        { eventTypes: undefined, limit: 50, offset: 0 },
      );
    });

    it('should filter by comment event types when filter is "comments"', async () => {
      const filter = { entity_type: 'task', entity_id: entityId, filter: 'comments' } as any;
      mockRepository.findByEntity.mockResolvedValue([]);
      await service.getActivity(filter, ctx());
      const call = mockRepository.findByEntity.mock.calls[0];
      expect(call[3].eventTypes).toEqual([
        'comment_added',
        'comment_updated',
        'comment_deleted',
      ]);
    });

    it('should exclude comment events when filter is "changes"', async () => {
      const filter = { entity_type: 'task', entity_id: entityId, filter: 'changes' } as any;
      mockRepository.findByEntity.mockResolvedValue([]);
      await service.getActivity(filter, ctx());
      const call = mockRepository.findByEntity.mock.calls[0];
      expect(call[3].eventTypes).not.toContain('comment_added');
      expect(call[3].eventTypes).not.toContain('comment_updated');
      expect(call[3].eventTypes).not.toContain('comment_deleted');
    });

    it('should use provided limit and offset', async () => {
      const filter = { entity_type: 'task', entity_id: entityId, limit: 10, offset: 20 } as any;
      mockRepository.findByEntity.mockResolvedValue([]);
      await service.getActivity(filter, ctx());
      const call = mockRepository.findByEntity.mock.calls[0];
      expect(call[3].limit).toBe(10);
      expect(call[3].offset).toBe(20);
    });

    it('should pass event_types from filter', async () => {
      const filter = {
        entity_type: 'task',
        entity_id: entityId,
        event_types: ['created', 'deleted'],
      } as any;
      mockRepository.findByEntity.mockResolvedValue([]);
      await service.getActivity(filter, ctx());
      const call = mockRepository.findByEntity.mock.calls[0];
      expect(call[3].eventTypes).toEqual(['created', 'deleted']);
    });
  });

  describe('getRecentTeamActivity', () => {
    const emptySummaries = { epic: [], spec: [], task: [] };
    const event = (id: string, entity_type: string, entity_id: string, extra: Record<string, unknown> = {}) => ({
      id,
      entity_type,
      entity_id,
      event_type: 'created',
      created_at: new Date('2026-05-01T10:00:00Z'),
      user: { id: 'u1', name: 'Ann' },
      ...extra,
    });

    describe('membership (ALY-15 AC-07)', () => {
      it('returns an empty list for a team_id the caller is not in, without querying', async () => {
        mockRepository.findRecentByTeam.mockResolvedValue([event('e1', 'spec', 's1')]);
        expect(await service.getRecentTeamActivity('team-3', tenantId, 8, [teamId])).toEqual([]);
        expect(await service.getRecentTeamActivity('team-3', tenantId, 8, [])).toEqual([]);
        expect(mockRepository.findRecentByTeam).not.toHaveBeenCalled();
      });
    });

    it('should call repository with team, tenant and limit', async () => {
      mockRepository.findRecentByTeam.mockResolvedValue([]);

      await service.getRecentTeamActivity(teamId, tenantId, 8, [teamId]);

      expect(mockRepository.findRecentByTeam).toHaveBeenCalledWith(
        teamId,
        tenantId,
        { limit: 8 },
      );
    });

    it('should not load items when there are no events', async () => {
      mockRepository.findRecentByTeam.mockResolvedValue([]);

      const result = await service.getRecentTeamActivity(teamId, tenantId, 8, [teamId]);

      expect(mockRepository.findItemSummaries).not.toHaveBeenCalled();
      expect(result).toEqual([]);
    });

    it('should load unique ids per entity type scoped by tenant', async () => {
      mockRepository.findRecentByTeam.mockResolvedValue([
        event('e1', 'task', 't-1'),
        event('e2', 'task', 't-1', { event_type: 'field_changed' }),
        event('e3', 'spec', 's-1'),
        event('e4', 'epic', 'ep-1', { user: null }),
      ]);
      mockRepository.findItemSummaries.mockResolvedValue(emptySummaries);

      await service.getRecentTeamActivity(teamId, tenantId, 8, [teamId]);

      expect(mockRepository.findItemSummaries).toHaveBeenCalledWith(tenantId, {
        epic: ['ep-1'],
        spec: ['s-1'],
        task: ['t-1'],
      });
    });

    it('should merge item data with title, key, status and project key', async () => {
      const createdAt = new Date('2026-05-01T10:00:00Z');
      mockRepository.findRecentByTeam.mockResolvedValue([
        event('e1', 'task', 't-1', { created_at: createdAt }),
        event('e2', 'spec', 's-1', { created_at: createdAt }),
      ]);
      mockRepository.findItemSummaries.mockResolvedValue({
        epic: [],
        spec: [{ id: 's-1', key: 'ALY-S2', title: 'Spec two', status: 'in_review', project: { id: 'p-1', key: 'ALY' } }],
        task: [{ id: 't-1', key: 'ALY-T1', title: 'Task one', status: 'done', project: { id: 'p-1', key: 'ALY' } }],
      });

      const result = await service.getRecentTeamActivity(teamId, tenantId, 8, [teamId]);

      expect(result).toEqual([
        {
          id: 'e1',
          created_at: createdAt,
          event_type: 'created',
          user: { id: 'u1', name: 'Ann' },
          item: {
            id: 't-1',
            key: 'ALY-T1',
            title: 'Task one',
            item_type: 'task',
            status: 'done',
            status_category: 'done',
            project_id: 'p-1',
            project_key: 'ALY',
          },
        },
        {
          id: 'e2',
          created_at: createdAt,
          event_type: 'created',
          user: { id: 'u1', name: 'Ann' },
          item: {
            id: 's-1',
            key: 'ALY-S2',
            title: 'Spec two',
            item_type: 'spec',
            status: 'in_review',
            status_category: 'in_review',
            project_id: 'p-1',
            project_key: 'ALY',
          },
        },
      ]);
    });

    it('should not match an item of another entity type with the same id', async () => {
      mockRepository.findRecentByTeam.mockResolvedValue([event('e1', 'epic', 'same-id')]);
      mockRepository.findItemSummaries.mockResolvedValue({
        ...emptySummaries,
        task: [{ id: 'same-id', key: 'ALY-T1', title: 'Task', status: 'todo', project: { id: 'p-1', key: 'ALY' } }],
      });

      const result = await service.getRecentTeamActivity(teamId, tenantId, 8, [teamId]);

      expect(result[0].item).toBeNull();
    });

    it('should set item to null when the item is not found', async () => {
      mockRepository.findRecentByTeam.mockResolvedValue([
        event('e1', 'task', 't-missing', { event_type: 'deleted', user: null }),
      ]);
      mockRepository.findItemSummaries.mockResolvedValue(emptySummaries);

      const result = await service.getRecentTeamActivity(teamId, tenantId, 8, [teamId]);

      expect(result[0].item).toBeNull();
      expect(result[0].user).toBeNull();
    });
  });

  describe('recordCreated', () => {
    it('should create event and emit SSE', async () => {
      mockRepository.create.mockResolvedValue(undefined);
      await service.recordCreated({
        tenantId, teamId, entityType: 'task' as any, entityId, userId,
      });
      expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        entity_type: 'task',
        entity_id: entityId,
        event_type: 'created',
      }));
      expect(mockEventsService.emitEvent).toHaveBeenCalledWith(
        tenantId, teamId, 'activity-event.created',
        expect.objectContaining({ entity_id: entityId, event_type: 'created' }),
      );
    });

    it('should pass metadata when provided', async () => {
      mockRepository.create.mockResolvedValue(undefined);
      await service.recordCreated({
        tenantId, teamId, entityType: 'task' as any, entityId, userId,
        metadata: { title: 'New Item' },
      });
      expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        metadata: { title: 'New Item' },
      }));
    });

    it('should swallow errors and log them', async () => {
      mockRepository.create.mockRejectedValue(new Error('DB error'));
      // Should not throw
      await service.recordCreated({
        tenantId, teamId, entityType: 'task' as any, entityId, userId,
      });
      expect(LoggerService.logError).toHaveBeenCalledWith(
        'Failed to record activity event (created)',
        expect.any(Object),
      );
    });
  });

  describe('recordChanges', () => {
    it('should do nothing when changes array is empty', async () => {
      await service.recordChanges({
        tenantId, teamId, entityType: 'task' as any, entityId, userId,
        changes: [],
      });
      expect(mockRepository.createMany).not.toHaveBeenCalled();
    });

    it('should create batch events with a batch_id', async () => {
      mockRepository.createMany.mockResolvedValue(undefined);
      const changes = [
        { event_type: 'field_changed' as any, field: 'title', old_value: 'Old', new_value: 'New' },
        { event_type: 'field_changed' as any, field: 'status', old_value: 'todo', new_value: 'done' },
      ];
      await service.recordChanges({
        tenantId, teamId, entityType: 'task' as any, entityId, userId, changes,
      });
      expect(mockRepository.createMany).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            batch_id: 'batch-uuid-1',
            field: 'title',
            old_value: 'Old',
            new_value: 'New',
          }),
          expect.objectContaining({
            batch_id: 'batch-uuid-1',
            field: 'status',
          }),
        ]),
      );
      expect(mockEventsService.emitEvent).toHaveBeenCalledWith(
        tenantId, teamId, 'activity-event.created',
        expect.objectContaining({ batch_id: 'batch-uuid-1', changes_count: 2 }),
      );
    });

    it('should swallow errors and log them', async () => {
      mockRepository.createMany.mockRejectedValue(new Error('DB error'));
      await service.recordChanges({
        tenantId, teamId, entityType: 'task' as any, entityId, userId,
        changes: [{ event_type: 'field_changed' as any }],
      });
      expect(LoggerService.logError).toHaveBeenCalledWith(
        'Failed to record activity events (changes)',
        expect.any(Object),
      );
    });
  });

  describe('recordDeleted', () => {
    it('should create deleted event and emit SSE', async () => {
      mockRepository.create.mockResolvedValue(undefined);
      await service.recordDeleted({
        tenantId, teamId, entityType: 'task' as any, entityId, userId,
      });
      expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        event_type: 'deleted',
        entity_id: entityId,
      }));
      expect(mockEventsService.emitEvent).toHaveBeenCalled();
    });

    it('should swallow errors and log them', async () => {
      mockRepository.create.mockRejectedValue(new Error('DB error'));
      await service.recordDeleted({
        tenantId, teamId, entityType: 'task' as any, entityId, userId,
      });
      expect(LoggerService.logError).toHaveBeenCalled();
    });
  });
  describe('getActivity read access (ALY-15 BR-03 / AC-05)', () => {
    const TARGETS = ['project', 'epic', 'spec', 'task'] as const;
    const NOT_FOUND = { project: 'PROJECT_NOT_FOUND', epic: 'EPIC_NOT_FOUND', spec: 'SPEC_NOT_FOUND', task: 'TASK_NOT_FOUND' };
    const filter = (entity_type: string) => ({ entity_type, entity_id: entityId }) as any;
    const outsider = () => ctx({ teamId: 'team-c', teamIds: ['team-c'] });
    const error = (p: Promise<unknown>) => p.then(() => null, (e) => e);
    beforeEach(() => mockRepository.findByEntity.mockResolvedValue([]));

    it.each(TARGETS)('%s: a non-member without manage gets the target 404, identical to a missing target', async (type) => {
      const denied = await error(service.getActivity(filter(type), outsider()));
      prisma[type].findFirst.mockResolvedValue(null);
      const missing = await error(service.getActivity(filter(type), outsider()));
      expect(denied.getStatus()).toBe(404);
      expect(denied.getResponse()).toEqual(missing.getResponse());
      expect(denied.getResponse()).toMatchObject({ code: NOT_FOUND[type], details: { id: entityId } });
      expect(JSON.stringify(denied.getResponse())).not.toContain(teamId);
      expect(mockRepository.findByEntity).not.toHaveBeenCalled();
    });

    it.each(TARGETS)('%s: a member and a manager get the events', async (type) => {
      await expect(service.getActivity(filter(type), ctx({ teamIds: ['team-x', teamId] }))).resolves.toEqual([]);
      grants.add(`${ClientModule.projects}:${ModuleAction.manage}`);
      await expect(service.getActivity(filter(type), outsider())).resolves.toEqual([]);
    });

    it('ALY-62 AC-12: document activity is a 400 VALIDATION_FAILED before any read', async () => {
      const e = await error(service.getActivity(filter('document'), outsider()));
      expect(e.getStatus()).toBe(400);
      expect(e.getResponse()).toMatchObject({
        code: 'VALIDATION_FAILED',
        message: 'Validation failed: entity_type must be one of the following values: epic, spec, task, project',
        details: { fields: [expect.objectContaining({ field: 'entity_type' })] },
      });
      expect(JSON.stringify(e.getResponse())).not.toContain('document');
      expect(mockRepository.findByEntity).not.toHaveBeenCalled();
      expect(prisma.project.findFirst).not.toHaveBeenCalled();
    });
  });
});
