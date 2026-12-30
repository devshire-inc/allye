import { ActivityEntityType, ActivityEventType } from '@prisma/client';
import { ProjectActivityRecorder } from '../../../../../modules/projects/shared/project-activity.recorder.js';

describe('ProjectActivityRecorder', () => {
  const recorder = new ProjectActivityRecorder();
  const base = {
    tenantId: 't1',
    teamId: 'team-a',
    userId: 'u1',
    entityType: ActivityEntityType.epic,
    entityId: 'e1',
    source: 'mcp' as const,
  };

  it('writes one batch with source in metadata', async () => {
    const tx = { activityEvent: { createMany: jest.fn() } };
    const batch = await recorder.recordInTx(tx as any, base, [
      { event_type: ActivityEventType.title_changed, field: 'title', old_value: 'a', new_value: 'b' },
      { event_type: ActivityEventType.status_changed, metadata: { automatic: true } },
    ]);

    const { data } = tx.activityEvent.createMany.mock.calls[0][0];
    expect(data).toHaveLength(2);
    expect(new Set(data.map((row: any) => row.batch_id)).size).toBe(1);
    expect(data[0]).toMatchObject({
      tenant_id: 't1',
      team_id: 'team-a',
      entity_type: 'epic',
      entity_id: 'e1',
      user_id: 'u1',
      field: 'title',
      old_value: 'a',
      new_value: 'b',
      metadata: { source: 'mcp' },
    });
    expect(data[1].metadata).toEqual({ automatic: true, source: 'mcp' });
    expect(batch).toEqual({ batchId: data[0].batch_id, entityType: 'epic', entityId: 'e1', count: 2 });
  });

  it('does nothing without changes', async () => {
    const tx = { activityEvent: { createMany: jest.fn() } };
    await expect(recorder.recordInTx(tx as any, base, [])).resolves.toBeNull();
    expect(tx.activityEvent.createMany).not.toHaveBeenCalled();
  });
});
