import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import { UsersController } from '../../../../modules/users/users.controller.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { AccessGroupsService } from '../../../../access/permissions/access-groups/access-groups.service.js';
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

/** Controller + real UsersService, so the wiring from req.user to the rule is what is proven. */
describe('PATCH /users/:id/access-group own access group (ALY-299 AC-01, AC-03, BR-01, BR-02)', () => {
  let controller: UsersController;
  let repository: { getByTenant: jest.Mock; updateAccessGroupInTenant: jest.Mock };
  // Same shape the guards build in production: userId, never sub.
  const req = { user: { userId: 'user-1', tenantId: 'tenant-1' } };

  beforeEach(async () => {
    repository = { getByTenant: jest.fn(), updateAccessGroupInTenant: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        UsersService,
        { provide: UsersRepository, useValue: repository },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: AccessGroupsService, useValue: { assertCallerMayPlaceIn: jest.fn(), rethrowRefusal: jest.fn() } },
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
  });

  it('answers 403 for the own id and writes nothing', async () => {
    const call = controller.updateAccessGroup('user-1', { accessGroupId: 'ag-2' } as any, req, 'en');

    await expect(call).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call).rejects.toMatchObject({ status: 403, message: 'users.cannot_change_own_access_group' });
    expect(repository.updateAccessGroupInTenant).not.toHaveBeenCalled();
  });

  it('keeps the success response for another person', async () => {
    repository.getByTenant.mockResolvedValue({ id: 'user-2' });
    repository.updateAccessGroupInTenant.mockResolvedValue({ id: 'user-2' });

    const result = await controller.updateAccessGroup('user-2', { accessGroupId: 'ag-2' } as any, req, 'en');

    expect(result).toEqual(expect.objectContaining({ user: { id: 'user-2' } }));
    expect(repository.updateAccessGroupInTenant).toHaveBeenCalledWith('tenant-1', 'user-2', 'ag-2');
  });
});
