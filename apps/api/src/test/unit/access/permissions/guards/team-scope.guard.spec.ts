import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { TeamScopeGuard } from '../../../../../access/permissions/guards/team-scope.guard.js';
import { PermissionsService } from '../../../../../access/permissions/permissions.service.js';
import { TEAM_SCOPE_KEY } from '../../../../../access/permissions/decorators/team-scope.decorator.js';
import { ClientModule, ModuleAction } from '@prisma/client';

describe('TeamScopeGuard', () => {
  let guard: TeamScopeGuard;
  let reflector: { get: jest.Mock };
  let permissionsService: { canAccessTeamResource: jest.Mock };

  beforeEach(async () => {
    reflector = { get: jest.fn() };
    permissionsService = { canAccessTeamResource: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TeamScopeGuard,
        { provide: Reflector, useValue: reflector },
        { provide: PermissionsService, useValue: permissionsService },
      ],
    }).compile();

    guard = module.get<TeamScopeGuard>(TeamScopeGuard);
  });

  function createMockContext(
    user: any,
    options: {
      body?: any;
      query?: any;
      params?: any;
      method?: string;
    } = {},
  ): ExecutionContext {
    const handler = jest.fn();
    return {
      switchToHttp: () => ({
        getRequest: () => ({
          user,
          body: options.body || {},
          query: options.query || {},
          params: options.params || {},
          method: options.method || 'GET',
        }),
      }),
      getHandler: () => handler,
    } as unknown as ExecutionContext;
  }

  describe('when no @TeamScoped metadata is set', () => {
    it('should return true when no TEAM_SCOPE_KEY metadata', async () => {
      reflector.get.mockReturnValue(undefined);
      const context = createMockContext({ userId: 'user-1', teamId: 'team-1', teamIds: ['team-1'] });

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should check TEAM_SCOPE_KEY from handler', async () => {
      reflector.get.mockReturnValue(undefined);
      const context = createMockContext({ userId: 'user-1', teamIds: [] });

      await guard.canActivate(context);

      expect(reflector.get).toHaveBeenCalledWith(TEAM_SCOPE_KEY, context.getHandler());
    });
  });

  describe('when @TeamScoped is set', () => {
    beforeEach(() => {
      reflector.get.mockReturnValue(ClientModule.documentation_items);
    });

    it('should return true when no targetTeamId is specified', async () => {
      const context = createMockContext({
        userId: 'user-1',
        tenantId: 'tenant-1',
        teamId: 'team-1',
        teamIds: ['team-1'],
      });

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should return true when user is member of the target team', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1', 'team-2'],
        },
        { body: { team_id: 'team-2' } },
      );

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should extract team_id from body', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
        { body: { team_id: 'team-other' } },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(true);

      await guard.canActivate(context);

      expect(permissionsService.canAccessTeamResource).toHaveBeenCalledWith(
        'user-1',
        'tenant-1',
        ClientModule.documentation_items,
        ModuleAction.select, // GET -> select
        'team-other',
        'team-1',
      );
    });

    it('should extract team_id from query', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
        { query: { team_id: 'team-query' } },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(true);

      await guard.canActivate(context);

      expect(permissionsService.canAccessTeamResource).toHaveBeenCalledWith(
        'user-1',
        'tenant-1',
        ClientModule.documentation_items,
        ModuleAction.select,
        'team-query',
        'team-1',
      );
    });

    it('should extract team_id from params', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
        { params: { team_id: 'team-param' } },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(true);

      await guard.canActivate(context);

      expect(permissionsService.canAccessTeamResource).toHaveBeenCalledWith(
        'user-1',
        'tenant-1',
        ClientModule.documentation_items,
        expect.any(String),
        'team-param',
        'team-1',
      );
    });

    it('should extract teamId (camelCase) from params', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
        { params: { teamId: 'team-camel' } },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(true);

      await guard.canActivate(context);

      expect(permissionsService.canAccessTeamResource).toHaveBeenCalledWith(
        'user-1',
        'tenant-1',
        ClientModule.documentation_items,
        expect.any(String),
        'team-camel',
        'team-1',
      );
    });

    it('should prioritize body.team_id over query and params', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
        {
          body: { team_id: 'team-body' },
          query: { team_id: 'team-query' },
          params: { team_id: 'team-param' },
        },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(true);

      await guard.canActivate(context);

      expect(permissionsService.canAccessTeamResource).toHaveBeenCalledWith(
        'user-1',
        'tenant-1',
        ClientModule.documentation_items,
        expect.any(String),
        'team-body',
        'team-1',
      );
    });

    it('should throw ForbiddenException when canAccessTeamResource returns false', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
        { body: { team_id: 'team-other' } },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(false);

      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
      await expect(guard.canActivate(context)).rejects.toThrow(
        'MANAGE permission required to operate on other teams',
      );
      await expect(guard.canActivate(context)).rejects.toMatchObject({
        status: 403,
        response: { code: 'FORBIDDEN_TEAM', details: { team_id: 'team-other', required: expect.stringMatching(/:manage$/) } },
      });
    });

    it('should return true when canAccessTeamResource returns true', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
        { body: { team_id: 'team-other' } },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(true);

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });
  });

  describe('resolveAction (HTTP method mapping)', () => {
    beforeEach(() => {
      reflector.get.mockReturnValue(ClientModule.documentation_items);
    });

    const methodActionMap: Record<string, ModuleAction> = {
      GET: ModuleAction.select,
      POST: ModuleAction.insert,
      PATCH: ModuleAction.update,
      PUT: ModuleAction.update,
      DELETE: ModuleAction.delete,
    };

    for (const [method, expectedAction] of Object.entries(methodActionMap)) {
      it(`should map ${method} to ${expectedAction}`, async () => {
        const context = createMockContext(
          {
            userId: 'user-1',
            tenantId: 'tenant-1',
            teamId: 'team-1',
            teamIds: ['team-1'],
          },
          { body: { team_id: 'team-other' }, method },
        );

        permissionsService.canAccessTeamResource.mockResolvedValue(true);

        await guard.canActivate(context);

        expect(permissionsService.canAccessTeamResource).toHaveBeenCalledWith(
          'user-1',
          'tenant-1',
          ClientModule.documentation_items,
          expectedAction,
          'team-other',
          'team-1',
        );
      });
    }

    it('should default to select for unknown HTTP methods', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1'],
        },
        { body: { team_id: 'team-other' }, method: 'OPTIONS' },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(true);

      await guard.canActivate(context);

      expect(permissionsService.canAccessTeamResource).toHaveBeenCalledWith(
        'user-1',
        'tenant-1',
        ClientModule.documentation_items,
        ModuleAction.select,
        'team-other',
        'team-1',
      );
    });
  });

  describe('teamIds fallback', () => {
    beforeEach(() => {
      reflector.get.mockReturnValue(ClientModule.documentation_items);
    });

    it('should use teamIds when available', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: ['team-1', 'team-2'],
        },
        { body: { team_id: 'team-2' } },
      );

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
      expect(permissionsService.canAccessTeamResource).not.toHaveBeenCalled();
    });

    it('should fall back to teamId array when teamIds is undefined', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: 'team-1',
          teamIds: undefined,
        },
        { body: { team_id: 'team-1' } },
      );

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should handle both teamIds and teamId being absent', async () => {
      const context = createMockContext(
        {
          userId: 'user-1',
          tenantId: 'tenant-1',
          teamId: undefined,
          teamIds: undefined,
        },
        { body: { team_id: 'team-other' } },
      );

      permissionsService.canAccessTeamResource.mockResolvedValue(false);

      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
    });
  });

  describe('projects (ALY-15)', () => {
    const user = { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', teamIds: ['team-1'] };

    it('lets a non-member team_id through; the service decides (TEAM_NOT_MEMBER)', async () => {
      reflector.get.mockReturnValue(ClientModule.projects);
      permissionsService.canAccessTeamResource.mockResolvedValue(false);
      const context = createMockContext(user, { body: { team_id: 'team-3' }, method: 'POST' });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(permissionsService.canAccessTeamResource).not.toHaveBeenCalled();
    });
  });
});
