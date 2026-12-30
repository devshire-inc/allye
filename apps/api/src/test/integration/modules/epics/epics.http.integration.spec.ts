import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { EpicsController } from '../../../../modules/epics/epics.controller.js';
import { EpicsService } from '../../../../modules/epics/epics.service.js';
import { createProjectsHttpApp } from '../projects/projects-http.harness.js';
import { notFound } from '../../../../modules/projects/shared/projects-errors.js';

describe('Epics HTTP boundary', () => {
  let app: INestApplication;
  const service = {
    list: jest.fn(async () => ({ items: [], total: 0, limit: 50, offset: 0 })),
    create: jest.fn(async () => ({ id: 'e1' })),
    get: jest.fn(async () => ({ id: 'e1' })),
    update: jest.fn(async () => ({ id: 'e1' })),
    cancel: jest.fn(async () => ({ epic: { id: 'e1' }, warnings: { open_specs: [] } })),
    reopen: jest.fn(async () => ({ id: 'e1' })),
  };

  beforeAll(async () => {
    app = await createProjectsHttpApp({
      controllers: [EpicsController],
      providers: [{ provide: EpicsService, useValue: service }],
      prisma: {},
    });
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  const http = () => request(app.getHttpServer());

  it('requires project_id on list', async () => {
    await http().get('/epics').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:select').expect(400);
    expect(service.list).not.toHaveBeenCalled();

    const res = await http()
      .get('/epics?project_id=ALY&status=planned,in_progress')
      .set('Authorization', 'Bearer x')
      .set('x-test-perms', 'projects:select')
      .expect(200);
    expect(service.list).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'web' }),
      expect.objectContaining({ project_id: 'ALY', status: ['planned', 'in_progress'] }),
    );
    expect(res.body.pagination).toEqual({ limit: 50, offset: 0, total: 0 });
  });

  it('rejects an unknown status value', async () => {
    await http().get('/epics?project_id=ALY&status=nope').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:select').expect(400);
  });

  it('POST /epics/:id/cancel requires projects:update', async () => {
    await http().post('/epics/ALY-1/cancel').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:select,projects:insert').send({}).expect(403);
    expect(service.cancel).not.toHaveBeenCalled();
    await http().post('/epics/ALY-1/cancel').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:update').send({ reason: 'cut' }).expect(200);
    expect(service.cancel).toHaveBeenCalledWith(expect.anything(), 'ALY-1', { reason: 'cut' });
  });

  it('POST /epics/:id/reopen requires projects:update', async () => {
    await http().post('/epics/ALY-1/reopen').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:select').send({}).expect(403);
    await http().post('/epics/ALY-1/reopen').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:update').send({}).expect(200);
  });

  it('POST /epics requires projects:insert and rejects unknown fields', async () => {
    await http().post('/epics').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:update').send({ project_id: 'ALY', title: 'x' }).expect(403);
    await http().post('/epics').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:insert').send({ project_id: 'ALY', title: 'x', status: 'done' }).expect(400);
    await http().post('/epics').set('Authorization', 'Bearer x').set('x-test-perms', 'projects:insert').send({ project_id: 'ALY', title: 'x' }).expect(201);
  });

  it('passes source=mcp when request is delegated', async () => {
    await http().patch('/epics/ALY-1').set('Authorization', 'Bearer x').set('x-test-mcp', '1').set('x-test-perms', 'projects:update').send({ title: 'y' }).expect(200);
    expect(service.update).toHaveBeenCalledWith(expect.objectContaining({ source: 'mcp' }), 'ALY-1', { title: 'y' });
  });

  it('error codes: EPIC_NOT_FOUND, VALIDATION_FAILED, MISSING_PERMISSION; MCP keeps MCP_FORBIDDEN', async () => {
    const auth = (req: request.Test, perms: string) => req.set('Authorization', 'Bearer x').set('x-test-perms', perms);
    service.get.mockRejectedValueOnce(notFound('epic', 'ALY-9'));
    const missing = await auth(http().get('/epics/ALY-9'), 'projects:select').expect(404);
    expect(missing.body.error.message).toEqual({ code: 'EPIC_NOT_FOUND', message: 'epic ALY-9 not found', details: { id: 'ALY-9' } });

    const invalid = await auth(http().post('/epics'), 'projects:insert').send({ project_id: 'ALY', title: 'x', status: 'done' }).expect(400);
    expect(invalid.body.error.message).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { fields: [{ field: 'status', constraints: ['whitelistValidation'], messages: ['property status should not exist'] }] },
    });

    const forbidden = await auth(http().post('/epics/ALY-1/cancel'), 'projects:select').send({}).expect(403);
    expect(forbidden.body.error.message).toEqual({
      code: 'MISSING_PERMISSION',
      message: 'Insufficient permissions: requires projects:update',
      details: { required: ['projects:update'], mode: 'any' },
    });

    const mcp = await auth(http().post('/epics/ALY-1/cancel'), 'projects:select').set('x-test-mcp', '1').send({}).expect(403);
    expect(mcp.body.error.message).toMatchObject({ code: 'MCP_FORBIDDEN' });
  });
});
