import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { TeamMembersService } from '../../../../modules/team-members/team-members.service.js';
import { TeamMembersRepository } from '../../../../modules/team-members/infrastructure/team-members.repository.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { TEST_TEAM_ID, TEST_USER_ID } from '../../../factories.js';
import {
  clearAllUserContext,
  getUserContext,
  setUserContext,
} from '../../../../common/cache/user-context.cache.js';

describe('TeamMembersService', () => {
  let service: TeamMembersService;
  let mockRepo: Record<string, jest.Mock>;

  const TENANT = 'tenant-1';
  const CALLER = 'caller-1';
  const mockMember = { user_id: TEST_USER_ID, team_id: TEST_TEAM_ID, role: 'member' };

  beforeEach(async () => {
    mockRepo = {
      findTeamInTenant: jest.fn().mockResolvedValue({ id: TEST_TEAM_ID }),
      isMemberOrInvited: jest.fn().mockResolvedValue(true),
      findByTeam: jest.fn(),
      findByUser: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      updateRole: jest.fn(),
      remove: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TeamMembersService,
        { provide: TeamMembersRepository, useValue: mockRepo },
      ],
    }).compile();

    service = module.get<TeamMembersService>(TeamMembersService);
  });

  describe('addMember: nobody adds themselves', () => {
    const insert = ['access_management:insert'];
    const manage = ['access_management:insert', 'access_management:manage'];

    beforeEach(() => mockRepo.create.mockResolvedValue(mockMember));

    it('refuses a caller who does not manage access, and adds nothing', async () => {
      await expect(service.addMember(TENANT, CALLER, TEST_TEAM_ID, CALLER, 'member', insert)).rejects.toMatchObject({
        status: 403,
        response: { code: 'SELF_TEAM_ADD_NOT_ALLOWED' },
      });
      expect(mockRepo.create).not.toHaveBeenCalled();
    });

    it('allows it with access_management:manage', async () => {
      await service.addMember(TENANT, CALLER, TEST_TEAM_ID, CALLER, 'member', manage);

      expect(mockRepo.create).toHaveBeenCalledWith(TENANT, TEST_TEAM_ID, CALLER, 'member');
    });

    it('still adds another person', async () => {
      await service.addMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID, 'member', insert);

      expect(mockRepo.create).toHaveBeenCalledWith(TENANT, TEST_TEAM_ID, TEST_USER_ID, 'member');
    });
  });

  describe('findByTeam', () => {
    it('should return members wrapped in object', async () => {
      const members = [mockMember];
      mockRepo.findByTeam.mockResolvedValue(members);

      const result = await service.findByTeam(TENANT, CALLER, TEST_TEAM_ID);

      expect(result).toEqual({ members });
      expect(mockRepo.findByTeam).toHaveBeenCalledWith(TENANT, TEST_TEAM_ID);
    });
  });

  describe('findByUser', () => {
    it('should return teams wrapped in object', async () => {
      const teams = [{ team_id: TEST_TEAM_ID, role: 'member' }];
      mockRepo.findByUser.mockResolvedValue(teams);

      const result = await service.findByUser(TEST_USER_ID);

      expect(result).toEqual({ teams });
      expect(mockRepo.findByUser).toHaveBeenCalledWith(TEST_USER_ID);
    });
  });

  describe('addMember', () => {
    it('should add member when not existing', async () => {
      mockRepo.findOne.mockResolvedValue(null);
      mockRepo.create.mockResolvedValue(mockMember);

      const result = await service.addMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID);

      expect(result).toEqual(mockMember);
      expect(mockRepo.findOne).toHaveBeenCalledWith(TEST_USER_ID, TEST_TEAM_ID);
      expect(mockRepo.create).toHaveBeenCalledWith(TENANT, TEST_TEAM_ID, TEST_USER_ID, 'member');
    });

    it('should accept custom role', async () => {
      mockRepo.findOne.mockResolvedValue(null);
      mockRepo.create.mockResolvedValue({ ...mockMember, role: 'admin' });

      await service.addMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID, 'admin');

      expect(mockRepo.create).toHaveBeenCalledWith(TENANT, TEST_TEAM_ID, TEST_USER_ID, 'admin');
    });

    it('should throw ConflictException when already a member', async () => {
      mockRepo.findOne.mockResolvedValue(mockMember);

      await expect(service.addMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID)).rejects.toThrow(ConflictException);
      expect(mockRepo.create).not.toHaveBeenCalled();
    });
  });

  describe('updateRole', () => {
    it('should update role when member exists', async () => {
      mockRepo.findOne.mockResolvedValue(mockMember);
      mockRepo.updateRole.mockResolvedValue({ ...mockMember, role: 'admin' });

      const result = await service.updateRole(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID, 'admin');

      expect(result.role).toBe('admin');
      expect(mockRepo.updateRole).toHaveBeenCalledWith(TEST_USER_ID, TEST_TEAM_ID, 'admin');
    });

    it('should throw NotFoundException when member not found', async () => {
      mockRepo.findOne.mockResolvedValue(null);

      await expect(service.updateRole(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID, 'admin')).rejects.toThrow(NotFoundException);
      expect(mockRepo.updateRole).not.toHaveBeenCalled();
    });
  });

  describe('removeMember', () => {
    it('should remove member when exists', async () => {
      mockRepo.findOne.mockResolvedValue(mockMember);
      mockRepo.remove.mockResolvedValue(undefined);

      await service.removeMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID);

      expect(mockRepo.remove).toHaveBeenCalledWith(TEST_USER_ID, TEST_TEAM_ID);
    });

    it('should throw NotFoundException when member not found', async () => {
      mockRepo.findOne.mockResolvedValue(null);

      await expect(service.removeMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID)).rejects.toThrow(NotFoundException);
      expect(mockRepo.remove).not.toHaveBeenCalled();
    });
  });

  describe('cached user context invalidation (AC-23)', () => {
    const seedCache = () =>
      setUserContext(TEST_USER_ID, {
        userId: TEST_USER_ID,
        tenantId: 'tenant-1',
        teamIds: ['other-team'],
      });

    beforeEach(() => {
      clearAllUserContext();
      seedCache();
    });

    afterEach(() => clearAllUserContext());

    it('invalidates the user context after adding a member', async () => {
      mockRepo.findOne.mockResolvedValue(null);
      mockRepo.create.mockResolvedValue(mockMember);

      await service.addMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID);

      expect(getUserContext(TEST_USER_ID)).toBeNull();
    });

    it('invalidates the user context after changing a role', async () => {
      mockRepo.findOne.mockResolvedValue(mockMember);
      mockRepo.updateRole.mockResolvedValue({ ...mockMember, role: 'admin' });

      await service.updateRole(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID, 'admin');

      expect(getUserContext(TEST_USER_ID)).toBeNull();
    });

    it('invalidates the user context after removing a member', async () => {
      mockRepo.findOne.mockResolvedValue(mockMember);
      mockRepo.remove.mockResolvedValue(undefined);

      await service.removeMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID);

      expect(getUserContext(TEST_USER_ID)).toBeNull();
    });

    it('keeps the cache when the membership change is rejected', async () => {
      mockRepo.findOne.mockResolvedValue(mockMember);

      await expect(service.addMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID)).rejects.toThrow(ConflictException);

      expect(getUserContext(TEST_USER_ID)).not.toBeNull();
    });
  });

  describe('tenant boundary (ALY-152)', () => {
    const FOREIGN_TEAM = 'foreign-team-id-0000';
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => {});
      mockRepo.findTeamInTenant.mockResolvedValue(null);
    });

    afterEach(() => warn.mockRestore());

    const routes: Array<[string, () => Promise<unknown>]> = [
      ['GET', () => service.findByTeam(TENANT, CALLER, FOREIGN_TEAM)],
      ['POST', () => service.addMember(TENANT, CALLER, FOREIGN_TEAM, TEST_USER_ID)],
      ['PATCH', () => service.updateRole(TENANT, CALLER, FOREIGN_TEAM, TEST_USER_ID, 'owner')],
      ['DELETE', () => service.removeMember(TENANT, CALLER, FOREIGN_TEAM, TEST_USER_ID)],
    ];

    it.each(routes)('%s: 404 teams.not_found and only the shared team lookup runs (AC-01, AC-02, AC-04, AC-06, AC-07)', async (_m, call) => {
      await expect(call()).rejects.toThrow(new NotFoundException('teams.not_found'));

      expect(mockRepo.findTeamInTenant).toHaveBeenCalledTimes(1);
      expect(mockRepo.findTeamInTenant).toHaveBeenCalledWith(TENANT, FOREIGN_TEAM);
      expect(mockRepo.isMemberOrInvited).not.toHaveBeenCalled();
      expect(mockRepo.findByTeam).not.toHaveBeenCalled();
      expect(mockRepo.findOne).not.toHaveBeenCalled();
      expect(mockRepo.create).not.toHaveBeenCalled();
      expect(mockRepo.updateRole).not.toHaveBeenCalled();
      expect(mockRepo.remove).not.toHaveBeenCalled();
    });

    it('answers a byte-identical body for foreign, deleted and unknown teams (AC-02)', async () => {
      const bodies: string[] = [];
      for (const teamId of ['foreign-team', 'deleted-team', 'unknown-team']) {
        try {
          await service.findByTeam(TENANT, CALLER, teamId);
        } catch (e) {
          bodies.push(JSON.stringify((e as NotFoundException).getResponse()));
        }
      }
      expect(bodies).toHaveLength(3);
      expect(new Set(bodies).size).toBe(1);
    });

    it('logs one warning with route, caller tenant id and user id, never the team id (AC-11)', async () => {
      await expect(service.findByTeam(TENANT, CALLER, FOREIGN_TEAM)).rejects.toThrow(NotFoundException);

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls[0]);
      expect(logged).toContain(TENANT);
      expect(logged).toContain(CALLER);
      expect(logged).toContain('GET /teams/:teamId/members');
      expect(logged).not.toContain(FOREIGN_TEAM);
    });

    it('does not log for a successful same-tenant read', async () => {
      mockRepo.findTeamInTenant.mockResolvedValue({ id: TEST_TEAM_ID });
      mockRepo.findByTeam.mockResolvedValue([mockMember]);

      await expect(service.findByTeam(TENANT, CALLER, TEST_TEAM_ID)).resolves.toEqual({ members: [mockMember] });
      expect(warn).not.toHaveBeenCalled();
    });

    describe('target user (same-tenant team)', () => {
      beforeEach(() => {
        mockRepo.findTeamInTenant.mockResolvedValue({ id: TEST_TEAM_ID });
        mockRepo.isMemberOrInvited.mockResolvedValue(false);
      });

      it('POST answers 404 users.not_found_in_tenant and writes nothing (AC-05)', async () => {
        await expect(service.addMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID)).rejects.toThrow(
          new NotFoundException('users.not_found_in_tenant'),
        );
        expect(mockRepo.isMemberOrInvited).toHaveBeenCalledWith(TENANT, TEST_USER_ID);
        expect(mockRepo.create).not.toHaveBeenCalled();
      });

      it('PATCH answers 404 and changes nothing (AC-06)', async () => {
        await expect(service.updateRole(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID, 'owner')).rejects.toThrow(
          new NotFoundException('users.not_found_in_tenant'),
        );
        expect(mockRepo.updateRole).not.toHaveBeenCalled();
      });

      it('DELETE removes a pre-existing cross-tenant row: no target-tenant check (AC-07)', async () => {
        mockRepo.findOne.mockResolvedValue(mockMember);
        mockRepo.remove.mockResolvedValue(undefined);

        await service.removeMember(TENANT, CALLER, TEST_TEAM_ID, TEST_USER_ID);

        expect(mockRepo.isMemberOrInvited).not.toHaveBeenCalled();
        expect(mockRepo.remove).toHaveBeenCalledWith(TEST_USER_ID, TEST_TEAM_ID);
      });
    });
  });
});
