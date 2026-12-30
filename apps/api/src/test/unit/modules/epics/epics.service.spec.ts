import { ForbiddenException } from '@nestjs/common';
import { ActivityEventType } from '@prisma/client';
import { EpicsService } from '../../../../modules/epics/epics.service.js';
import { createMockEpic, createMockProject, TEST_EPIC_ID, TEST_PROJECT_ID, TEST_TEAM_ID } from '../../../factories.js';
import {
  createMockAccess,
  createMockPublisher,
  createMockRecorder,
  createTxPrisma,
  projectsCtx,
} from '../projects/projects-test-helpers.js';

const teamLabel = { id: TEST_TEAM_ID, name: 'Core', prefix: 'CORE' };
const projectRef = { id: TEST_PROJECT_ID, key: 'ALY', team_id: TEST_TEAM_ID, status: 'active', team: teamLabel };
const epicWithProject = (overrides: any = {}) => ({ ...createMockEpic(overrides), project: projectRef });

describe('EpicsService', () => {
  let tx: any;
  let prisma: any;
  let repository: any;
  let access: ReturnType<typeof createMockAccess>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let service: EpicsService;

  beforeEach(() => {
    tx = { project: { update: jest.fn().mockResolvedValue({ key: 'ALY', next_key_number: 5 }) } };
    prisma = createTxPrisma(tx);
    repository = {
      list: jest.fn(),
      findByIdOrKey: jest.fn().mockResolvedValue(epicWithProject()),
      findById: jest.fn().mockResolvedValue(epicWithProject()),
      lock: jest.fn(),
      specStatusesByEpic: jest.fn().mockResolvedValue(new Map()),
      specsOfEpic: jest.fn().mockResolvedValue([]),
      openSpecsOfEpic: jest.fn().mockResolvedValue([]),
      create: jest.fn(async (_tx: unknown, data: any) => ({ ...createMockEpic({ key: data.key, title: data.title }), project: { team: teamLabel } })),
      update: jest.fn(async (_tx: unknown, _id: string, data: any) => createMockEpic(data)),
    };
    access = createMockAccess();
    access.loadProjectOrFail.mockResolvedValue(createMockProject());
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    service = new EpicsService(prisma, repository, access as any, recorder as any, publisher as any);
  });

  describe('create', () => {
    it('allocates shared project counter', async () => {
      const epic = await service.create(projectsCtx(), { project_id: 'ALY', title: 'Checkout' });

      expect(access.loadProjectOrFail).toHaveBeenCalledWith(null, 'test-tenant-id', 'ALY');
      expect(access.assertCanCreateIn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ team_id: TEST_TEAM_ID }), { entity: 'project', idOrKey: 'ALY' });
      expect(tx.project.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: TEST_PROJECT_ID },
        data: { next_key_number: { increment: 1 } },
      }));
      expect(repository.create).toHaveBeenCalledWith(tx, expect.objectContaining({ key: 'ALY-4', project_id: TEST_PROJECT_ID }));
      expect(recorder.recordInTx.mock.calls[0][2]).toEqual([{ event_type: ActivityEventType.created, metadata: { key: 'ALY-4' } }]);
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'epic.created', expect.objectContaining({
        key: 'ALY-4',
        project_id: TEST_PROJECT_ID,
      }));
      expect(epic).toMatchObject({ key: 'ALY-4', progress: { done: 0, total: 0, percent: 0 } });
      expect(epic).not.toHaveProperty('tenant_id');
    });

    it('rejects an archived project', async () => {
      access.assertCanCreateIn.mockRejectedValue(new Error('PROJECT_ARCHIVED'));
      await expect(service.create(projectsCtx(), { project_id: 'ALY', title: 'x' })).rejects.toThrow('PROJECT_ARCHIVED');
      expect(repository.create).not.toHaveBeenCalled();
    });
  });

  describe('list / get', () => {
    it('requires a project and returns progress per epic', async () => {
      repository.list.mockResolvedValue({ items: [epicWithProject()], total: 1 });
      repository.specStatusesByEpic.mockResolvedValue(new Map([[TEST_EPIC_ID, ['done', 'draft']]]));

      const result = await service.list(projectsCtx(), { project_id: 'ALY', status: ['planned'] });

      expect(repository.list).toHaveBeenCalledWith('test-tenant-id', TEST_PROJECT_ID, ['planned'], { limit: 50, offset: 0 });
      expect(result.items[0].progress).toEqual({ done: 1, total: 2, percent: 50 });
      expect(result.total).toBe(1);
    });

    it('returns the epic with its specs', async () => {
      repository.specsOfEpic.mockResolvedValue([
        { id: 's1', key: 'ALY-2', title: 'A', status: 'done', type: 'functional', priority: 'high', owner: { id: 'u', name: 'U' } },
      ]);
      const epic = await service.get(projectsCtx(), 'aly-1');
      expect(repository.findByIdOrKey).toHaveBeenCalledWith('test-tenant-id', 'aly-1');
      expect(epic.specs).toHaveLength(1);
      expect(epic.progress).toEqual({ done: 1, total: 1, percent: 100 });
    });

    it('returns EPIC_NOT_FOUND', async () => {
      repository.findByIdOrKey.mockResolvedValue(null);
      await expect(service.get(projectsCtx(), 'ALY-99')).rejects.toMatchObject({ status: 404, response: { code: 'EPIC_NOT_FOUND' } });
    });
  });

  describe('team label (ALY-15 BR-05)', () => {
    it('list, detail, create, update, cancel and reopen carry team {id, name, prefix}', async () => {
      repository.list.mockResolvedValue({ items: [epicWithProject()], total: 1 });
      expect((await service.list(projectsCtx(), { project_id: 'ALY' })).items[0].team).toEqual(teamLabel);
      expect((await service.get(projectsCtx(), 'ALY-1')).team).toEqual(teamLabel);
      expect((await service.create(projectsCtx(), { project_id: 'ALY', title: 'x' })).team).toEqual(teamLabel);
      expect((await service.update(projectsCtx(), 'ALY-1', { title: 'New' })).team).toEqual(teamLabel);
      expect((await service.update(projectsCtx(), 'ALY-1', {})).team).toEqual(teamLabel);
      expect((await service.cancel(projectsCtx(), 'ALY-1', {})).epic.team).toEqual(teamLabel);
      repository.findById.mockResolvedValue(epicWithProject({ status: 'cancelled', cancelled_at: new Date() }));
      expect((await service.reopen(projectsCtx(), 'ALY-1', {})).team).toEqual(teamLabel);
    });
  });

  describe('update', () => {
    it('records title change and publishes epic.updated', async () => {
      await service.update(projectsCtx(), 'ALY-1', { title: 'New', position: 3 });
      expect(access.assertCanWrite).toHaveBeenCalledWith(expect.anything(), projectRef, { entity: 'epic', idOrKey: 'ALY-1' });
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_EPIC_ID, { title: 'New', position: 3 });
      expect(recorder.recordInTx.mock.calls[0][2]).toEqual([
        expect.objectContaining({ event_type: ActivityEventType.title_changed, old_value: 'Checkout', new_value: 'New' }),
      ]);
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'epic.updated', expect.anything());
    });

    it('forbids another team without manage', async () => {
      access.assertCanWrite.mockRejectedValue(new ForbiddenException());
      await expect(service.update(projectsCtx(), 'ALY-1', { title: 'New' })).rejects.toBeInstanceOf(ForbiddenException);
      expect(repository.update).not.toHaveBeenCalled();
    });
  });

  describe('cancel', () => {
    it('cancels a planned epic inside a locked transaction', async () => {
      const result = await service.cancel(projectsCtx({ source: 'mcp' }), 'ALY-1', { reason: 'scope cut' });

      expect(repository.lock).toHaveBeenCalledWith(tx, TEST_EPIC_ID);
      expect(repository.update).toHaveBeenCalledWith(tx, TEST_EPIC_ID, { status: 'cancelled', cancelled_at: expect.any(Date) });
      expect(recorder.recordInTx.mock.calls[0][2]).toEqual([
        expect.objectContaining({
          event_type: ActivityEventType.status_changed,
          old_value: 'planned',
          new_value: 'cancelled',
          metadata: { action: 'cancel', reason: 'scope cut' },
        }),
      ]);
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'epic.status_changed', expect.objectContaining({
        from: 'planned',
        to: 'cancelled',
        action: 'cancel',
      }));
      expect(result.epic.status).toBe('cancelled');
    });

    it('cancel returns open_specs warning', async () => {
      repository.openSpecsOfEpic.mockResolvedValue([{ key: 'ALY-2', title: 'A', status: 'in_progress' }]);
      const result = await service.cancel(projectsCtx(), 'ALY-1', {});
      expect(result.warnings.open_specs).toEqual([{ key: 'ALY-2', title: 'A', status: 'in_progress' }]);
    });

    it('cancel rejects done epic', async () => {
      repository.findById.mockResolvedValue(epicWithProject({ status: 'done' }));
      await expect(service.cancel(projectsCtx(), 'ALY-1', {})).rejects.toMatchObject({
        status: 409,
        response: { code: 'EPIC_INVALID_TRANSITION', details: { from: 'done', action: 'cancel', allowed_actions: [] } },
      });
      expect(repository.update).not.toHaveBeenCalled();
    });

    it('cancel rejects an already cancelled epic', async () => {
      repository.findById.mockResolvedValue(epicWithProject({ status: 'cancelled' }));
      await expect(service.cancel(projectsCtx(), 'ALY-1', {})).rejects.toMatchObject({
        response: { code: 'EPIC_INVALID_TRANSITION', details: { allowed_actions: ['reopen'] } },
      });
    });
  });

  describe('reopen', () => {
    it('reopen restores calculated status', async () => {
      repository.findById.mockResolvedValue(epicWithProject({ status: 'cancelled', cancelled_at: new Date() }));
      repository.specStatusesByEpic.mockResolvedValue(new Map([[TEST_EPIC_ID, ['done', 'in_progress']]]));

      const epic = await service.reopen(projectsCtx(), 'ALY-1', {});

      expect(repository.update).toHaveBeenCalledWith(tx, TEST_EPIC_ID, { status: 'in_progress', cancelled_at: null });
      expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'epic.status_changed', expect.objectContaining({
        from: 'cancelled',
        to: 'in_progress',
        action: 'reopen',
      }));
      expect(epic.progress).toEqual({ done: 1, total: 2, percent: 50 });
    });

    it('reopen rejects non-cancelled epic', async () => {
      await expect(service.reopen(projectsCtx(), 'ALY-1', {})).rejects.toMatchObject({
        status: 409,
        response: { code: 'EPIC_INVALID_TRANSITION', details: { from: 'planned', action: 'reopen' } },
      });
    });
  });
});
