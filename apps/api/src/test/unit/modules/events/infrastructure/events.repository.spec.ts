import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { EventsRepository } from '../../../../../modules/events/infrastructure/events.repository.js';

const TEST_TENANT_ID = 'test-tenant-id';
const TEST_TEAM_ID = 'test-team-id';

const createMockSseEvent = (overrides: Record<string, any> = {}) => ({
  id: 'evt-1',
  tenant_id: TEST_TENANT_ID,
  team_id: TEST_TEAM_ID,
  event_type: 'task.updated',
  payload: { taskId: 't-1' },
  expires_at: new Date('2026-02-01T10:00:00Z'),
  created_at: new Date('2026-01-15T10:00:00Z'),
  ...overrides,
});

describe('EventsRepository', () => {
  let repository: EventsRepository;
  let mockDb: {
    sseEvent: {
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      deleteMany: jest.Mock;
      count: jest.Mock;
    };
  };

  beforeEach(async () => {
    mockDb = {
      sseEvent: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        deleteMany: jest.fn(),
        count: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventsRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<EventsRepository>(EventsRepository);
  });

  // ─── create() ─────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create an SSE event with expires_at', async () => {
      const expiresAt = new Date('2026-02-01T10:00:00Z');
      const data = {
        tenant_id: TEST_TENANT_ID,
        team_id: TEST_TEAM_ID,
        event_type: 'task.created',
        payload: { id: 'wi-new' },
        expires_at: expiresAt,
      };
      const created = createMockSseEvent({
        event_type: 'task.created',
        expires_at: expiresAt,
      });
      mockDb.sseEvent.create.mockResolvedValue(created);

      const result = await repository.create(data as any);

      expect(result).toEqual(created);
      expect(mockDb.sseEvent.create).toHaveBeenCalledWith({
        data: {
          tenant_id: TEST_TENANT_ID,
          team_id: TEST_TEAM_ID,
          event_type: 'task.created',
          payload: { id: 'wi-new' },
          expires_at: expiresAt,
        },
      });
    });
  });

  // ─── findByTenantAndTeam() ────────────────────────────────────────────

  describe('findByTenantAndTeam()', () => {
    it('should find non-expired events ordered by created_at desc', async () => {
      const events = [createMockSseEvent({ id: 'evt-2' }), createMockSseEvent()];
      mockDb.sseEvent.findMany.mockResolvedValue(events);

      const result = await repository.findByTenantAndTeam(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
      );

      expect(result).toEqual(events);
      expect(mockDb.sseEvent.findMany).toHaveBeenCalledWith({
        where: {
          tenant_id: TEST_TENANT_ID,
          team_id: TEST_TEAM_ID,
          expires_at: { gt: expect.any(Date) },
        },
        orderBy: { created_at: 'desc' },
        take: 100,
      });
    });

    it('should apply event_type filter when provided', async () => {
      mockDb.sseEvent.findMany.mockResolvedValue([]);

      await repository.findByTenantAndTeam(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
        'task.updated',
        50,
      );

      expect(mockDb.sseEvent.findMany).toHaveBeenCalledWith({
        where: {
          tenant_id: TEST_TENANT_ID,
          team_id: TEST_TEAM_ID,
          event_type: 'task.updated',
          expires_at: { gt: expect.any(Date) },
        },
        orderBy: { created_at: 'desc' },
        take: 50,
      });
    });
  });

  // ─── deleteExpiredEvents() ────────────────────────────────────────────

  describe('deleteExpiredEvents()', () => {
    it('should delete expired events and return count', async () => {
      mockDb.sseEvent.deleteMany.mockResolvedValue({ count: 15 });

      const result = await repository.deleteExpiredEvents();

      expect(result).toBe(15);
      expect(mockDb.sseEvent.deleteMany).toHaveBeenCalledWith({
        where: {
          expires_at: { lt: expect.any(Date) },
        },
      });
    });

    it('should return 0 when no expired events exist', async () => {
      mockDb.sseEvent.deleteMany.mockResolvedValue({ count: 0 });

      const result = await repository.deleteExpiredEvents();

      expect(result).toBe(0);
    });
  });

  // ─── getEventCount() ─────────────────────────────────────────────────

  describe('getEventCount()', () => {
    it('should count non-expired events for a tenant and team', async () => {
      mockDb.sseEvent.count.mockResolvedValue(42);

      const result = await repository.getEventCount(TEST_TENANT_ID, TEST_TEAM_ID);

      expect(result).toBe(42);
      expect(mockDb.sseEvent.count).toHaveBeenCalledWith({
        where: {
          tenant_id: TEST_TENANT_ID,
          team_id: TEST_TEAM_ID,
          expires_at: { gt: expect.any(Date) },
        },
      });
    });
  });
});
