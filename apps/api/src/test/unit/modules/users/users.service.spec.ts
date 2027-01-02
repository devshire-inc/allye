import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
} from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { I18nContext, I18nModule, I18nService } from 'nestjs-i18n';
import { i18nOptions } from '../../../../i18n/i18n.options.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { InviteeChangedError, UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { AccessGroupsService } from '../../../../access/permissions/access-groups/access-groups.service.js';
import { OAuthGrantRepository } from '../../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { ConfigService } from '@nestjs/config';
import { MailService } from '../../../../common/mail/mail.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { SupabaseService, ProviderAddressTakenError } from '../../../../access/supabase/supabase.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { AuthBoundaryError } from '../../../../common/http/auth-boundary-error.js';
import {
  clearAllUserContext,
  getUserContext,
  setUserContext,
} from '../../../../common/cache/user-context.cache.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { PLAN_FEATURES } from '../../../../common/plan-limits/plan-limits.constants.js';
import { apiError } from '../../../../common/http/api-error.js';
import { createMockI18nService } from '../../../mocks.js';
import { TEST_TENANT_ID, TEST_USER_ID, createMockUser } from '../../../factories.js';

// Mock LoggerService static methods
jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});
jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => {});
jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

describe('UsersService', () => {
  let service: UsersService;
  let mockRepo: Record<string, jest.Mock>;
  let mockAccessGroupsService: Record<string, jest.Mock>;
  let mockSupabaseService: Record<string, jest.Mock>;
  let mockGrants: Record<string, jest.Mock>;
  let mockLinks: Record<string, jest.Mock>;
  let mockMail: { send: jest.Mock };
  let mockStore: { hmac: jest.Mock; delete: jest.Mock };
  let ownMail: boolean;
  let mockPlanLimits: Record<'assertRoomEarly' | 'assertNotOver' | 'resolveLimit' | 'assertWithinResolvedLimit', jest.Mock>;

  const mockUser = createMockUser();

  beforeEach(async () => {
    mockRepo = {
      findByEmail: jest.fn(),
      emailExists: jest.fn(),
      createInTenant: jest.fn(),
      findTeamInTenant: jest.fn().mockResolvedValue({ id: 'team-1' }),
      listByTenant: jest.fn(),
      getByTenant: jest.fn(),
      getByTenantAnyStatus: jest.fn(),
      updateInTenant: jest.fn(),
      updateStatusInTenant: jest.fn(),
      updateAccessGroupInTenant: jest.fn(),
      deleteInTenant: jest.fn(),
      findDeletedByEmail: jest.fn(),
      findInvitee: jest.fn().mockResolvedValue(null),
      findTenantName: jest.fn().mockResolvedValue('Acme'),
      writePendingMembership: jest.fn().mockResolvedValue(undefined),
      anonymizeAndDetach: jest.fn(),
      personExists: jest.fn().mockResolvedValue(false),
      findLiveById: jest.fn().mockResolvedValue(null),
    };
    mockPlanLimits = {
      resolveLimit: jest.fn().mockResolvedValue(null),
      assertWithinResolvedLimit: jest.fn(),
      assertRoomEarly: jest.fn().mockResolvedValue(undefined),
      assertNotOver: jest.fn().mockResolvedValue(undefined),
    };

    mockAccessGroupsService = {
      addUserToGroups: jest.fn(),
    };

    mockGrants = {
      listActiveGrantIdsForUser: jest.fn().mockResolvedValue([]),
      revoke: jest.fn().mockResolvedValue(undefined),
    };

    mockSupabaseService = {
      createPendingUser: jest.fn().mockResolvedValue({ id: 'new-id' }),
      deleteUser: jest.fn(),
      findAuthUser: jest.fn().mockResolvedValue({ createdAt: new Date(0) }),
      findUserIdByEmail: jest.fn(),
    };
    ownMail = true;
    mockLinks = {
      issue: jest.fn().mockResolvedValue({ linkToken: 'tok_abc-123', expiresAt: new Date() }),
      endInvite: jest.fn().mockResolvedValue(undefined),
      endOlderInvites: jest.fn().mockResolvedValue(undefined),
      checkMailCap: jest.fn().mockResolvedValue(true),
    };
    mockStore = { hmac: jest.fn((label: string, v: string) => `${label}:${v}`), delete: jest.fn().mockResolvedValue(true) };
    mockMail = { send: jest.fn().mockResolvedValue({ ok: true }) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: UsersRepository, useValue: mockRepo },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: AccessGroupsService, useValue: mockAccessGroupsService },
        { provide: SupabaseService, useValue: mockSupabaseService },
        { provide: OAuthGrantRepository, useValue: mockGrants },
        { provide: LinkService, useValue: mockLinks },
        { provide: AuthBridgeStore, useValue: mockStore },
        { provide: MailService, useValue: mockMail },
        { provide: PlanLimitsService, useValue: mockPlanLimits },
        { provide: ConfigService, useValue: { get: (k: string) => (k === 'AUTH_OWN_MAIL_ENABLED' ? String(ownMail) : undefined) } },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  // ==================== findByEmail ====================

  describe('findByEmail', () => {
    it('should delegate to repository', () => {
      const mockResult = { id: TEST_USER_ID, email: 'test@example.com' };
      mockRepo.findByEmail.mockReturnValue(mockResult);

      const result = service.findByEmail('test@example.com');

      expect(result).toEqual(mockResult);
      expect(mockRepo.findByEmail).toHaveBeenCalledWith('test@example.com');
    });
  });

  // ==================== validateEmail ====================

  describe('validateEmail', () => {
    it('should pass when email does not exist', async () => {
      mockRepo.emailExists.mockResolvedValue(false);

      await expect(service.validateEmail('new@example.com')).resolves.not.toThrow();
      expect(mockRepo.emailExists).toHaveBeenCalledWith('new@example.com');
    });

    it('should throw ConflictException when email already exists', async () => {
      mockRepo.emailExists.mockResolvedValue(true);

      await expect(service.validateEmail('existing@example.com')).rejects.toThrow(ConflictException);
    });
  });

  // ==================== createLocalUser ====================

  describe('createLocalUser', () => {
    it('should delegate to repository createInTenant', async () => {
      const dto = { name: 'Test', email: 'test@example.com', teamId: 'team-1' } as any;
      mockRepo.createInTenant.mockResolvedValue(mockUser);

      const result = await service.createLocalUser(TEST_TENANT_ID, dto);

      expect(result).toEqual(mockUser);
      expect(mockRepo.createInTenant).toHaveBeenCalledWith(TEST_TENANT_ID, dto);
    });
  });

  // ==================== associateWithAccessGroup ====================

  describe('associateWithAccessGroup', () => {
    it('should call accessGroupsService.addUserToGroups', async () => {
      mockAccessGroupsService.addUserToGroups.mockResolvedValue(undefined);

      await service.associateWithAccessGroup(TEST_USER_ID, 'group-1', TEST_TENANT_ID);

      expect(mockAccessGroupsService.addUserToGroups).toHaveBeenCalledWith(
        TEST_USER_ID,
        ['group-1'],
        TEST_TENANT_ID,
      );
    });

    it('should log warning but not throw when association fails', async () => {
      mockAccessGroupsService.addUserToGroups.mockRejectedValue(new Error('fail'));

      await expect(
        service.associateWithAccessGroup(TEST_USER_ID, 'group-1', TEST_TENANT_ID),
      ).resolves.not.toThrow();

      expect(LoggerService.logWarn).toHaveBeenCalled();
    });
  });

  // ==================== listByTenant ====================

  describe('listByTenant', () => {
    it('should return users for tenant', async () => {
      const users = [mockUser];
      mockRepo.listByTenant.mockResolvedValue(users);

      const result = await service.listByTenant(TEST_TENANT_ID);

      expect(result).toEqual(users);
      expect(mockRepo.listByTenant).toHaveBeenCalledWith(TEST_TENANT_ID, false);
    });

    it('should pass returnMetadata flag', async () => {
      mockRepo.listByTenant.mockResolvedValue([]);

      await service.listByTenant(TEST_TENANT_ID, true);

      expect(mockRepo.listByTenant).toHaveBeenCalledWith(TEST_TENANT_ID, true);
    });
  });

  // ==================== getByTenant ====================

  describe('getByTenant', () => {
    it('should return user when found', async () => {
      mockRepo.getByTenant.mockResolvedValue(mockUser);

      const result = await service.getByTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(result).toEqual(mockUser);
      expect(mockRepo.getByTenant).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_USER_ID, false);
    });

    it('should throw NotFoundException when user not found', async () => {
      mockRepo.getByTenant.mockResolvedValue(null);

      await expect(service.getByTenant(TEST_TENANT_ID, 'non-existent')).rejects.toThrow(NotFoundException);
    });

    it('should pass returnMetadata flag', async () => {
      mockRepo.getByTenant.mockResolvedValue(mockUser);

      await service.getByTenant(TEST_TENANT_ID, TEST_USER_ID, true);

      expect(mockRepo.getByTenant).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_USER_ID, true);
    });
  });

  // ==================== createUserInTenant ====================

  describe('createUserInTenant (ALY-332: one way for every address)', () => {
    const dto = { name: 'Alice', email: ' Alice@Example.COM ', teamId: 'team-1', accessGroupId: 'group-1' } as any;
    const EMAIL = 'alice@example.com';
    const live = (id = 'person-1', here: string[] = []) => ({ id, account: 'live', here });
    const invite = () => service.createUserInTenant(TEST_TENANT_ID, dto, 'operator-1');
    const refusal = () => invite().then(() => undefined, (error) => error);
    const pending = (id: string) => ({ ...mockUser, id, status: 'invited' });

    beforeEach(() => mockRepo.getByTenant.mockImplementation(async (_tenant: string, id: string) => pending(id)));

    it.each<[string, object | null, string, string | undefined]>([
      ['nobody', null, 'new-id', undefined],
      ['a person removed from here', { id: 'gone-1', account: 'deleted', here: [] }, 'gone-1', 'gone-1'],
      ['a person with an account', live(), 'person-1', undefined],
      ['a person removed here whose account lives', live('person-1', ['inactive']), 'person-1', undefined],
    ])('%s: mail limit, account, mail, rows, group, older links, in this order, and the same answer', async (_who, invitee, id, keepId) => {
      const order: string[] = [];
      const step = (name: string, value?: unknown) => async () => (order.push(name), value);
      mockRepo.findInvitee.mockImplementation(step('address', invitee));
      mockLinks.checkMailCap.mockImplementation(step('mail limit', true));
      mockSupabaseService.createPendingUser.mockImplementation(step('account', { id }));
      mockMail.send.mockImplementation(step('mail', { ok: true }));
      mockRepo.writePendingMembership.mockImplementation(step('rows'));
      mockAccessGroupsService.addUserToGroups.mockImplementation(step('group'));
      mockLinks.endOlderInvites.mockImplementation(step('older links'));

      await expect(invite()).resolves.toEqual({ ...pending(id), last_active_at: null });

      const known = (invitee as { account?: string } | null)?.account === 'live';
      expect(order).toEqual(['address', 'mail limit', ...(known ? [] : ['account']), 'mail', 'rows', 'group', 'older links']);
      if (!known) expect(mockSupabaseService.createPendingUser).toHaveBeenCalledWith(EMAIL, { name: 'Alice' }, keepId);
      expect(mockRepo.writePendingMembership).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        expect.objectContaining({ userId: id, account: (invitee as { account?: string } | null)?.account ?? null, email: EMAIL, name: 'Alice', teamId: 'team-1' }),
        expect.any(Function),
      );
      expect(mockLinks.issue).toHaveBeenCalledWith('invite', id, { tenantId: TEST_TENANT_ID, payload: { userId: id } });
      const sent = mockMail.send.mock.calls[0][0];
      expect(sent).toMatchObject({ to: EMAIL, type: 'invite' });
      expect(sent.text).toMatch(/\/accept-invite\?t=tok_abc-123/);
      expect(sent.text).toContain('Acme');
      expect(mockLinks.endOlderInvites).toHaveBeenCalledWith(id, TEST_TENANT_ID, 'tok_abc-123');
      expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
    });

    it('writes one event with ids only, and refreshes the cached teams', async () => {
      (LoggerService.logInfo as jest.Mock).mockClear();
      setUserContext('person-1', { userId: 'person-1', tenantId: TEST_TENANT_ID, teamIds: [] });
      mockRepo.findInvitee.mockResolvedValue(live());

      await invite();

      expect((LoggerService.logInfo as jest.Mock).mock.calls).toEqual([
        ['invite_created', { tenant: { id: TEST_TENANT_ID }, user: { id: 'person-1' }, data: { operatorId: 'operator-1' } }],
      ]);
      expect(getUserContext('person-1')).toBeNull();
      clearAllUserContext();
    });

    it('D-11: without our own mail it answers 503 before anything is read', async () => {
      ownMail = false;

      expect((await refusal()).getResponse()).toMatchObject({ statusCode: 503, code: 'MAIL_UNAVAILABLE' });

      for (const read of [mockRepo.findTeamInTenant, mockPlanLimits.assertRoomEarly, mockRepo.findInvitee, mockLinks.checkMailCap]) {
        expect(read).not.toHaveBeenCalled();
      }
    });

    it('a team outside the organization: 404 before the plan and the address (ALY-152)', async () => {
      mockRepo.findTeamInTenant.mockResolvedValue(null);

      expect(await refusal()).toEqual(new NotFoundException('teams.not_found'));

      expect(mockPlanLimits.assertRoomEarly).not.toHaveBeenCalled();
      expect(mockRepo.findInvitee).not.toHaveBeenCalled();
    });

    it.each(['active', 'invited'])('409 with the text of the file when the person is already %s here', async (status) => {
      mockRepo.findInvitee.mockResolvedValue(live('person-1', ['suspended', status]));

      const error = await refusal();

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toMatchObject({ code: 'users.email_already_exists' });
      expect(mockLinks.checkMailCap).not.toHaveBeenCalled();
    });

    it('over the mail limit: 429 before the provider, and nothing is left behind', async () => {
      mockLinks.checkMailCap.mockResolvedValue(false);

      expect((await refusal()).getResponse()).toMatchObject({ code: 'MAIL_RATE_LIMITED' });

      expect(mockLinks.checkMailCap).toHaveBeenCalledWith('invite', EMAIL, TEST_TENANT_ID, 'invite');
      expect(mockSupabaseService.createPendingUser).not.toHaveBeenCalled();
      expect(mockLinks.issue).not.toHaveBeenCalled();
    });

    // AC-12
    describe('a failure', () => {
      const failures: Array<[string, () => void, number]> = [
        ['the mail', () => mockMail.send.mockResolvedValue({ ok: false, code: 'down' }), 503],
        ['the database', () => mockRepo.writePendingMembership.mockRejectedValue(new Error('db down')), 500],
        ['a 404 of the write', () => mockRepo.writePendingMembership.mockRejectedValue(new NotFoundException('teams.not_found')), 404],
      ];

      it.each(failures)('%s, new address: ends its own link and removes the account it created', async (_what, arrange, status) => {
        arrange();

        expect((await refusal()).getStatus()).toBe(status);

        expect(mockLinks.endInvite.mock.calls).toEqual([['tok_abc-123']]);
        expect(mockLinks.endOlderInvites).not.toHaveBeenCalled();
        expect(mockSupabaseService.deleteUser.mock.calls).toEqual([['new-id']]);
      });

      it.each(failures)('%s, person with an account: ends only its own link', async (_what, arrange, status) => {
        mockRepo.findInvitee.mockResolvedValue(live());
        arrange();

        expect((await refusal()).getStatus()).toBe(status);

        expect(mockLinks.endInvite.mock.calls).toEqual([['tok_abc-123']]);
        expect(mockLinks.endOlderInvites).not.toHaveBeenCalled();
        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      });

      it('keeps an account that a person uses by now', async () => {
        mockMail.send.mockResolvedValue({ ok: false });
        mockRepo.findLiveById.mockResolvedValue({ id: 'new-id', status: 'active' });

        await refusal();

        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      });

      it('a failed mail gives the 60 s cooldown back and logs no address; a sent one keeps the cooldown (BR-09)', async () => {
        await invite();
        expect(mockStore.delete).not.toHaveBeenCalled();
        mockMail.send.mockResolvedValue({ ok: false });
        (LoggerService.logError as jest.Mock).mockClear();

        await refusal();

        expect(mockStore.delete).toHaveBeenCalledWith('mail_cap', `cd:invite:mail-recipient:${EMAIL}`);
        expect(JSON.stringify((LoggerService.logError as jest.Mock).mock.calls)).not.toContain(EMAIL);
      });

      it('ending the older links: the invite stands, and an event with ids only is logged (S-04)', async () => {
        mockLinks.endOlderInvites.mockRejectedValue(new Error(`boom ${EMAIL}`));
        (LoggerService.logError as jest.Mock).mockClear();

        await expect(invite()).resolves.toBeDefined();

        expect((LoggerService.logError as jest.Mock).mock.calls).toEqual([
          ['invite_older_links_not_ended', { tenant: { id: TEST_TENANT_ID }, user: { id: 'new-id' } }],
        ]);
      });

      it('a rate limit of the provider reaches the client as it is (ALY-226 AC-05)', async () => {
        mockSupabaseService.createPendingUser.mockRejectedValue(new AuthBoundaryError('AUTH_PROVIDER_RATE_LIMITED'));

        expect(await refusal()).toBeInstanceOf(AuthBoundaryError);
      });

      it('another provider failure is an error, without a lookup', async () => {
        mockSupabaseService.createPendingUser.mockRejectedValue(new Error('auth.link_target_failed'));

        expect(await refusal()).toBeInstanceOf(InternalServerErrorException);
        expect(mockSupabaseService.findUserIdByEmail).not.toHaveBeenCalled();
      });
    });

    describe('the address changes hands meanwhile', () => {
      const changes: Array<[string, () => Error]> = [
        ['the write finds another person', () => new InviteeChangedError()],
        ['the unique key refuses', () => Object.assign(new Error('Unique constraint'), { code: 'P2002' })],
      ];

      it.each(changes)('%s: goes on once as for that person, with one mail limit', async (_what, error) => {
        mockRepo.findInvitee.mockResolvedValueOnce(null).mockResolvedValue(live());
        mockRepo.writePendingMembership.mockRejectedValueOnce(error());
        mockLinks.issue.mockResolvedValueOnce({ linkToken: 'first' }).mockResolvedValueOnce({ linkToken: 'second' });

        await expect(invite()).resolves.toMatchObject({ id: 'person-1' });

        expect(mockLinks.endInvite.mock.calls).toEqual([['first']]);
        expect(mockSupabaseService.deleteUser.mock.calls).toEqual([['new-id']]);
        expect(mockLinks.checkMailCap).toHaveBeenCalledTimes(1);
        expect(mockLinks.endOlderInvites).toHaveBeenCalledWith('person-1', TEST_TENANT_ID, 'second');
      });

      it.each(changes)('%s twice: 503, both links ended', async (_what, error) => {
        mockRepo.findInvitee.mockResolvedValue(live());
        mockRepo.writePendingMembership.mockRejectedValue(error());

        expect((await refusal()).getResponse()).toMatchObject({ code: 'MAIL_UNAVAILABLE' });

        expect(mockRepo.writePendingMembership).toHaveBeenCalledTimes(2);
        expect(mockLinks.endInvite).toHaveBeenCalledTimes(2);
      });

      it('invited here by another request: 409', async () => {
        mockRepo.findInvitee.mockResolvedValueOnce(live()).mockResolvedValue(live('person-1', ['invited']));
        mockRepo.writePendingMembership.mockRejectedValue(new InviteeChangedError());

        expect((await refusal()).getResponse()).toMatchObject({ code: 'users.email_already_exists' });
        expect(mockLinks.endInvite).toHaveBeenCalledTimes(1);
      });
    });

    describe('an account of nobody at the provider (ALY-94 D-11)', () => {
      beforeEach(() => {
        mockSupabaseService.createPendingUser.mockRejectedValue(new ProviderAddressTakenError());
        mockSupabaseService.findUserIdByEmail.mockResolvedValue('left-over');
        mockSupabaseService.findAuthUser.mockResolvedValue({ createdAt: new Date(Date.now() - 21 * 60_000) });
      });

      it('an old one is deleted first, then created again', async () => {
        mockSupabaseService.createPendingUser.mockReset().mockRejectedValueOnce(new ProviderAddressTakenError()).mockResolvedValueOnce({ id: 'new-id' });

        await expect(invite()).resolves.toMatchObject({ id: 'new-id' });

        expect(mockRepo.personExists).toHaveBeenCalledWith('left-over', EMAIL);
        expect(mockSupabaseService.deleteUser.mock.calls).toEqual([['left-over']]);
      });

      it('a failed delete is an error: nothing is created', async () => {
        mockSupabaseService.deleteUser.mockRejectedValue(new Error('provider down'));

        expect(await refusal()).toBeInstanceOf(InternalServerErrorException);

        expect(mockSupabaseService.createPendingUser).toHaveBeenCalledTimes(1);
        expect(mockRepo.writePendingMembership).not.toHaveBeenCalled();
      });

      it.each([
        ['a person has the id or address', () => mockRepo.personExists.mockResolvedValue(true)],
        ['the account is younger than twenty minutes', () => mockSupabaseService.findAuthUser.mockResolvedValue({ createdAt: new Date() })],
        ['the account is gone', () => mockSupabaseService.findAuthUser.mockResolvedValue(null)],
        ['the lookup finds no account', () => mockSupabaseService.findUserIdByEmail.mockResolvedValue(null)],
      ])('503 when %s and nobody here has the address', async (_case, arrange) => {
        arrange();

        expect((await refusal()).getResponse()).toMatchObject({ code: 'MAIL_UNAVAILABLE' });

        expect(mockMail.send).not.toHaveBeenCalled();
        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      });
    });
  });

  // ==================== updateInTenant ====================

  describe('updateInTenant', () => {
    it('should update user after verifying existence', async () => {
      mockRepo.getByTenant.mockResolvedValue(mockUser);
      const dto = { name: 'Updated Name' } as any;
      mockRepo.updateInTenant.mockResolvedValue({ ...mockUser, name: 'Updated Name' });

      const result = await service.updateInTenant(TEST_TENANT_ID, TEST_USER_ID, dto, 'the-caller');

      expect(result.name).toBe('Updated Name');
      expect(mockRepo.getByTenant).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_USER_ID, false);
      expect(mockRepo.updateInTenant).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_USER_ID, dto, 'the-caller');
    });

    it('should throw NotFoundException when user not found', async () => {
      mockRepo.getByTenant.mockResolvedValue(null);

      await expect(
        service.updateInTenant(TEST_TENANT_ID, 'non-existent', { name: 'Test' } as any),
      ).rejects.toThrow(NotFoundException);
      expect(mockRepo.updateInTenant).not.toHaveBeenCalled();
    });
  });

  // ==================== updateStatusInTenant ====================

  describe('updateStatusInTenant', () => {
    it('never calls Supabase, so a failed database write leaves the Supabase user untouched (AC-01)', async () => {
      mockRepo.getByTenant.mockResolvedValue(mockUser);
      mockRepo.updateStatusInTenant.mockRejectedValue(new Error('tx rolled back'));

      await expect(
        service.updateStatusInTenant(TEST_TENANT_ID, TEST_USER_ID, 'inactive', 'operator-id'),
      ).rejects.toThrow('tx rolled back');

      for (const fn of Object.values(mockSupabaseService)) expect(fn).not.toHaveBeenCalled();
    });

    it('should update status with valid transition (active → inactive)', async () => {
      mockRepo.getByTenant.mockResolvedValue({ ...mockUser, status: 'active' });
      mockRepo.updateStatusInTenant.mockResolvedValue({ ...mockUser, status: 'inactive' });

      const result = await service.updateStatusInTenant(TEST_TENANT_ID, TEST_USER_ID, 'inactive', 'operator-id');

      expect(result.status).toBe('inactive');
      // no caller permissions given: holds nothing (ALY-302); a deactivation takes no seat check
      expect(mockRepo.updateStatusInTenant).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_USER_ID, 'inactive', false, undefined);
    });

    it('should update status with valid transition (deactivated → active)', async () => {
      mockRepo.getByTenant.mockResolvedValue({ ...mockUser, status: 'inactive' });
      mockRepo.getByTenantAnyStatus.mockResolvedValue({ tenant_users: [{ status: 'suspended' }] });
      mockRepo.updateStatusInTenant.mockResolvedValue({ ...mockUser, status: 'active' });

      const result = await service.updateStatusInTenant(TEST_TENANT_ID, TEST_USER_ID, 'active', 'operator-id');

      expect(result.status).toBe('active');
    });

    it('should throw ForbiddenException for invalid transition (active → invited)', async () => {
      mockRepo.getByTenant.mockResolvedValue({ ...mockUser, status: 'active' });

      await expect(
        service.updateStatusInTenant(TEST_TENANT_ID, TEST_USER_ID, 'invited', 'operator-id'),
      ).rejects.toThrow(ForbiddenException);
      expect(mockRepo.updateStatusInTenant).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when user not found', async () => {
      mockRepo.getByTenant.mockResolvedValue(null);

      await expect(
        service.updateStatusInTenant(TEST_TENANT_ID, 'non-existent', 'inactive', 'operator-id'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ==================== updateAccessGroupInTenant ====================

  describe('updateAccessGroupInTenant', () => {
    it('should update access group successfully', async () => {
      mockRepo.getByTenant.mockResolvedValue(mockUser);
      mockRepo.updateAccessGroupInTenant.mockResolvedValue(mockUser);

      const result = await service.updateAccessGroupInTenant(
        TEST_TENANT_ID,
        TEST_USER_ID,
        'new-group-id',
        'operator-id',
      );

      expect(result).toEqual(mockUser);
      expect(mockRepo.updateAccessGroupInTenant).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        TEST_USER_ID,
        'new-group-id',
      );
    });

    it('should throw ForbiddenException when operator tries to change own group', async () => {
      await expect(
        service.updateAccessGroupInTenant(TEST_TENANT_ID, TEST_USER_ID, 'group-1', TEST_USER_ID),
      ).rejects.toThrow(ForbiddenException);
      expect(mockRepo.updateAccessGroupInTenant).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when user not found', async () => {
      mockRepo.getByTenant.mockResolvedValue(null);

      await expect(
        service.updateAccessGroupInTenant(TEST_TENANT_ID, 'non-existent', 'group-1', 'operator-id'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ==================== deleteInTenant ====================

  describe('deleteInTenant', () => {
    const activeRow = { id: TEST_USER_ID, status: 'active' };
    const FULL = { mode: 'full', counts: {} };
    const PARTIAL = { mode: 'partial', counts: {} };
    const closedHereRow = { id: TEST_USER_ID, status: 'active', tenant_users: [{ status: 'inactive' }] };

    it('commits the database delete before calling Supabase', async () => {
      const order: string[] = [];
      mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
      mockRepo.deleteInTenant.mockImplementation(async () => {
        order.push('db');
        return FULL;
      });
      mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['g1']);
      mockGrants.revoke.mockImplementation(async () => {
        order.push('oauth');
      });
      mockSupabaseService.deleteUser.mockImplementation(async () => {
        order.push('supabase');
        return true;
      });

      await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

      expect(order).toEqual(['db', 'oauth', 'supabase']);
      expect(mockRepo.deleteInTenant).toHaveBeenCalledWith(TEST_TENANT_ID, TEST_USER_ID, false); // no permissions given (ALY-302)
      expect(mockSupabaseService.deleteUser).toHaveBeenCalledWith(TEST_USER_ID);
    });

    it('does not touch Supabase when the database delete fails (AC-01)', async () => {
      mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
      mockRepo.deleteInTenant.mockRejectedValue(new Error('tx rolled back'));

      await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow('tx rolled back');
      expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
    });

    it('answers a specific error and logs ids only when Supabase fails after the commit (AC-02)', async () => {
      mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
      mockRepo.deleteInTenant.mockResolvedValue(FULL);
      mockSupabaseService.deleteUser.mockRejectedValue(new Error('boom for someone@example.com'));

      await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow(
        new InternalServerErrorException('users.supabase_sync_failed'),
      );

      expect(mockRepo.deleteInTenant).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify((LoggerService.logError as jest.Mock).mock.calls);
      expect(logged).toContain(TEST_USER_ID);
      expect(logged).not.toContain('someone@example.com');
      expect(logged).not.toContain('boom');
    });

    it('retry after a partial failure only re-runs the Supabase step (AC-03)', async () => {
      mockRepo.getByTenantAnyStatus.mockResolvedValue({
        id: TEST_USER_ID,
        status: 'deleted',
        tenant_users: [{ status: 'inactive' }],
      });
      mockSupabaseService.deleteUser.mockResolvedValue(true);

      await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).resolves.toEqual({ mode: 'full' });

      expect(mockRepo.deleteInTenant).not.toHaveBeenCalled();
      expect(mockSupabaseService.deleteUser).toHaveBeenCalledWith(TEST_USER_ID);
    });

    it('keeps answering not found when the member was deleted via another tenant and is still active here', async () => {
      mockRepo.getByTenantAnyStatus.mockResolvedValue({
        id: TEST_USER_ID,
        status: 'deleted',
        tenant_users: [{ status: 'active' }],
      });

      await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow(NotFoundException);
      expect(mockRepo.deleteInTenant).not.toHaveBeenCalled();
      expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
    });

    describe('OAuth grant revocation (ALY-99.3, AC-07, D-11)', () => {
      const deletedRow = { id: TEST_USER_ID, status: 'deleted', tenant_users: [{ status: 'inactive' }] };

      it('revokes every active grant of the user with a security actor, once each', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
        mockRepo.deleteInTenant.mockResolvedValue(FULL);
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['g1', 'g2']);
        mockSupabaseService.deleteUser.mockResolvedValue(true);

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(mockGrants.listActiveGrantIdsForUser).toHaveBeenCalledWith(TEST_USER_ID, undefined);
        expect(mockGrants.revoke).toHaveBeenCalledTimes(2);
        expect(mockGrants.revoke).toHaveBeenCalledWith('g1', expect.objectContaining({ userId: null, reason: 'security' }));
        expect(mockGrants.revoke).toHaveBeenCalledWith('g2', expect.objectContaining({ reason: 'security' }));
      });

      it('revokes on the retry path too, before Supabase', async () => {
        const order: string[] = [];
        mockRepo.getByTenantAnyStatus.mockResolvedValue(deletedRow);
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['g1']);
        mockGrants.revoke.mockImplementation(async () => { order.push('oauth'); });
        mockSupabaseService.deleteUser.mockImplementation(async () => { order.push('supabase'); return true; });

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(mockRepo.deleteInTenant).not.toHaveBeenCalled();
        expect(order).toEqual(['oauth', 'supabase']);
      });

      it('fails the removal retryably and skips Supabase when a revoke throws; the retry then succeeds', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
        mockRepo.deleteInTenant.mockResolvedValue(FULL);
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['g1']);
        mockGrants.revoke.mockRejectedValueOnce(new Error('oauth storage down for someone@example.com'));

        await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow(
          new InternalServerErrorException('users.oauth_revocation_failed'),
        );
        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
        expect(JSON.stringify((LoggerService.logError as jest.Mock).mock.calls)).not.toContain('someone@example.com');

        mockRepo.getByTenantAnyStatus.mockResolvedValue(deletedRow);
        mockSupabaseService.deleteUser.mockResolvedValue(true);
        await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).resolves.toEqual({ mode: 'full' });
        expect(mockRepo.deleteInTenant).toHaveBeenCalledTimes(1);
        expect(mockSupabaseService.deleteUser).toHaveBeenCalledTimes(1);
      });

      it('fails retryably when listing the grants throws', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(deletedRow);
        mockGrants.listActiveGrantIdsForUser.mockRejectedValue(new Error('down'));

        await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow('users.oauth_revocation_failed');
        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      });

      it('proceeds to Supabase when the user has no active grants', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
        mockRepo.deleteInTenant.mockResolvedValue(FULL);
        mockSupabaseService.deleteUser.mockResolvedValue(true);

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(mockGrants.revoke).not.toHaveBeenCalled();
        expect(mockSupabaseService.deleteUser).toHaveBeenCalledWith(TEST_USER_ID);
      });
    });

    describe('removal audit log (ALY-214 D-05, AC-09)', () => {
      const COUNTS = {
        tenantUsers: 1, kbSpaces: 2, accessGroupLinks: 3, teamMembers: 4, userTenantSettings: 5,
        conversationMessages: 6, conversations: 7, memories: 8, hookCredentials: 9, inviteTokens: 10,
        todoItems: 11, authPats: 12, llmProviders: 13,
      };
      const ZERO = Object.fromEntries(Object.keys(COUNTS).map((k) => [k, 0]));
      const EMAIL = 'someone@example.com';

      const steps = () =>
        (LoggerService.logInfo as jest.Mock).mock.calls
          .filter(([message]) => message === 'User removal step')
          .map(([, ctx]) => ctx.data);
      const stepOf = (name: string) => steps().find((d) => d.step === name);

      beforeEach(() => {
        (LoggerService.logInfo as jest.Mock).mockClear();
      });

      afterEach(() => {
        const logged = JSON.stringify((LoggerService.logInfo as jest.Mock).mock.calls);
        expect(logged).not.toContain(EMAIL);
      });

      it('partial: logs mode, tenant id, per-entity counts, OAuth count and the skipped Supabase step', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue({ ...activeRow, email: EMAIL });
        mockRepo.deleteInTenant.mockResolvedValue({ mode: 'partial', counts: COUNTS });
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['g1', 'g2']);

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(stepOf('database')).toEqual({
          mode: 'partial', tenantId: TEST_TENANT_ID, userId: TEST_USER_ID, step: 'database', counts: COUNTS,
        });
        expect(stepOf('oauth_grant_revocation')).toEqual({
          mode: 'partial', tenantId: TEST_TENANT_ID, userId: TEST_USER_ID, step: 'oauth_grant_revocation',
          counts: { grantsListed: 2, grantsRevoked: 2 }, grantTenantFilter: TEST_TENANT_ID,
        });
        expect(stepOf('supabase_delete_user')).toEqual({
          mode: 'partial', tenantId: TEST_TENANT_ID, userId: TEST_USER_ID, step: 'supabase_delete_user',
          counts: { usersDeleted: 0 }, skipped: true,
        });
      });

      it('full: logs the Supabase step with count 1 and the OAuth filter as all', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue({ ...activeRow, email: EMAIL });
        mockRepo.deleteInTenant.mockResolvedValue({ mode: 'full', counts: COUNTS });
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['g1']);
        mockSupabaseService.deleteUser.mockResolvedValue(true);

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(stepOf('database')).toEqual(expect.objectContaining({ mode: 'full', tenantId: TEST_TENANT_ID, counts: COUNTS }));
        expect(stepOf('oauth_grant_revocation')).toEqual(
          expect.objectContaining({ mode: 'full', counts: { grantsListed: 1, grantsRevoked: 1 }, grantTenantFilter: 'all' }),
        );
        expect(stepOf('supabase_delete_user')).toEqual(
          expect.objectContaining({ mode: 'full', tenantId: TEST_TENANT_ID, counts: { usersDeleted: 1 } }),
        );
        expect(stepOf('supabase_delete_user').skipped).toBeUndefined();
      });

      it('partial retry (D-07): database step is a zero-count no-op, OAuth re-run is logged', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(closedHereRow);
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['gA']);

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(stepOf('database')).toEqual(
          expect.objectContaining({ mode: 'partial', tenantId: TEST_TENANT_ID, counts: ZERO, noop: true }),
        );
        expect(stepOf('oauth_grant_revocation')).toEqual(
          expect.objectContaining({ mode: 'partial', counts: { grantsListed: 1, grantsRevoked: 1 } }),
        );
        expect(stepOf('supabase_delete_user')).toEqual(expect.objectContaining({ skipped: true }));
      });

      it('repository no-op path: database step carries noop true and its counts', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
        mockRepo.deleteInTenant.mockResolvedValue({ mode: 'partial', counts: ZERO, noop: true });

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(stepOf('database')).toEqual(expect.objectContaining({ mode: 'partial', counts: ZERO, noop: true }));
      });

      it('full retry (user already deleted): database no-op, Supabase count 1', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue({ id: TEST_USER_ID, status: 'deleted', tenant_users: [{ status: 'inactive' }] });
        mockSupabaseService.deleteUser.mockResolvedValue(true);

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(stepOf('database')).toEqual(expect.objectContaining({ mode: 'full', counts: ZERO, noop: true }));
        expect(stepOf('supabase_delete_user')).toEqual(expect.objectContaining({ counts: { usersDeleted: 1 } }));
      });
    });

    describe('partial removal (ALY-214 D-06, D-07, AC-03, AC-08)', () => {
      it('revokes only the grants of the removing tenant and never calls Supabase (AC-03)', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
        mockRepo.deleteInTenant.mockResolvedValue(PARTIAL);
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['gA']);

        await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).resolves.toEqual({ mode: 'partial' });

        expect(mockGrants.listActiveGrantIdsForUser).toHaveBeenCalledWith(TEST_USER_ID, TEST_TENANT_ID);
        expect(mockGrants.revoke).toHaveBeenCalledWith('gA', expect.objectContaining({ reason: 'security' }));
        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      });

      it('re-runs the tenant grant revocation and succeeds when the repository reports a partial no-op', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
        mockRepo.deleteInTenant.mockResolvedValue({ ...PARTIAL, noop: true });
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['gA']);

        await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).resolves.toEqual({ mode: 'partial' });
        expect(mockGrants.listActiveGrantIdsForUser).toHaveBeenCalledWith(TEST_USER_ID, TEST_TENANT_ID);
        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      });

      it('names the step when the revocation fails, and the second call re-runs only the revocation (AC-08)', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
        mockRepo.deleteInTenant.mockResolvedValue(PARTIAL);
        mockGrants.listActiveGrantIdsForUser.mockResolvedValue(['gA']);
        mockGrants.revoke.mockRejectedValueOnce(new Error('down'));

        const failure = await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID).catch((e) => e);
        expect(failure).toBeInstanceOf(InternalServerErrorException);
        expect(failure.message).toBe('users.oauth_revocation_failed');
        expect(failure.step).toBe('oauth_grant_revocation');
        expect(failure.getResponse()).toEqual(expect.objectContaining({ step: 'oauth_grant_revocation' }));

        mockRepo.getByTenantAnyStatus.mockResolvedValue(closedHereRow);
        await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).resolves.toEqual({ mode: 'partial' });

        expect(mockRepo.deleteInTenant).toHaveBeenCalledTimes(1);
        expect(mockGrants.revoke).toHaveBeenCalledTimes(2);
        expect(mockGrants.listActiveGrantIdsForUser).toHaveBeenLastCalledWith(TEST_USER_ID, TEST_TENANT_ID);
        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      });

      it('names the Supabase step when the full removal Supabase call fails', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(activeRow);
        mockRepo.deleteInTenant.mockResolvedValue(FULL);
        mockSupabaseService.deleteUser.mockRejectedValue(new Error('x'));

        const failure = await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID).catch((e) => e);
        expect(failure.message).toBe('users.supabase_sync_failed');
        expect(failure.step).toBe('supabase_delete_user');
      });

      it('retry branch skips the repository removal and Supabase (D-07)', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(closedHereRow);

        await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).resolves.toEqual({ mode: 'partial' });

        expect(mockRepo.deleteInTenant).not.toHaveBeenCalled();
        expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      });

      it('does not take the retry branch for an unknown user or a user without a row in this tenant', async () => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue(null);
        await expect(service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID)).rejects.toThrow(NotFoundException);
        expect(mockGrants.listActiveGrantIdsForUser).not.toHaveBeenCalled();
      });

      it.each([
        ['an active row', [{ status: 'active' }]],
        ['an invited row', [{ status: 'invited' }]],
        ['mixed rows', [{ status: 'inactive' }, { status: 'active' }]],
        ['no tenant rows loaded', undefined],
      ])('does not take the retry branch with %s', async (_label, tenantUsers) => {
        mockRepo.getByTenantAnyStatus.mockResolvedValue({ id: TEST_USER_ID, status: 'active', tenant_users: tenantUsers });
        mockRepo.deleteInTenant.mockResolvedValue(PARTIAL);

        await service.deleteInTenant(TEST_TENANT_ID, TEST_USER_ID);

        expect(mockRepo.deleteInTenant).toHaveBeenCalledTimes(1);
      });
    });

    it('should throw NotFoundException when user not found', async () => {
      mockRepo.getByTenantAnyStatus.mockResolvedValue(null);

      await expect(service.deleteInTenant(TEST_TENANT_ID, 'non-existent')).rejects.toThrow(NotFoundException);
      expect(mockRepo.deleteInTenant).not.toHaveBeenCalled();
      expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
    });
  });

  // ==================== member plan limit (ALY-238.4) ====================

  describe('member plan limit (ALY-238)', () => {
    const limitError = () =>
      apiError('PLAN_LIMIT_REACHED', 'Your plan allows at most 1 member. You already have 1.', {
        feature: 'max_members',
        limit: 1,
        current: 1,
      });
    const dto = { name: 'N', email: 'n@example.com', teamId: 'team-1' } as any;
    const refuse = () => {
      mockPlanLimits.assertRoomEarly.mockRejectedValue(limitError());
    };

    it('refuses POST /users at the limit with PLAN_LIMIT_REACHED (not 500), before the address is read', async () => {
      refuse();
      const err = await service.createUserInTenant(TEST_TENANT_ID, dto).catch((e) => e);

      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse().code).toBe('PLAN_LIMIT_REACHED');
      expect(mockPlanLimits.assertRoomEarly).toHaveBeenCalledWith({ tenantId: TEST_TENANT_ID, feature: PLAN_FEATURES.MAX_MEMBERS });
      expect(mockRepo.findInvitee).not.toHaveBeenCalled();
      expect(mockSupabaseService.createPendingUser).not.toHaveBeenCalled();
      expect(mockMail.send).not.toHaveBeenCalled();
    });

    // ALY-342 AC-18: the early check passed, then another request took the last place
    it('the check inside the write refuses: the refusal, or a 503 when busy, and the account of this request goes', async () => {
      const busy = Object.assign(new Error('timeout'), { code: 'P2028' });
      mockRepo.writePendingMembership.mockRejectedValueOnce(limitError()).mockRejectedValueOnce(busy);

      await expect(service.createUserInTenant(TEST_TENANT_ID, dto)).rejects.toMatchObject({ status: 403, response: { code: 'PLAN_LIMIT_REACHED' } });
      await expect(service.createUserInTenant(TEST_TENANT_ID, dto)).rejects.toMatchObject({ status: 503, response: { code: 'PLAN_LIMIT_BUSY' } });

      expect(mockSupabaseService.deleteUser.mock.calls).toEqual([['new-id'], ['new-id']]);
      expect(mockLinks.endInvite).toHaveBeenCalledTimes(2);
    });

    it('keeps the permission/team error before the limit check', async () => {
      mockRepo.findTeamInTenant.mockResolvedValue(null);
      await expect(service.createUserInTenant(TEST_TENANT_ID, dto)).rejects.toThrow(NotFoundException);
      expect(mockPlanLimits.assertRoomEarly).not.toHaveBeenCalled();
    });

    it('resend asks assertNotOver and sends nothing when refused', async () => {
      mockRepo.getByTenant.mockResolvedValue({ ...mockUser, status: 'invited' });
      mockPlanLimits.assertNotOver.mockRejectedValue(limitError());

      const err = await service.resendInvite(TEST_TENANT_ID, TEST_USER_ID).catch((e) => e);

      expect(err.getResponse().code).toBe('PLAN_LIMIT_REACHED');
      expect(mockPlanLimits.assertNotOver).toHaveBeenCalledWith({
        tenantId: TEST_TENANT_ID,
        feature: PLAN_FEATURES.MAX_MEMBERS,
      });
      expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      expect(mockMail.send).not.toHaveBeenCalled();
    });

    it('resend is not a creation: it never uses assertRoomEarly', async () => {
      mockRepo.getByTenant.mockResolvedValue({ ...mockUser, status: 'invited' });

      await expect(service.resendInvite(TEST_TENANT_ID, TEST_USER_ID)).resolves.toBeUndefined();
      expect(mockPlanLimits.assertRoomEarly).not.toHaveBeenCalled();
      expect(mockMail.send).toHaveBeenCalledTimes(1);
    });
  });

  // ==================== resendInvite ====================

  describe('resendInvite', () => {
    const resend = () => service.resendInvite(TEST_TENANT_ID, TEST_USER_ID);

    beforeEach(() => {
      mockRepo.getByTenant.mockResolvedValue({ ...mockUser, status: 'invited' });
      mockRepo.findLiveById.mockResolvedValue({ id: TEST_USER_ID, status: 'invited' });
    });

    it('ALY-332 AC-13: limit, new link, mail, then the older links of this organization', async () => {
      await resend();

      expect(mockLinks.issue).toHaveBeenCalledWith('invite', TEST_USER_ID, expect.objectContaining({ tenantId: TEST_TENANT_ID }));
      expect(mockLinks.endOlderInvites).toHaveBeenCalledWith(TEST_USER_ID, TEST_TENANT_ID, 'tok_abc-123');
      const [limit, issue, mail, older] = [mockLinks.checkMailCap, mockLinks.issue, mockMail.send, mockLinks.endOlderInvites].map((m) => m.mock.invocationCallOrder[0]);
      expect([limit, issue, mail, older]).toEqual([limit, issue, mail, older].sort((a, b) => a - b));
      expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      expect(mockSupabaseService.createPendingUser).not.toHaveBeenCalled();
    });

    it('D-11: without our own mail it answers 503 before anything is read, and touches no account', async () => {
      ownMail = false;

      await expect(resend()).rejects.toMatchObject({ status: 503, response: { code: 'MAIL_UNAVAILABLE' } });

      expect(mockRepo.getByTenant).not.toHaveBeenCalled();
      expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
    });

    it('creates the missing provider account of a person who never activated it', async () => {
      mockSupabaseService.findAuthUser.mockResolvedValue(null);

      await resend();

      expect(mockSupabaseService.createPendingUser).toHaveBeenCalledWith(mockUser.email, { name: mockUser.name }, TEST_USER_ID);
      expect(mockMail.send).toHaveBeenCalledTimes(1);
    });

    it('never asks the provider about a working account', async () => {
      mockRepo.findLiveById.mockResolvedValue({ id: TEST_USER_ID, status: 'active' });

      await resend();

      expect(mockSupabaseService.findAuthUser).not.toHaveBeenCalled();
      expect(mockMail.send).toHaveBeenCalledTimes(1);
    });

    it('a failed mail answers 503, ends only the new link and keeps the older one', async () => {
      mockMail.send.mockResolvedValue({ ok: false, code: 'MAIL_UNAVAILABLE' });

      await expect(resend()).rejects.toMatchObject({ status: 503, response: { code: 'MAIL_UNAVAILABLE' } });

      expect(mockLinks.endInvite.mock.calls).toEqual([['tok_abc-123']]);
      expect(mockLinks.endOlderInvites).not.toHaveBeenCalled();
    });

    it('over the mail limit: 429 before the provider', async () => {
      mockLinks.checkMailCap.mockResolvedValue(false);

      await expect(resend()).rejects.toMatchObject({ status: 429, response: { code: 'MAIL_RATE_LIMITED' } });

      expect(mockSupabaseService.findAuthUser).not.toHaveBeenCalled();
      expect(mockMail.send).not.toHaveBeenCalled();
    });

    it('answers 403 for a person who is not invited, also when they accepted meanwhile: no mail', async () => {
      mockRepo.getByTenant.mockResolvedValueOnce({ ...mockUser, status: 'invited' }).mockResolvedValue({ ...mockUser, status: 'active' });

      await expect(resend()).rejects.toThrow(ForbiddenException);
      await expect(resend()).rejects.toThrow(ForbiddenException);

      expect(mockLinks.issue).not.toHaveBeenCalled();
      expect(mockMail.send).not.toHaveBeenCalled();
    });

    it('fails when the provider does not answer: nothing created, deleted or mailed', async () => {
      mockSupabaseService.findAuthUser.mockRejectedValue(new Error('auth.user_lookup_failed'));

      await expect(resend()).rejects.toThrow(InternalServerErrorException);

      expect(mockSupabaseService.createPendingUser).not.toHaveBeenCalled();
      expect(mockSupabaseService.deleteUser).not.toHaveBeenCalled();
      expect(mockMail.send).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when user not found', async () => {
      mockRepo.getByTenant.mockResolvedValue(null);

      await expect(service.resendInvite(TEST_TENANT_ID, 'non-existent')).rejects.toThrow(NotFoundException);
    });
  });

  describe('findDeletedByEmail', () => {
    it('should delegate to repository', async () => {
      const deletedUser = { id: 'deleted-1', email: 'deleted@example.com' };
      mockRepo.findDeletedByEmail.mockResolvedValue(deletedUser);

      const result = await service.findDeletedByEmail('deleted@example.com');

      expect(result).toEqual(deletedUser);
      expect(mockRepo.findDeletedByEmail).toHaveBeenCalledWith('deleted@example.com');
    });
  });

  describe('anonymizeDeletedUser', () => {
    it('should delegate to repository', async () => {
      mockRepo.anonymizeAndDetach.mockResolvedValue(undefined);

      await service.anonymizeDeletedUser('user-1');

      expect(mockRepo.anonymizeAndDetach).toHaveBeenCalledWith('user-1');
    });
  });

  // ==================== own-mail invites (ALY-225.3) ====================
});

