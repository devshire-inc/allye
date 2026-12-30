import { SpecProgressRecalculator } from '../../../../modules/specs/spec-progress.recalculator.js';
import { createMockPublisher, createMockRecorder, projectsCtx } from '../projects/projects-test-helpers.js';
import {
  createMockEpicRecalculator,
  createMockSpecsRepository,
  specWithProject,
  TEST_EPIC_ID,
  TEST_SPEC_ID,
  TEST_TEAM_ID,
} from './specs-test-helpers.js';

describe('SpecProgressRecalculator (F3 hook)', () => {
  const tx = {} as any;
  let repository: ReturnType<typeof createMockSpecsRepository>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let epicRecalc: ReturnType<typeof createMockEpicRecalculator>;
  let specs: { loadOrFail: jest.Mock; activityBase: jest.Mock; publishPostCommit: jest.Mock };
  let service: SpecProgressRecalculator;

  const arrange = (overrides: any, taskStatuses: string[]) => {
    specs.loadOrFail.mockResolvedValue(specWithProject(overrides));
    repository.taskStatuses.mockResolvedValue(taskStatuses);
  };

  beforeEach(() => {
    repository = createMockSpecsRepository();
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    epicRecalc = createMockEpicRecalculator();
    specs = {
      loadOrFail: jest.fn(),
      activityBase: jest.fn(() => ({ entityType: 'spec', entityId: TEST_SPEC_ID })),
      publishPostCommit: jest.fn(),
    };
    service = new SpecProgressRecalculator(repository as any, recorder as any, publisher as any, epicRecalc as any, specs as any);
  });

  it('approved → in_progress on first started task', async () => {
    arrange({ status: 'approved' }, ['in_progress', 'todo']);
    const result = await service.recalcFromTasks(tx, TEST_SPEC_ID, projectsCtx(), { task_key: 'ALY-2.1', action: 'start' });
    expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, { status: 'in_progress', started_at: expect.any(Date) });
    expect(recorder.recordInTx.mock.calls[0][2][0]).toMatchObject({
      event_type: 'status_changed',
      old_value: 'approved',
      new_value: 'in_progress',
      metadata: { automatic: true, trigger: 'task', task_key: 'ALY-2.1', action: 'start' },
    });
    expect(result.spec).toMatchObject({ from: 'approved', to: 'in_progress', team_id: TEST_TEAM_ID });
  });

  it('in_progress → done when all non-cancelled done', async () => {
    arrange({ status: 'in_progress', started_at: new Date() }, ['done', 'cancelled']);
    await service.recalcFromTasks(tx, TEST_SPEC_ID, projectsCtx());
    expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, { status: 'done', done_at: expect.any(Date) });
  });

  it('reopening task reopens done spec and clears done_at', async () => {
    arrange({ status: 'done', started_at: new Date() }, ['done', 'in_progress']);
    await service.recalcFromTasks(tx, TEST_SPEC_ID, projectsCtx());
    expect(repository.update).toHaveBeenCalledWith(tx, TEST_SPEC_ID, { status: 'in_progress', done_at: null });
  });

  it('does nothing when the status does not change', async () => {
    arrange({ status: 'in_review' }, ['in_progress']);
    await expect(service.recalcFromTasks(tx, TEST_SPEC_ID, projectsCtx())).resolves.toEqual({});
    expect(repository.update).not.toHaveBeenCalled();
    expect(epicRecalc.recalc).not.toHaveBeenCalled();
  });

  it('calls epic recalc only when spec status changed and has epic', async () => {
    arrange({ status: 'approved', epic_id: TEST_EPIC_ID }, ['done']);
    await service.recalcFromTasks(tx, TEST_SPEC_ID, projectsCtx());
    expect(epicRecalc.recalc).toHaveBeenCalledWith(tx, TEST_EPIC_ID, expect.anything());
    expect(repository.update.mock.calls[0][2]).toEqual({ status: 'done', done_at: expect.any(Date), started_at: expect.any(Date) });

    epicRecalc.recalc.mockClear();
    arrange({ status: 'approved', epic_id: null }, ['in_progress']);
    await service.recalcFromTasks(tx, TEST_SPEC_ID, projectsCtx());
    expect(epicRecalc.recalc).not.toHaveBeenCalled();
  });

  it('publishes spec.status_changed and delegates epic/activity events', () => {
    service.publish(projectsCtx(), {});
    expect(publisher.publish).not.toHaveBeenCalled();

    const epic = { changed: true, epicId: TEST_EPIC_ID };
    service.publish(projectsCtx(), {
      spec: { id: TEST_SPEC_ID, key: 'ALY-2', project_id: 'p', epic_id: TEST_EPIC_ID, team_id: TEST_TEAM_ID, from: 'approved', to: 'in_progress' },
      epic,
      batch: null,
    });
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'spec.status_changed', expect.objectContaining({ from: 'approved', to: 'in_progress', automatic: true }));
    expect(specs.publishPostCommit).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, { batches: [null], epics: [epic] });
  });
});
