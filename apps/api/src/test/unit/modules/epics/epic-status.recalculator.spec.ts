import { ActivityEventType } from '@prisma/client';
import { EpicStatusRecalculator } from '../../../../modules/epics/epic-status.recalculator.js';
import { createMockEpic, TEST_EPIC_ID, TEST_TEAM_ID } from '../../../factories.js';
import { createMockRecorder, projectsCtx } from '../projects/projects-test-helpers.js';

describe('EpicStatusRecalculator', () => {
  const tx = {} as any;
  let repository: any;
  let recorder: ReturnType<typeof createMockRecorder>;
  let recalculator: EpicStatusRecalculator;

  beforeEach(() => {
    repository = {
      lock: jest.fn(),
      findById: jest.fn().mockResolvedValue({ ...createMockEpic(), project: { team_id: TEST_TEAM_ID } }),
      specStatusesByEpic: jest.fn().mockResolvedValue(new Map([[TEST_EPIC_ID, ['in_progress']]])),
      update: jest.fn(),
    };
    recorder = createMockRecorder();
    recalculator = new EpicStatusRecalculator(repository, recorder as any);
  });

  it('locks the epic, updates the status and records an automatic status_changed', async () => {
    const result = await recalculator.recalc(tx, TEST_EPIC_ID, projectsCtx({ source: 'mcp' }));

    expect(repository.lock).toHaveBeenCalledWith(tx, TEST_EPIC_ID);
    expect(repository.update).toHaveBeenCalledWith(tx, TEST_EPIC_ID, { status: 'in_progress' });
    expect(recorder.recordInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ entityType: 'epic', source: 'mcp' }), [
      expect.objectContaining({
        event_type: ActivityEventType.status_changed,
        old_value: 'planned',
        new_value: 'in_progress',
        metadata: { automatic: true },
      }),
    ]);
    expect(result).toMatchObject({ changed: true, from: 'planned', to: 'in_progress', key: 'ALY-1', teamId: TEST_TEAM_ID });
  });

  it('does nothing when the status is unchanged', async () => {
    repository.specStatusesByEpic.mockResolvedValue(new Map());
    const result = await recalculator.recalc(tx, TEST_EPIC_ID, projectsCtx());
    expect(result.changed).toBe(false);
    expect(repository.update).not.toHaveBeenCalled();
    expect(recorder.recordInTx).not.toHaveBeenCalled();
  });

  it('keeps a cancelled epic cancelled', async () => {
    repository.findById.mockResolvedValue({ ...createMockEpic({ status: 'cancelled' }), project: { team_id: TEST_TEAM_ID } });
    repository.specStatusesByEpic.mockResolvedValue(new Map([[TEST_EPIC_ID, ['done']]]));
    await expect(recalculator.recalc(tx, TEST_EPIC_ID, projectsCtx())).resolves.toMatchObject({ changed: false });
  });

  it('ignores a missing epic', async () => {
    repository.findById.mockResolvedValue(null);
    await expect(recalculator.recalc(tx, TEST_EPIC_ID, projectsCtx())).resolves.toEqual({ changed: false, epicId: TEST_EPIC_ID });
  });
});
