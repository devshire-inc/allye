import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { SpecsController } from '../../../../modules/specs/specs.controller.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { SpecTransitionsService } from '../../../../modules/specs/spec-transitions.service.js';
import { SpecVersionsService } from '../../../../modules/specs/spec-versions.service.js';
import { SpecRelationsService } from '../../../../modules/specs/spec-relations.service.js';
import { SpecInsightsService } from '../../../../modules/specs/spec-insights.service.js';
import { DEFAULT_JSON_BODY_LIMIT } from '../../../../config/body-parser.js';
import { ProjectsDomainError } from '../../../../modules/projects/shared/projects-errors.js';
import { createProjectsHttpApp } from '../projects/projects-http.harness.js';

const USER_UUID = '77777777-7777-4777-8777-777777777777';
const APP_UUID = '88888888-8888-4888-8888-888888888888';
const VALIDATION_REPORT = {
  valid: true,
  errors: [],
  warnings: [],
  anchors: [{ id: 'AC-01', kind: 'AC' }],
  open_items: [],
  submit_ready: true,
  task_refs: [{ index: 0, temp_id: 't1', valid: ['AC-01'], unknown: [] }],
};

describe('Specs HTTP boundary', () => {
  let app: INestApplication;
  const transition = { spec: { id: 's1' }, transition: { action: 'x', from: 'draft', to: 'in_review' }, previous_status: 'draft', warnings: { uncovered_acs: [] } };
  const specs = {
    list: jest.fn(async () => ({ items: [], total: 0, limit: 50, offset: 0 })),
    create: jest.fn(async () => ({ id: 's1' })),
    get: jest.fn(async () => ({ id: 's1' })),
    update: jest.fn(async () => ({ id: 's1' })),
    validate: jest.fn(async (): Promise<unknown> => VALIDATION_REPORT),
  };
  const transitions = {
    submit: jest.fn(async () => transition),
    backToDraft: jest.fn(async () => transition),
    approve: jest.fn(async () => transition),
    removeApproval: jest.fn(async () => transition),
    cancel: jest.fn(async () => transition),
    reopen: jest.fn(async () => transition),
  };
  const versions = {
    list: jest.fn(async () => []),
    get: jest.fn(async () => ({ version: 1 })),
    diff: jest.fn(async () => ({ hunks: [] })),
    revert: jest.fn(async () => ({ id: 's1' })),
  };
  const relations = {
    listReviewers: jest.fn(async () => []),
    addReviewers: jest.fn(async () => []),
    removeReviewer: jest.fn(async () => []),
    listDependencies: jest.fn(async () => ({ depends_on: [], consumers: [] })),
    addDependency: jest.fn(async () => ({ depends_on: [], consumers: [] })),
    removeDependency: jest.fn(async () => ({ depends_on: [], consumers: [] })),
  };
  const insights = {
    anchors: jest.fn(async () => []),
    coverage: jest.fn(async () => ({})),
    context: jest.fn(async () => ({})),
  };

  beforeAll(async () => {
    app = await createProjectsHttpApp({
      controllers: [SpecsController],
      providers: [
        { provide: SpecsService, useValue: specs },
        { provide: SpecTransitionsService, useValue: transitions },
        { provide: SpecVersionsService, useValue: versions },
        { provide: SpecRelationsService, useValue: relations },
        { provide: SpecInsightsService, useValue: insights },
      ],
      prisma: {},
      jsonBodyLimit: DEFAULT_JSON_BODY_LIMIT,
    });
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  const as = (perms: string, mcp = false) => {
    const agent = request(app.getHttpServer());
    const wrap = (r: request.Test) => {
      r.set('Authorization', 'Bearer x').set('x-test-perms', perms);
      if (mcp) r.set('x-test-mcp', '1');
      return r;
    };
    return {
      get: (url: string) => wrap(agent.get(url)),
      post: (url: string) => wrap(agent.post(url)),
      patch: (url: string) => wrap(agent.patch(url)),
      delete: (url: string) => wrap(agent.delete(url)),
    };
  };

  it('POST /specs/:id/approve requires projects:update', async () => {
    await as('projects:select,projects:insert').post('/specs/ALY-2/approve').send({}).expect(403);
    expect(transitions.approve).not.toHaveBeenCalled();
    const res = await as('projects:update').post('/specs/ALY-2/approve').send({ comment: 'ok', version: 2 }).expect(200);
    expect(transitions.approve).toHaveBeenCalledWith(expect.objectContaining({ source: 'web' }), 'ALY-2', { comment: 'ok', version: 2 });
    expect(res.body.data).toMatchObject({ previous_status: 'draft', transition: { from: 'draft' } });
  });

  it.each(['submit', 'back-to-draft', 'remove-approval', 'cancel', 'reopen'])('POST /specs/:id/%s requires projects:update and answers 200', async (action) => {
    await as('projects:select').post(`/specs/ALY-2/${action}`).send({}).expect(403);
    await as('projects:update').post(`/specs/ALY-2/${action}`).send({}).expect(200);
  });

  it('DELETE /specs/:id/reviewers/:userId uses update without sudo', async () => {
    await as('projects:delete').delete(`/specs/ALY-2/reviewers/${USER_UUID}`).expect(403);
    await as('projects:update').delete(`/specs/ALY-2/reviewers/${USER_UUID}`).expect(200);
    expect(relations.removeReviewer).toHaveBeenCalledWith(expect.anything(), 'ALY-2', USER_UUID);
    await as('projects:update').delete('/specs/ALY-2/dependencies/ALY-3').expect(200);
    expect(relations.removeDependency).toHaveBeenCalledWith(expect.anything(), 'ALY-2', 'ALY-3');
  });

  it('rejects unknown fields', async () => {
    await as('projects:insert').post('/specs').send({ project_id: 'ALY', title: 'x', status: 'approved' }).expect(400);
    await as('projects:update').patch('/specs/ALY-2').send({ current_version: 9 }).expect(400);
    await as('projects:update').post('/specs/ALY-2/submit').send({ force: true }).expect(400);
    await as('projects:update').post('/specs/ALY-2/reviewers').send({ user_ids: ['not-a-uuid'] }).expect(400);
    await as('projects:update').post('/specs/ALY-2/reviewers').send({ user_ids: [] }).expect(400);
    expect(specs.create).not.toHaveBeenCalled();
  });

  it('POST /specs requires projects:insert', async () => {
    await as('projects:update').post('/specs').send({ project_id: 'ALY', title: 'x' }).expect(403);
    await as('projects:insert').post('/specs').send({ project_id: 'ALY', title: 'x' }).expect(201);
  });

  it('passes source=mcp when request is delegated', async () => {
    await as('projects:update', true).patch('/specs/ALY-2').send({ content: 'x', change_note: 'amend' }).expect(200);
    expect(specs.update).toHaveBeenCalledWith(expect.objectContaining({ source: 'mcp' }), 'ALY-2', { content: 'x', change_note: 'amend' });
  });

  it('accepts 500KB content', async () => {
    const content = '- [AC-01] x\n'.repeat(45_000);
    expect(content.length).toBeGreaterThan(500 * 1024);
    await as('projects:insert').post('/specs').send({ project_id: 'ALY', title: 'big', content }).expect(201);
    expect((specs.create.mock.calls[0] as any[])[1].content).toHaveLength(content.length);
  });

  it('parses list filters (csv, booleans, stale_days, owner me) and returns pagination', async () => {
    const res = await as('projects:select')
      .get('/specs?project_id=ALY&status=draft,in_review&include_done=false&include_cancelled=true&type=bugfix&owner_id=me&stale_days=7&limit=10')
      .expect(200);
    expect(specs.list).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      project_id: 'ALY',
      status: ['draft', 'in_review'],
      include_done: false,
      include_cancelled: true,
      type: ['bugfix'],
      owner_id: 'me',
      stale_days: 7,
      limit: 10,
    }));
    expect(res.body.pagination).toEqual({ limit: 50, offset: 0, total: 0 });
    await as('projects:select').get('/specs?status=nope').expect(400);
    await as('projects:select').get('/specs?stale_days=0').expect(400);
  });

  it('ALY-154: team_id is optional, forwarded when a UUID, and 400 VALIDATION_FAILED when malformed', async () => {
    const team = '11111111-1111-4111-8111-111111111111';
    await as('projects:select').get('/specs').expect(200);
    expect((specs.list.mock.calls as any[][])[0][1].team_id).toBeUndefined();
    await as('projects:select').get(`/specs?team_id=${team}&owner_id=me`).expect(200);
    expect(specs.list).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ team_id: team, owner_id: 'me' }));
    for (const url of ['/specs?team_id=nope', '/specs?team_id=a&team_id=b', '/specs?team_id[]=x']) {
      const bad = await as('projects:select').get(url).expect(400);
      expect(bad.body.error.message).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: [expect.objectContaining({ field: 'team_id' })] } });
    }
  });

  it('parses list sort (priority|key|title|status|updated_at, - for desc)', async () => {
    await as('projects:select').get('/specs?sort=-priority&owner_id=me').expect(200);
    expect(specs.list).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ sort: '-priority', owner_id: 'me' }));
    for (const sort of ['key', '-key', 'title', 'status', '-updated_at']) {
      await as('projects:select').get(`/specs?sort=${sort}`).expect(200);
    }
    await as('projects:select').get('/specs?sort=created_at').expect(400);
    await as('projects:select').get('/specs?sort=key,title').expect(400);
  });

  it('routes versions, diff and revert with integer params', async () => {
    await as('projects:select').get('/specs/ALY-2/versions/3').expect(200);
    expect(versions.get).toHaveBeenCalledWith(expect.anything(), 'ALY-2', 3);
    await as('projects:select').get('/specs/ALY-2/versions/1/diff/3').expect(200);
    expect(versions.diff).toHaveBeenCalledWith(expect.anything(), 'ALY-2', 1, 3);
    const bad = await as('projects:select').get('/specs/ALY-2/versions/abc').expect(400);
    expect(bad.body.error.message).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { fields: [{ field: 'version', constraints: ['isInt'], messages: ['version must be an integer'] }] },
    });
    await as('projects:select').post('/specs/ALY-2/versions/1/revert').send({}).expect(403);
    await as('projects:update').post('/specs/ALY-2/versions/1/revert').send({ change_note: 'undo' }).expect(200);
    expect(versions.revert).toHaveBeenCalledWith(expect.anything(), 'ALY-2', 1, { change_note: 'undo' });
  });

  it('routes anchors, coverage and context with projects:select', async () => {
    await as('projects:select').get('/specs/ALY-2/anchors?include_deprecated=true').expect(200);
    expect(insights.anchors).toHaveBeenCalledWith(expect.anything(), 'ALY-2', true);
    await as('projects:select').get('/specs/ALY-2/coverage').expect(200);
    await as('projects:select').get('/specs/ALY-2/context').expect(200);
    await as('').get('/specs/ALY-2/context').expect(403);
  });

  it('returns domain errors as { code, message, details }', async () => {
    transitions.submit.mockRejectedValueOnce(
      new ProjectsDomainError('SPEC_HAS_OPEN_ITEMS', 'spec ALY-2 has open items: Q-01', { open_items: [{ type: 'question', anchor: 'Q-01', line: 3 }] }),
    );
    const res = await as('projects:update').post('/specs/ALY-2/submit').send({}).expect(422);
    expect(JSON.stringify(res.body)).toContain('SPEC_HAS_OPEN_ITEMS');
    expect(JSON.stringify(res.body)).toContain('open_items');
  });

  it('error codes: SPEC_NOT_FOUND, VALIDATION_FAILED and MISSING_PERMISSION', async () => {
    insights.anchors.mockRejectedValueOnce(new ProjectsDomainError('SPEC_NOT_FOUND', 'spec ALY-9 not found', { id: 'ALY-9' }));
    const missing = await as('projects:select').get('/specs/ALY-9/anchors').expect(404);
    expect(missing.body.error.message).toEqual({ code: 'SPEC_NOT_FOUND', message: 'spec ALY-9 not found', details: { id: 'ALY-9' } });

    const invalid = await as('projects:select').get('/specs?status=nope').expect(400);
    expect(invalid.body.error.message).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: [expect.objectContaining({ field: 'status' })] } });

    const forbidden = await as('projects:select').post('/specs/ALY-2/submit').send({}).expect(403);
    expect(forbidden.body.error.message).toMatchObject({ code: 'MISSING_PERMISSION', details: { required: ['projects:update'] } });
  });

  describe('POST /specs/validate', () => {
    const draft = {
      project_id: 'ALY',
      epic_id: 'ALY-1',
      title: 'Draft',
      type: 'functional',
      content: '- [AC-01] x',
      app_ids: [APP_UUID],
      tasks: [{ temp_id: 't1', title: 'Do it', refs: ['AC-01'] }],
    };

    it('answers 200 with the service report in the { statusCode, message, data } envelope', async () => {
      const res = await as('projects:select').post('/specs/validate').send(draft).expect(200);
      expect(res.body).toEqual({ statusCode: 200, message: 'Spec draft validated', data: VALIDATION_REPORT });
      expect(specs.validate).toHaveBeenCalledTimes(1);
      expect(specs.validate).toHaveBeenCalledWith(expect.objectContaining({ source: 'web', tenantId: 'tenant-1' }), draft);
      // static route wins over the :id routes
      expect(specs.get).not.toHaveBeenCalled();
      expect(specs.create).not.toHaveBeenCalled();
      expect(specs.update).not.toHaveBeenCalled();
    });

    it('accepts the minimal body (project_id and empty content)', async () => {
      await as('projects:select').post('/specs/validate').send({ project_id: 'ALY', content: '' }).expect(200);
      expect(specs.validate).toHaveBeenCalledWith(expect.anything(), { project_id: 'ALY', content: '' });
    });

    it('passes source=mcp when request is delegated', async () => {
      await as('projects:select', true).post('/specs/validate').send({ project_id: 'ALY', content: 'x' }).expect(200);
      expect(specs.validate).toHaveBeenCalledWith(expect.objectContaining({ source: 'mcp' }), expect.anything());
    });

    it('requires projects:select', async () => {
      const res = await as('projects:insert,projects:update').post('/specs/validate').send(draft).expect(403);
      expect(res.body.error.message).toMatchObject({ code: 'MISSING_PERMISSION', details: { required: ['projects:select'] } });
      await as('').post('/specs/validate').send(draft).expect(403);
      expect(specs.validate).not.toHaveBeenCalled();
    });

    it.each([
      ['an unknown field', { project_id: 'ALY', content: 'x', status: 'approved' }],
      ['a missing project_id', { content: 'x' }],
      ['a missing content', { project_id: 'ALY' }],
      ['non-UUID app_ids', { project_id: 'ALY', content: 'x', app_ids: ['not-a-uuid'] }],
      ['more than 50 refs', { project_id: 'ALY', content: 'x', tasks: [{ title: 't', refs: Array.from({ length: 51 }, (_, i) => `AC-${String(i + 1).padStart(2, '0')}`) }] }],
      ['more than 500 tasks', { project_id: 'ALY', content: 'x', tasks: Array.from({ length: 501 }, () => ({ title: 't', refs: [] })) }],
      ['a bad ref format', { project_id: 'ALY', content: 'x', tasks: [{ title: 't', refs: ['AC-1'] }] }],
      ['an empty task title', { project_id: 'ALY', content: 'x', tasks: [{ title: '   ', refs: [] }] }],
      ['an unknown task field', { project_id: 'ALY', content: 'x', tasks: [{ title: 't', refs: [], status: 'done' }] }],
    ])('answers 400 VALIDATION_FAILED for %s', async (_label, body) => {
      const res = await as('projects:select').post('/specs/validate').send(body).expect(400);
      expect(res.body.error.message).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(specs.validate).not.toHaveBeenCalled();
    });

    it('returns the usual 404 for an unknown project, epic or app', async () => {
      specs.validate
        .mockRejectedValueOnce(new ProjectsDomainError('PROJECT_NOT_FOUND', 'project NOPE not found', { id: 'NOPE' }))
        .mockRejectedValueOnce(new ProjectsDomainError('EPIC_NOT_FOUND', 'epic ALY-99 not found', { id: 'ALY-99' }))
        .mockRejectedValueOnce(new ProjectsDomainError('PROJECT_APP_NOT_FOUND', `app ${APP_UUID} not found`, { id: APP_UUID }));
      const project = await as('projects:select').post('/specs/validate').send({ project_id: 'NOPE', content: 'x' }).expect(404);
      expect(project.body.error.message).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
      const epic = await as('projects:select').post('/specs/validate').send({ project_id: 'ALY', epic_id: 'ALY-99', content: 'x' }).expect(404);
      expect(epic.body.error.message).toMatchObject({ code: 'EPIC_NOT_FOUND' });
      const app = await as('projects:select').post('/specs/validate').send({ project_id: 'ALY', content: 'x', app_ids: [APP_UUID] }).expect(404);
      expect(app.body.error.message).toMatchObject({ code: 'PROJECT_APP_NOT_FOUND' });
    });
  });
});