// ==================== ALY-305.5: removal of a person with other organizations ====================

interface Row {
  id: string;
  tenant_id: string;
  status: string;
  /** Status of that organization. */
  organization: string;
  /** Whose membership; the person under test unless said otherwise. */
  user?: string;
}

const HERE = TEST_TENANT_ID;
const here = (status: string): Row => ({ id: 'tu-here', tenant_id: HERE, status, organization: 'active' });
const other = (status: string, organization = 'active'): Row => ({ id: 'tu-other', tenant_id: 'tenant-b', status, organization });

const matches = (value: string, filter: any): boolean =>
  filter === undefined ||
  (typeof filter === 'string'
    ? value === filter
    : (filter.in === undefined || filter.in.includes(value)) && filter.not !== value);

/**
 * One person and their memberships behind the real repository: the fake applies the filters each query states,
 * keeps what was written and rolls a failed transaction back.
 */
function removalWorld(
  memberships: Row[],
  account = 'active',
  options: { memberLimit?: number; managesAccess?: boolean; spacesFail?: boolean } = {},
) {
  let state = { account, rows: structuredClone(memberships), writes: [] as string[] };
  let onLock: (() => void) | undefined;

  const rowsWhere = (where: any) =>
    state.rows.filter(
      (row) =>
        matches(row.user ?? TEST_USER_ID, where.user_id) &&
        matches(row.tenant_id, where.tenant_id) &&
        matches(row.status, where.status) &&
        matches(row.organization, where.tenant?.status),
    );
  const models: Record<string, Record<string, (args: any) => unknown>> = {
    user: {
      findFirst: ({ where, select }) => {
        const some = where.tenant_users?.some;
        if (some && rowsWhere({ ...some, user_id: where.id }).length === 0) return null;
        const own = rowsWhere({ ...select?.tenant_users?.where, user_id: where.id }).map(({ status }) => ({ status }));
        return { id: where.id, status: state.account, tenant_users: own };
      },
      update: ({ data }) => {
        state.account = data.status ?? state.account;
        state.writes.push('user');
        return {};
      },
    },
    tenantUser: {
      count: ({ where }) => rowsWhere(where).length,
      findMany: ({ where }) => rowsWhere(where).map(({ id, status }) => ({ id, status })),
      updateMany: ({ where, data }) => {
        const found = rowsWhere(where);
        found.forEach((row) => (row.status = data.status));
        state.writes.push('tenantUser');
        return { count: found.length };
      },
    },
    // managesAccess: the person's group gives manage, and somebody active holds it
    accessGroupPermission: { findFirst: () => (options.managesAccess ? { id: 'p1' } : null), findMany: () => [] },
    // no paid seats: the limit of the plan applies
    organizationEntitlement: { findUnique: () => null },
    planFeature: {
      findFirst: () => (options.memberLimit === undefined ? null : { limit_value: options.memberLimit, is_enabled: true }),
    },
  };
  // every other model: reads find nothing, writes are recorded
  const rest = (model: string) =>
    new Proxy({}, {
      get: (_target, operation: string) => async () => {
        if (operation === 'findMany' || operation === 'updateManyAndReturn') return [];
        state.writes.push(model);
        return { count: 0 };
      },
    });
  const prisma: any = new Proxy({}, {
    get: (_target, property: string) => {
      if (property === 'then') return undefined;
      if (property === '$queryRaw') return async (query: { sql: string }) => {
        if (query.sql.includes('transaction_isolation')) return [{ isolation: 'read committed' }]; // the plan lock
        onLock?.();
        return [];
      };
      if (property === '$executeRaw') {
        return async (query: { sql: string }) => {
          if (!query.sql.includes('kb_spaces')) return 0;
          if (options.spacesFail) throw new Error('spaces unavailable');
          state.writes.push('kbSpace');
          return 1;
        };
      }
      if (property === '$transaction') {
        return async (work: (tx: unknown) => Promise<unknown>) => {
          const snapshot = structuredClone(state);
          try {
            return await work(prisma);
          } catch (error) {
            state = snapshot;
            throw error;
          }
        };
      }
      const model = models[property];
      if (!model) return rest(property);
      return new Proxy(model, { get: (target: any, operation: string) => async (args: unknown) => target[operation](args) });
    },
  });

  const supabase = { deleteUser: jest.fn() };
  const grants = { listActiveGrantIdsForUser: jest.fn().mockResolvedValue(['grant-1']), revoke: jest.fn() };
  const service = new UsersService(
    new UsersRepository(prisma), createMockI18nService() as never, {} as never, supabase as never, grants as never,
    {} as never, {} as never, {} as never, { get: () => undefined } as never, new PlanLimitsService(prisma),
  );

  return {
    remove: () => service.deleteInTenant(HERE, TEST_USER_ID, ['access_management:manage']),
    setStatus: (status: string, permissions = ['access_management:manage']) =>
      service.updateStatusInTenant(HERE, TEST_USER_ID, status, 'operator-id', permissions),
    resendInvite: () => service.resendInvite(HERE, TEST_USER_ID),
    statuses: () => state.rows.map((row) => row.status),
    supabase,
    grants,
    account: () => state.account,
    writes: () => state.writes,
    statusOf: (id: string) => state.rows.find((row) => row.id === id)?.status,
    /** Runs when the transaction takes the user row lock: what another request committed just before. */
    beforeLock: (change: (stored: { account: string; rows: Row[] }) => void) => void (onLock = () => change(state)),
  };
}

