import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { SpecTasksController, TasksController } from '../../../../modules/tasks/tasks.controller.js';
import { ProjectInsightsController } from '../../../../modules/tasks/project-insights.controller.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { TaskBulkService } from '../../../../modules/tasks/task-bulk.service.js';
import { TaskTransitionsService } from '../../../../modules/tasks/task-transitions.service.js';
import { TaskDependenciesService } from '../../../../modules/tasks/task-dependencies.service.js';
import { ProjectInsightsService } from '../../../../modules/tasks/project-insights.service.js';
import { TaskBulkUpdateService } from '../../../../modules/tasks/task-bulk-update.service.js';
import { ProjectsDomainError } from '../../../../modules/projects/shared/projects-errors.js';
import { createProjectsHttpApp } from '../projects/projects-http.harness.js';

const USER_UUID = '77777777-7777-4777-8777-777777777777';

describe('Tasks HTTP boundary', () => {
  let app: INestApplication;
  const transition = { task: { id: 't1' }, transition: { action: 'start', from: 'todo', to: 'in_progress' }, warnings: { uncovered_acs: [] } };
  const tasks = {
    list: jest.fn(async () => ({ items: [], total: 0, limit: 50, offset: 0 })),
    next: jest.fn(async () => ({ task: null, reason: 'no_ready_tasks' })),
    get: jest.fn(async () => ({ id: 't1' })),
    create: jest.fn(async () => ({ id: 't1' })),
    update: jest.fn(async () => ({ id: 't1' })),
  };
  const bulk = { bulkCreate: jest.fn(async () => ({ created: [{ id: 't1' }], existing: [], temp_id_map: {}, coverage: {}, warnings: { uncovered_acs: [] } })) };
  const transitions = {
    start: jest.fn(async () => transition),
    stop: jest.fn(async () => transition),
    submit: jest.fn(async () => transition),
    requestChanges: jest.fn(async () => transition),
    complete: jest.fn(async () => transition),
    cancel: jest.fn(async () => transition),
    reopen: jest.fn(async () => transition),
  };
  const dependencies = {
    list: jest.fn(async () => ({ depends_on: [], blocks: [] })),
    add: jest.fn(async () => ({ depends_on: [], blocks: [] })),
    remove: jest.fn(async () => ({ depends_on: [], blocks: [] })),
  };
  const bulkUpdates = {
    bulkUpdate: jest.fn(async () => ({
      results: [
        { ref: 'ALY-2.1', id: 't1', key: 'ALY-2.1', ok: true, task: { id: 't1' } },
        { ref: 'ALY-2.2', id: 't2', key: 'ALY-2.2', ok: false, error: { code: 'TASK_READ_ONLY', message: 'x' } },
      ],
    })),
  };
  const insights = { overview: jest.fn(async () => ({ specs_total: 0 })), taskGraph: jest.fn(async () => ({ nodes: [], edges: [] })) };

  beforeAll(async () => {
    app = await createProjectsHttpApp({
      controllers: [TasksController, SpecTasksController, ProjectInsightsController],
      providers: [
        { provide: TasksService, useValue: tasks },
        { provide: TaskBulkService, useValue: bulk },
        { provide: TaskTransitionsService, useValue: transitions },
        { provide: TaskDependenciesService, useValue: dependencies },
        { provide: ProjectInsightsService, useValue: insights },
        { provide: TaskBulkUpdateService, useValue: bulkUpdates },
      ],
      prisma: {},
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

  it('bulk requires projects:insert', async () => {
    const body = { tasks: [{ temp_id: 'a', title: 'A', refs: ['AC-01'], depends_on_temp_ids: [] }] };
    await as('projects:select,projects:update').post('/specs/ALY-2/tasks/bulk').send(body).expect(403);
    const res = await as('projects:insert', true).post('/specs/ALY-2/tasks/bulk').send(body).expect(201);
    expect(bulk.bulkCreate).toHaveBeenCalledWith(expect.objectContaining({ source: 'mcp' }), 'ALY-2', body);
    expect(res.body).toMatchObject({ statusCode: 201, message: '1 task(s) created', data: { temp_id_map: {} } });
  });

  it.each(['start', 'stop', 'submit', 'request-changes', 'complete', 'cancel', 'reopen'])('POST /tasks/:id/%s requires projects:update', async (action) => {
    await as('projects:select,projects:insert').post(`/tasks/ALY-2.1/${action}`).send({}).expect(403);
    const res = await as('projects:update').post(`/tasks/ALY-2.1/${action}`).send({ comment: 'why' }).expect(200);
    expect(res.body.data).toMatchObject({ transition: { action: 'start' } });
  });

  it('transitions pass the comment and reject unknown fields', async () => {
    await as('projects:update').post('/tasks/ALY-2.1/request-changes').send({ comment: 'fix tests' }).expect(200);
    expect(transitions.requestChanges).toHaveBeenCalledWith(expect.objectContaining({ source: 'web' }), 'ALY-2.1', { comment: 'fix tests' });
    await as('projects:update').post('/tasks/ALY-2.1/start').send({ force: true }).expect(400);
  });

  it('GET /tasks/next is not captured by :id', async () => {
    await as('projects:select').get(`/tasks/next?assignee_id=me&project_id=ALY`).expect(200);
    expect(tasks.next).toHaveBeenCalledWith(expect.anything(), { assignee_id: 'me', project_id: 'ALY' });
    expect(tasks.get).not.toHaveBeenCalled();
    await as('projects:select').get('/tasks/next?assignee_id=bob').expect(400);
  });

  it('rejects malformed refs and unknown fields on create', async () => {
    await as('projects:insert').post('/tasks').send({ spec_id: 'ALY-2', title: 'x', refs: ['AC-3'] }).expect(400);
    await as('projects:insert').post('/tasks').send({ spec_id: 'ALY-2', title: 'x', status: 'done' }).expect(400);
    await as('projects:insert').post('/tasks').send({ spec_id: 'ALY-2', title: 'x', refs: ['AC-03'], depends_on_task_ids: ['ALY-2.1'] }).expect(201);
    expect(tasks.create).toHaveBeenCalledWith(expect.anything(), { spec_id: 'ALY-2', title: 'x', refs: ['AC-03'], depends_on_task_ids: ['ALY-2.1'] });
  });

  it('PATCH validates pr_url and accepts null to clear fields', async () => {
    await as('projects:update').patch('/tasks/ALY-2.1').send({ pr_url: 'not a url' }).expect(400);
    await as('projects:update').patch('/tasks/ALY-2.1').send({ pr_url: null, assignee_id: null, branch_name: 'feat/x' }).expect(200);
    expect(tasks.update).toHaveBeenCalledWith(expect.anything(), 'ALY-2.1', { pr_url: null, assignee_id: null, branch_name: 'feat/x' });
    await as('projects:select').patch('/tasks/ALY-2.1').send({ title: 'x' }).expect(403);
  });

  it.each([{ title: null }, { refs: null }, { files: null }, { priority: null }, { position: null }])(
    'PATCH rejects null for non-nullable field %j',
    async (body) => {
      await as('projects:update').patch('/tasks/ALY-2.1').send(body).expect(400);
      expect(tasks.update).not.toHaveBeenCalled();
    },
  );

  it('bulk rejects null dependency lists', async () => {
    await as('projects:insert').post('/specs/ALY-2/tasks/bulk').send({ tasks: [{ temp_id: 'a', title: 'A', depends_on_temp_ids: null }] }).expect(400);
  });

  it('list parses csv status and booleans', async () => {
    const res = await as('projects:select').get(`/tasks?status=todo,in_review&include_done=false&mine=true&blocked=0&assignee_id=${USER_UUID}&limit=10`).expect(200);
    expect(tasks.list).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      status: ['todo', 'in_review'], include_done: false, mine: true, blocked: false, assignee_id: USER_UUID, limit: 10,
    }));
    expect(res.body.pagination).toEqual({ limit: 50, offset: 0, total: 0 });
    const bad = await as('projects:select').get('/tasks?status=bogus').expect(400);
    expect(bad.body.error.message).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: [expect.objectContaining({ field: 'status' })] } });
  });

  it('ALY-154: team_id is optional, forwarded when a UUID, and 400 VALIDATION_FAILED when malformed (list and next)', async () => {
    const team = '11111111-1111-4111-8111-111111111111';
    await as('projects:select').get('/tasks').expect(200);
    expect((tasks.list.mock.calls as any[][])[0][1].team_id).toBeUndefined();
    await as('projects:select').get(`/tasks?team_id=${team}&mine=true`).expect(200);
    expect(tasks.list).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ team_id: team, mine: true }));
    await as('projects:select').get(`/tasks/next?team_id=${team}`).expect(200);
    expect(tasks.next).toHaveBeenLastCalledWith(expect.anything(), { team_id: team });
    for (const url of ['/tasks?team_id=nope', '/tasks/next?team_id=nope', '/tasks?team_id=a&team_id=b', '/tasks?team_id[]=x']) {
      const bad = await as('projects:select').get(url).expect(400);
      expect(bad.body.error.message).toMatchObject({ code: 'VALIDATION_FAILED', details: { fields: [expect.objectContaining({ field: 'team_id' })] } });
    }
  });

  it('POST /tasks/bulk-update requires projects:update, answers 200 and validates the body', async () => {
    const body = { task_ids: ['ALY-2.1', 'ALY-2.2'], set: { priority: 'high', assignee_id: null } };
    await as('projects:select,projects:insert').post('/tasks/bulk-update').send(body).expect(403);
    const res = await as('projects:update', true).post('/tasks/bulk-update').send(body).expect(200);
    expect(bulkUpdates.bulkUpdate).toHaveBeenCalledWith(expect.objectContaining({ source: 'mcp' }), body);
    expect(res.body).toMatchObject({ statusCode: 200, message: '1 task(s) updated, 1 failed', data: { results: [{ ok: true }, { ok: false }] } });
    expect(tasks.update).not.toHaveBeenCalled();

    await as('projects:update').post('/tasks/bulk-update').send({ task_ids: ['ALY-2.1'], transition: 'complete' }).expect(200);
    await as('projects:update').post('/tasks/bulk-update').send({ task_ids: ['ALY-2.1'], transition: 'finish' }).expect(400);
    await as('projects:update').post('/tasks/bulk-update').send({ task_ids: ['ALY-2.1'], set: { priority: 'urgent' } }).expect(400);
    await as('projects:update').post('/tasks/bulk-update').send({ task_ids: ['ALY-2.1'], set: { assignee_id: 'bob' } }).expect(400);
    await as('projects:update').post('/tasks/bulk-update').send({ task_ids: ['ALY-2.1'], set: { title: 'x' } }).expect(400);
    await as('projects:update').post('/tasks/bulk-update').send({ task_ids: 'ALY-2.1', transition: 'start' }).expect(400);
    await as('projects:update').post('/tasks/bulk-update').send({ task_ids: ['ALY-2.1'], set: null }).expect(400);
  });

  it('list parses priority csv and sort', async () => {
    await as('projects:select').get('/tasks?priority=critical,high&sort=-priority').expect(200);
    expect(tasks.list).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ priority: ['critical', 'high'], sort: '-priority' }));
    for (const sort of ['key', '-key', 'title', 'status', 'updated_at', '-created_at']) {
      await as('projects:select').get(`/tasks?sort=${sort}`).expect(200);
    }
    await as('projects:select').get('/tasks?sort=position').expect(400);
    await as('projects:select').get('/tasks?sort=--key').expect(400);
    await as('projects:select').get('/tasks?priority=urgent').expect(400);
  });

  it('dependency routes: DELETE uses update without sudo; POST requires depends_on_task_id', async () => {
    await as('projects:update').post('/tasks/ALY-2.3/dependencies').send({}).expect(400);
    await as('projects:update').post('/tasks/ALY-2.3/dependencies').send({ depends_on_task_id: 'ALY-2.1' }).expect(200);
    await as('projects:select').delete('/tasks/ALY-2.3/dependencies/ALY-2.1').expect(403);
    await as('projects:update').delete('/tasks/ALY-2.3/dependencies/ALY-2.1').expect(200);
    expect(dependencies.remove).toHaveBeenCalledWith(expect.anything(), 'ALY-2.3', 'ALY-2.1');
    await as('projects:select').get('/tasks/ALY-2.3/dependencies').expect(200);
  });

  it('overview and task-graph are reads under /projects', async () => {
    await as('').get('/projects/ALY/overview').expect(403);
    const res = await as('projects:select').get('/projects/ALY/overview').expect(200);
    expect(res.body.data).toEqual({ specs_total: 0 });
    await as('projects:select').get('/projects/ALY/task-graph?include_done=false&spec_id=ALY-2').expect(200);
    expect(insights.taskGraph).toHaveBeenCalledWith(expect.anything(), 'ALY', { include_done: false, spec_id: 'ALY-2' });
  });

  it('domain errors keep { code, message, details }', async () => {
    transitions.start.mockRejectedValueOnce(
      new ProjectsDomainError('TASK_BLOCKED', 'task ALY-2.3 blocked by ALY-2.1 (in_progress)', { blocked_by: [{ key: 'ALY-2.1' }] }),
    );
    const res = await as('projects:update').post('/tasks/ALY-2.3/start').send({}).expect(422);
    expect(res.body.error.message).toEqual({
      code: 'TASK_BLOCKED',
      message: 'task ALY-2.3 blocked by ALY-2.1 (in_progress)',
      details: { blocked_by: [{ key: 'ALY-2.1' }] },
    });
  });

  it('error codes: TASK_NOT_FOUND and MISSING_PERMISSION; complete passes unblocked through', async () => {
    transitions.complete.mockRejectedValueOnce(new ProjectsDomainError('TASK_NOT_FOUND', 'task ALY-2.9 not found', { id: 'ALY-2.9' }));
    const missing = await as('projects:update').post('/tasks/ALY-2.9/complete').send({}).expect(404);
    expect(missing.body.error.message).toEqual({ code: 'TASK_NOT_FOUND', message: 'task ALY-2.9 not found', details: { id: 'ALY-2.9' } });

    const forbidden = await as('projects:select').post('/tasks/ALY-2.3/complete').send({}).expect(403);
    expect(forbidden.body.error.message).toMatchObject({ code: 'MISSING_PERMISSION', details: { required: ['projects:update'] } });

    transitions.complete.mockResolvedValueOnce({ ...transition, unblocked: [{ id: 't4', key: 'ALY-2.4', title: 'Next' }] } as any);
    const ok = await as('projects:update').post('/tasks/ALY-2.3/complete').send({}).expect(200);
    expect(ok.body.data.unblocked).toEqual([{ id: 't4', key: 'ALY-2.4', title: 'Next' }]);
  });
});
