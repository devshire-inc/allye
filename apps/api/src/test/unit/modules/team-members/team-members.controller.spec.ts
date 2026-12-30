import { Test, TestingModule } from '@nestjs/testing';
import { TeamMembersController } from '../../../../modules/team-members/team-members.controller.js';
import { TeamMembersService } from '../../../../modules/team-members/team-members.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';

describe('TeamMembersController', () => {
  const req = { user: { tenantId: 'tenant-1', userId: 'caller-1', permissions: ['access_management:insert'] } };
  let controller: TeamMembersController;
  let service: Record<string, jest.Mock>;

  beforeEach(async () => {
    service = {
      findByTeam: jest.fn(),
      addMember: jest.fn(),
      updateRole: jest.fn(),
      removeMember: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TeamMembersController],
      providers: [
        { provide: TeamMembersService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(TenantSecurityGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<TeamMembersController>(TeamMembersController);
  });

  describe('findByTeam', () => {
    it('should list members of a team', async () => {
      const expected = [{ userId: 'user-1', role: 'member' }];
      service.findByTeam.mockResolvedValue(expected);

      const result = await controller.findByTeam(req, 'team-1');

      expect(service.findByTeam).toHaveBeenCalledWith('tenant-1', 'caller-1', 'team-1');
      expect(result).toEqual(expected);
    });
  });

  describe('addMember', () => {
    it('should add a user to a team', async () => {
      const dto = { user_id: 'user-2', role: 'member' };
      const expected = { teamId: 'team-1', userId: 'user-2', role: 'member' };
      service.addMember.mockResolvedValue(expected);

      const result = await controller.addMember(req, 'team-1', dto as any);

      expect(service.addMember).toHaveBeenCalledWith('tenant-1', 'caller-1', 'team-1', 'user-2', 'member', ['access_management:insert']);
      expect(result).toEqual(expected);
    });
  });

  describe('updateRole', () => {
    it('should update a member role', async () => {
      const dto = { role: 'admin' };
      const expected = { teamId: 'team-1', userId: 'user-2', role: 'admin' };
      service.updateRole.mockResolvedValue(expected);

      const result = await controller.updateRole(req, 'team-1', 'user-2', dto as any);

      expect(service.updateRole).toHaveBeenCalledWith('tenant-1', 'caller-1', 'team-1', 'user-2', 'admin');
      expect(result).toEqual(expected);
    });
  });

  describe('removeMember', () => {
    it('should remove a user from a team', async () => {
      service.removeMember.mockResolvedValue(undefined);

      await controller.removeMember(req, 'team-1', 'user-2');

      expect(service.removeMember).toHaveBeenCalledWith('tenant-1', 'caller-1', 'team-1', 'user-2');
    });
  });

  describe('guards', () => {
    it('applies the tenant security guard on the controller', () => {
      const guards: unknown[] = Reflect.getMetadata('__guards__', TeamMembersController) ?? [];
      expect(guards).toContain(AuthGuard);
      expect(guards).toContain(TenantSecurityGuard);
    });
  });
});