describe('UsersService.deleteInTenant with other organizations (ALY-305)', () => {
  const expectFull = (w: ReturnType<typeof removalWorld>) => {
    expect(w.account()).toBe('deleted');
    expect(w.statusOf('tu-here')).toBe('inactive');
    expect(w.supabase.deleteUser).toHaveBeenCalledWith(TEST_USER_ID);
  };
  const expectPartial = (w: ReturnType<typeof removalWorld>) => {
    expect(w.account()).toBe('active');
    expect(w.statusOf('tu-here')).toBe('inactive');
    expect(w.supabase.deleteUser).not.toHaveBeenCalled();
  };

  it.each([
    ['active', 'active'],
    ['suspended', 'active'],
    ['active', 'trial'],
    ['active', 'expired'],
    ['active', 'inactive'],
    ['active', 'suspended'],
    ['suspended', 'suspended'],
    ['invited', 'active'],
  ])('keeps the account for a membership %s in an organization %s (AC-18, D-11)', async (status, organization) => {
    const w = removalWorld([here('active'), other(status, organization)]);

    await expect(w.remove()).resolves.toEqual({ mode: 'partial' });
    expectPartial(w);
    expect(w.statusOf('tu-other')).toBe(status);

    // a repeated removal succeeds as a partial one
    await expect(w.remove()).resolves.toEqual({ mode: 'partial' });
    expectPartial(w);
  });

  it.each([
    ['inactive', 'active'],
    ['active', 'cancelled'],
    ['suspended', 'cancelled'],
  ])('does the full removal when the other membership is %s in an organization %s (D-11)', async (status, organization) => {
    const w = removalWorld([here('active'), other(status, organization)]);

    await expect(w.remove()).resolves.toEqual({ mode: 'full' });
    expectFull(w);
  });

  it('removes a deactivated person who has nothing else in full, and the retry still succeeds (AC-19, ALY-53)', async () => {
    const w = removalWorld([here('suspended')]);

    await expect(w.remove()).resolves.toEqual({ mode: 'full' });
    expectFull(w);
    await expect(w.remove()).resolves.toEqual({ mode: 'full' });
    expect(w.supabase.deleteUser).toHaveBeenCalledTimes(2);
  });

  it('removes a deactivated person who has another organization only from this one (AC-18)', async () => {
    const w = removalWorld([here('suspended'), other('active')]);

    await expect(w.remove()).resolves.toEqual({ mode: 'partial' });
    expectPartial(w);
  });

  it('still finishes a full removal that another request committed in the meantime (ALY-53)', async () => {
    const w = removalWorld([here('active')]);
    w.beforeLock((stored) => {
      stored.account = 'deleted';
      stored.rows[0].status = 'inactive';
    });

    await expect(w.remove()).resolves.toEqual({ mode: 'full' });
    expect(w.supabase.deleteUser).toHaveBeenCalledWith(TEST_USER_ID);
  });

  it.each<[string, Row[]]>([
    ['has no other organization, as after a cancelled invite', []],
    ['was removed from the other one too', [other('inactive')]],
    ['has only a cancelled organization left', [other('active', 'cancelled')]],
  ])('a repeated removal of a person who %s answers as the first one and keeps the account (AC-11, ALY-332 AC-07)', async (_case, others) => {
    const w = removalWorld([here('inactive'), ...others]);

    await expect(w.remove()).resolves.toEqual({ mode: 'partial' });

    expect(w.account()).toBe('active');
    expect(w.writes()).toEqual([]);
    expect(w.grants.listActiveGrantIdsForUser).toHaveBeenCalledWith(TEST_USER_ID, HERE);
    expect(w.supabase.deleteUser).not.toHaveBeenCalled();
  });

  it('decides under the user row lock: removed here in the meantime, with nothing else, never ends the account (AC-11)', async () => {
    const w = removalWorld([here('active')]);
    w.beforeLock(({ rows }) => (rows[0].status = 'inactive'));

    await expect(w.remove()).resolves.toEqual({ mode: 'partial' });

    expect(w.account()).toBe('active');
    expect(w.writes()).toEqual([]);
    expect(w.supabase.deleteUser).not.toHaveBeenCalled();
  });
});

