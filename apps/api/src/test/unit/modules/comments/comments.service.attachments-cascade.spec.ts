/**
 * ALY-40.1 — AC-08: deleting a comment removes its attachments (rows and objects) through
 * StorageService.deleteAttachmentsForEntity(tenantId, 'comment', commentId). Comment seam only:
 * there is no epic/spec/task delete route in this repo.
 */
import { Test } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { ActivityEntityType } from '@prisma/client';
import { CommentsService } from '../../../../modules/comments/comments.service.js';
import { CommentsRepository } from '../../../../modules/comments/infrastructure/comments.repository.js';
import { ActivityEventsService } from '../../../../modules/activity-events/activity-events.service.js';
import { EventsService } from '../../../../modules/events/events.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { StorageService } from '../../../../modules/storage/storage.service.js';

describe('CommentsService.deleteComment attachment cascade (ALY-40 AC-08)', () => {
  const ctx = { tenantId: 'tenant-1', userId: 'user-1', teamId: 'team-1', teamIds: ['team-1'], source: 'web' as const };
  let service: CommentsService;
  let repository: Record<string, jest.Mock>;
  let storage: Record<string, jest.Mock>;
  let access: Record<string, jest.Mock>;

  const setup = async () => {
    repository = {
      findById: jest.fn().mockResolvedValue({
        id: 'c-1',
        entity_type: ActivityEntityType.task,
        entity_id: 'task-1',
        tenant_id: 'tenant-1',
        team_id: 'team-1',
        created_by: 'user-1',
      }),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    storage = { deleteAttachmentsForEntity: jest.fn().mockResolvedValue(undefined) };
    access = {
      resolveTargetProject: jest.fn().mockResolvedValue({ id: 'p', team_id: 'team-1' }),
      assertCanWrite: jest.fn().mockResolvedValue(undefined),
      assertCanRead: jest.fn().mockResolvedValue(undefined),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        CommentsService,
        { provide: CommentsRepository, useValue: repository },
        { provide: ActivityEventsService, useValue: { recordChanges: jest.fn().mockResolvedValue(undefined) } },
        { provide: EventsService, useValue: { emitEvent: jest.fn().mockResolvedValue(undefined) } },
        { provide: PrismaService, useValue: {} },
        { provide: ProjectAccessService, useValue: access },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    service = moduleRef.get(CommentsService);
  };

  describe('deletion', () => {
    beforeEach(async () => {
      await setup();
    });

    it('removes the comment attachments when the comment is deleted', async () => {
      await service.deleteComment('c-1', ctx);

      expect(repository.delete).toHaveBeenCalledWith('c-1', 'tenant-1');
      expect(storage.deleteAttachmentsForEntity).toHaveBeenCalledWith('tenant-1', 'comment', 'c-1');
    });

    it('does not touch attachments when the delete is forbidden', async () => {
      access.assertCanWrite.mockRejectedValue(new ForbiddenException('MISSING_PERMISSION'));

      await expect(service.deleteComment('c-1', ctx)).rejects.toMatchObject({ status: 403 });

      expect(repository.delete).not.toHaveBeenCalled();
      expect(storage.deleteAttachmentsForEntity).not.toHaveBeenCalled();
    });

    it('does not touch attachments when the caller is not the author', async () => {
      repository.findById.mockResolvedValue({
        id: 'c-1',
        entity_type: ActivityEntityType.task,
        entity_id: 'task-1',
        tenant_id: 'tenant-1',
        team_id: 'team-1',
        created_by: 'someone-else',
      });

      await expect(service.deleteComment('c-1', ctx)).rejects.toMatchObject({ status: 403 });

      expect(storage.deleteAttachmentsForEntity).not.toHaveBeenCalled();
    });
  });
});
