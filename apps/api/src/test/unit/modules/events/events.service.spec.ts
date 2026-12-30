import { Test, TestingModule } from '@nestjs/testing';
import { EventsService } from '../../../../modules/events/events.service.js';
import { EventsRepository } from '../../../../modules/events/infrastructure/events.repository.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

// Mock LoggerService static methods
jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});
jest.spyOn(LoggerService, 'logDebug').mockImplementation(() => {});

describe('EventsService', () => {
  let service: EventsService;
  let mockRepository: Record<string, jest.Mock>;

  const tenantId = 'tenant-1';
  const teamId = 'team-1';
  const mockEvent = {
    id: 'event-1',
    tenant_id: tenantId,
    team_id: teamId,
    event_type: 'test.event',
    payload: { key: 'value' },
    created_at: new Date('2026-01-01'),
    expires_at: new Date('2026-01-02'),
  };

  beforeEach(async () => {
    mockRepository = {
      create: jest.fn(),
      findAfter: jest.fn(),
      findByTenantAndTeam: jest.fn(),
      deleteExpiredEvents: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventsService,
        { provide: EventsRepository, useValue: mockRepository },
      ],
    }).compile();

    service = module.get<EventsService>(EventsService);
  });

  afterEach(() => {
    // Ensure cleanup interval is cleared
    if (service) service.onModuleDestroy();
  });

  describe('subscribe', () => {
    it('should register callback and call it on broadcast', async () => {
      const callback = jest.fn();
      service.subscribe(tenantId, teamId, callback);

      mockRepository.create.mockResolvedValue(mockEvent);
      await service.emitEvent(tenantId, teamId, 'test.event', { key: 'value' });

      expect(callback).toHaveBeenCalledWith(expect.objectContaining({
        id: 'event-1',
        event_type: 'test.event',
      }));
    });

    it('should not call callback for different tenant/team', async () => {
      const callback = jest.fn();
      service.subscribe('other-tenant', teamId, callback);

      mockRepository.create.mockResolvedValue(mockEvent);
      await service.emitEvent(tenantId, teamId, 'test.event');

      expect(callback).not.toHaveBeenCalled();
    });

    it('should unsubscribe correctly', async () => {
      const callback = jest.fn();
      const sub = service.subscribe(tenantId, teamId, callback);
      sub.unsubscribe();

      mockRepository.create.mockResolvedValue(mockEvent);
      await service.emitEvent(tenantId, teamId, 'test.event');

      expect(callback).not.toHaveBeenCalled();
    });

    it('should handle multiple subscribers', async () => {
      const cb1 = jest.fn();
      const cb2 = jest.fn();
      service.subscribe(tenantId, teamId, cb1);
      service.subscribe(tenantId, teamId, cb2);

      mockRepository.create.mockResolvedValue(mockEvent);
      await service.emitEvent(tenantId, teamId, 'test.event');

      expect(cb1).toHaveBeenCalled();
      expect(cb2).toHaveBeenCalled();
    });

    it('should handle callback errors gracefully', async () => {
      const errorCallback = jest.fn().mockImplementation(() => { throw new Error('callback error'); });
      const goodCallback = jest.fn();
      service.subscribe(tenantId, teamId, errorCallback);
      service.subscribe(tenantId, teamId, goodCallback);

      mockRepository.create.mockResolvedValue(mockEvent);
      // Should not throw
      await service.emitEvent(tenantId, teamId, 'test.event');

      expect(goodCallback).toHaveBeenCalled();
    });
  });

  describe('emitEvent', () => {
    it('should create event in repository and return it', async () => {
      mockRepository.create.mockResolvedValue(mockEvent);
      const result = await service.emitEvent(tenantId, teamId, 'test.event', { key: 'value' });
      expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        tenant_id: tenantId,
        team_id: teamId,
        event_type: 'test.event',
        payload: { key: 'value' },
      }));
      expect(result).toEqual(mockEvent);
    });

    it('should set expires_at based on ttlMinutes', async () => {
      mockRepository.create.mockResolvedValue(mockEvent);
      await service.emitEvent(tenantId, teamId, 'test.event', {}, 30);
      const createCall = mockRepository.create.mock.calls[0][0];
      expect(createCall.expires_at).toBeInstanceOf(Date);
    });
  });

  describe('pollEvents', () => {
    it('should use findAfter when since date is provided', async () => {
      const since = new Date('2026-01-01');
      mockRepository.findAfter.mockResolvedValue([mockEvent]);
      const result = await service.pollEvents(tenantId, teamId, since);
      expect(mockRepository.findAfter).toHaveBeenCalledWith(tenantId, teamId, since, 100);
      expect(result).toEqual([mockEvent]);
    });

    it('should use findByTenantAndTeam when no since date', async () => {
      mockRepository.findByTenantAndTeam.mockResolvedValue([mockEvent]);
      const result = await service.pollEvents(tenantId, teamId);
      expect(mockRepository.findByTenantAndTeam).toHaveBeenCalledWith(tenantId, teamId, undefined, 100);
      expect(result).toEqual([mockEvent]);
    });

    it('should pass custom limit', async () => {
      mockRepository.findByTenantAndTeam.mockResolvedValue([]);
      await service.pollEvents(tenantId, teamId, undefined, 50);
      expect(mockRepository.findByTenantAndTeam).toHaveBeenCalledWith(tenantId, teamId, undefined, 50);
    });
  });

  describe('cleanupExpiredEvents', () => {
    it('should delegate to repository and return count', async () => {
      mockRepository.deleteExpiredEvents.mockResolvedValue(5);
      const result = await service.cleanupExpiredEvents();
      expect(result).toBe(5);
    });
  });

  describe('user channel (ALY-202 BR-06, BR-12, AC-07, AC-12, AC-17)', () => {
    it('listUserRecipients lists each user with an open stream once, and none after unsubscribe', () => {
      const s1 = service.subscribeUser(tenantId, 'user-a', jest.fn(), jest.fn());
      service.subscribeUser(tenantId, 'user-a', jest.fn(), jest.fn());
      const s3 = service.subscribeUser('tenant-2', 'user-b', jest.fn(), jest.fn());
      service.subscribe(tenantId, teamId, jest.fn());

      expect(service.listUserRecipients()).toEqual(
        expect.arrayContaining([
          { tenantId, userId: 'user-a' },
          { tenantId: 'tenant-2', userId: 'user-b' },
        ]),
      );
      expect(service.listUserRecipients()).toHaveLength(2);
      s3.unsubscribe();
      expect(service.listUserRecipients()).toEqual([{ tenantId, userId: 'user-a' }]);
      s1.unsubscribe();
      expect(service.listUserRecipients()).toHaveLength(1);
    });

    it('broadcastEphemeral reaches only that user\'s streams and writes no sse_events row', () => {
      const a1 = jest.fn();
      const a2 = jest.fn();
      const b = jest.fn();
      const team = jest.fn();
      service.subscribeUser(tenantId, 'user-a', a1, jest.fn());
      service.subscribeUser(tenantId, 'user-a', a2, jest.fn());
      service.subscribeUser(tenantId, 'user-b', b, jest.fn());
      service.subscribe(tenantId, teamId, team);

      service.broadcastEphemeral(tenantId, 'user-a', 'live.run.updated', { id: 'r1' });

      for (const cb of [a1, a2]) {
        expect(cb).toHaveBeenCalledTimes(1);
        expect(cb).toHaveBeenCalledWith(expect.objectContaining({
          event_type: 'live.run.updated',
          payload: { id: 'r1' },
          tenant_id: tenantId,
        }));
      }
      expect(b).not.toHaveBeenCalled();
      expect(team).not.toHaveBeenCalled();
      expect(mockRepository.create).not.toHaveBeenCalled();
    });

    it('does not leak across tenants', () => {
      const other = jest.fn();
      service.subscribeUser('tenant-2', 'user-a', other, jest.fn());
      service.broadcastEphemeral(tenantId, 'user-a', 'live.resync', {});
      expect(other).not.toHaveBeenCalled();
    });

    it('team events never reach user subscriptions', async () => {
      const u = jest.fn();
      service.subscribeUser(tenantId, 'user-a', u, jest.fn());
      mockRepository.create.mockResolvedValue(mockEvent);
      await service.emitEvent(tenantId, teamId, 'test.event', {});
      expect(u).not.toHaveBeenCalled();
    });

    it('unsubscribe stops delivery and is idempotent', () => {
      const cb = jest.fn();
      const sub = service.subscribeUser(tenantId, 'user-a', cb, jest.fn());
      sub.unsubscribe();
      sub.unsubscribe();
      service.broadcastEphemeral(tenantId, 'user-a', 'live.resync', {});
      expect(cb).not.toHaveBeenCalled();
    });

    it('opening an 11th stream evicts that user\'s oldest only', () => {
      const evicts = Array.from({ length: 11 }, () => jest.fn());
      const cbs = Array.from({ length: 11 }, () => jest.fn());
      const other = jest.fn();
      const otherEvict = jest.fn();
      service.subscribeUser(tenantId, 'user-b', other, otherEvict);
      for (let i = 0; i < 10; i++) service.subscribeUser(tenantId, 'user-a', cbs[i], evicts[i]);
      evicts.slice(0, 10).forEach((e) => expect(e).not.toHaveBeenCalled());

      service.subscribeUser(tenantId, 'user-a', cbs[10], evicts[10]);

      expect(evicts[0]).toHaveBeenCalledTimes(1);
      evicts.slice(1).forEach((e) => expect(e).not.toHaveBeenCalled());
      expect(otherEvict).not.toHaveBeenCalled();

      service.broadcastEphemeral(tenantId, 'user-a', 'live.resync', {});
      expect(cbs[0]).not.toHaveBeenCalled();
      cbs.slice(1).forEach((c) => expect(c).toHaveBeenCalledTimes(1));
      service.broadcastEphemeral(tenantId, 'user-b', 'live.resync', {});
      expect(other).toHaveBeenCalledTimes(1);
    });

    it('a callback that throws does not stop delivery to the others', () => {
      const bad = jest.fn(() => { throw new Error('closed'); });
      const good = jest.fn();
      jest.spyOn(console, 'error').mockImplementation(() => {});
      service.subscribeUser(tenantId, 'user-a', bad, jest.fn());
      service.subscribeUser(tenantId, 'user-a', good, jest.fn());
      service.broadcastEphemeral(tenantId, 'user-a', 'live.resync', {});
      expect(good).toHaveBeenCalledTimes(1);
    });
  });

  describe('onModuleInit', () => {
    it('should start cleanup interval', () => {
      jest.useFakeTimers();
      service.onModuleInit();
      // Cleanup should not have been called yet
      expect(mockRepository.deleteExpiredEvents).not.toHaveBeenCalled();
      jest.useRealTimers();
    });
  });

  describe('onModuleDestroy', () => {
    it('should clear subscribers', () => {
      const callback = jest.fn();
      service.subscribe(tenantId, teamId, callback);
      service.onModuleDestroy();
      // Internal state cleaned — no way to verify directly, but should not throw
    });
  });
});
