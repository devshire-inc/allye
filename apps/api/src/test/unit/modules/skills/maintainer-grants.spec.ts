import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import { SkillsRepository } from '../../../../modules/skills/infrastructure/skills.repository.js';
import { SkillLifecycleRepository } from '../../../../modules/skills/infrastructure/skill-lifecycle.repository.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';

describe('SkillsService maintainer grants', () => {
  let service: SkillsService;
  let repository: Record<string, jest.Mock>;
  let permissions: { hasPermission: jest.Mock };

  const user = (overrides: Record<string, unknown> = {}) => ({
    userId: 'actor-1',
    tenantId: 'tenant-1',
    teamId: 'team-1',
    permissions: [],
    ...overrides,
  });

  const teamSkill = {
    id: 'skill-1',
    scope: 'team',
    tenant_id: 'tenant-1',
    team_id: 'team-1',
    author_id: 'historical-author',
    maintainer_grants: [],
  };

  beforeEach(async () => {
    repository = {
      get: jest.fn(),
      update: jest.fn(),
      listMaintainerGrants: jest.fn(),
      grantMaintainer: jest.fn(),
      revokeMaintainer: jest.fn(),
      isMaintainerTargetValid: jest.fn(),
      findActiveEditorGrant: jest.fn().mockResolvedValue(null),
      isSkillContainerOwner: jest.fn(),
    };
    permissions = { hasPermission: jest.fn().mockResolvedValue(false) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SkillsService,
        { provide: SkillsRepository, useValue: repository },
        { provide: PermissionsService, useValue: permissions },
      ],
    }).compile();
    service = module.get(SkillsService);
  });

  it('rejects a container owner without skills:manage from granting an editor', async () => {
    repository.get.mockResolvedValue(teamSkill);
    repository.isSkillContainerOwner.mockResolvedValue(true);
    repository.isMaintainerTargetValid.mockResolvedValue(true);

    await expect(service.grantMaintainer('skill-1', user(), 'maintainer-1'))
      .rejects.toThrow(ForbiddenException);
    expect(repository.grantMaintainer).not.toHaveBeenCalled();
  });

  it('does not treat team membership as edit authorization', async () => {
    repository.get.mockResolvedValue({ ...teamSkill, author_id: 'another-user' });
    repository.isSkillContainerOwner.mockResolvedValue(false);

    await expect(service.update('skill-1', user(), { name: 'changed' }))
      .rejects.toThrow(ForbiddenException);
  });

  it('rejects an organization owner without skills:manage from granting an editor', async () => {
    const organizationSkill = {
      ...teamSkill,
      scope: 'organization',
      team_id: null,
      author_id: 'historical-author',
    };
    repository.get.mockResolvedValue(organizationSkill);
    repository.isSkillContainerOwner.mockResolvedValue(true);
    repository.isMaintainerTargetValid.mockResolvedValue(true);

    await expect(service.grantMaintainer('skill-1', user(), 'maintainer-1'))
      .rejects.toThrow(ForbiddenException);
    expect(repository.grantMaintainer).not.toHaveBeenCalled();
  });

  it('allows only a server-side skills:manage permission to grant editor access', async () => {
    permissions.hasPermission.mockResolvedValue(true);
    repository.get.mockResolvedValue(teamSkill);
    repository.isMaintainerTargetValid.mockResolvedValue(true);
    repository.grantMaintainer.mockResolvedValue({ user_id: 'maintainer-1' });

    await expect(service.grantMaintainer('skill-1', user(), 'maintainer-1'))
      .resolves.toMatchObject({ user_id: 'maintainer-1' });
  });

  it('rejects a team owner/admin request when the selected team mismatches', async () => {
    repository.get.mockResolvedValue(teamSkill);
    repository.isSkillContainerOwner.mockResolvedValue(true);

    await expect(service.grantMaintainer(
      'skill-1', user({ teamId: 'team-2', activeTeamId: 'team-2', authorizedTeamIds: ['team-1', 'team-2'] }), 'maintainer-1',
    )).rejects.toThrow(BadRequestException);
  });

  it('rejects a grant outside the skill container', async () => {
    repository.get.mockResolvedValue(teamSkill);
    repository.isMaintainerTargetValid.mockResolvedValue(false);

    permissions.hasPermission.mockResolvedValue(true);
    await expect(service.grantMaintainer('skill-1', user(), 'outsider'))
      .rejects.toThrow(BadRequestException);
    expect(repository.grantMaintainer).not.toHaveBeenCalled();
  });

  it('does not honor legacy resource ID arrays without a persisted grant', async () => {
    repository.get.mockResolvedValue({
      ...teamSkill,
      maintainer_ids: ['actor-1'],
      owner_ids: ['actor-1'],
    });

    await expect(service.update('skill-1', user(), { name: 'changed' }))
      .rejects.toThrow(ForbiddenException);
  });

  it('allows skills:manage to edit a shared draft without a maintainer grant', async () => {
    permissions.hasPermission.mockResolvedValue(true);
    repository.get.mockResolvedValue(teamSkill);
    repository.update.mockResolvedValue({
      ...teamSkill,
      name: 'changed',
      is_active: true,
    });

    await expect(
      service.update('skill-1', user(), { name: 'changed' }),
    ).resolves.toMatchObject({ name: 'changed' });
    expect(repository.update).toHaveBeenCalledWith(
      'skill-1',
      expect.objectContaining({ name: 'changed' }),
    );
  });

  it('keeps personal skills owner-only even when skills:manage is present', async () => {
    permissions.hasPermission.mockResolvedValue(true);
    repository.get.mockResolvedValue({
      ...teamSkill,
      scope: 'personal',
      tenant_id: null,
      team_id: null,
      author_id: 'another-user',
    });

    await expect(service.update('skill-1', user(), { name: 'changed' }))
      .rejects.toThrow(NotFoundException);
  });

  it('rejects skills:manage editor grants across tenant boundaries', async () => {
    permissions.hasPermission.mockResolvedValue(true);
    repository.get.mockResolvedValue({ ...teamSkill, tenant_id: 'tenant-2' });
    repository.isMaintainerTargetValid.mockResolvedValue(true);

    // Another tenant's skill is not viewable: 404, same as a missing id (ALY-223 BR-01).
    await expect(service.grantMaintainer('skill-1', user(), 'maintainer-1'))
      .rejects.toThrow(NotFoundException);
    expect(repository.grantMaintainer).not.toHaveBeenCalled();
  });

  it('allows a deterministic active editor grant to edit and submit a shared draft', async () => {
    repository.get.mockResolvedValue(teamSkill);
    repository.findActiveEditorGrant.mockResolvedValue({
      id: 'grant-1', skill_id: 'skill-1', user_id: 'actor-1', revoked_at: null,
    });
    repository.update.mockResolvedValue({ ...teamSkill, name: 'changed' });

    await expect(service.update('skill-1', user(), { name: 'changed' }))
      .resolves.toMatchObject({ name: 'changed' });
    expect(repository.findActiveEditorGrant).toHaveBeenCalledWith('skill-1', 'actor-1');

    const lifecycle = {
      createSubmission: jest.fn().mockResolvedValue({ submission_id: 'submission-1' }),
    };
    const serviceWithLifecycle = new SkillsService(
      repository as unknown as SkillsRepository,
      lifecycle as unknown as SkillLifecycleRepository,
      permissions as unknown as PermissionsService,
    );
    await expect(serviceWithLifecycle.submitForReview('skill-1', user(), {
      revisionId: 'revision-1',
      scope: 'team',
      tenantId: 'tenant-1',
      teamId: 'team-1',
    })).resolves.toMatchObject({ submission_id: 'submission-1' });
    expect(lifecycle.createSubmission).toHaveBeenCalledWith('skill-1', 'revision-1', 'actor-1', {
      ownerId: 'team-1',
      tenantId: 'tenant-1',
      teamId: 'team-1',
      scope: 'team',
      comment: undefined,
    });
  });
});