describe('UsersService.deleteInTenant of a pending invite (ALY-332 AC-07, D-10)', () => {
  it('writes invite_cancelled once, with ids only, and not for a member', async () => {
    const events = () => (LoggerService.logInfo as jest.Mock).mock.calls.filter(([name]) => name === 'invite_cancelled');
    (LoggerService.logInfo as jest.Mock).mockClear();

    await removalWorld([here('active'), other('active')]).remove();
    expect(events()).toEqual([]);

    const w = removalWorld([here('invited'), other('active')]);
    await w.remove();
    await w.remove();
    expect(events()).toEqual([['invite_cancelled', { tenant: { id: HERE }, user: { id: TEST_USER_ID } }]]);
  });

  it.each<[string, string, Row[]]>([
    ['a working account with no other organization', 'active', []],
    ['a working account whose other organization is cancelled', 'active', [other('active', 'cancelled')]],
    ['an account that an administrator or a waiting signup left inactive', 'inactive', []],
    ['an account never activated that somebody else invited too', 'invited', [other('invited')]],
  ])('keeps %s, and the repeated cancel succeeds too', async (_who, account, elsewhere) => {
    const w = removalWorld([here('invited'), ...elsewhere], account);

    await expect(w.remove()).resolves.toEqual({ mode: 'partial' });
    await expect(w.remove()).resolves.toEqual({ mode: 'partial' });

    expect(w.statusOf('tu-here')).toBe('inactive');
    expect(w.account()).toBe(account);
    expect(w.supabase.deleteUser).not.toHaveBeenCalled();
  });

  it.each(['invited', 'active'])('ends an account that was never activated and that nothing else needs (membership %s)', async (membership) => {
    const w = removalWorld([here(membership)], 'invited');

    await expect(w.remove()).resolves.toEqual({ mode: 'full' });

    expect(w.account()).toBe('deleted');
    expect(w.supabase.deleteUser).toHaveBeenCalledWith(TEST_USER_ID);
  });

  it('decides under the lock: accepted in the meantime, the person is removed as the member they are now', async () => {
    const w = removalWorld([here('invited'), other('active')]);
    w.beforeLock(({ rows }) => (rows[0].status = 'active'));

    await expect(w.remove()).resolves.toEqual({ mode: 'partial' });
    expect(w.statusOf('tu-here')).toBe('inactive');
  });
});

