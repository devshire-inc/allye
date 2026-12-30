import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { ActivityEventsController } from '../../../../modules/activity-events/activity-events.controller.js';
import { ActivityEventsService } from '../../../../modules/activity-events/activity-events.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { TeamScopeGuard } from '../../../../access/permissions/guards/team-scope.guard.js';

describe('ActivityEventsController', () => {
  let controller: ActivityEventsController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', teamIds: ['team-1', 'team-2'] },
  };

  beforeEach(async () => {
    service = {
      getActivity: jest.fn(),
      getRecentTeamActivity: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ActivityEventsController],
      providers: [
        { provide: ActivityEventsService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(TenantSecurityGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .overrideGuard(TeamScopeGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<ActivityEventsController>(ActivityEventsController);
  });

  describe('getActivity', () => {
    it('should return activity events with pagination', async () => {
      const events = [
        { id: 'evt-1', type: 'status_change', entityId: 'wi-1' },
        { id: 'evt-2', type: 'comment_added', entityId: 'wi-1' },
      ];
      service.getActivity.mockResolvedValue(events);

      const filter = { entityType: 'task', entityId: 'wi-1', limit: 20, offset: 0 };
      const result = await controller.getActivity(filter as any, mockReq);

      expect(service.getActivity).toHaveBeenCalledWith(filter, {
        tenantId: 'tenant-1',
        userId: 'user-1',
        teamId: 'team-1',
        teamIds: ['team-1', 'team-2'],
        source: 'web',
      });
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Activity events retrieved successfully',
        data: events,
        pagination: { limit: 20, offset: 0 },
      });
    });

    it('should use default pagination when not provided', async () => {
      service.getActivity.mockResolvedValue([]);

      const result = await controller.getActivity({} as any, mockReq);

      expect(result.pagination).toEqual({ limit: 50, offset: 0 });
    });
  });

  describe('getRecentTeamActivity', () => {
    it('should return recent team activity with the provided limit', async () => {
      const data = [{ id: 'e1', event_type: 'created', user: null, item: null }];
      service.getRecentTeamActivity.mockResolvedValue(data);

      const filter = { team_id: 'team-1', limit: 8 };
      const result = await controller.getRecentTeamActivity(filter as any, mockReq);

      expect(service.getRecentTeamActivity).toHaveBeenCalledWith(
        'team-1',
        'tenant-1',
        8,
        ['team-1', 'team-2'],
      );
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Recent team activity retrieved successfully',
        data,
        pagination: { limit: 8 },
      });
    });

    it('should default the limit to 15 when not provided', async () => {
      service.getRecentTeamActivity.mockResolvedValue([]);

      const result = await controller.getRecentTeamActivity(
        { team_id: 'team-1' } as any,
        mockReq,
      );

      expect(service.getRecentTeamActivity).toHaveBeenCalledWith(
        'team-1',
        'tenant-1',
        15,
        ['team-1', 'team-2'],
      );
      expect(result.pagination).toEqual({ limit: 15 });
    });
  });

  it('guard metadata accepts projects:select', () => {
    for (const handler of ['getActivity', 'getRecentTeamActivity'] as const) {
      expect(Reflect.getMetadata('permissions', ActivityEventsController.prototype[handler])).toEqual([
        { module: 'projects', action: 'select' },
      ]);
    }
  });
});
