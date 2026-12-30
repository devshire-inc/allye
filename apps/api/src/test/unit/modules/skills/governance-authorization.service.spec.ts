import { ForbiddenException } from '@nestjs/common';
import { ClientModule, ModuleAction } from '@prisma/client';
import {
  canInstallSkill,
  skillViewerFromUser,
  GovernanceAuthorizationError,
  GovernanceAuthorizationService,
  SkillGovernanceAction,
  type SkillGovernanceResource,
} from '../../../../modules/skills/governance-authorization.service.js';
import type { SkillsRepository } from '../../../../modules/skills/infrastructure/skills.repository.js';
import type { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import type { UserContext } from '../../../../modules/skills/skills.service.js';

type PermissionsDouble = { hasPermission: jest.Mock<Promise<boolean>, unknown[]> };
type RepositoryDouble = {
  findActiveEditorGrant: jest.Mock<Promise<{ id: string; user_id: string; revoked_at: Date | null } | null>, [string, string]>;
  isSkillContainerOwner: jest.Mock<Promise<boolean>, [SkillGovernanceResource, string, string | null, string | null]>;
};

const user = (overrides: Partial<UserContext> = {}): UserContext => ({
  userId: 'user-1',
  tenantId: 'tenant-1',
  teamId: 'team-1',
  activeTeamId: 'team-1',
  authorizedTeamIds: ['team-1', 'team-2'],
  permissions: [],
  ...overrides,
});

const teamSkill = (overrides: Partial<SkillGovernanceResource> = {}): SkillGovernanceResource => ({
  id: 'skill-1',
  scope: 'team',
  tenant_id: 'tenant-1',
  team_id: 'team-1',
  author_id: 'historical-author',
  is_active: true,
  ...overrides,
});

const organizationSkill = (overrides: Partial<SkillGovernanceResource> = {}): SkillGovernanceResource => ({
  id: 'skill-1',
  scope: 'organization',
  tenant_id: 'tenant-1',
  team_id: null,
  author_id: 'historical-author',
  is_active: true,
  ...overrides,
});

const createService = (options: { manage?: boolean; owner?: boolean } = {}) => {
  const repository: RepositoryDouble = {
    findActiveEditorGrant: jest.fn().mockResolvedValue(null),
    isSkillContainerOwner: jest.fn().mockResolvedValue(options.owner ?? false),
  };
  const permissions: PermissionsDouble = {
    hasPermission: jest.fn().mockImplementation(
      async (
        _userId: unknown,
        _tenantId: unknown,
        _module: unknown,
        action: unknown,
      ) => action === ModuleAction.manage && (options.manage ?? false),
    ),
  };
  return {
    service: new GovernanceAuthorizationService(
      repository as unknown as SkillsRepository,
      permissions as unknown as PermissionsService,
    ),
    repository,
    permissions,
  };
};

describe('GovernanceAuthorizationService', () => {
  it('distinguishes create, edit, and submit without inferring authority from membership', async () => {
    const { service, repository } = createService();

    await expect(service.can(user(), teamSkill(), SkillGovernanceAction.CREATE)).resolves.toBe(false);
    await expect(service.can(user(), teamSkill(), SkillGovernanceAction.EDIT)).resolves.toBe(false);
    await expect(service.can(user(), teamSkill(), SkillGovernanceAction.SUBMIT)).resolves.toBe(false);

    repository.findActiveEditorGrant.mockResolvedValue({
      id: 'grant-1', user_id: 'user-1', revoked_at: null,
    });
    await expect(service.can(user(), teamSkill(), SkillGovernanceAction.EDIT)).resolves.toBe(true);
    await expect(service.can(user(), teamSkill(), SkillGovernanceAction.SUBMIT)).resolves.toBe(true);
    await expect(service.can(user(), teamSkill(), SkillGovernanceAction.CREATE)).resolves.toBe(false);
  });

  it.each([
    [SkillGovernanceAction.CREATE, ModuleAction.insert],
    [SkillGovernanceAction.EDIT, ModuleAction.update],
    [SkillGovernanceAction.TRASH, ModuleAction.delete],
  ] as const)(
    'allows shared %s through the matching persisted Skills permission',
    async (governanceAction, moduleAction) => {
      const { service, permissions } = createService();
      permissions.hasPermission.mockImplementation(
        async (
          _userId: unknown,
          _tenantId: unknown,
          module: unknown,
          action: unknown,
        ) => module === ClientModule.skills && action === moduleAction,
      );

      await expect(
        service.can(user(), teamSkill(), governanceAction),
      ).resolves.toBe(true);
    },
  );

  it.each([
    SkillGovernanceAction.CREATE,
    SkillGovernanceAction.EDIT,
    SkillGovernanceAction.TRASH,
  ])('allows shared %s through skills:manage without broadening submit', async (action) => {
    const { service } = createService({ manage: true });

    await expect(service.can(user(), teamSkill(), action)).resolves.toBe(true);
    await expect(
      service.can(user(), teamSkill(), SkillGovernanceAction.SUBMIT),
    ).resolves.toBe(false);
  });


  it.each([
    SkillGovernanceAction.CREATE,
    SkillGovernanceAction.EDIT,
    SkillGovernanceAction.TRASH,
  ])('allows company owner and skills:manage to %s in their tenant', async (action) => {
    await expect(
      createService({ owner: true }).service.can(user(), organizationSkill(), action),
    ).resolves.toBe(true);
    await expect(
      createService({ manage: true }).service.can(user(), organizationSkill(), action),
    ).resolves.toBe(true);
  });
  it('does not let skills:update broaden review or distribution operations', async () => {
    const { service, permissions } = createService();
    permissions.hasPermission.mockImplementation(
      async (
        _userId: unknown,
        _tenantId: unknown,
        _module: unknown,
        action: unknown,
      ) => action === ModuleAction.update,
    );

    await expect(
      service.can(user(), teamSkill(), SkillGovernanceAction.EDIT),
    ).resolves.toBe(true);
    await expect(
      service.can(user(), teamSkill(), SkillGovernanceAction.DRAFT),
    ).resolves.toBe(false);
    await expect(
      service.can(user(), teamSkill(), SkillGovernanceAction.DISTRIBUTE),
    ).resolves.toBe(false);
    await expect(
      service.can(user(), teamSkill(), SkillGovernanceAction.SUBMIT),
    ).resolves.toBe(false);
  });

  it('observes editor grant revocation immediately for each decision', async () => {
    const { service, repository } = createService();
    repository.findActiveEditorGrant
      .mockResolvedValueOnce({ id: 'grant-1', user_id: 'user-1', revoked_at: null })
      .mockResolvedValueOnce(null);

    await expect(service.can(user(), teamSkill(), SkillGovernanceAction.EDIT)).resolves.toBe(true);
    await expect(service.can(user(), teamSkill(), SkillGovernanceAction.EDIT)).resolves.toBe(false);
    expect(repository.findActiveEditorGrant).toHaveBeenCalledTimes(2);
  });

  it.each([
    SkillGovernanceAction.APPROVE,
    SkillGovernanceAction.PUBLISH,
    SkillGovernanceAction.ARCHIVE,
    SkillGovernanceAction.REVOKE,
  ])('requires skills:manage for elevated %s actions, never an editor grant', async (action) => {
    const { service, repository } = createService();
    repository.findActiveEditorGrant.mockResolvedValue({
      id: 'grant-1', user_id: 'user-1', revoked_at: null,
    });

    await expect(service.can(user(), teamSkill(), action)).resolves.toBe(false);
    await expect(createService({ manage: true }).service.can(user(), teamSkill(), action)).resolves.toBe(true);
  });

  it('allows shared delete only to the container owner or skills:manage, never an editor', async () => {
    const editor = createService();
    editor.repository.findActiveEditorGrant.mockResolvedValue({
      id: 'grant-1', user_id: 'user-1', revoked_at: null,
    });

    await expect(editor.service.can(user(), teamSkill(), SkillGovernanceAction.DELETE)).resolves.toBe(false);
    await expect(createService({ owner: true }).service.can(user(), teamSkill(), SkillGovernanceAction.DELETE)).resolves.toBe(true);
    await expect(createService({ manage: true }).service.can(user(), teamSkill(), SkillGovernanceAction.DELETE)).resolves.toBe(true);
  });

  it('does not let skills:delete broaden legacy draft discard authorization', async () => {
    const { service, permissions } = createService();
    permissions.hasPermission.mockImplementation(
      async (
        _userId: unknown,
        _tenantId: unknown,
        _module: unknown,
        action: unknown,
      ) => action === ModuleAction.delete,
    );

    await expect(
      service.can(user(), teamSkill(), SkillGovernanceAction.DELETE),
    ).resolves.toBe(false);
    await expect(
      service.can(user(), teamSkill(), SkillGovernanceAction.TRASH),
    ).resolves.toBe(true);
  });

  it('limits personal owners to non-elevated actions and fails closed for lifecycle governance', async () => {
    const personal = teamSkill({
      scope: 'personal', tenant_id: null, team_id: null, author_id: 'owner-1',
    });
    const { service, repository } = createService({ manage: true });
    repository.findActiveEditorGrant.mockResolvedValue({
      id: 'grant-1', user_id: 'user-1', revoked_at: null,
    });
    const owner = user({ userId: 'owner-1', tenantId: null, teamId: null, activeTeamId: null });

    await expect(service.can(user(), personal, SkillGovernanceAction.EDIT)).resolves.toBe(false);
    await expect(service.can(owner, personal, SkillGovernanceAction.CREATE)).resolves.toBe(true);
    await expect(service.can(owner, personal, SkillGovernanceAction.EDIT)).resolves.toBe(true);
    await expect(service.can(owner, personal, SkillGovernanceAction.SUBMIT)).resolves.toBe(true);
    await expect(service.can(owner, personal, SkillGovernanceAction.APPROVE)).resolves.toBe(false);
    await expect(service.can(owner, personal, SkillGovernanceAction.PUBLISH)).resolves.toBe(false);
    await expect(service.can(owner, personal, SkillGovernanceAction.ARCHIVE)).resolves.toBe(false);
    await expect(service.can(owner, personal, SkillGovernanceAction.REVOKE)).resolves.toBe(false);
  });


  it.each([
    SkillGovernanceAction.EDIT,
    SkillGovernanceAction.SUBMIT,
    SkillGovernanceAction.DELETE,
    SkillGovernanceAction.TRASH,
  ])('rejects inactive personal resources for %s even when the actor is the author', async (action) => {
    const personal = teamSkill({
      scope: 'personal',
      tenant_id: null,
      team_id: null,
      author_id: 'owner-1',
      is_active: false,
    });
    const owner = user({
      userId: 'owner-1',
      tenantId: null,
      teamId: null,
      activeTeamId: null,
    });

    await expect(
      createService().service.assert(owner, personal, action),
    ).rejects.toMatchObject({ code: 'SKILL_GOVERNANCE_RESOURCE' });
  });

  it('rejects missing/wrong selected team and cross-tenant organization manage without leaking resource content', async () => {
    const { service, permissions } = createService({ manage: true });

    await expect(service.assert(
      user({ activeTeamId: null, teamId: null }), teamSkill(), SkillGovernanceAction.EDIT,
    )).rejects.toBeInstanceOf(GovernanceAuthorizationError);
    await expect(service.assert(
      user({ activeTeamId: 'team-2', teamId: 'team-2' }), teamSkill(), SkillGovernanceAction.APPROVE,
    )).rejects.toMatchObject({ code: 'SKILL_GOVERNANCE_TEAM' });
    await expect(service.assert(
      user(), organizationSkill({ tenant_id: 'tenant-2' }), SkillGovernanceAction.ARCHIVE,
    )).rejects.toMatchObject({ code: 'SKILL_GOVERNANCE_TENANT' });
    expect(permissions.hasPermission).not.toHaveBeenCalled();
  });

  describe('INSTALL (BR-02, D-10)', () => {
    it('grants INSTALL to a plain team member with any or no active team selected, without grants or permissions', async () => {
      const { service, repository, permissions } = createService();
      const member = (overrides: Partial<UserContext>) => user({ authorizedTeamIds: ['team-1', 'team-2'], ...overrides });

      await expect(service.can(member({ activeTeamId: null, teamId: null }), teamSkill(), SkillGovernanceAction.INSTALL)).resolves.toBe(true);
      await expect(service.can(member({ activeTeamId: 'team-2', teamId: 'team-2' }), teamSkill(), SkillGovernanceAction.INSTALL)).resolves.toBe(true);
      await expect(service.can(member({}), teamSkill(), SkillGovernanceAction.INSTALL)).resolves.toBe(true);
      expect(repository.findActiveEditorGrant).not.toHaveBeenCalled();
      expect(repository.isSkillContainerOwner).not.toHaveBeenCalled();
      expect(permissions.hasPermission).not.toHaveBeenCalled();
    });

    it('denies INSTALL to a skills:manage admin outside the team of a team skill (no admin bypass)', async () => {
      const { service, permissions } = createService({ manage: true, owner: true });

      await expect(service.assert(
        user({ authorizedTeamIds: ['team-9'], teamIds: ['team-9'], activeTeamId: 'team-1', teamId: 'team-1' }),
        teamSkill(),
        SkillGovernanceAction.INSTALL,
      )).rejects.toBeInstanceOf(GovernanceAuthorizationError);
      expect(permissions.hasPermission).not.toHaveBeenCalled();
    });

    it('grants INSTALL on an organization skill to any tenant member and denies other tenants', async () => {
      const { service } = createService();

      await expect(service.can(user({ authorizedTeamIds: [], activeTeamId: null, teamId: null }), organizationSkill(), SkillGovernanceAction.INSTALL)).resolves.toBe(true);
      await expect(service.can(user({ tenantId: 'tenant-2' }), organizationSkill(), SkillGovernanceAction.INSTALL)).resolves.toBe(false);
    });

    it('grants INSTALL on a personal skill only to its author', async () => {
      const personal = teamSkill({ scope: 'personal', tenant_id: null, team_id: null, author_id: 'owner-1' });
      const { service } = createService({ manage: true });

      await expect(service.can(user({ userId: 'owner-1' }), personal, SkillGovernanceAction.INSTALL)).resolves.toBe(true);
      await expect(service.can(user(), personal, SkillGovernanceAction.INSTALL)).resolves.toBe(false);
    });

    it('denies INSTALL on inactive or marketplace skills', async () => {
      const { service } = createService({ manage: true, owner: true });

      await expect(service.can(user(), teamSkill({ is_active: false }), SkillGovernanceAction.INSTALL)).resolves.toBe(false);
      await expect(service.can(user(), organizationSkill({ scope: 'marketplace' }), SkillGovernanceAction.INSTALL)).resolves.toBe(false);
    });

    it('keeps the active-team requirement for DISTRIBUTE (NFR-01)', async () => {
      const { service } = createService({ owner: true });

      await expect(service.assert(
        user({ activeTeamId: null, teamId: null }), teamSkill(), SkillGovernanceAction.DISTRIBUTE,
      )).rejects.toMatchObject({ code: 'SKILL_GOVERNANCE_TEAM' });
    });

    it('exposes one pure predicate shared by request-side and DB-side evaluation', () => {
      expect(canInstallSkill(teamSkill(), { userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-1'] })).toBe(true);
      expect(canInstallSkill(teamSkill(), { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] })).toBe(false);
      expect(canInstallSkill(teamSkill(), { userId: 'user-1', tenantId: null, teamIds: ['team-1'] })).toBe(false);
      expect(canInstallSkill(organizationSkill(), { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] })).toBe(true);
      expect(canInstallSkill(organizationSkill({ tenant_id: null }), { userId: 'user-1', tenantId: null, teamIds: [] })).toBe(false);
      expect(canInstallSkill(organizationSkill({ is_active: false }), { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] })).toBe(false);
      expect(skillViewerFromUser(user({ authorizedTeamIds: undefined, teamIds: ['team-3'] }))).toEqual({ userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-3'] });
      expect(skillViewerFromUser(user({ authorizedTeamIds: undefined, teamIds: undefined, teamId: 'team-4' }))).toEqual({ userId: 'user-1', tenantId: 'tenant-1', teamIds: ['team-4'] });
    });
  });

  it('keeps stable non-leaking errors for forbidden authorization', async () => {
    const { service } = createService();

    try {
      await service.assert(user(), teamSkill(), SkillGovernanceAction.REVOKE);
      throw new Error('Expected authorization failure');
    } catch (error) {
      expect(error).toBeInstanceOf(GovernanceAuthorizationError);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect(error).toMatchObject({ code: 'SKILL_GOVERNANCE_DENIED' });
      expect((error as GovernanceAuthorizationError).getResponse()).toEqual({
        statusCode: 403,
        code: 'SKILL_GOVERNANCE_DENIED',
        message: 'Skill governance action is not authorized',
      });
    }
  });
});
