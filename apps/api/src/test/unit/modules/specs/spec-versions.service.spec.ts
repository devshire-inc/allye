import { SpecVersionsService } from '../../../../modules/specs/spec-versions.service.js';
import { createMockSpecVersion } from '../../../factories.js';
import { createMockSpecsRepository, specWithProject, TEST_SPEC_ID, TEST_USER_ID } from './specs-test-helpers.js';
import { projectsCtx } from '../projects/projects-test-helpers.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { ClientModule, ModuleAction } from '@prisma/client';

describe('SpecVersionsService', () => {
  let repository: ReturnType<typeof createMockSpecsRepository>;
  let specs: { loadOrFail: jest.Mock; update: jest.Mock };
  let service: SpecVersionsService;
  const prisma = {} as any;
  let permissions: PermissionsService;
  let grants: Set<string>;
  beforeEach(() => {
    // Real membership rule (ALY-15) over stubbed RBAC grants.
    permissions = new PermissionsService({} as any);
    grants = new Set(['projects:select', 'projects:update']);
    jest
      .spyOn(permissions, 'hasPermission')
      .mockImplementation(async (_u: string, _t: string, m: ClientModule, a: ModuleAction) => grants.has(`${m}:${a}`));
    jest.spyOn((permissions as any).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(permissions, 'assertTeamAccess');
    repository = createMockSpecsRepository();
    specs = { loadOrFail: jest.fn(async () => specWithProject({ current_version: 3 })), update: jest.fn(async () => ({ id: TEST_SPEC_ID })) };
    const access = new ProjectAccessService(prisma, permissions);
    service = new SpecVersionsService(prisma, repository as any, specs as any, access);
  });

  it('lists versions without content with approvals count and author', async () => {
    repository.listVersions.mockResolvedValue([
      { version: 3, title: 'T3', change_note: 'amend', created_by: TEST_USER_ID, created_at: new Date() },
      { version: 1, title: 'T1', change_note: null, created_by: 'gone-user', created_at: new Date() },
    ]);
    repository.approvalsCountByVersion.mockResolvedValue(new Map([[1, 2]]));
    repository.usersByIds.mockResolvedValue([{ id: TEST_USER_ID, name: 'Owner' }]);

    const versions = await service.list(projectsCtx(), 'ALY-2');

    expect(versions).toEqual([
      expect.objectContaining({ version: 3, created_by: { id: TEST_USER_ID, name: 'Owner' }, approvals_count: 0, is_current: true }),
      expect.objectContaining({ version: 1, created_by: { id: 'gone-user', name: '' }, approvals_count: 2, is_current: false }),
    ]);
    expect(versions[0]).not.toHaveProperty('content');
  });

  it('gets one version with content', async () => {
    repository.getVersion.mockResolvedValue(createMockSpecVersion({ version: 2, content: 'body' }));
    await expect(service.get(projectsCtx(), 'ALY-2', 2)).resolves.toMatchObject({ version: 2, content: 'body', is_current: false });
    expect(repository.getVersion).toHaveBeenCalledWith(prisma, TEST_SPEC_ID, 2);
  });

  it('diff returns structured hunks', async () => {
    repository.getVersion.mockImplementation(async (_c: unknown, _s: string, v: number) =>
      createMockSpecVersion({ version: v, content: v === 1 ? 'a\nb' : 'a\nc' }),
    );
    const diff = await service.diff(projectsCtx(), 'ALY-2', 1, 2);
    expect(diff).toMatchObject({ from: 1, to: 2, title_changed: false, stats: { additions: 1, deletions: 1 } });
    expect(diff.hunks[0].lines).toEqual([
      { type: 'context', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'c' },
    ]);
  });

  it('diff 404 on missing version', async () => {
    repository.getVersion.mockResolvedValueOnce(createMockSpecVersion()).mockResolvedValueOnce(null);
    await expect(service.diff(projectsCtx(), 'ALY-2', 1, 9)).rejects.toMatchObject({
      status: 404,
      response: { code: 'SPEC_VERSION_NOT_FOUND', message: 'spec version ALY-2 v9 not found' },
    });
  });

  it('revert creates new version with old content (through the edit rules)', async () => {
    repository.getVersion.mockResolvedValue(createMockSpecVersion({ version: 1, title: 'Old', content: 'old body' }));
    await service.revert(projectsCtx(), 'ALY-2', 1);
    expect(specs.update).toHaveBeenCalledWith(expect.anything(), 'ALY-2', {
      title: 'Old',
      content: 'old body',
      change_note: 'Revert to v1',
    });
    await service.revert(projectsCtx(), 'ALY-2', 1, { change_note: ' undo amendment ' });
    expect(specs.update.mock.calls[1][2].change_note).toBe('undo amendment');
  });

  describe('revert authorization (ALY-15)', () => {
    const nonMember = () => projectsCtx({ teamId: 'team-c', teamIds: ['team-c'] });

    it.each([
      ['exists', true],
      ['does not exist', false],
    ])('a non-member gets SPEC_NOT_FOUND with the caller key when the version %s', async (_label, exists) => {
      repository.getVersion.mockResolvedValue(exists ? createMockSpecVersion({ version: 1 }) : null);
      await expect(service.revert(nonMember(), 'ALY-2', 1)).rejects.toMatchObject({
        status: 404,
        response: { code: 'SPEC_NOT_FOUND', message: 'spec ALY-2 not found', details: { id: 'ALY-2' } },
      });
      expect(repository.getVersion).not.toHaveBeenCalled();
      expect(specs.update).not.toHaveBeenCalled();
    });

    it('a member of an archived project gets 409 PROJECT_ARCHIVED before the version lookup', async () => {
      specs.loadOrFail.mockResolvedValue({ ...specWithProject(), project: { ...specWithProject().project, status: 'archived' } } as any);
      await expect(service.revert(projectsCtx(), 'ALY-2', 7)).rejects.toMatchObject({ response: { code: 'PROJECT_ARCHIVED' } });
      expect(repository.getVersion).not.toHaveBeenCalled();
    });
  });

  describe('reads need membership (ALY-15 BR-03 / D-18)', () => {
    const nonMember = () => projectsCtx({ teamIds: ['team-c'] });
    const SPEC_NOT_FOUND = { status: 404, response: { code: 'SPEC_NOT_FOUND', details: { id: 'ALY-2' } } };

    it('a non-member without manage gets SPEC_NOT_FOUND on list, get and diff, before any version lookup', async () => {
      await expect(service.list(nonMember(), 'ALY-2')).rejects.toMatchObject(SPEC_NOT_FOUND);
      await expect(service.get(nonMember(), 'ALY-2', 1)).rejects.toMatchObject(SPEC_NOT_FOUND);
      await expect(service.diff(nonMember(), 'ALY-2', 1, 2)).rejects.toMatchObject(SPEC_NOT_FOUND);
      expect(repository.listVersions).not.toHaveBeenCalled();
      expect(repository.getVersion).not.toHaveBeenCalled();
    });

    it('a missing version: SPEC_NOT_FOUND for a non-member, SPEC_VERSION_NOT_FOUND for a member', async () => {
      repository.getVersion.mockResolvedValue(null);
      await expect(service.get(nonMember(), 'ALY-2', 9)).rejects.toMatchObject(SPEC_NOT_FOUND);
      await expect(service.get(projectsCtx(), 'ALY-2', 9)).rejects.toMatchObject({ response: { code: 'SPEC_VERSION_NOT_FOUND' } });
    });

    it('a non-member with projects:manage reads versions', async () => {
      grants.add('projects:manage');
      repository.getVersion.mockResolvedValue(createMockSpecVersion({ version: 2 }));
      await expect(service.get(nonMember(), 'ALY-2', 2)).resolves.toMatchObject({ version: 2 });
    });
  });

  it('revert 404s an unknown version', async () => {
    repository.getVersion.mockResolvedValue(null);
    await expect(service.revert(projectsCtx(), 'ALY-2', 7)).rejects.toMatchObject({ response: { code: 'SPEC_VERSION_NOT_FOUND' } });
    expect(specs.update).not.toHaveBeenCalled();
  });
});