describe('UsersService.createUserInTenant for a deactivated person (ALY-305 AC-20)', () => {
  const dto = { name: 'Back', email: 'back@example.com', teamId: 'team-1', accessGroupId: 'group-1' } as any;

  const translateToKey = { translate: async (key: string, options: { lang?: string }) => `${key}|${options.lang}` };

  function world(rows: string[], planError?: Error, i18n: unknown = translateToKey) {
    // every write and every call to the identity provider or the mail lands here
    const effects: string[] = [];
    const effect = (name: string) => async () => {
      effects.push(name);
      return { id: 'user-b' };
    };
    const repo = {
      findTeamInTenant: async () => ({ id: 'team-1' }),
      findInvitee: async () => ({ id: 'user-b', account: 'live', here: rows }),
      writePendingMembership: effect('rows'),
    };
    const supabase = { createPendingUser: effect('account') };
    const service = new UsersService(
      repo as never,
      i18n as never,
      { addUserToGroups: effect('group') } as never,
      supabase as never, {} as never, {} as never, {} as never, { send: effect('mail') } as never,
      { get: () => undefined } as never,
      { assertRoomEarly: async () => { if (planError) throw planError; } } as never,
    );
    return { service, effects };
  }

  const invite = (service: UsersService) => service.createUserInTenant(TEST_TENANT_ID, dto).then(() => undefined, (e) => e);

  afterEach(() => jest.restoreAllMocks());

  it.each<[string, string[]]>([
    ['deactivated here', ['suspended']],
    ['with a removed row beside the deactivated one', ['inactive', 'suspended']],
  ])('answers 409 in the language of the request for a person %s, and does nothing', async (_case, rows) => {
    jest.spyOn(I18nContext, 'current').mockReturnValue({ lang: 'pt-BR' } as never);
    const { service, effects } = world(rows);

    const error = await invite(service);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toEqual({ code: 'users.member_deactivated', message: 'users.member_deactivated|pt-BR' });
    expect(effects).toEqual([]);
  });

  it.each([
    ['en-US', "This person's access is deactivated in your organization. Activate them instead of inviting them again."],
    ['pt-BR', "O acesso desta pessoa está desativado na sua organização. Ative o acesso em vez de convidar novamente."],
  ])('answers the sentence of the file with the real translation service (request in %s)', async (lang, expected) => {
    const module = await Test.createTestingModule({ imports: [I18nModule.forRoot(i18nOptions)] }).compile();
    await module.init();
    jest.spyOn(I18nContext, 'current').mockReturnValue({ lang } as never);

    const error = await invite(world(['suspended'], undefined, module.get(I18nService)).service);
    await module.close();

    expect(error.getResponse()).toEqual({
      code: 'users.member_deactivated',
      message: expected,
    });
  });

  it('answers the plan limit first when the plan is full too', async () => {
    const { service, effects } = world(['suspended'], new Error('PLAN_LIMIT_REACHED'));

    await expect(service.createUserInTenant(TEST_TENANT_ID, dto)).rejects.toThrow('PLAN_LIMIT_REACHED');
    expect(effects).toEqual([]);
  });

  it.each(['en-US', 'pt-BR', 'es-ES'])('has the message in %s', (lang) => {
    const locale = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', 'i18n', 'locales', `${lang}.json`), 'utf8'));

    expect(locale.users.member_deactivated).toEqual(expect.any(String));
    expect(locale.users.email_already_exists).toBe(
      {
        'en-US': 'This person is already in your organization or was already invited',
        'pt-BR': 'Esta pessoa já está na sua organização ou já foi convidada',
        'es-ES': 'Esta persona ya está en tu organización o ya fue invitada',
      }[lang],
    );
  });
});

