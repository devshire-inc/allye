import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ActivityEventType, ClientModule, ModuleAction, Prisma } from '@prisma/client';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { apiError } from '../../../../common/http/api-error.js';
import { PLAN_FEATURES } from '../../../../common/plan-limits/plan-limits.constants.js';
import { createMockProject, createMockProjectApp, TEST_PROJECT_ID, TEST_TEAM_ID } from '../../../factories.js';
import { createMockPublisher, createMockRecorder, createTxPrisma, projectsCtx } from './projects-test-helpers.js';

const team = { id: TEST_TEAM_ID, name: 'Core' };

describe('ProjectsService', () => {
  let tx: any;
  let prisma: any;
  let repository: any;
  let permissions: PermissionsService;
  let grants: Set<string>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let service: ProjectsService;
  let planLimits: { assertRoom: jest.Mock };

  beforeEach(() => {
    tx = {
      project: { findFirst: jest.fn() },
      // kb space provisioning (ALY-42.2) runs on the same transaction client
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'kb-space-1', orphaned_at: null }]),
    };
    prisma = createTxPrisma(tx);
    repository = {
      list: jest.fn(),
      findDetail: jest.fn().mockResolvedValue({ ...createMockProject(), team, apps: [createMockProjectApp()] }),
      statsFor: jest.fn().mockResolvedValue(new Map()),
      findByKey: jest.fn().mockResolvedValue(null),
      maxEntityKeyNumber: jest.fn().mockResolvedValue(0),
      findByName: jest.fn().mockResolvedValue(null),
      findTeam: jest.fn().mockResolvedValue(team),
      findTeams: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue(createMockProject()),
      update: jest.fn(),
    };
    planLimits = { assertRoom: jest.fn().mockResolvedValue(undefined) };
    // Real membership rule (ALY-15 D-03) over stubbed RBAC grants.
    permissions = new PermissionsService({} as any);
    grants = new Set(['projects:select', 'projects:insert', 'projects:update']);
    jest
      .spyOn(permissions, 'hasPermission')
      .mockImplementation(async (_u: string, _t: string, m: ClientModule, a: ModuleAction) => grants.has(`${m}:${a}`));
    jest.spyOn((permissions as any).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(permissions, 'assertTeamAccess').mockResolvedValue(undefined);
    jest.spyOn(permissions, 'assertCanCreateInTeam').mockResolvedValue(undefined);
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    const access = new ProjectAccessService(prisma, permissions);
    service = new ProjectsService(prisma, repository, access, recorder as any, publisher as any, planLimits as any);
  });

  describe('create', () => {
    it('starts the key counter above legacy keys already using the prefix (Work Items migration)', async () => {
      repository.maxEntityKeyNumber.mockResolvedValue(2301);
      await service.create(projectsCtx(), { name: 'Tema', key: 'TEMA' });
      expect(repository.maxEntityKeyNumber).toHaveBeenCalledWith(tx, 'test-tenant-id', 'TEMA');
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({ key: 'TEMA', next_key_number: 2302 }));
    });

    it('creates project in active team', async () => {
      const result = await service.create(projectsCtx(), { name: 'Allye', key: 'ALY' });

      expect(permissions.hasPermission).toHaveBeenCalledWith('test-user-id', 'test-tenant-id', ClientModule.projects, ModuleAction.insert);
      expect(permissions.assertCanCreateInTeam).not.toHaveBeenCalled();
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({
        tenant_id: 'test-tenant-id',
        team_id: TEST_TEAM_ID,
        name: 'Allye',
        key: 'ALY',
        created_by: 'test-user-id',
      }));
      expect(recorder.recordInTx).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ entityType: 'project', entityId: TEST_PROJECT_ID, source: 'web' }),
        [{ event_type: ActivityEventType.created, metadata: { key: 'ALY' } }],
      );
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'project.created', {
        id: TEST_PROJECT_ID,
        key: 'ALY',
        project_id: TEST_PROJECT_ID,
      });
      expect(result).toMatchObject({ id: TEST_PROJECT_ID, key: 'ALY', team, apps: [expect.objectContaining({ name: 'allye-api' })] });
      expect(result).not.toHaveProperty('tenant_id');
    });

    it('ALY-42 AC-01: a project always has its kb space, ensured idempotently inside the same transaction', async () => {
      await service.create(projectsCtx(), { name: 'Allye', key: 'ALY' });
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(tx.$executeRaw.mock.calls[0][0].values).toEqual(expect.arrayContaining(['test-tenant-id', TEST_PROJECT_ID]));
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1); // the winner row is read back
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeGreaterThan(repository.create.mock.invocationCallOrder[0]);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('ALY-42: a project whose kb space cannot be read back aborts the create with a stable message', async () => {
      tx.$queryRaw.mockResolvedValue([]);
      await expect(service.create(projectsCtx(), { name: 'Allye', key: 'ALY' })).rejects.toThrow('kb space provisioning failed');
      expect(recorder.recordInTx).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('ALY-42: when the kb space cannot be provisioned the project is not created (no fail-open)', async () => {
      tx.$executeRaw.mockRejectedValueOnce(new Error('kb down'));
      await expect(service.create(projectsCtx(), { name: 'Allye', key: 'ALY' })).rejects.toThrow('kb down');
      expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('requires team selection for multi-team user without team', async () => {
      repository.findTeams.mockResolvedValue([{ id: 'a', name: 'A', prefix: 'A' }, { id: 'b', name: 'B', prefix: 'B' }]);

      await expect(
        service.create(projectsCtx({ teamId: null, teamIds: ['a', 'b'] }), { name: 'Allye', key: 'ALY' }),
      ).rejects.toMatchObject({ status: 422, response: { code: 'TEAM_SELECTION_REQUIRED', details: { teams: expect.any(Array), how_to_fix: 'send_team_id' } } });
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('uses team_id from the body', async () => {
      repository.findTeam.mockResolvedValue({ id: 'team-b', name: 'B' });
      await service.create(projectsCtx({ teamIds: [TEST_TEAM_ID, 'team-b'] }), { team_id: 'team-b', name: 'Allye', key: 'ALY' });
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({ team_id: 'team-b' }));
    });

    it('AC-04: a multi-team caller without X-Team-Id creates in the body team_id of a team they belong to', async () => {
      repository.findTeam.mockResolvedValue({ id: 'team-b', name: 'B' });
      await service.create(projectsCtx({ teamId: null, teamIds: ['team-a', 'team-b'] }), { team_id: 'team-b', name: 'Allye', key: 'ALY' });
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({ team_id: 'team-b' }));
    });

    it('creates in a body team_id other than the active team when the caller is a member (X-Team-Id ignored)', async () => {
      repository.findTeam.mockResolvedValue({ id: 'team-a', name: 'A' });
      await service.create(projectsCtx({ teamId: 'team-b', teamIds: ['team-a', 'team-b'] }), { team_id: 'team-a', name: 'Allye', key: 'ALY' });
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({ team_id: 'team-a' }));
    });

    it('C3: creating into a team the caller is not in (no manage) answers 403 TEAM_NOT_MEMBER', async () => {
      repository.findTeam.mockResolvedValue({ id: 'team-c', name: 'C' });
      await expect(
        service.create(projectsCtx({ teamId: 'team-a', teamIds: ['team-a'] }), { team_id: 'team-c', name: 'Allye', key: 'ALY' }),
      ).rejects.toMatchObject({ status: 403, response: { code: 'TEAM_NOT_MEMBER', details: { team_id: 'team-c' } } });
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('BR-02: projects:manage creates into a team the caller is not in', async () => {
      grants.add('projects:manage');
      repository.findTeam.mockResolvedValue({ id: 'team-c', name: 'C' });
      await service.create(projectsCtx({ teamIds: [TEST_TEAM_ID] }), { team_id: 'team-c', name: 'Allye', key: 'ALY' });
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({ team_id: 'team-c' }));
    });

    it('a member without projects:insert gets 403 MISSING_PERMISSION', async () => {
      grants.delete('projects:insert');
      await expect(service.create(projectsCtx(), { name: 'Allye', key: 'ALY' })).rejects.toMatchObject({
        status: 403,
        response: { code: 'MISSING_PERMISSION', details: { required: ['projects:insert'] } },
      });
    });

    it('rejects a team outside the tenant', async () => {
      repository.findTeam.mockResolvedValue(null);
      await expect(service.create(projectsCtx(), { team_id: 'x', name: 'Allye', key: 'ALY' })).rejects.toMatchObject({
        response: { code: 'TEAM_SELECTION_REQUIRED' },
      });
    });

    it('rejects duplicate key with PROJECT_KEY_TAKEN', async () => {
      repository.findByKey.mockResolvedValue({ id: 'other' });
      await expect(service.create(projectsCtx(), { name: 'Allye', key: 'ALY' })).rejects.toMatchObject({
        status: 409,
        response: { code: 'PROJECT_KEY_TAKEN' },
      });
    });

    it('rejects duplicate name in the team with PROJECT_NAME_TAKEN', async () => {
      repository.findByName.mockResolvedValue({ id: 'other' });
      await expect(service.create(projectsCtx(), { name: 'Allye', key: 'ALY' })).rejects.toMatchObject({
        response: { code: 'PROJECT_NAME_TAKEN' },
      });
    });

    it('maps a racing unique violation (P2002) on key', async () => {
      repository.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: '6', meta: { target: ['tenant_id', 'key'] } }),
      );
      await expect(service.create(projectsCtx(), { name: 'Allye', key: 'ALY' })).rejects.toMatchObject({
        response: { code: 'PROJECT_KEY_TAKEN' },
      });
    });

    it('uppercases and validates key', async () => {
      await service.create(projectsCtx(), { name: 'Allye', key: ' aly2 ' });
      expect(repository.findByKey).toHaveBeenCalledWith('test-tenant-id', 'ALY2');
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({ key: 'ALY2' }));

      await expect(service.create(projectsCtx(), { name: 'Allye', key: 'a' })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('list', () => {
    it('returns summaries with stats and pagination defaults', async () => {
      repository.list.mockResolvedValue({ items: [{ ...createMockProject(), team }], total: 1 });
      repository.statsFor.mockResolvedValue(
        new Map([[TEST_PROJECT_ID, { specs_count: 3, specs_total: 4, specs_done: 1, specs_done_percent: 33, tasks_total: 10, tasks_done: 5 }]]),
      );

      const result = await service.list(projectsCtx(), { q: 'all' });

      expect(repository.list).toHaveBeenCalledWith('test-tenant-id', { team_id: undefined, team_ids: [TEST_TEAM_ID], status: undefined, q: 'all' }, {
        limit: 50,
        offset: 0,
      });
      expect(result).toMatchObject({ total: 1, limit: 50, offset: 0 });
      expect(result.items[0]).toMatchObject({ key: 'ALY', specs_count: 3, specs_total: 4, specs_done_percent: 33, tasks_done: 5, team });
    });
  });

  describe('list team scoping (ALY-15 BR-04, AC-06, AC-07)', () => {
    it('AC-06: scopes to the caller teams, managers included', async () => {
      grants.add('projects:manage');
      repository.list.mockResolvedValue({ items: [], total: 0 });
      await service.list(projectsCtx({ teamIds: ['team-a', 'team-b'] }), {});
      expect(repository.list.mock.calls[0][1]).toMatchObject({ team_ids: ['team-a', 'team-b'] });
    });

    it('empty teamIds keeps an empty team filter (never dropped)', async () => {
      repository.list.mockResolvedValue({ items: [], total: 0 });
      await service.list(projectsCtx({ teamIds: [] }), {});
      expect(repository.list.mock.calls[0][1].team_ids).toEqual([]);
    });

    it('AC-07: team_id of a team the caller is not in returns an empty page, managers included', async () => {
      grants.add('projects:manage');
      repository.list.mockResolvedValue({ items: [{ ...createMockProject(), team }], total: 1 });
      const result = await service.list(projectsCtx({ teamIds: ['team-a'] }), { team_id: 'team-c' });
      expect(result).toEqual({ items: [], total: 0, limit: 50, offset: 0 });
      expect(repository.list).not.toHaveBeenCalled();
    });

    it('BR-05: project responses carry team {id, name, prefix}', async () => {
      const labelled = { id: TEST_TEAM_ID, name: 'Core', prefix: 'CORE' };
      repository.list.mockResolvedValue({ items: [{ ...createMockProject(), team: labelled }], total: 1 });
      expect((await service.list(projectsCtx(), {})).items[0].team).toEqual(labelled);
    });
  });

  describe('get', () => {
    it('maps GET by key to the tenant-scoped project', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject());
      const result = await service.get(projectsCtx(), 'aly');
      expect(tx.project.findFirst).toHaveBeenCalledWith({ where: { tenant_id: 'test-tenant-id', deleted_at: null, team: { deleted_at: null }, key: 'ALY' } });
      expect(result.apps).toHaveLength(1);
      expect(result.specs_count).toBe(0);
    });

    it('returns PROJECT_NOT_FOUND', async () => {
      tx.project.findFirst.mockResolvedValue(null);
      await expect(service.get(projectsCtx(), 'NOPE')).rejects.toMatchObject({ status: 404, response: { code: 'PROJECT_NOT_FOUND' } });
    });
  });

  describe('update', () => {
    beforeEach(() => tx.project.findFirst.mockResolvedValue(createMockProject()));

    it('records title/description changes and publishes project.updated', async () => {
      await service.update(projectsCtx(), 'ALY', { name: 'Allye 2', description: 'new' });

      expect(repository.update).toHaveBeenCalledWith(tx, TEST_PROJECT_ID, { name: 'Allye 2', description: 'new' });
      const changes = recorder.recordInTx.mock.calls[0][2] as any[];
      expect(changes.map((c) => c.event_type)).toEqual([ActivityEventType.title_changed, ActivityEventType.description_changed]);
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'project.updated', expect.objectContaining({
        fields: ['name', 'description'],
      }));
    });

    it('ALY-42 AC-56: a rename marks every page of the project space for reindexing in the same transaction', async () => {
      await service.update(projectsCtx(), 'ALY', { name: 'Allye 2' });
      // lock_timeout, space-tree lock, then the set-based UPDATE
      expect(tx.$executeRaw).toHaveBeenCalledTimes(3);
      expect(tx.$executeRaw.mock.calls[1][0].text).toContain('pg_advisory_xact_lock');
      expect(tx.$executeRaw.mock.calls[2][0].values).toEqual(expect.arrayContaining(['test-tenant-id', TEST_PROJECT_ID]));
      expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeGreaterThan(repository.update.mock.invocationCallOrder[0]);
    });

    it('ALY-42: a description-only change does not touch the kb index', async () => {
      await service.update(projectsCtx(), 'ALY', { description: 'only text' });
      expect(repository.update).toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('is a no-op without changes', async () => {
      await service.update(projectsCtx(), 'ALY', { name: 'Allye' });
      expect(repository.update).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled(); // an unchanged name never marks the kb index
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('D-24: a non-member without manage gets PROJECT_NOT_FOUND, identical to a missing key', async () => {
      const ctx = projectsCtx({ teamId: 'other', teamIds: ['other'] });
      const denied = await service.update(ctx, 'ALY', { name: 'X' }).catch((e) => e);
      tx.project.findFirst.mockResolvedValue(null);
      const missing = await service.update(ctx, 'ALY', { name: 'X' }).catch((e) => e);
      expect(denied.getStatus()).toBe(404);
      expect(denied.getResponse()).toEqual(missing.getResponse());
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('AC-01: a member writes with another active team (X-Team-Id ignored)', async () => {
      await service.update(projectsCtx({ teamId: 'other', teamIds: ['other', TEST_TEAM_ID] }), 'ALY', { name: 'Allye 2' });
      expect(repository.update).toHaveBeenCalled();
    });

    it('a member without projects:update gets 403 MISSING_PERMISSION', async () => {
      grants.delete('projects:update');
      await expect(service.update(projectsCtx(), 'ALY', { name: 'X' })).rejects.toMatchObject({
        status: 403,
        response: { code: 'MISSING_PERMISSION' },
      });
    });

    it('rejects updates on an archived project', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject({ status: 'archived' }));
      await expect(service.update(projectsCtx(), 'ALY', { name: 'X' })).rejects.toMatchObject({
        response: { code: 'PROJECT_ARCHIVED' },
      });
    });

    it('rejects a name taken by another project of the team', async () => {
      repository.findByName.mockResolvedValue({ id: 'other' });
      await expect(service.update(projectsCtx(), 'ALY', { name: 'Taken' })).rejects.toMatchObject({
        response: { code: 'PROJECT_NAME_TAKEN' },
      });
    });
  });

  describe('create plan limit (ALY-238 AC-13)', () => {
    it('checks max_projects on the transaction that creates the project (ALY-342 BR-12)', async () => {
      await service.create(projectsCtx(), { name: 'Fifth', key: 'FIF' });
      expect(planLimits.assertRoom).toHaveBeenCalledWith(tx, { tenantId: 'test-tenant-id', feature: PLAN_FEATURES.MAX_PROJECTS });
      expect(repository.create).toHaveBeenCalled();
    });

    it('refuses at the limit and writes nothing', async () => {
      planLimits.assertRoom.mockRejectedValue(apiError('PLAN_LIMIT_REACHED', 'limit', { feature: 'max_projects', limit: 5, current: 5 }));
      await expect(service.create(projectsCtx(), { name: 'Sixth', key: 'SIX' })).rejects.toMatchObject({ status: 403 });
      expect(repository.create).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('answers a permission error before counting', async () => {
      grants.delete('projects:insert');
      await expect(service.create(projectsCtx(), { name: 'Nope', key: 'NOP' })).rejects.toBeInstanceOf(ForbiddenException);
      expect(planLimits.assertRoom).not.toHaveBeenCalled();
    });
  });

  describe('archive / unarchive', () => {
    it('archives and records status_changed with source', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject());

      await service.archive(projectsCtx({ source: 'mcp' }), 'ALY');

      expect(repository.update).toHaveBeenCalledWith(tx, TEST_PROJECT_ID, { status: 'archived' });
      expect(recorder.recordInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ source: 'mcp', entityType: 'project' }), [
        expect.objectContaining({
          event_type: ActivityEventType.status_changed,
          old_value: 'active',
          new_value: 'archived',
          metadata: { action: 'archive' },
        }),
      ]);
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'project.archived', expect.objectContaining({
        from: 'active',
        to: 'archived',
        action: 'archive',
      }));
      expect(publisher.publishActivity).toHaveBeenCalled();
    });

    it('archive is idempotent', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject({ status: 'archived' }));
      await service.archive(projectsCtx(), 'ALY');
      expect(repository.update).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('unarchives an archived project', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject({ status: 'archived' }));
      await service.unarchive(projectsCtx(), 'ALY');
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_PROJECT_ID, { status: 'active' });
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'project.unarchived', expect.anything());
    });

    it('refuses unarchiving at the limit and persists nothing', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject({ status: 'archived' }));
      planLimits.assertRoom.mockRejectedValue(apiError('PLAN_LIMIT_REACHED', 'limit', { feature: 'max_projects', limit: 5, current: 5 }));
      await expect(service.unarchive(projectsCtx(), 'ALY')).rejects.toMatchObject({ status: 403 });
      expect(planLimits.assertRoom).toHaveBeenCalledWith(tx, { tenantId: 'test-tenant-id', feature: PLAN_FEATURES.MAX_PROJECTS });
      expect(repository.update).not.toHaveBeenCalled();
      expect(publisher.publish).not.toHaveBeenCalled();
    });

    it('unarchives under the limit', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject({ status: 'archived' }));
      await service.unarchive(projectsCtx(), 'ALY');
      expect(planLimits.assertRoom).toHaveBeenCalledTimes(1);
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_PROJECT_ID, { status: 'active' });
    });

    it('unarchiving an already active project is a no-op without the guard', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject({ status: 'active' }));
      await service.unarchive(projectsCtx(), 'ALY');
      expect(planLimits.assertRoom).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('archives even when the tenant is over the limit (AC-18)', async () => {
      tx.project.findFirst.mockResolvedValue(createMockProject({ status: 'active' }));
      planLimits.assertRoom.mockRejectedValue(apiError('PLAN_LIMIT_REACHED', 'limit', {}));
      await service.archive(projectsCtx(), 'ALY');
      expect(planLimits.assertRoom).not.toHaveBeenCalled();
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_PROJECT_ID, { status: 'archived' });
    });
  });
});
