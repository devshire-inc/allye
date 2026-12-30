import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { ProjectsController } from '../../../../modules/projects/projects.controller.js';
import { ProjectAppsController } from '../../../../modules/projects/project-apps.controller.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { ProjectAppsService } from '../../../../modules/projects/project-apps.service.js';
import { ProjectsRepository } from '../../../../modules/projects/infrastructure/projects.repository.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { ProjectActivityRecorder } from '../../../../modules/projects/shared/project-activity.recorder.js';
import { ProjectEventsPublisher } from '../../../../modules/projects/shared/project-events.publisher.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { createProjectsHttpApp } from './projects-http.harness.js';
import { apiError } from '../../../../common/http/api-error.js';

const PROJECT = {
  id: '11111111-1111-4111-8111-111111111111',
  tenant_id: 'tenant-1',
  team_id: 'team-1',
  name: 'Allye',
  key: 'ALY',
  description: null,
  status: 'active',
  next_key_number: 1,
  created_by: 'user-1',
  created_at: new Date(),
  updated_at: new Date(),
  deleted_at: null,
};

// Interactive-transaction client of the harness: ProjectsService provisions the kb space (ALY-42.2)
// and marks it for reindexing on rename through raw SQL on the same client.
const kbExecuteRaw = jest.fn().mockResolvedValue(1);
const kbQueryRaw = jest.fn().mockResolvedValue([{ id: 'kb-space-1', orphaned_at: null }]);
const txClient = (findFirst: jest.Mock) => ({
  project: { findFirst },
  $executeRaw: kbExecuteRaw,
  $queryRaw: kbQueryRaw,
});

