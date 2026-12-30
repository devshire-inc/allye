import { ClientModule, ModuleAction } from '@prisma/client';
import { isProjectTarget, ProjectAccessService } from '../../../../../modules/projects/shared/project-access.service.js';
import { createMockProject } from '../../../../factories.js';

describe('ProjectAccessService', () => {
  const prisma = {
    project: { findFirst: jest.fn() },
    epic: { findFirst: jest.fn() },
    spec: { findFirst: jest.fn() },
    task: { findFirst: jest.fn() },
  };
  const permissions = {
    assertTeamAccess: jest.fn(),
    assertCanCreateInTeam: jest.fn(),
    assertTeamMembershipAccess: jest.fn(),
    hasPermission: jest.fn(),
  };
  const service = new ProjectAccessService(prisma as any, permissions as any);
  // Member of A and B, active team B (X-Team-Id: B).
  const ctx = { tenantId: 't1', userId: 'u1', teamId: 'team-b', teamIds: ['team-a', 'team-b'], source: 'web' as const };
  const specTarget = { entity: 'spec' as const, idOrKey: 'ALY-7' };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('membership', () => {
    it('assertCanWrite authorizes by membership in the project team with projects:update, never the active team', async () => {
      await service.assertCanWrite(ctx, { team_id: 'team-a' }, specTarget);
      expect(permissions.assertTeamMembershipAccess).toHaveBeenCalledWith(
        'u1',
        't1',
        ClientModule.projects,
        ModuleAction.update,
        'team-a',
        ['team-a', 'team-b'],
        expect.any(Function),
      );
      expect(permissions.assertTeamAccess).not.toHaveBeenCalled();
    });

    it('assertCanWrite passes a custom action', async () => {
      await service.assertCanWrite(ctx, { team_id: 'team-a' }, specTarget, ModuleAction.delete);
      expect(permissions.assertTeamMembershipAccess.mock.calls[0][3]).toBe(ModuleAction.delete);
    });

    it('assertCanWrite maps a non-member to the entity 404, identical to a missing key', async () => {
      await service.assertCanWrite(ctx, { team_id: 'team-c' }, specTarget);
      const onNotMember = permissions.assertTeamMembershipAccess.mock.calls[0][6];
      expect(onNotMember()).toMatchObject({
        status: 404,
        response: { code: 'SPEC_NOT_FOUND', message: 'spec ALY-7 not found', details: { id: 'ALY-7' } },
      });
    });

    it('assertCanWrite propagates 403 MISSING_PERMISSION for a member without the action', async () => {
      permissions.assertTeamMembershipAccess.mockRejectedValueOnce(new Error('missing-permission'));
      await expect(service.assertCanWrite(ctx, { team_id: 'team-a' }, specTarget)).rejects.toThrow('missing-permission');
    });

    it('assertCanCreate uses projects:insert and membership of the target team', async () => {
      await service.assertCanCreate(ctx, 'team-a', { entity: 'project', idOrKey: 'ALY' });
      expect(permissions.assertTeamMembershipAccess).toHaveBeenCalledWith(
        'u1',
        't1',
        ClientModule.projects,
        ModuleAction.insert,
        'team-a',
        ['team-a', 'team-b'],
        expect.any(Function),
      );
      const onNotMember = permissions.assertTeamMembershipAccess.mock.calls[0][6];
      expect(onNotMember()).toMatchObject({ status: 404, response: { code: 'PROJECT_NOT_FOUND' } });
      expect(permissions.assertCanCreateInTeam).not.toHaveBeenCalled();
    });

    it('assertCanCreate without notFoundAs answers 403 TEAM_NOT_MEMBER for a non-member team', async () => {
      await service.assertCanCreate(ctx, 'team-c');
      const onNotMember = permissions.assertTeamMembershipAccess.mock.calls[0][6];
      expect(onNotMember()).toMatchObject({
        status: 403,
        response: { code: 'TEAM_NOT_MEMBER', details: { team_id: 'team-c' } },
      });
    });

    it('assertCanRead allows a member of the project team without querying permissions', async () => {
      await expect(service.assertCanRead(ctx, { team_id: 'team-a' }, specTarget)).resolves.toBeUndefined();
      expect(permissions.hasPermission).not.toHaveBeenCalled();
    });

    it('assertCanRead allows a non-member with projects:manage', async () => {
      permissions.hasPermission.mockResolvedValue(true);
      await expect(service.assertCanRead(ctx, { team_id: 'team-c' }, specTarget)).resolves.toBeUndefined();
      expect(permissions.hasPermission).toHaveBeenCalledWith('u1', 't1', ClientModule.projects, ModuleAction.manage);
    });

    it('assertCanRead answers the entity 404 to a non-member without manage', async () => {
      permissions.hasPermission.mockResolvedValue(false);
      await expect(service.assertCanRead(ctx, { team_id: 'team-c' }, specTarget)).rejects.toMatchObject({
        status: 404,
        response: { code: 'SPEC_NOT_FOUND', message: 'spec ALY-7 not found', details: { id: 'ALY-7' } },
      });
    });
  });

  describe('assertCanCreateIn (create inside an existing project: auth vs archived order)', () => {
    const archived = createMockProject({ team_id: 'team-c', status: 'archived' });
    const target = { entity: 'project' as const, idOrKey: 'ALY' };

    it('authorization first, so a non-member never learns the project is archived (D-24)', async () => {
      permissions.assertTeamMembershipAccess.mockRejectedValueOnce(new Error('not-found-404'));
      await expect(service.assertCanCreateIn(ctx, archived, target)).rejects.toThrow('not-found-404');
      expect(permissions.assertTeamMembershipAccess).toHaveBeenCalledWith(
        'u1', 't1', ClientModule.projects, ModuleAction.insert, 'team-c', ['team-a', 'team-b'], expect.any(Function),
      );
    });

    it('a member then gets 409 PROJECT_ARCHIVED', async () => {
      await expect(service.assertCanCreateIn(ctx, archived, target)).rejects.toMatchObject({ response: { code: 'PROJECT_ARCHIVED' } });
    });
  });

  it('rejects writes on archived project', () => {
    expect(() => service.assertNotArchived(createMockProject({ status: 'archived' }))).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: 'PROJECT_ARCHIVED' }) }),
    );
    expect(() => service.assertNotArchived(createMockProject())).not.toThrow();
  });

  it('loads a project by key scoped to the tenant', async () => {
    prisma.project.findFirst.mockResolvedValue(createMockProject());
    await service.loadProjectOrFail(null, 't1', 'aly');
    expect(prisma.project.findFirst).toHaveBeenCalledWith({ where: { tenant_id: 't1', deleted_at: null, team: { deleted_at: null }, key: 'ALY' } });
  });

  it('uses the given transaction client and throws PROJECT_NOT_FOUND', async () => {
    const tx = { project: { findFirst: jest.fn().mockResolvedValue(null) } };
    await expect(service.loadProjectOrFail(tx as any, 't1', '11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({
      response: { code: 'PROJECT_NOT_FOUND' },
    });
    expect(tx.project.findFirst).toHaveBeenCalledWith({
      where: { tenant_id: 't1', deleted_at: null, team: { deleted_at: null }, id: '11111111-1111-4111-8111-111111111111' },
    });
    expect(prisma.project.findFirst).not.toHaveBeenCalled();
  });
  describe('resolveTargetProject (ALY-15.4: comment/activity target → project → team)', () => {
    const ID = '11111111-1111-4111-8111-111111111111';
    const live = { tenant_id: 't1' };

    it('a project target loads the live project of the tenant by id', async () => {
      prisma.project.findFirst.mockResolvedValue(createMockProject({ team_id: 'team-a' }));
      await expect(service.resolveTargetProject(ctx, 'project', ID)).resolves.toMatchObject({ team_id: 'team-a' });
      expect(prisma.project.findFirst).toHaveBeenCalledWith({ where: { id: ID, tenant_id: 't1', deleted_at: null, team: { deleted_at: null } } });
    });

    it.each([
      // The project must be live and in the same tenant as the target.
      ['epic', { id: ID, ...live, project: { deleted_at: null, team: { deleted_at: null }, tenant_id: 't1' } }],
      ['spec', { id: ID, ...live, deleted_at: null, project: { deleted_at: null, team: { deleted_at: null }, tenant_id: 't1' } }],
      ['task', { id: ID, ...live, project: { deleted_at: null, team: { deleted_at: null }, tenant_id: 't1' } }],
    ] as const)('a %s target returns its project', async (type, where) => {
      prisma[type].findFirst.mockResolvedValue({ project: createMockProject({ team_id: 'team-a' }) });
      await expect(service.resolveTargetProject(ctx, type, ID)).resolves.toMatchObject({ team_id: 'team-a' });
      expect(prisma[type].findFirst).toHaveBeenCalledWith({ where, select: { project: true } });
    });

    it.each([
      ['project', 'PROJECT_NOT_FOUND'],
      ['epic', 'EPIC_NOT_FOUND'],
      ['spec', 'SPEC_NOT_FOUND'],
      ['task', 'TASK_NOT_FOUND'],
    ] as const)('a missing %s target throws its own 404 (%s)', async (type, code) => {
      prisma[type].findFirst.mockResolvedValue(null);
      await expect(service.resolveTargetProject(ctx, type, ID)).rejects.toMatchObject({
        status: 404,
        response: { code, details: { id: ID } },
      });
    });

    it('uses the given transaction client', async () => {
      const tx = { spec: { findFirst: jest.fn().mockResolvedValue({ project: createMockProject() }) } };
      await service.resolveTargetProject(ctx, 'spec', ID, tx as any);
      expect(tx.spec.findFirst).toHaveBeenCalled();
      expect(prisma.spec.findFirst).not.toHaveBeenCalled();
    });

    it('isProjectTarget accepts project, epic, spec and task only', () => {
      expect(['project', 'epic', 'spec', 'task', 'document'].map(isProjectTarget)).toEqual([true, true, true, true, false]);
    });
  });
});