// ==================== ALY-305.6: the status route writes the membership ====================

const others = (status: string, user: string): Row => ({ id: `tu-${user}`, tenant_id: HERE, status, organization: 'active', user });
const UPDATE_ONLY = ['access_management:update'];

describe('UsersService.updateStatusInTenant per organization (ALY-305)', () => {
  let logInfo: jest.SpyInstance;
  const logged = () => logInfo.mock.calls.filter(([message]) => message === 'User status update');

  beforeEach(() => {
    logInfo = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});
    logInfo.mockClear();
  });
  afterEach(() => clearAllUserContext());

  it.each(['inactive', 'suspended'])('%s deactivates in this organization only (AC-01, D-02)', async (status) => {
    const w = removalWorld([here('active'), other('active')]);
    setUserContext(TEST_USER_ID, { teamIds: [] } as never);

    await expect(w.setStatus(status)).resolves.toMatchObject({ status: 'inactive' });

    expect(w.statusOf('tu-here')).toBe('suspended');
    expect(w.statusOf('tu-other')).toBe('active');
    expect(w.account()).toBe('active');
    expect(w.writes()).toEqual(['tenantUser', 'kbSpace']);
    expect(getUserContext(TEST_USER_ID)).toBeFalsy();
    // ids and the shown status only, after the change
    expect(logged()).toEqual([
      [
        'User status update',
        {
          user: { id: TEST_USER_ID },
          tenant: { id: HERE },
          data: { operatorId: 'operator-id', tenantId: HERE, oldStatus: 'active', newStatus: 'inactive' },
        },
      ],
    ]);
  });

  it('brings a deactivated person back in this organization only, spaces left closed (AC-03)', async () => {
    const w = removalWorld([here('suspended'), other('suspended')], 'active', { memberLimit: 5 });

    await expect(w.setStatus('active')).resolves.toMatchObject({ status: 'active' });

    expect(w.statusOf('tu-here')).toBe('active');
    expect(w.statusOf('tu-other')).toBe('suspended');
    expect(w.writes()).toEqual(['tenantUser']);
  });

  // ALY-332 AC-23, D-09: the same refusal whatever the account behind the invite is
  it.each([
    ['active', 'invited'],
    ['inactive', 'invited'],
    ['invited', 'invited'],
    ['invited', 'active'],
  ])('refuses every status change of a pending person (account %s, membership %s) with one answer', async (account, membership) => {
    for (const status of ['inactive', 'suspended', 'active']) {
      const w = removalWorld([here(membership)], account, { memberLimit: 5 });

      const error = await w.setStatus(status).catch((e) => e);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error.message).toBe(`Invalid status transition: invited -> ${status}. Allowed: `);
      expect(w.writes()).toEqual([]);
    }
  });

  it('a deactivation that waited for the lock never closes an invite sent meanwhile', async () => {
    const w = removalWorld([here('active')]);
    w.beforeLock(({ rows }) => (rows[0].status = 'invited'));

    await expect(w.setStatus('inactive')).rejects.toThrow('users.not_found_in_tenant');
    expect(w.writes()).toEqual([]);
  });

  it('ALY-332 AC-24: a person deactivated before ever accepting comes back as invited, never as a member', async () => {
    const w = removalWorld([here('suspended')], 'invited', { memberLimit: 5 });
    await expect(w.resendInvite()).rejects.toThrow(ForbiddenException);

    await expect(w.setStatus('active')).resolves.toMatchObject({ status: 'invited' });

    expect(w.statusOf('tu-here')).toBe('invited');
    expect(w.account()).toBe('invited');
  });

  it.each([
    ['whose signup never verified', 'inactive', 'active'],
    ['deactivated on the account before this change', 'suspended', 'active'],
    ['who did not accept the invite', 'invited', 'invited'],
    ['who is a member already', 'active', 'active'],
  ])('refuses to activate a person %s and writes nothing (AC-08, D-06)', async (_who, account, membership) => {
    const w = removalWorld([here(membership)], account);

    await expect(w.setStatus('active')).rejects.toThrow(ForbiddenException);

    expect(w.writes()).toEqual([]);
    expect(logged()).toEqual([]);
  });

  it('counts only active and invited members of this organization for the seat (AC-04, AC-05)', async () => {
    const taken = [others('active', 'u2'), others('invited', 'u3')];
    const free = [others('suspended', 'u4'), others('inactive', 'u5'), { ...others('active', 'u6'), tenant_id: 'tenant-b' }];

    const full = removalWorld([here('suspended'), ...taken, ...free], 'active', { memberLimit: 2 });
    const error = await full.setStatus('active').catch((e) => e);
    expect(error.getResponse()).toMatchObject({ code: 'PLAN_LIMIT_REACHED', details: { feature: 'max_members' } });
    expect(full.statusOf('tu-here')).toBe('suspended');
    expect(full.writes()).toEqual([]);
    expect(logged()).toEqual([]);

    const room = removalWorld([here('suspended'), ...taken, ...free], 'active', { memberLimit: 3 });
    await expect(room.setStatus('active')).resolves.toMatchObject({ status: 'active' });
  });

  it('answers that the person manages access before it answers that the plan is full (AC-04, D-07)', async () => {
    const w = removalWorld([here('suspended'), others('active', 'u2')], 'active', { memberLimit: 1, managesAccess: true });

    const error = await w.setStatus('active', UPDATE_ONLY).catch((e) => e);

    expect(error.getResponse()).toMatchObject({ code: 'users.access_manager_protected' });
    expect(w.writes()).toEqual([]);
  });

  it.each([
    ['deactivated', 'inactive', 'active', 'inactive'],
    ['activated', 'active', 'suspended', 'active'],
  ])('answers 404 and writes nothing when the person was %s after another change came first', async (_case, status, before, meanwhile) => {
    const w = removalWorld([here(before)], 'active', { memberLimit: 5 });
    w.beforeLock(({ rows }) => (rows[0].status = meanwhile));

    await expect(w.setStatus(status)).rejects.toThrow('users.not_found_in_tenant');

    expect(w.writes()).toEqual([]);
    expect(logged()).toEqual([]);
  });

  it('answers 404 for a person removed from this organization (AC-11)', async () => {
    const w = removalWorld([here('inactive'), other('active')]);

    await expect(w.setStatus('inactive')).rejects.toThrow(NotFoundException);

    expect(w.writes()).toEqual([]);
  });

  it('keeps the person active when closing the personal spaces fails', async () => {
    const w = removalWorld([here('active')], 'active', { spacesFail: true });

    await expect(w.setStatus('inactive')).rejects.toThrow('spaces unavailable');

    expect(w.statusOf('tu-here')).toBe('active');
    expect(logged()).toEqual([]);
  });
});