describe('Projects HTTP boundary', () => {
  let app: INestApplication;
  const projectFindFirst = jest.fn();
  const repository = {
    findDetail: jest.fn(async () => ({ ...PROJECT, team: { id: 'team-1', name: 'Core' }, apps: [] })),
    statsFor: jest.fn(async () => new Map()),
    list: jest.fn(async () => ({ items: [], total: 0 })),
    findByKey: jest.fn(async () => null),
    maxEntityKeyNumber: jest.fn(async () => 0),
    findByName: jest.fn(async () => null),
    findTeam: jest.fn(async () => ({ id: 'team-1', name: 'Core' })),
    findTeams: jest.fn(async () => []),
    create: jest.fn(async () => PROJECT),
    update: jest.fn(),
    listApps: jest.fn(async () => []),
  };

  beforeAll(async () => {
    app = await createProjectsHttpApp({
      controllers: [ProjectsController, ProjectAppsController],
      providers: [
        ProjectsService,
        ProjectAppsService,
        ProjectAccessService,
        { provide: ProjectsRepository, useValue: repository },
        { provide: PlanLimitsService, useValue: { assertRoom: jest.fn() } },
        // Real membership rule; RBAC grants come from `x-test-perms` through the harness Prisma mock.
        PermissionsService,
        { provide: ProjectActivityRecorder, useValue: { recordInTx: jest.fn(async () => null) } },
        { provide: ProjectEventsPublisher, useValue: { publish: jest.fn(), publishActivity: jest.fn() } },
      ],
      // Real TeamScopeGuard: proves C3 TEAM_NOT_MEMBER is reachable over HTTP (ALY-15).
      realTeamScopeGuard: true,
      prisma: {
        project: { findFirst: projectFindFirst },
        $transaction: jest.fn(async (cb: any) => cb(txClient(projectFindFirst))),
      },
    });
  });

  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const http = () => request(app.getHttpServer());
  beforeEach(() => {
    kbExecuteRaw.mockClear();
    kbQueryRaw.mockClear();
  });

  it('returns 400 on unknown body field', async () => {
    await http()
      .post('/projects')
      .set('Authorization', 'Bearer x')
      .set('x-test-perms', 'projects:insert')
      .send({ name: 'Allye', key: 'ALY', owner: 'me' })
      .expect(400);
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('returns 400 on an invalid key', async () => {
    await http()
      .post('/projects')
      .set('Authorization', 'Bearer x')
      .set('x-test-perms', 'projects:insert')
      .send({ name: 'Allye', key: '1-bad' })
      .expect(400);
  });

  it('returns 403 without projects:insert', async () => {
    await http()
      .post('/projects')
      .set('Authorization', 'Bearer x')
      .set('x-test-perms', 'projects:select,skills:insert')
      .send({ name: 'Allye', key: 'ALY' })
      .expect(403);
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('creates with projects:insert and uppercases the key', async () => {
    const res = await http()
      .post('/projects')
      .set('Authorization', 'Bearer x')
      .set('x-test-perms', 'projects:insert')
      .send({ name: 'Allye', key: 'aly' })
      .expect(201);
    expect(repository.findByKey).toHaveBeenCalledWith('tenant-1', 'ALY');
    expect(res.body).toMatchObject({ statusCode: 201, message: 'Project created successfully', data: { key: 'ALY' } });
    // ALY-42.2: a 201 create ensured the project's kb space inside the transaction.
    expect(kbExecuteRaw).toHaveBeenCalledTimes(1);
    expect(kbQueryRaw).toHaveBeenCalledTimes(1);
  });

  it('maps GET /projects/ALY to key lookup', async () => {
    projectFindFirst.mockResolvedValue(PROJECT);
    const res = await http().get('/projects/aly').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:select').expect(200);
    expect(projectFindFirst).toHaveBeenCalledWith({ where: { tenant_id: 'tenant-1', deleted_at: null, team: { deleted_at: null }, key: 'ALY' } });
    expect(res.body.data).toMatchObject({ id: PROJECT.id, key: 'ALY', apps: [] });
  });

  it('returns a structured 404 for an unknown project', async () => {
    projectFindFirst.mockResolvedValue(null);
    const res = await http().get('/projects/NOPE').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:select').expect(404);
    expect(res.body.error).toMatchObject({ statusCode: 404, message: { code: 'PROJECT_NOT_FOUND', message: 'project NOPE not found' } });
  });

  it('archive requires projects:update', async () => {
    await http().post('/projects/ALY/archive').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:insert').expect(403);
    projectFindFirst.mockResolvedValue(PROJECT);
    await http().post('/projects/ALY/archive').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:update').expect(200);
  });

  it('rejects a PATCH that tries to change the immutable key', async () => {
    await http()
      .patch('/projects/ALY')
      .set('Authorization', 'Bearer x')
      .set('x-test-perms', 'projects:update')
      .send({ key: 'NEW' })
      .expect(400);
  });

  it('lists apps with include_archived parsed as boolean', async () => {
    projectFindFirst.mockResolvedValue(PROJECT);
    await http()
      .get('/projects/ALY/apps?include_archived=true')
      .set('Authorization', 'Bearer x')
      .set('x-test-perms', 'projects:select')
      .expect(200);
    expect(repository.listApps).toHaveBeenCalledWith(PROJECT.id, true);
  });

  it('app archive requires projects:update', async () => {
    await http()
      .post('/projects/ALY/apps/web/archive')
      .set('Authorization', 'Bearer x')
      .set('x-test-perms', 'projects:select')
      .expect(403);
  });

  describe('membership authorization (ALY-15 D-03)', () => {
    const auth = (req: request.Test, perms: string, teams: string, active?: string) => {
      const r = req.set('Authorization', 'Bearer x').set('x-test-perms', perms).set('x-test-teams', teams);
      return active ? r.set('x-test-team', active) : r;
    };

    it.each([['team-2'], ['none']])('AC-01: a member of team-1 and team-2 writes a team-1 project with active team %p', async (active) => {
      projectFindFirst.mockResolvedValue(PROJECT);
      await auth(http().patch('/projects/ALY'), 'projects:update', 'team-1,team-2', active).send({ name: 'X' }).expect(200);
      expect(repository.update).toHaveBeenCalled();
    });

    it('AC-02: a non-member with projects:manage writes', async () => {
      projectFindFirst.mockResolvedValue({ ...PROJECT, team_id: 'team-3' });
      await auth(http().post('/projects/ALY/archive'), 'projects:update,projects:manage', 'team-1').expect(200);
    });

    it('AC-02: a non-member gets the same 404 as a missing key on archive and app writes', async () => {
      projectFindFirst.mockResolvedValue({ ...PROJECT, team_id: 'team-3' });
      const denied = await auth(http().post('/projects/ALY/archive'), 'projects:update', 'team-1').expect(404);
      projectFindFirst.mockResolvedValue(null);
      const missing = await auth(http().post('/projects/ALY/archive'), 'projects:update', 'team-1').expect(404);
      expect(denied.body.error.message).toEqual(missing.body.error.message);
      projectFindFirst.mockResolvedValue({ ...PROJECT, team_id: 'team-3' });
      const app = await auth(http().post('/projects/ALY/apps'), 'projects:insert', 'team-1').send({ name: 'web' }).expect(404);
      expect(app.body.error.message).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
    });

    it('reads: a non-member gets PROJECT_NOT_FOUND, a member gets the project', async () => {
      projectFindFirst.mockResolvedValue({ ...PROJECT, team_id: 'team-3' });
      const res = await auth(http().get('/projects/ALY'), 'projects:select', 'team-1').expect(404);
      expect(res.body.error.message).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
      projectFindFirst.mockResolvedValue(PROJECT);
      await auth(http().get('/projects/ALY'), 'projects:select', 'team-1').expect(200);
    });

    it('AC-04: a multi-team caller with no team_id and no X-Team-Id gets 422 TEAM_SELECTION_REQUIRED', async () => {
      const res = await auth(http().post('/projects'), 'projects:insert', 'team-1,team-2', 'none').send({ name: 'Allye', key: 'ALY' }).expect(422);
      expect(res.body.error.message).toMatchObject({ code: 'TEAM_SELECTION_REQUIRED' });
      expect(repository.create).not.toHaveBeenCalled();
    });

    it('AC-04: a multi-team caller creates in the body team_id of a team they belong to', async () => {
      repository.findTeam.mockResolvedValueOnce({ id: '22222222-2222-4222-8222-222222222222', name: 'Two' });
      await auth(http().post('/projects'), 'projects:insert', 'team-1,22222222-2222-4222-8222-222222222222', 'none')
        .send({ name: 'Allye', key: 'ALY', team_id: '22222222-2222-4222-8222-222222222222' })
        .expect(201);
      expect(repository.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ team_id: '22222222-2222-4222-8222-222222222222' }));
    });

    it('C3: creating into a team the caller is not in answers 403 TEAM_NOT_MEMBER', async () => {
      repository.findTeam.mockResolvedValueOnce({ id: '33333333-3333-4333-8333-333333333333', name: 'Three' });
      const res = await auth(http().post('/projects'), 'projects:insert', 'team-1')
        .send({ name: 'Allye', key: 'ALY', team_id: '33333333-3333-4333-8333-333333333333' })
        .expect(403);
      expect(res.body.error.message).toMatchObject({ code: 'TEAM_NOT_MEMBER', details: { team_id: '33333333-3333-4333-8333-333333333333' } });
      expect(repository.create).not.toHaveBeenCalled();
    });

    const TEAM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const TEAM_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const TEAM_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    it('AC-06: GET /projects is scoped to the caller teams and labels team {id, name, prefix}', async () => {
      const label = { id: TEAM_A, name: 'Alpha', prefix: 'ALP' };
      repository.list.mockResolvedValueOnce({ items: [{ ...PROJECT, team_id: TEAM_A, team: label }], total: 1 } as any);
      const res = await auth(http().get('/projects'), 'projects:select,projects:manage', `${TEAM_A},${TEAM_B}`).expect(200);
      expect(repository.list).toHaveBeenCalledWith('tenant-1', expect.objectContaining({ team_ids: [TEAM_A, TEAM_B] }), expect.anything());
      expect(res.body.data[0].team).toEqual(label);
    });

    it('AC-07: GET /projects?team_id= of a team the caller is not in returns an empty list, managers included', async () => {
      const res = await auth(http().get(`/projects?team_id=${TEAM_C}`), 'projects:select,projects:manage', `${TEAM_A},${TEAM_B}`).expect(200);
      expect(res.body).toMatchObject({ data: [], pagination: { total: 0 } });
      expect(repository.list).not.toHaveBeenCalled();
    });
  });

  it('returns 401 without credentials', async () => {
    await http().get('/projects').expect(401);
  });

  describe('error codes (standard { code, message, details } shape)', () => {
    const auth = (req: request.Test, perms: string) => req.set('Authorization', 'Bearer x').set('x-test-perms', perms);

    it('VALIDATION_FAILED for DTO errors, with field details', async () => {
      const res = await auth(http().post('/projects'), 'projects:insert').send({ key: 'ALY', owner: 'me' }).expect(400);
      expect(res.body.error.message).toMatchObject({
        code: 'VALIDATION_FAILED',
        message: expect.stringContaining('Validation failed'),
        details: {
          fields: expect.arrayContaining([
            expect.objectContaining({ field: 'owner', constraints: ['whitelistValidation'] }),
            expect.objectContaining({ field: 'name' }),
          ]),
        },
      });
    });

    it('VALIDATION_FAILED for an invalid project key', async () => {
      const res = await auth(http().post('/projects'), 'projects:insert').send({ name: 'Allye', key: '1-bad' }).expect(400);
      expect(res.body.error.message).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: [expect.objectContaining({ field: 'key' })] } });
    });

    it('MISSING_PERMISSION names the required permission', async () => {
      const res = await auth(http().post('/projects/ALY/archive'), 'projects:select').expect(403);
      expect(res.body.error.message).toEqual({
        code: 'MISSING_PERMISSION',
        message: 'Insufficient permissions: requires projects:update',
        details: { required: ['projects:update'], mode: 'any' },
      });
    });

    it('D-24: PROJECT_NOT_FOUND (no team details) when the project belongs to a team the caller is not in', async () => {
      projectFindFirst.mockResolvedValue({ ...PROJECT, team_id: 'team-2' });
      const res = await auth(http().patch('/projects/ALY'), 'projects:update').send({ name: 'X' }).expect(404);
      expect(res.body.error.message).toEqual({ code: 'PROJECT_NOT_FOUND', message: 'project ALY not found', details: { id: 'ALY' } });
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('PROJECT_NOT_FOUND', async () => {
      projectFindFirst.mockResolvedValue(null);
      const res = await auth(http().patch('/projects/NOPE'), 'projects:update').send({ name: 'X' }).expect(404);
      expect(res.body.error.message).toEqual({ code: 'PROJECT_NOT_FOUND', message: 'project NOPE not found', details: { id: 'NOPE' } });
    });

    it('PROJECT_ARCHIVED on writes to an archived project', async () => {
      projectFindFirst.mockResolvedValue({ ...PROJECT, status: 'archived' });
      const res = await auth(http().patch('/projects/ALY'), 'projects:update').send({ name: 'X' }).expect(409);
      expect(res.body.error.message).toMatchObject({ code: 'PROJECT_ARCHIVED', details: { key: 'ALY' } });
    });

    it('unexpected errors keep the generic 500 body and are logged with request context', async () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        projectFindFirst.mockRejectedValueOnce(new Error('connection reset by db-secret-host'));
        const res = await auth(http().get('/projects/ALY'), 'projects:select').expect(500);
        expect(res.body.error).toEqual({ statusCode: 500, message: { message: 'Internal Server Error', error: 'Internal Server Error', statusCode: 500 } });
        expect(JSON.stringify(res.body)).not.toContain('db-secret-host');
        const entry = log.mock.calls.map((c) => c[0]).find((e) => e?.level === 'ERROR');
        expect(entry).toMatchObject({
          request: { method: 'GET', url: '/projects/:id' },
          user: { id: 'user-1', tenantId: 'tenant-1' },
          error: { name: 'Error', status: 500 },
        });
        expect(JSON.stringify(log.mock.calls)).not.toContain('db-secret-host');
      } finally {
        log.mockRestore();
      }
    });
  });

  describe('with the global TeamRequiredInterceptor (ALY-15.7, AC-04)', () => {
    let gatedApp: INestApplication;
    const MEMBER_TEAM = '22222222-2222-4222-8222-222222222222';
    const teamFindMany = jest.fn(async () => [
      { id: 'team-1', name: 'One', prefix: 'ONE' },
      { id: MEMBER_TEAM, name: 'Two', prefix: 'TWO' },
    ]);

    beforeAll(async () => {
      gatedApp = await createProjectsHttpApp({
        controllers: [ProjectsController, ProjectAppsController],
        providers: [
          ProjectsService,
          ProjectAppsService,
          ProjectAccessService,
          { provide: ProjectsRepository, useValue: repository },
          { provide: PlanLimitsService, useValue: { assertRoom: jest.fn() } },
          PermissionsService,
          { provide: ProjectActivityRecorder, useValue: { recordInTx: jest.fn(async () => null) } },
          { provide: ProjectEventsPublisher, useValue: { publish: jest.fn(), publishActivity: jest.fn() } },
        ],
        realTeamScopeGuard: true,
        realTeamRequiredInterceptor: true,
        prisma: {
          project: { findFirst: projectFindFirst },
          team: { findMany: teamFindMany },
          $transaction: jest.fn(async (cb: any) => cb(txClient(projectFindFirst))),
        },
      });
    });

    afterAll(async () => {
      await gatedApp.close();
    });

    const create = () =>
      request(gatedApp.getHttpServer())
        .post('/projects')
        .set('Authorization', 'Bearer x')
        .set('x-test-perms', 'projects:insert')
        .set('x-test-teams', `team-1,${MEMBER_TEAM}`)
        .set('x-test-team', 'none');

    it('multi-team, no header, body team_id of a member team creates the project (201)', async () => {
      repository.findTeam.mockResolvedValueOnce({ id: MEMBER_TEAM, name: 'Two' });
      await create().send({ name: 'Allye', key: 'ALY', team_id: MEMBER_TEAM }).expect(201);
      expect(repository.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ team_id: MEMBER_TEAM }));
    });

    it('multi-team, no header, no body team_id answers 422 TEAM_SELECTION_REQUIRED', async () => {
      const res = await create().send({ name: 'Allye', key: 'ALY' }).expect(422);
      expect(JSON.stringify(res.body)).toContain('TEAM_SELECTION_REQUIRED');
      expect(repository.create).not.toHaveBeenCalled();
    });
  });
});
