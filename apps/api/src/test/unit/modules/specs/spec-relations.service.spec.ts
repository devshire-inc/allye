import { SpecRelationsService } from '../../../../modules/specs/spec-relations.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import {
  createMockAccess,
  createMockPublisher,
  createMockRecorder,
  createTxPrisma,
  projectsCtx,
} from '../projects/projects-test-helpers.js';
import {
  createMockSpecsRepository,
  OTHER_SPEC_ID,
  OTHER_USER_ID,
  specWithProject,
  teamLabel,
  TEST_SPEC_ID,
  TEST_TEAM_ID,
  TEST_USER_ID,
} from './specs-test-helpers.js';

const THIRD_SPEC_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

describe('SpecRelationsService', () => {
  let tx: any;
  let prisma: any;
  let repository: ReturnType<typeof createMockSpecsRepository>;
  let access: ReturnType<typeof createMockAccess>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let specs: { loadOrFail: jest.Mock; assertTeamMembers: jest.Mock; activityBase: jest.Mock };
  let service: SpecRelationsService;

  const spec = specWithProject({ key: 'ALY-2' });
  const other = specWithProject({ id: OTHER_SPEC_ID, key: 'ALY-3' });

  beforeEach(() => {
    tx = {};
    prisma = createTxPrisma(tx);
    repository = createMockSpecsRepository();
    access = createMockAccess();
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    specs = {
      loadOrFail: jest.fn(async (_ctx: unknown, idOrKey: string) => (idOrKey === 'ALY-3' || idOrKey === OTHER_SPEC_ID ? other : spec)),
      assertTeamMembers: jest.fn(),
      activityBase: jest.fn((_ctx: unknown, teamId: string, entityId: string) => ({ teamId, entityId, entityType: 'spec' })),
    };
    service = new SpecRelationsService(prisma, repository as any, access as any, recorder as any, publisher as any, specs as any);
  });

  describe('reviewers', () => {
    it('adds only new reviewers, validates membership and returns the list', async () => {
      repository.listReviewers
        .mockResolvedValueOnce([{ user_id: TEST_USER_ID }])
        .mockResolvedValueOnce([
          { user_id: TEST_USER_ID, user: { id: TEST_USER_ID, name: 'Owner', email: 'o@x' }, added_by: TEST_USER_ID, created_at: new Date() },
          { user_id: OTHER_USER_ID, user: { id: OTHER_USER_ID, name: 'Rev', email: 'r@x' }, added_by: TEST_USER_ID, created_at: new Date() },
        ]);
      repository.approvalsOfVersion.mockResolvedValue([{ user_id: OTHER_USER_ID }]);

      const list = await service.addReviewers(projectsCtx(), 'ALY-2', [TEST_USER_ID, OTHER_USER_ID.toUpperCase()]);

      expect(access.assertCanWrite).toHaveBeenCalled();
      expect(specs.assertTeamMembers).toHaveBeenCalledWith(TEST_TEAM_ID, [TEST_USER_ID, OTHER_USER_ID]);
      expect(repository.addReviewers).toHaveBeenCalledWith(tx, TEST_SPEC_ID, [OTHER_USER_ID], TEST_USER_ID);
      expect(recorder.recordInTx.mock.calls[0][2]).toEqual([
        expect.objectContaining({ event_type: 'reviewer_added', new_value: OTHER_USER_ID }),
      ]);
      expect(list).toEqual([
        expect.objectContaining({ user: { id: TEST_USER_ID, name: 'Owner', email: 'o@x' }, has_approved_current: false }),
        expect.objectContaining({ user: { id: OTHER_USER_ID, name: 'Rev', email: 'r@x' }, has_approved_current: true }),
      ]);
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'spec.updated', expect.objectContaining({ fields: ['reviewers'] }));
    });

    it('rejects reviewer outside team', async () => {
      specs.assertTeamMembers.mockRejectedValue(Object.assign(new Error('USER_NOT_TEAM_MEMBER'), { status: 422 }));
      await expect(service.addReviewers(projectsCtx(), 'ALY-2', [OTHER_USER_ID])).rejects.toThrow('USER_NOT_TEAM_MEMBER');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('removing a reviewer is idempotent and returns the updated list', async () => {
      repository.removeReviewer.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      await expect(service.removeReviewer(projectsCtx(), 'ALY-2', OTHER_USER_ID)).resolves.toEqual([]);
      expect(recorder.recordInTx.mock.calls[0][2]).toEqual([expect.objectContaining({ event_type: 'reviewer_removed' })]);
      expect(publisher.publish).toHaveBeenCalledTimes(1);

      await expect(service.removeReviewer(projectsCtx(), 'ALY-2', OTHER_USER_ID)).resolves.toEqual([]);
      expect(recorder.recordInTx).toHaveBeenCalledTimes(1);
      expect(publisher.publish).toHaveBeenCalledTimes(1);
    });

    it('lists reviewers with the read check and without write checks', async () => {
      await service.listReviewers(projectsCtx(), 'ALY-2');
      expect(access.assertCanRead).toHaveBeenCalledWith(expect.anything(), spec.project, { entity: 'spec', idOrKey: 'ALY-2' });
      expect(access.assertCanWrite).not.toHaveBeenCalled();
    });
  });

  describe('dependencies', () => {
    it('adds a dependency under the project graph lock and returns both lists', async () => {
      repository.listDependencies.mockResolvedValue({
        depends_on: [{ id: OTHER_SPEC_ID, key: 'ALY-3', title: 'Other', status: 'draft' }],
        consumers: [],
      });
      const result = await service.addDependency(projectsCtx(), 'ALY-2', 'ALY-3');
      expect(repository.lockProjectGraph).toHaveBeenCalledWith(tx, spec.project_id);
      expect(repository.addDependency).toHaveBeenCalledWith(tx, TEST_SPEC_ID, OTHER_SPEC_ID);
      expect(recorder.recordInTx.mock.calls[0][2]).toEqual([
        expect.objectContaining({ event_type: 'dependency_added', new_value: 'ALY-3', metadata: { depends_on_spec_id: OTHER_SPEC_ID, depends_on_key: 'ALY-3' } }),
      ]);
      expect(result).toEqual({
        depends_on: [{ id: OTHER_SPEC_ID, key: 'ALY-3', title: 'Other', status: 'draft' }],
        consumers: [],
        team: teamLabel,
      });
    });

    it('is idempotent for an existing edge', async () => {
      repository.projectSpecEdges.mockResolvedValue([{ from: TEST_SPEC_ID, to: OTHER_SPEC_ID }]);
      await expect(service.addDependency(projectsCtx(), 'ALY-2', 'ALY-3')).resolves.toMatchObject({ team: teamLabel });
      expect(repository.addDependency).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('rejects cross-project dependency', async () => {
      specs.loadOrFail.mockImplementation(async (_ctx: unknown, idOrKey: string) =>
        idOrKey === 'OTH-1' ? specWithProject({ id: OTHER_SPEC_ID, key: 'OTH-1', project_id: 'other-project' }) : spec,
      );
      await expect(service.addDependency(projectsCtx(), 'ALY-2', 'OTH-1')).rejects.toMatchObject({
        status: 422,
        response: { code: 'DEPENDENCY_CROSS_PROJECT' },
      });
    });

    it('rejects cycle with key path', async () => {
      repository.projectSpecEdges.mockResolvedValue([
        { from: OTHER_SPEC_ID, to: THIRD_SPEC_ID },
        { from: THIRD_SPEC_ID, to: TEST_SPEC_ID },
      ]);
      repository.specKeysByIds.mockResolvedValue(new Map([[TEST_SPEC_ID, 'ALY-2'], [OTHER_SPEC_ID, 'ALY-3'], [THIRD_SPEC_ID, 'ALY-4']]));
      await expect(service.addDependency(projectsCtx(), 'ALY-2', 'ALY-3')).rejects.toMatchObject({
        status: 422,
        response: {
          code: 'DEPENDENCY_CYCLE',
          message: 'dependency would create a cycle: ALY-2 → ALY-3 → ALY-4 → ALY-2',
          details: { path: ['ALY-2', 'ALY-3', 'ALY-4', 'ALY-2'] },
        },
      });
    });

    it('rejects self-dependency as a cycle', async () => {
      await expect(service.addDependency(projectsCtx(), 'ALY-2', 'ALY-2')).rejects.toMatchObject({
        response: { code: 'DEPENDENCY_CYCLE' },
      });
    });

    it('removes a dependency idempotently and returns the updated lists', async () => {
      repository.findByIdOrKey.mockResolvedValue(other);
      repository.removeDependency.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      await expect(service.removeDependency(projectsCtx(), 'ALY-2', 'ALY-3')).resolves.toEqual({ depends_on: [], consumers: [], team: teamLabel });
      expect(recorder.recordInTx.mock.calls[0][2]).toEqual([expect.objectContaining({ event_type: 'dependency_removed', old_value: 'ALY-3' })]);
      await service.removeDependency(projectsCtx(), 'ALY-2', 'ALY-3');
      expect(recorder.recordInTx).toHaveBeenCalledTimes(1);
    });

    it('404s an unknown dependency target on removal', async () => {
      repository.findByIdOrKey.mockResolvedValue(null);
      await expect(service.removeDependency(projectsCtx(), 'ALY-2', 'ALY-99')).rejects.toMatchObject({ response: { code: 'SPEC_NOT_FOUND' } });
    });

    it('lists dependencies sorted by key', async () => {
      repository.listDependencies.mockResolvedValue({
        depends_on: [
          { id: 'b', key: 'ALY-10', title: 'b', status: 'draft' },
          { id: 'a', key: 'ALY-9', title: 'a', status: 'done' },
        ],
        consumers: [],
      });
      const result = await service.listDependencies(projectsCtx(), 'ALY-2');
      expect(result.depends_on.map((d) => d.key)).toEqual(['ALY-9', 'ALY-10']);
      expect(result).toMatchObject({ team: teamLabel });
    });
  });
});

/**
 * ALY-15 BR-03 / D-18: a dependency target in a project the caller cannot read behaves
 * exactly like a missing spec (SPEC_NOT_FOUND with the caller's key), never DEPENDENCY_CROSS_PROJECT.
 * Real ProjectAccessService over stubbed RBAC grants; the caller is a member of TEST_TEAM_ID only.
 */
describe('SpecRelationsService — dependency targets in another team (ALY-15)', () => {
  let grants: Set<string>;
  let repository: ReturnType<typeof createMockSpecsRepository>;
  let service: SpecRelationsService;
  const spec = specWithProject({ key: 'ALY-2' });
  const foreign = {
    ...specWithProject({ id: OTHER_SPEC_ID, key: 'OTH-1', project_id: 'other-project' }),
    project: { id: 'other-project', key: 'OTH', name: 'Other', team_id: 'team-b', status: 'active' as const },
  };
  const ctx = () => projectsCtx({ teamIds: [TEST_TEAM_ID] });

  beforeEach(() => {
    grants = new Set(['projects:select', 'projects:update']);
    const prisma = createTxPrisma({});
    repository = createMockSpecsRepository();
    repository.findByIdOrKey.mockResolvedValue(foreign);
    const permissions = { hasPermission: jest.fn(async (_u: string, _t: string, m: string, a: string) => grants.has(`${m}:${a}`)) };
    const access = new ProjectAccessService(prisma as any, permissions as any);
    jest.spyOn(access, 'assertCanWrite').mockResolvedValue(undefined);
    const specs = {
      loadOrFail: jest.fn(async (_ctx: unknown, idOrKey: string) => (idOrKey === 'OTH-1' ? foreign : spec)),
      activityBase: jest.fn(),
    };
    service = new SpecRelationsService(prisma as any, repository as any, access, createMockRecorder() as any, createMockPublisher() as any, specs as any);
  });

  it('add: an unreadable target gets SPEC_NOT_FOUND with the key the caller sent', async () => {
    await expect(service.addDependency(ctx(), 'ALY-2', 'OTH-1')).rejects.toMatchObject({
      status: 404,
      response: { code: 'SPEC_NOT_FOUND', details: { id: 'OTH-1' } },
    });
  });

  it('remove: an unreadable target gets SPEC_NOT_FOUND and nothing is removed', async () => {
    await expect(service.removeDependency(ctx(), 'ALY-2', 'OTH-1')).rejects.toMatchObject({
      status: 404,
      response: { code: 'SPEC_NOT_FOUND', details: { id: 'OTH-1' } },
    });
    expect(repository.removeDependency).not.toHaveBeenCalled();
  });

  it('a manager still gets DEPENDENCY_CROSS_PROJECT', async () => {
    grants.add('projects:manage');
    await expect(service.addDependency(ctx(), 'ALY-2', 'OTH-1')).rejects.toMatchObject({
      response: { code: 'DEPENDENCY_CROSS_PROJECT', details: { depends_on_key: 'OTH-1' } },
    });
  });
});
