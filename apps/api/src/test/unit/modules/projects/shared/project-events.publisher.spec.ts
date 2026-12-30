import { ProjectEventsPublisher } from '../../../../../modules/projects/shared/project-events.publisher.js';
import { LoggerService } from '../../../../../common/logging/logger.service.js';

describe('ProjectEventsPublisher', () => {
  const events = { emitEvent: jest.fn() };
  const publisher = new ProjectEventsPublisher(events as any);
  const ctx = { tenantId: 't1', userId: 'u1', teamId: 'team-a', teamIds: ['team-a'], source: 'web' as const };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
  });

  it('emits on the project team with user_id and source', () => {
    events.emitEvent.mockResolvedValue(undefined);
    publisher.publish(ctx, 'team-b', 'project.created', { id: 'p1', key: 'ALY', project_id: 'p1' });
    expect(events.emitEvent).toHaveBeenCalledWith('t1', 'team-b', 'project.created', {
      id: 'p1',
      key: 'ALY',
      project_id: 'p1',
      user_id: 'u1',
      source: 'web',
    });
  });

  it('never throws when the emit fails', async () => {
    events.emitEvent.mockRejectedValue(new Error('down'));
    expect(() => publisher.publish(ctx, 'team-a', 'epic.updated', { id: 'e1', project_id: 'p1' })).not.toThrow();
    events.emitEvent.mockImplementation(() => {
      throw new Error('sync');
    });
    expect(() => publisher.publish(ctx, 'team-a', 'epic.updated', { id: 'e1', project_id: 'p1' })).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('publishes activity-event.created for a recorded batch only', () => {
    events.emitEvent.mockResolvedValue(undefined);
    publisher.publishActivity(ctx, 'team-a', null);
    expect(events.emitEvent).not.toHaveBeenCalled();
    publisher.publishActivity(ctx, 'team-a', { batchId: 'b1', entityType: 'project', entityId: 'p1', count: 2 });
    expect(events.emitEvent).toHaveBeenCalledWith('t1', 'team-a', 'activity-event.created', {
      entity_type: 'project',
      entity_id: 'p1',
      batch_id: 'b1',
      changes_count: 2,
      user_id: 'u1',
    });
  });

  describe('task progress notifier (ALY-202.7, D-06)', () => {
    const taskPayload = { id: 'k1', key: 'ALY-7.3', project_id: 'p1', spec_id: 'spec-1', from: 'todo', to: 'in_progress' };

    it('notifies after the team emit on task.status_changed only, with trusted ids from the payload', () => {
      events.emitEvent.mockResolvedValue(undefined);
      const notifier = { onTaskStatusChanged: jest.fn() };
      const withNotifier = new ProjectEventsPublisher(events as any, notifier as any);
      withNotifier.publish(ctx, 'team-a', 'task.updated', taskPayload);
      expect(notifier.onTaskStatusChanged).not.toHaveBeenCalled();
      withNotifier.publish(ctx, 'team-a', 'task.status_changed', taskPayload);
      expect(events.emitEvent).toHaveBeenCalledWith('t1', 'team-a', 'task.status_changed', expect.objectContaining({ key: 'ALY-7.3' }));
      expect(notifier.onTaskStatusChanged).toHaveBeenCalledWith({ tenantId: 't1', specId: 'spec-1', taskKey: 'ALY-7.3', from: 'todo', to: 'in_progress' });
    });

    it('does not notify when the payload lacks spec, key, from or to', () => {
      events.emitEvent.mockResolvedValue(undefined);
      const notifier = { onTaskStatusChanged: jest.fn() };
      const withNotifier = new ProjectEventsPublisher(events as any, notifier as any);
      withNotifier.publish(ctx, 'team-a', 'task.status_changed', { id: 'k1', project_id: 'p1' });
      expect(notifier.onTaskStatusChanged).not.toHaveBeenCalled();
    });

    it('swallows a throwing or rejecting notifier and still emits on the team channel', async () => {
      events.emitEvent.mockResolvedValue(undefined);
      const throwing = new ProjectEventsPublisher(events as any, { onTaskStatusChanged: () => { throw new Error('boom'); } } as any);
      expect(() => throwing.publish(ctx, 'team-a', 'task.status_changed', taskPayload)).not.toThrow();
      const rejecting = new ProjectEventsPublisher(events as any, { onTaskStatusChanged: () => Promise.reject(new Error('boom')) } as any);
      expect(() => rejecting.publish(ctx, 'team-a', 'task.status_changed', taskPayload)).not.toThrow();
      await new Promise((resolve) => setImmediate(resolve));
      expect(events.emitEvent).toHaveBeenCalledTimes(2);
    });

    it('a throwing logger cannot fail the transition or cause an unhandled rejection', async () => {
      events.emitEvent.mockResolvedValue(undefined);
      (LoggerService.logError as jest.Mock).mockImplementation(() => {
        throw new Error('logger down');
      });
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const rejecting = new ProjectEventsPublisher(events as any, { onTaskStatusChanged: () => Promise.reject(new Error('boom')) } as any);
        const throwing = new ProjectEventsPublisher(events as any, { onTaskStatusChanged: () => { throw new Error('boom'); } } as any);
        expect(() => rejecting.publish(ctx, 'team-a', 'task.status_changed', taskPayload)).not.toThrow();
        expect(() => throwing.publish(ctx, 'team-a', 'task.status_changed', taskPayload)).not.toThrow();
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('works without a notifier (optional)', () => {
      events.emitEvent.mockResolvedValue(undefined);
      expect(() => publisher.publish(ctx, 'team-a', 'task.status_changed', taskPayload)).not.toThrow();
    });
  });
});
