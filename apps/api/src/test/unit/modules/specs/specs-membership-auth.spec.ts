import { ClientModule, ModuleAction } from '@prisma/client';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { createMockProject } from '../../../factories.js';
import { createMockPublisher, createMockRecorder, createTxPrisma, projectsCtx } from '../projects/projects-test-helpers.js';
import {
  createMockEpicRecalculator,
  createMockSpecsRepository,
  specDetailRecord,
  specWithProject,
  TEST_SPEC_ID,
  TEST_TEAM_ID,
} from './specs-test-helpers.js';

/**
 * ALY-15 D-03 / D-24 / BR-12 through the public SpecsService seam, with the real ProjectAccessService
 * and PermissionsService membership rule over stubbed RBAC grants. The spec's project is in TEST_TEAM_ID ("A").
 */
describe('SpecsService — membership authorization (ALY-15)', () => {
  const TEAM_A = TEST_TEAM_ID;
  let tx: any;
  let prisma: any;
  let repository: ReturnType<typeof createMockSpecsRepository>;
  let permissions: PermissionsService;
  let grants: Set<string>;
  let service: SpecsService;

  const ctxOf = (teamIds: string[], teamId: string | null = null) => projectsCtx({ teamIds, teamId });
  const grant = (...actions: ModuleAction[]) => {
    grants = new Set(actions.map((a) => `${ClientModule.projects}:${a}`));
  };
  const error = (p: Promise<unknown>) => p.then(() => null, (e) => e);

  beforeEach(() => {
    tx = { project: { update: jest.fn().mockResolvedValue({ key: 'ALY', next_key_number: 8 }) } };
    prisma = createTxPrisma(tx);
    prisma.project = { findFirst: jest.fn().mockResolvedValue(createMockProject()) };
    repository = createMockSpecsRepository();
    repository.findDetail.mockImplementation(async () => specDetailRecord());
    repository.findByIdOrKey.mockResolvedValue(specWithProject({ status: 'draft', title: 'T' }));
    repository.findDetailByIdOrKey.mockImplementation(async () => specDetailRecord());
    permissions = new PermissionsService({} as any);
    grant(ModuleAction.select, ModuleAction.insert, ModuleAction.update);
    jest
      .spyOn(permissions, 'hasPermission')
      .mockImplementation(async (_u: string, _t: string, m: ClientModule, a: ModuleAction) => grants.has(`${m}:${a}`));
    jest.spyOn((permissions as any).logger, 'warn').mockImplementation(() => undefined);
    const access = new ProjectAccessService(prisma, permissions);
    service = new SpecsService(
      prisma,
      repository as any,
      access,
      createMockRecorder() as any,
      createMockPublisher() as any,
      createMockEpicRecalculator() as any,
      { uncoveredAcKeys: jest.fn(async () => []) } as any,
    );
  });

  describe('AC-01: a member of A and B edits a spec of A whatever the active team', () => {
    it.each([['team-b'], [null]])('X-Team-Id = %p → the write succeeds', async (active) => {
      await service.update(ctxOf(['team-b', TEAM_A], active), 'ALY-2', { title: 'New' });
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, expect.objectContaining({ title: 'New' }));
    });
  });

  describe('AC-02 / D-24', () => {
    it('a non-member without manage gets SPEC_NOT_FOUND, identical to a missing key, with no team details', async () => {
      const denied = await error(service.update(ctxOf(['team-c'], 'team-c'), 'ALY-2', { title: 'New' }));
      repository.findByIdOrKey.mockResolvedValue(null);
      const missing = await error(service.update(ctxOf(['team-c'], 'team-c'), 'ALY-2', { title: 'New' }));
      expect(denied.getStatus()).toBe(404);
      expect(denied.getResponse()).toEqual(missing.getResponse());
      expect(JSON.stringify(denied.getResponse())).not.toContain(TEAM_A);
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('a non-member with projects:manage succeeds', async () => {
      grant(ModuleAction.update, ModuleAction.manage);
      await service.update(ctxOf(['team-c']), 'ALY-2', { title: 'New' });
      expect(repository.update).toHaveBeenCalled();
    });

    it('a member without projects:update gets 403 MISSING_PERMISSION', async () => {
      grant(ModuleAction.select, ModuleAction.insert);
      await expect(service.update(ctxOf([TEAM_A]), 'ALY-2', { title: 'New' })).rejects.toMatchObject({
        status: 403,
        response: { code: 'MISSING_PERMISSION', details: { required: ['projects:update'] } },
      });
    });

    it('creating a spec in a project of another team gets PROJECT_NOT_FOUND', async () => {
      await expect(service.create(ctxOf(['team-c']), { project_id: 'ALY', title: 'x' })).rejects.toMatchObject({
        status: 404,
        response: { code: 'PROJECT_NOT_FOUND', details: { id: 'ALY' } },
      });
      expect(repository.create).not.toHaveBeenCalled();
    });
  });

  describe('AC-14: create needs projects:insert, edit needs projects:update', () => {
    it('R1 (insert, no update): create succeeds, edit returns 403', async () => {
      grant(ModuleAction.select, ModuleAction.insert);
      await service.create(ctxOf([TEAM_A]), { project_id: 'ALY', title: 'x' });
      expect(repository.create).toHaveBeenCalled();
      await expect(service.update(ctxOf([TEAM_A]), 'ALY-2', { title: 'New' })).rejects.toMatchObject({ status: 403 });
    });

    it('R2 (update, no insert): create returns 403, edit succeeds', async () => {
      grant(ModuleAction.select, ModuleAction.update);
      await expect(service.create(ctxOf([TEAM_A]), { project_id: 'ALY', title: 'x' })).rejects.toMatchObject({
        status: 403,
        response: { code: 'MISSING_PERMISSION', details: { required: ['projects:insert'] } },
      });
      await service.update(ctxOf([TEAM_A]), 'ALY-2', { title: 'New' });
      expect(repository.update).toHaveBeenCalled();
    });
  });

  it('creating in an archived project of another team gets PROJECT_NOT_FOUND, not PROJECT_ARCHIVED', async () => {
    prisma.project.findFirst.mockResolvedValue(createMockProject({ status: 'archived' }));
    await expect(service.create(ctxOf(['team-c']), { project_id: 'ALY', title: 'x' })).rejects.toMatchObject({
      status: 404,
      response: { code: 'PROJECT_NOT_FOUND' },
    });
  });

  it('reads: a non-member without manage gets SPEC_NOT_FOUND; a member gets the spec', async () => {
    await expect(service.get(ctxOf(['team-c']), 'ALY-2')).rejects.toMatchObject({ status: 404, response: { code: 'SPEC_NOT_FOUND' } });
    await expect(service.get(ctxOf([TEAM_A]), 'ALY-2')).resolves.toMatchObject({ id: TEST_SPEC_ID });
  });
});
