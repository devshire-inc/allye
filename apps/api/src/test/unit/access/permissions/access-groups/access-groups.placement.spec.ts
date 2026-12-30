import { Test, TestingModule } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import { AccessGroupsController } from '../../../../../access/permissions/access-groups/access-groups.controller.js';
import { AccessGroupsService } from '../../../../../access/permissions/access-groups/access-groups.service.js';
import { AccessGroupsRepository } from '../../../../../access/permissions/access-groups/infrastructure/access-groups.repository.js';
import { AuthGuard } from '../../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../../access/permissions/guards/permissions.guard.js';
import { createMockI18nService } from '../../../../mocks.js';

/** ALY-300 AC-05, AC-06: the two access-group routes that put a person in a group. */
describe('placing a person in a group from the access-group routes (ALY-300 BR-02, BR-03)', () => {
  let controller: AccessGroupsController;
  let repository: { getById: jest.Mock; addUserToGroup: jest.Mock; changeUserGroup: jest.Mock };
  let groups: Record<string, unknown>;

  const reqWith = (permissions?: string[]) => ({ user: { userId: 'user-1', tenantId: 'tenant-1', permissions } });
  const row = (module: string, action: string, is_granted = true) => ({ module, action, is_granted });
  const group = (...rows: ReturnType<typeof row>[]) => ({ group_permissions: rows });
  const cannotGrant = (...missing: string[]) => ({
    status: 403,
    response: { code: 'access_groups.cannot_grant_missing_permission', details: { missing } },
  });

  // The group the person lands in is `target`: :id on POST, body.newGroupId on PATCH (whose :id is `current`).
  const routes = [
    [
      'POST :id/users',
      'access_groups.user_add_error',
      (permissions?: string[]) =>
        controller.addUserToGroup('target', { userId: 'user-2' }, reqWith(permissions), 'en'),
    ],
    [
      'PATCH :id/users/:userId',
      'access_groups.user_group_change_error',
      (permissions?: string[]) =>
        controller.changeUserGroup('current', 'user-2', { newGroupId: 'target' }, reqWith(permissions), 'en'),
    ],
  ] as const;

  const expectNoWrites = () => {
    expect(repository.addUserToGroup).not.toHaveBeenCalled();
    expect(repository.changeUserGroup).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    groups = { current: group(), target: group(row('projects', 'select'), row('audit', 'select')) };
    repository = {
      getById: jest.fn(async (id: string) => groups[id] ?? null),
      addUserToGroup: jest.fn(),
      changeUserGroup: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccessGroupsController],
      providers: [
        AccessGroupsService,
        { provide: AccessGroupsRepository, useValue: repository },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<AccessGroupsController>(AccessGroupsController);
  });

  describe.each(routes)('%s', (_route, errorKey, call) => {
    it('refuses a group with a right the caller lacks and writes nothing', async () => {
      await expect(call(['projects:select'])).rejects.toMatchObject(cannotGrant('audit:select'));

      expect(repository.getById).toHaveBeenCalledWith('target', 'tenant-1');
      expectNoWrites();
    });

    it('refuses a caller without a permission list', async () => {
      await expect(call(undefined)).rejects.toMatchObject(cannotGrant('projects:select', 'audit:select'));

      expectNoWrites();
    });

    it('keeps the generic 400 for a missing or foreign group', async () => {
      delete groups.target;

      await expect(call(['projects:select'])).rejects.toMatchObject({ status: 400, message: errorKey });

      expectNoWrites();
    });

    it('does not count a row that is not granted', async () => {
      groups.target = group(row('projects', 'select'), row('audit', 'select', false));

      await expect(call(['projects:select'])).resolves.toEqual(expect.objectContaining({ message: expect.any(String) }));
    });

    it('keeps the success response for a caller who holds every right of the group', async () => {
      await expect(call(['projects:select', 'audit:select'])).resolves.toEqual(
        expect.objectContaining({ message: expect.any(String) }),
      );
    });
  });

  it('PATCH accepts a move out of a stronger group into one the caller covers', async () => {
    groups = { current: group(row('organization', 'manage')), target: group(row('projects', 'select')) };

    await controller.changeUserGroup('current', 'user-2', { newGroupId: 'target' }, reqWith(['projects:select']), 'en');

    expect(repository.changeUserGroup).toHaveBeenCalledWith('current', 'user-2', 'target', 'tenant-1', true);
  });

  it('PATCH refuses a move out of a weak group into a stronger one', async () => {
    groups = { current: group(row('projects', 'select')), target: group(row('organization', 'manage')) };

    await expect(
      controller.changeUserGroup('current', 'user-2', { newGroupId: 'target' }, reqWith(['projects:select']), 'en'),
    ).rejects.toMatchObject(cannotGrant('organization:manage'));
    expectNoWrites();
  });

  it.each([
    ['POST', () => controller.addUserToGroup('target', { userId: 'user-1' }, reqWith([]), 'en')],
    ['PATCH', () => controller.changeUserGroup('current', 'user-1', { newGroupId: 'target' }, reqWith([]), 'en')],
  ])('%s on the own id keeps the own-group answer', async (_method, call) => {
    await expect(call()).rejects.toMatchObject({ status: 403, message: 'users.cannot_change_own_access_group' });
    expectNoWrites();
  });
});
