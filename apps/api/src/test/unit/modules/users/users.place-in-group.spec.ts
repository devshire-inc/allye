import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import { UsersController } from '../../../../modules/users/users.controller.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { AccessGroupsService } from '../../../../access/permissions/access-groups/access-groups.service.js';
import { AccessGroupsRepository } from '../../../../access/permissions/access-groups/infrastructure/access-groups.repository.js';
import { OAuthGrantRepository } from '../../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { createMockI18nService } from '../../../mocks.js';

jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});

/** ALY-300 AC-05, AC-06: the two user routes that put a person in a group, with the real services behind them. */
describe('placing a person in a group from the user routes (ALY-300 BR-02, BR-03)', () => {
  let controller: UsersController;
  let users: UsersService;
  let create: jest.SpyInstance;
  let repository: { getByTenant: jest.Mock; updateAccessGroupInTenant: jest.Mock };
  let groups: { getById: jest.Mock };

  const reqWith = (permissions?: string[]) => ({ user: { userId: 'user-1', tenantId: 'tenant-1', permissions } });
  const row = (module: string, action: string, is_granted = true) => ({ module, action, is_granted });
  const groupOf = (...rows: ReturnType<typeof row>[]) => ({ id: 'ag-2', group_permissions: rows });
  const dto = { name: 'New', email: 'new@example.com', teamId: 'team-1', accessGroupId: 'ag-2' } as any;
  const cannotGrant = (...missing: string[]) => ({
    status: 403,
    response: { code: 'access_groups.cannot_grant_missing_permission', details: { missing } },
  });

  const routes = [
    ['POST /users', (permissions?: string[]) => controller.create(dto, reqWith(permissions), 'en')],
    [
      'PATCH /users/:id/access-group',
      (permissions?: string[]) =>
        controller.updateAccessGroup('user-2', { accessGroupId: 'ag-2' }, reqWith(permissions), 'en'),
    ],
  ] as const;

  const expectNothingDone = () => {
    expect(create).not.toHaveBeenCalled();
    expect(repository.updateAccessGroupInTenant).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    repository = { getByTenant: jest.fn().mockResolvedValue({ id: 'user-2' }), updateAccessGroupInTenant: jest.fn() };
    groups = { getById: jest.fn().mockResolvedValue(groupOf(row('projects', 'select'), row('audit', 'select'))) };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        UsersService,
        AccessGroupsService,
        { provide: UsersRepository, useValue: repository },
        { provide: AccessGroupsRepository, useValue: groups },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: SupabaseService, useValue: {} },
        { provide: OAuthGrantRepository, useValue: {} },
        { provide: LinkService, useValue: {} },
        { provide: AuthBridgeStore, useValue: {} },
        { provide: MailService, useValue: {} },
        { provide: PlanLimitsService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<UsersController>(UsersController);
    users = module.get<UsersService>(UsersService);
    // Every effect of POST /users (rows, invite, Supabase, mail) happens inside this call.
    create = jest.spyOn(users, 'createUserInTenant').mockResolvedValue({ id: 'user-2' } as never);
  });

  describe.each(routes)('%s', (_route, call) => {
    it('refuses a group with a right the caller lacks, before any effect', async () => {
      await expect(call(['projects:select'])).rejects.toMatchObject(cannotGrant('audit:select'));

      expect(groups.getById).toHaveBeenCalledWith('ag-2', 'tenant-1');
      expectNothingDone();
    });

    it('refuses a caller without a permission list', async () => {
      await expect(call(undefined)).rejects.toMatchObject(cannotGrant('projects:select', 'audit:select'));

      expectNothingDone();
    });

    it('answers 404 for a missing or foreign group, never reading it as empty', async () => {
      groups.getById.mockResolvedValue(null);

      await expect(call(['projects:select'])).rejects.toMatchObject({
        status: 404,
        message: 'access_groups.not_found',
      });

      expectNothingDone();
    });

    it('does not count a row that is not granted', async () => {
      groups.getById.mockResolvedValue(groupOf(row('projects', 'select'), row('audit', 'select', false)));

      await expect(call(['projects:select'])).resolves.toEqual(expect.objectContaining({ message: expect.any(String) }));
    });

    it('keeps the success response for a caller who holds every right of the group', async () => {
      await expect(call(['projects:select', 'audit:select'])).resolves.toEqual(
        expect.objectContaining({ message: expect.any(String) }),
      );
    });
  });

  it('PATCH on the own id keeps the own-group answer, whatever the group gives', async () => {
    const call = controller.updateAccessGroup('user-1', { accessGroupId: 'ag-2' }, reqWith([]), 'en');

    await expect(call).rejects.toMatchObject({ status: 403, message: 'users.cannot_change_own_access_group' });
    expect(repository.updateAccessGroupInTenant).not.toHaveBeenCalled();
  });
});
