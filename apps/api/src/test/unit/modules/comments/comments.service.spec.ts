import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ActivityEntityType, ActivityEventType, ClientModule, ModuleAction, Prisma } from '@prisma/client';
import { CommentsService } from '../../../../modules/comments/comments.service.js';
import { CommentsRepository } from '../../../../modules/comments/infrastructure/comments.repository.js';
import { ActivityEventsService } from '../../../../modules/activity-events/activity-events.service.js';
import { EventsService } from '../../../../modules/events/events.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { ProjectsRequestContext } from '../../../../modules/projects/shared/projects-request-context.js';
import { createMockProject } from '../../../factories.js';
import { createTxPrisma } from '../projects/projects-test-helpers.js';

describe('CommentsService', () => {
  it('accepts entity_type spec', () => {
    expect(Object.values(ActivityEntityType)).toEqual(expect.arrayContaining(['project', 'epic', 'spec', 'task']));
  });

  let service: CommentsService;
  let repository: Record<string, jest.Mock>;
  let activityEventsService: Record<string, jest.Mock>;
  let eventsService: Record<string, jest.Mock>;
  let storageService: Record<string, jest.Mock>;

  const TEST_TENANT_ID = 'test-tenant-id';
  const TEST_TEAM_ID = 'test-team-id';
  const TEST_USER_ID = 'test-user-id';
  const TEST_COMMENT_ID = 'comment-1';
  const TEST_ENTITY_ID = 'entity-1';

  const ctx = (overrides: Partial<ProjectsRequestContext> = {}): ProjectsRequestContext => ({
    tenantId: TEST_TENANT_ID,
    userId: TEST_USER_ID,
    teamId: TEST_TEAM_ID,
    teamIds: [TEST_TEAM_ID],
    source: 'web',
    ...overrides,
  });

  /** Every project target (project, epic, spec, task) lives in a project of TEST_TEAM_ID unless a test says otherwise. */
  let projectTeam: string;
  let tx: Record<string, any>;
  let prisma: Record<string, any>;
  let grants: Set<string>;
  const grant = (...actions: ModuleAction[]) => {
    grants = new Set(actions.map((a) => `${ClientModule.projects}:${a}`));
  };
  const createMockComment = (overrides: Record<string, any> = {}) => ({
    id: TEST_COMMENT_ID,
    entity_type: ActivityEntityType.task,
    entity_id: TEST_ENTITY_ID,
    content: 'Test comment',
    mentions: null,
    reactions: {},
    tenant_id: TEST_TENANT_ID,
    team_id: TEST_TEAM_ID,
    created_by: TEST_USER_ID,
    created_at: new Date(),
    edited_at: null,
    resolved_at: null,
    resolved_by: null,
    ...overrides,
  });

  beforeEach(async () => {
    projectTeam = TEST_TEAM_ID;
    const target = () => jest.fn(async () => ({ project: createMockProject({ team_id: projectTeam }) }));
    const lookups = () => ({
      project: { findFirst: jest.fn(async () => createMockProject({ team_id: projectTeam })) },
      epic: { findFirst: target() },
      spec: { findFirst: target() },
      task: { findFirst: target() },
    });
    tx = lookups();
    prisma = { ...createTxPrisma(tx), ...lookups(), team: { findFirst: jest.fn(async () => null) } };
    const permissions = new PermissionsService({} as any);
    grant(ModuleAction.select, ModuleAction.insert, ModuleAction.update, ModuleAction.delete);
    jest
      .spyOn(permissions, 'hasPermission')
      .mockImplementation(async (_u: string, _t: string, m: ClientModule, a: ModuleAction) => grants.has(`${m}:${a}`));
    jest.spyOn((permissions as any).logger, 'warn').mockImplementation(() => undefined);
    const access = new ProjectAccessService(prisma as any, permissions);

    repository = {
      findByEntity: jest.fn(),
      create: jest.fn(),
      findById: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      addReaction: jest.fn(),
      removeReaction: jest.fn(),
    };

    activityEventsService = {
      recordChanges: jest.fn().mockResolvedValue(undefined),
    };

    eventsService = {
      emitEvent: jest.fn().mockResolvedValue(undefined),
    };

    storageService = { deleteAttachmentsForEntity: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommentsService,
        { provide: CommentsRepository, useValue: repository },
        { provide: ActivityEventsService, useValue: activityEventsService },
        { provide: EventsService, useValue: eventsService },
        { provide: PrismaService, useValue: prisma },
        { provide: ProjectAccessService, useValue: access },
        { provide: StorageService, useValue: storageService },
      ],
    }).compile();

    service = module.get<CommentsService>(CommentsService);
  });

  describe('listComments', () => {
    it('should list comments with default pagination', async () => {
      const mockComments = [createMockComment()];
      repository.findByEntity.mockResolvedValue(mockComments);

      const filter = {
        entity_type: ActivityEntityType.task,
        entity_id: TEST_ENTITY_ID,
      };
      const result = await service.listComments(filter, ctx());

      expect(result).toEqual(mockComments);
      expect(repository.findByEntity).toHaveBeenCalledWith(
        ActivityEntityType.task,
        TEST_ENTITY_ID,
        TEST_TENANT_ID,
        { limit: 30, offset: 0, status: 'all' },
      );
    });

    it('should pass custom limit and offset', async () => {
      repository.findByEntity.mockResolvedValue([]);

      const filter = {
        entity_type: ActivityEntityType.task,
        entity_id: TEST_ENTITY_ID,
        limit: 10,
        offset: 20,
      };
      await service.listComments(filter, ctx());

      expect(repository.findByEntity).toHaveBeenCalledWith(
        ActivityEntityType.task,
        TEST_ENTITY_ID,
        TEST_TENANT_ID,
        { limit: 10, offset: 20, status: 'all' },
      );
    });

    it('list filters by status', async () => {
      repository.findByEntity.mockResolvedValue([
        createMockComment({ resolved_at: new Date(), resolved_by: 'u2', resolver: { id: 'u2', name: 'Resolver' } }),
      ]);

      const result = await service.listComments(
        { entity_type: ActivityEntityType.spec, entity_id: TEST_ENTITY_ID, status: 'resolved' },
        ctx(),
      );

      expect(repository.findByEntity).toHaveBeenCalledWith(
        ActivityEntityType.spec,
        TEST_ENTITY_ID,
        TEST_TENANT_ID,
        { limit: 30, offset: 0, status: 'resolved' },
      );
      expect(result[0]).toMatchObject({ resolved_by: { id: 'u2', name: 'Resolver' } });
      expect(result[0]).not.toHaveProperty('resolver');
    });
  });

  describe('resolveComment / unresolveComment', () => {
    beforeEach(() => {
      repository.setResolution = jest.fn();
    });

    it('resolve sets resolved_at and resolved_by', async () => {
      repository.findById.mockResolvedValue(createMockComment({ entity_type: ActivityEntityType.spec }));
      const resolvedAt = new Date();
      repository.setResolution.mockResolvedValue(
        createMockComment({ resolved_at: resolvedAt, resolved_by: 'other-user', resolver: { id: 'other-user', name: 'Other' } }),
      );

      const result = await service.resolveComment(TEST_COMMENT_ID, ctx({ userId: 'other-user' }));

      expect(repository.setResolution).toHaveBeenCalledWith(TEST_COMMENT_ID, TEST_TENANT_ID, 'other-user');
      expect(result).toMatchObject({ resolved_at: resolvedAt, resolved_by: { id: 'other-user', name: 'Other' } });
    });

    it('emits comment.updated', async () => {
      repository.findById.mockResolvedValue(createMockComment());
      repository.setResolution.mockResolvedValue(createMockComment({ resolved_at: new Date(), resolved_by: TEST_USER_ID }));

      await service.resolveComment(TEST_COMMENT_ID, ctx());

      expect(eventsService.emitEvent).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
        'comment.updated',
        expect.objectContaining({ comment_id: TEST_COMMENT_ID, action: 'resolved', resolved_by: TEST_USER_ID }),
      );
    });

    it('resolve is idempotent and keeps resolved_by', async () => {
      repository.findById.mockResolvedValue(
        createMockComment({ resolved_at: new Date(), resolved_by: 'first', resolver: { id: 'first', name: 'First' } }),
      );

      const result = await service.resolveComment(TEST_COMMENT_ID, ctx({ userId: 'second' }));

      expect(repository.setResolution).not.toHaveBeenCalled();
      expect(eventsService.emitEvent).not.toHaveBeenCalled();
      expect(result).toMatchObject({ resolved_by: { id: 'first', name: 'First' } });
    });

    it('unresolve clears fields', async () => {
      repository.findById.mockResolvedValue(createMockComment({ resolved_at: new Date(), resolved_by: 'first' }));
      repository.setResolution.mockResolvedValue(createMockComment());

      const result = await service.unresolveComment(TEST_COMMENT_ID, ctx());

      expect(repository.setResolution).toHaveBeenCalledWith(TEST_COMMENT_ID, TEST_TENANT_ID, null);
      expect(result).toMatchObject({ resolved_at: null, resolved_by: null });
      expect(eventsService.emitEvent).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
        'comment.updated',
        expect.objectContaining({ action: 'unresolved' }),
      );
    });

    it('unresolve of an open comment is a no-op', async () => {
      repository.findById.mockResolvedValue(createMockComment());
      await service.unresolveComment(TEST_COMMENT_ID, ctx());
      expect(repository.setResolution).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for an unknown comment', async () => {
      repository.findById.mockResolvedValue(null);
      await expect(service.resolveComment('nope', ctx())).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.resolveComment('nope', ctx())).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMENT_NOT_FOUND', message: 'comment nope not found', details: { id: 'nope' } },
      });
    });
  });

  describe('createComment', () => {
    it('should create a comment without mentions', async () => {
      const mockComment = createMockComment();
      repository.create.mockResolvedValue(mockComment);

      const dto = {
        entity_type: ActivityEntityType.task,
        entity_id: TEST_ENTITY_ID,
        content: 'Simple comment',
      };
      const result = await service.createComment(dto, ctx());

      expect(result).toEqual(mockComment);
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          entity_type: dto.entity_type,
          entity_id: dto.entity_id,
          content: dto.content,
          mentions: Prisma.JsonNull,
          tenant: { connect: { id: TEST_TENANT_ID } },
          team: { connect: { id: TEST_TEAM_ID } },
          author: { connect: { id: TEST_USER_ID } },
        }),
        tx,
      );
    });

    it('should extract mentions from content', async () => {
      const mockComment = createMockComment();
      repository.create.mockResolvedValue(mockComment);

      const dto = {
        entity_type: ActivityEntityType.task,
        entity_id: TEST_ENTITY_ID,
        content: 'Hey [John](mention:user:user-123) check this',
      };
      await service.createComment(dto, ctx());

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          mentions: [{ display: 'John', type: 'user', id: 'user-123' }],
        }),
        tx,
      );
    });

    it('should extract multiple mentions', async () => {
      const mockComment = createMockComment();
      repository.create.mockResolvedValue(mockComment);

      const dto = {
        entity_type: ActivityEntityType.task,
        entity_id: TEST_ENTITY_ID,
        content: '[Alice](mention:user:u1) and [Bob](mention:user:u2)',
      };
      await service.createComment(dto, ctx());

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          mentions: [
            { display: 'Alice', type: 'user', id: 'u1' },
            { display: 'Bob', type: 'user', id: 'u2' },
          ],
        }),
        tx,
      );
    });

    it('should fire activity event and SSE event (fire-and-forget)', async () => {
      const mockComment = createMockComment();
      repository.create.mockResolvedValue(mockComment);

      const dto = {
        entity_type: ActivityEntityType.task,
        entity_id: TEST_ENTITY_ID,
        content: 'Test',
      };
      await service.createComment(dto, ctx());

      expect(activityEventsService.recordChanges).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TEST_TENANT_ID,
          teamId: TEST_TEAM_ID,
          entityType: ActivityEntityType.task,
          entityId: TEST_ENTITY_ID,
          userId: TEST_USER_ID,
          changes: [
            {
              event_type: ActivityEventType.comment_added,
              metadata: { comment_id: mockComment.id },
            },
          ],
        }),
      );

      expect(eventsService.emitEvent).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
        'comment.created',
        expect.objectContaining({
          comment_id: mockComment.id,
          user_id: TEST_USER_ID,
        }),
      );
    });
  });

  describe('updateComment', () => {
    it('should update comment when user is author', async () => {
      const existing = createMockComment({ created_by: TEST_USER_ID });
      repository.findById.mockResolvedValue(existing);
      const updatedComment = createMockComment({ content: 'Updated' });
      repository.update.mockResolvedValue(updatedComment);

      const dto = { content: 'Updated' };
      const result = await service.updateComment(TEST_COMMENT_ID, dto, ctx());

      expect(result).toEqual(updatedComment);
      expect(repository.update).toHaveBeenCalledWith(
        TEST_COMMENT_ID,
        expect.objectContaining({
          content: 'Updated',
          edited_at: expect.any(Date),
          mentions: Prisma.JsonNull,
        }),
      );
    });

    it('should throw NotFoundException when comment does not exist', async () => {
      repository.findById.mockResolvedValue(null);

      await expect(
        service.updateComment(TEST_COMMENT_ID, { content: 'x' }, ctx()),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw ForbiddenException when user is not author', async () => {
      const existing = createMockComment({ created_by: 'other-user' });
      repository.findById.mockResolvedValue(existing);

      await expect(
        service.updateComment(TEST_COMMENT_ID, { content: 'x' }, ctx()),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should fire activity and SSE events on update', async () => {
      const existing = createMockComment();
      repository.findById.mockResolvedValue(existing);
      repository.update.mockResolvedValue(existing);

      await service.updateComment(TEST_COMMENT_ID, { content: 'Updated' }, ctx());

      expect(activityEventsService.recordChanges).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: [
            {
              event_type: ActivityEventType.comment_updated,
              metadata: { comment_id: TEST_COMMENT_ID },
            },
          ],
        }),
      );

      expect(eventsService.emitEvent).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
        'comment.updated',
        expect.objectContaining({ comment_id: TEST_COMMENT_ID }),
      );
    });
  });

  describe('deleteComment', () => {
    it('should delete comment when user is author', async () => {
      const existing = createMockComment();
      repository.findById.mockResolvedValue(existing);

      await service.deleteComment(TEST_COMMENT_ID, ctx());

      expect(repository.delete).toHaveBeenCalledWith(TEST_COMMENT_ID, TEST_TENANT_ID);
    });

    it('still deletes the comment when removing its attachments fails', async () => {
      repository.findById.mockResolvedValue(createMockComment());
      storageService.deleteAttachmentsForEntity.mockRejectedValue(new Error('storage down'));

      const logSpy = jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});
      try {
        await expect(service.deleteComment(TEST_COMMENT_ID, ctx())).resolves.not.toThrow();
        expect(repository.delete).toHaveBeenCalledWith(TEST_COMMENT_ID, TEST_TENANT_ID);
        expect(storageService.deleteAttachmentsForEntity).toHaveBeenCalledWith(TEST_TENANT_ID, 'comment', TEST_COMMENT_ID);
        expect(logSpy).toHaveBeenCalled();
      } finally {
        logSpy.mockRestore();
      }
    });

    it('should throw NotFoundException when comment does not exist', async () => {
      repository.findById.mockResolvedValue(null);

      await expect(
        service.deleteComment(TEST_COMMENT_ID, ctx()),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw ForbiddenException when user is not author', async () => {
      const existing = createMockComment({ created_by: 'other-user' });
      repository.findById.mockResolvedValue(existing);

      await expect(
        service.deleteComment(TEST_COMMENT_ID, ctx()),
      ).rejects.toThrow(ForbiddenException);
    });

    it('still rejects non-author on a spec comment (projects:delete only deletes your own)', async () => {
      repository.findById.mockResolvedValue(
        createMockComment({ entity_type: ActivityEntityType.spec, created_by: 'other-user' }),
      );

      await expect(
        service.deleteComment(TEST_COMMENT_ID, ctx()),
      ).rejects.toThrow('You can only delete your own comments');
      await expect(
        service.deleteComment(TEST_COMMENT_ID, ctx()),
      ).rejects.toMatchObject({ status: 403, response: { code: 'COMMENT_NOT_AUTHOR', details: { id: TEST_COMMENT_ID, action: 'delete' } } });
      expect(repository.delete).not.toHaveBeenCalled();
    });

    it('should fire activity and SSE events on delete', async () => {
      const existing = createMockComment();
      repository.findById.mockResolvedValue(existing);

      await service.deleteComment(TEST_COMMENT_ID, ctx());

      expect(activityEventsService.recordChanges).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: [
            {
              event_type: ActivityEventType.comment_deleted,
              metadata: { comment_id: TEST_COMMENT_ID },
            },
          ],
        }),
      );

      expect(eventsService.emitEvent).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
        'comment.deleted',
        expect.objectContaining({ comment_id: TEST_COMMENT_ID }),
      );
    });
  });

  describe('toggleReaction', () => {
    it('should add reaction when user has not reacted', async () => {
      const existing = createMockComment({ reactions: {} });
      repository.findById.mockResolvedValue(existing);
      const updatedComment = createMockComment({ reactions: { '👍': [TEST_USER_ID] } });
      repository.addReaction.mockResolvedValue(updatedComment);

      const result = await service.toggleReaction(TEST_COMMENT_ID, '👍', ctx());

      expect(result).toEqual(updatedComment);
      expect(repository.addReaction).toHaveBeenCalledWith(TEST_COMMENT_ID, '👍', TEST_USER_ID, TEST_TENANT_ID);
    });

    it('should remove reaction when user already reacted', async () => {
      const existing = createMockComment({ reactions: { '👍': [TEST_USER_ID] } });
      repository.findById.mockResolvedValue(existing);
      const updatedComment = createMockComment({ reactions: {} });
      repository.removeReaction.mockResolvedValue(updatedComment);

      const result = await service.toggleReaction(TEST_COMMENT_ID, '👍', ctx());

      expect(result).toEqual(updatedComment);
      expect(repository.removeReaction).toHaveBeenCalledWith(TEST_COMMENT_ID, '👍', TEST_USER_ID, TEST_TENANT_ID);
    });

    it('should throw NotFoundException when comment not found', async () => {
      repository.findById.mockResolvedValue(null);

      await expect(
        service.toggleReaction(TEST_COMMENT_ID, '👍', ctx()),
      ).rejects.toThrow(NotFoundException);
    });

    it('should handle null reactions object', async () => {
      const existing = createMockComment({ reactions: null });
      repository.findById.mockResolvedValue(existing);
      repository.addReaction.mockResolvedValue(existing);

      await service.toggleReaction(TEST_COMMENT_ID, '❤️', ctx());

      expect(repository.addReaction).toHaveBeenCalled();
    });

    it('should emit SSE event with action added', async () => {
      const existing = createMockComment({ reactions: {} });
      repository.findById.mockResolvedValue(existing);
      repository.addReaction.mockResolvedValue(existing);

      await service.toggleReaction(TEST_COMMENT_ID, '👍', ctx());

      expect(eventsService.emitEvent).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
        'comment.reaction',
        expect.objectContaining({
          emoji: '👍',
          action: 'added',
        }),
      );
    });

    it('should emit SSE event with action removed', async () => {
      const existing = createMockComment({ reactions: { '👍': [TEST_USER_ID] } });
      repository.findById.mockResolvedValue(existing);
      repository.removeReaction.mockResolvedValue(existing);

      await service.toggleReaction(TEST_COMMENT_ID, '👍', ctx());

      expect(eventsService.emitEvent).toHaveBeenCalledWith(
        TEST_TENANT_ID,
        TEST_TEAM_ID,
        'comment.reaction',
        expect.objectContaining({
          emoji: '👍',
          action: 'removed',
        }),
      );
    });
  });
  describe('ALY-15 BR-06: comments on project targets follow the project team and membership', () => {
    const TEAM_A = 'team-a';
    const error = (p: Promise<unknown>) => p.then(() => null, (e) => e);
    const member = (overrides: Partial<ProjectsRequestContext> = {}) => ctx({ teamId: 'team-b', teamIds: ['team-b', TEAM_A], ...overrides });
    const outsider = () => ctx({ teamId: 'team-c', teamIds: ['team-c'] });
    const PROJECT_TARGETS = [
      ActivityEntityType.project,
      ActivityEntityType.epic,
      ActivityEntityType.spec,
      ActivityEntityType.task,
    ] as const;

    type Action = 'update' | 'resolve' | 'unresolve' | 'reaction' | 'delete';
    const run: Record<Action, (c: ProjectsRequestContext) => Promise<unknown>> = {
      update: (c) => service.updateComment(TEST_COMMENT_ID, { content: 'x' }, c),
      resolve: (c) => service.resolveComment(TEST_COMMENT_ID, c),
      unresolve: (c) => service.unresolveComment(TEST_COMMENT_ID, c),
      reaction: (c) => service.toggleReaction(TEST_COMMENT_ID, '👍', c),
      delete: (c) => service.deleteComment(TEST_COMMENT_ID, c),
    };
    /** D-28: the projects action each comment route needs. */
    const REQUIRED: Record<Action, ModuleAction> = {
      update: ModuleAction.update,
      resolve: ModuleAction.update,
      unresolve: ModuleAction.update,
      reaction: ModuleAction.insert,
      delete: ModuleAction.delete,
    };
    const ACTIONS = Object.keys(run) as Action[];
    const noWrites = () => {
      for (const m of ['update', 'setResolution', 'addReaction', 'removeReaction', 'delete', 'create']) {
        expect(repository[m]).not.toHaveBeenCalled();
      }
      expect(eventsService.emitEvent).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      projectTeam = TEAM_A;
      repository.setResolution = jest.fn().mockResolvedValue(createMockComment({ resolved_at: new Date() }));
      repository.update.mockResolvedValue(createMockComment());
      repository.addReaction.mockResolvedValue(createMockComment());
      repository.create.mockResolvedValue(createMockComment({ team_id: TEAM_A }));
    });

    const existingOn = (entity_type: ActivityEntityType, overrides: Record<string, any> = {}) =>
      repository.findById.mockResolvedValue(
        createMockComment({ entity_type, team_id: 'stale-team', resolved_at: null, ...overrides }),
      );

    describe('create (AC-08 / AC-17)', () => {
      const dto = (entity_type: any) => ({ entity_type, entity_id: TEST_ENTITY_ID, content: 'hi' });

      it('AC-08: a comment on a spec of team A sent with X-Team-Id B stores team A and emits comment.created to A', async () => {
        await service.createComment(dto(ActivityEntityType.spec), member());

        expect(tx.spec.findFirst).toHaveBeenCalled();
        expect(repository.create).toHaveBeenCalledWith(
          expect.objectContaining({ team: { connect: { id: TEAM_A } } }),
          tx,
        );
        expect(eventsService.emitEvent).toHaveBeenCalledWith(
          TEST_TENANT_ID,
          TEAM_A,
          'comment.created',
          expect.objectContaining({ entity_type: 'spec', entity_id: TEST_ENTITY_ID }),
        );
        expect(activityEventsService.recordChanges).toHaveBeenCalledWith(expect.objectContaining({ teamId: TEAM_A }));
      });

      it('AC-08: a multi-team caller with no team selected still creates on the project team', async () => {
        await service.createComment(dto(ActivityEntityType.task), member({ teamId: null }));
        expect(repository.create).toHaveBeenCalledWith(
          expect.objectContaining({ team: { connect: { id: TEAM_A } } }),
          tx,
        );
      });

      it.each([
        [ActivityEntityType.epic, 'EPIC_NOT_FOUND'],
        [ActivityEntityType.spec, 'SPEC_NOT_FOUND'],
        [ActivityEntityType.task, 'TASK_NOT_FOUND'],
      ])('AC-08: a missing %s target returns its 404 (%s)', async (type, code) => {
        tx[type].findFirst.mockResolvedValue(null);
        const e = await error(service.createComment(dto(type), member()));
        expect(e.getStatus()).toBe(404);
        expect(e.getResponse()).toMatchObject({ code, details: { id: TEST_ENTITY_ID } });
        noWrites();
      });

      it('a non-member without manage gets the target 404, identical to a missing target', async () => {
        const denied = await error(service.createComment(dto(ActivityEntityType.spec), outsider()));
        tx.spec.findFirst.mockResolvedValue(null);
        const missing = await error(service.createComment(dto(ActivityEntityType.spec), outsider()));
        expect(denied.getStatus()).toBe(404);
        expect(denied.getResponse()).toEqual(missing.getResponse());
        expect(JSON.stringify(denied.getResponse())).not.toContain(TEAM_A);
        noWrites();
      });

      it('a non-member with projects:manage creates on the project team', async () => {
        grant(ModuleAction.insert, ModuleAction.manage);
        await service.createComment(dto(ActivityEntityType.spec), outsider());
        expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ team: { connect: { id: TEAM_A } } }), tx);
      });

      it('a member without projects:insert gets 403 MISSING_PERMISSION', async () => {
        grant(ModuleAction.select, ModuleAction.update, ModuleAction.delete);
        const e = await error(service.createComment(dto(ActivityEntityType.spec), member()));
        expect(e.getStatus()).toBe(403);
        expect(e.getResponse()).toMatchObject({ code: 'MISSING_PERMISSION' });
        noWrites();
      });

      it.each([{ teamId: 'team-b' }, { teamId: null }])(
        'ALY-62 AC-12: a new document comment is a 400 VALIDATION_FAILED (team %o), nothing is written',
        async (team) => {
          const e = await error(service.createComment(dto(ActivityEntityType.document), member(team)));
          expect(e.getStatus()).toBe(400);
          expect(e.getResponse()).toMatchObject({
            code: 'VALIDATION_FAILED',
            details: { fields: [expect.objectContaining({ field: 'entity_type' })] },
          });
          expect(JSON.stringify(e.getResponse())).toContain('epic, spec, task');
          expect(prisma.$transaction).not.toHaveBeenCalled();
          noWrites();
        },
      );
    });

    describe('list (AC-05)', () => {
      const filter = (entity_type: any) => ({ entity_type, entity_id: TEST_ENTITY_ID });
      beforeEach(() => repository.findByEntity.mockResolvedValue([]));

      it.each(PROJECT_TARGETS)('%s: a non-member without manage gets the target 404, identical to a missing target', async (type) => {
        const denied = await error(service.listComments(filter(type), outsider()));
        (type === 'project' ? prisma.project : prisma[type]).findFirst.mockResolvedValue(null);
        const missing = await error(service.listComments(filter(type), outsider()));
        expect(denied.getStatus()).toBe(404);
        expect(denied.getResponse()).toEqual(missing.getResponse());
        expect(repository.findByEntity).not.toHaveBeenCalled();
      });

      it.each(PROJECT_TARGETS)('%s: a member and a manager get the list', async (type) => {
        await expect(service.listComments(filter(type), member())).resolves.toEqual([]);
        grant(ModuleAction.select, ModuleAction.manage);
        await expect(service.listComments(filter(type), outsider())).resolves.toEqual([]);
      });

      it('ALY-62 AC-12: listing document comments is a 400 VALIDATION_FAILED', async () => {
        const e = await error(service.listComments(filter(ActivityEntityType.document), outsider()));
        expect(e.getStatus()).toBe(400);
        expect(e.getResponse()).toMatchObject({ code: 'VALIDATION_FAILED' });
        expect(repository.findByEntity).not.toHaveBeenCalled();
        expect(prisma.project.findFirst).not.toHaveBeenCalled();
      });
    });

    describe('existing comments (AC-16 / AC-27 / D-28)', () => {
      const cases = PROJECT_TARGETS.flatMap((type) => ACTIONS.map((action) => [action, type] as const));

      it.each(cases)('AC-16 %s on a %s comment: a non-member gets COMMENT_NOT_FOUND, identical to a missing comment', async (action, type) => {
        existingOn(type, action === 'unresolve' ? { resolved_at: new Date() } : {});
        const denied = await error(run[action](outsider()));
        repository.findById.mockResolvedValue(null);
        const missing = await error(run[action](outsider()));
        expect(denied.getStatus()).toBe(404);
        expect(missing.getStatus()).toBe(404);
        expect(denied.getResponse()).toEqual(missing.getResponse());
        expect(denied.getResponse()).toMatchObject({ code: 'COMMENT_NOT_FOUND' });
        expect(JSON.stringify(denied.getResponse())).not.toContain(TEAM_A);
        noWrites();
      });

      it.each(ACTIONS)('D-28 %s: a member without the mapped projects action gets 403 MISSING_PERMISSION', async (action) => {
        existingOn(ActivityEntityType.spec, action === 'unresolve' ? { resolved_at: new Date() } : {});
        const all = [ModuleAction.select, ModuleAction.insert, ModuleAction.update, ModuleAction.delete];
        grant(...all.filter((a) => a !== REQUIRED[action]));
        const e = await error(run[action](member()));
        expect(e.getStatus()).toBe(403);
        expect(e.getResponse()).toMatchObject({ code: 'MISSING_PERMISSION', details: { required: [`projects:${REQUIRED[action]}`] } });
        noWrites();
      });

      it('AC-27: resolve on a spec comment — member without projects:update 403, non-member 404, member with update succeeds', async () => {
        existingOn(ActivityEntityType.spec);
        grant(ModuleAction.select, ModuleAction.insert);
        expect((await error(run.resolve(member()))).getStatus()).toBe(403);
        expect((await error(run.resolve(outsider()))).getStatus()).toBe(404);
        grant(ModuleAction.update);
        await run.resolve(member());
        expect(repository.setResolution).toHaveBeenCalledWith(TEST_COMMENT_ID, TEST_TENANT_ID, TEST_USER_ID);
      });

      it.each(ACTIONS)('%s: a non-member with projects:manage is allowed', async (action) => {
        existingOn(ActivityEntityType.task, action === 'unresolve' ? { resolved_at: new Date() } : {});
        grant(REQUIRED[action], ModuleAction.manage);
        await expect(run[action](outsider())).resolves.not.toBeInstanceOf(Error);
      });

      it('the author rule stays on top: a member who is not the author cannot edit or delete', async () => {
        existingOn(ActivityEntityType.spec, { created_by: 'someone-else' });
        expect((await error(run.update(member()))).getResponse()).toMatchObject({ code: 'COMMENT_NOT_AUTHOR' });
        expect((await error(run.delete(member()))).getResponse()).toMatchObject({ code: 'COMMENT_NOT_AUTHOR' });
      });

      it('a comment whose target no longer exists answers COMMENT_NOT_FOUND', async () => {
        existingOn(ActivityEntityType.spec);
        prisma.spec.findFirst.mockResolvedValue(null);
        const e = await error(run.resolve(member()));
        expect(e.getStatus()).toBe(404);
        expect(e.getResponse()).toMatchObject({ code: 'COMMENT_NOT_FOUND', details: { id: TEST_COMMENT_ID } });
      });

      it('events of an existing comment go to the project team', async () => {
        existingOn(ActivityEntityType.spec);
        await run.resolve(member());
        expect(eventsService.emitEvent).toHaveBeenCalledWith(TEST_TENANT_ID, TEAM_A, 'comment.updated', expect.anything());
      });

      it('document comments keep today\'s rules (no membership check)', async () => {
        existingOn(ActivityEntityType.document, { team_id: 'doc-team' });
        await run.resolve(outsider());
        expect(repository.setResolution).toHaveBeenCalled();
        expect(eventsService.emitEvent).toHaveBeenCalledWith(TEST_TENANT_ID, 'doc-team', 'comment.updated', expect.anything());
      });

      it.each(ACTIONS)('ALY-62 BR-07: %s by id still works on an existing document comment (its own team, no project lookup)', async (action) => {
        existingOn(ActivityEntityType.document, { team_id: 'doc-team', ...(action === 'unresolve' ? { resolved_at: new Date() } : {}) });
        await run[action](outsider());
        expect(prisma.project.findFirst).not.toHaveBeenCalled();
        expect(eventsService.emitEvent).toHaveBeenCalledWith(TEST_TENANT_ID, 'doc-team', expect.any(String), expect.anything());
      });
    });
  });
});
