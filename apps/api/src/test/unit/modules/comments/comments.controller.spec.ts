import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { CommentsController } from '../../../../modules/comments/comments.controller.js';
import { CommentsService } from '../../../../modules/comments/comments.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { TeamScopeGuard } from '../../../../access/permissions/guards/team-scope.guard.js';

describe('CommentsController', () => {
  let controller: CommentsController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', teamIds: ['team-1', 'team-2'] },
  };
  /** The caller's context with every team (ALY-15: project targets authorize by membership). */
  const ctx = { tenantId: 'tenant-1', userId: 'user-1', teamId: 'team-1', teamIds: ['team-1', 'team-2'], source: 'web' };

  beforeEach(async () => {
    service = {
      listComments: jest.fn(),
      createComment: jest.fn(),
      updateComment: jest.fn(),
      deleteComment: jest.fn(),
      toggleReaction: jest.fn(),
      resolveComment: jest.fn(),
      unresolveComment: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CommentsController],
      providers: [
        { provide: CommentsService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(TenantSecurityGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .overrideGuard(TeamScopeGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<CommentsController>(CommentsController);
  });

  describe('list', () => {
    it('should list comments with pagination', async () => {
      const comments = [{ id: 'c-1', content: 'hello' }];
      service.listComments.mockResolvedValue(comments);

      const filter = { entityType: 'task', entityId: 'wi-1', limit: 10, offset: 0 };
      const result = await controller.list(filter as any, mockReq);

      expect(service.listComments).toHaveBeenCalledWith(filter, ctx);
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Comments retrieved successfully',
        data: comments,
        pagination: { limit: 10, offset: 0 },
      });
    });

    it('should use default pagination when not provided', async () => {
      service.listComments.mockResolvedValue([]);

      const result = await controller.list({} as any, mockReq);

      expect(result.pagination).toEqual({ limit: 30, offset: 0 });
    });
  });

  describe('create', () => {
    it('should create a comment', async () => {
      const dto = { content: 'New comment', entityType: 'task', entityId: 'wi-1' };
      const comment = { id: 'c-1', ...dto };
      service.createComment.mockResolvedValue(comment);

      const result = await controller.create(dto as any, mockReq);

      expect(service.createComment).toHaveBeenCalledWith(dto, ctx);
      expect(result).toEqual({
        statusCode: HttpStatus.CREATED,
        message: 'Comment created successfully',
        data: comment,
      });
    });
  });

  describe('update', () => {
    it('should update a comment', async () => {
      const dto = { content: 'Updated content' };
      const updated = { id: 'c-1', content: 'Updated content' };
      service.updateComment.mockResolvedValue(updated);

      const result = await controller.update('c-1', dto as any, mockReq);

      expect(service.updateComment).toHaveBeenCalledWith('c-1', dto, ctx);
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Comment updated successfully',
        data: updated,
      });
    });
  });

  describe('delete', () => {
    it('should delete a comment', async () => {
      service.deleteComment.mockResolvedValue(undefined);

      const result = await controller.delete('c-1', mockReq);

      expect(service.deleteComment).toHaveBeenCalledWith('c-1', ctx);
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Comment deleted successfully',
      });
    });
  });

  describe('toggleReaction', () => {
    it('should toggle a reaction on a comment', async () => {
      const dto = { emoji: '👍' };
      const comment = { id: 'c-1', reactions: { '👍': ['user-1'] } };
      service.toggleReaction.mockResolvedValue(comment);

      const result = await controller.toggleReaction('c-1', dto as any, mockReq);

      expect(service.toggleReaction).toHaveBeenCalledWith('c-1', '👍', ctx);
      expect(result).toEqual({
        statusCode: HttpStatus.OK,
        message: 'Reaction toggled successfully',
        data: comment,
      });
    });
  });

  describe('resolve / unresolve', () => {
    it('resolves a comment', async () => {
      service.resolveComment.mockResolvedValue({ id: 'c1', resolved_by: { id: 'user-1', name: 'U' } });
      const result = await controller.resolve('c1', mockReq);
      expect(service.resolveComment).toHaveBeenCalledWith('c1', ctx);
      expect(result).toMatchObject({ statusCode: HttpStatus.OK, data: { id: 'c1' } });
    });

    it('unresolves a comment', async () => {
      service.unresolveComment.mockResolvedValue({ id: 'c1', resolved_by: null });
      const result = await controller.unresolve('c1', mockReq);
      expect(service.unresolveComment).toHaveBeenCalledWith('c1', ctx);
      expect(result.data).toEqual({ id: 'c1', resolved_by: null });
    });
  });

  describe('permission metadata (projects only)', () => {
    const perms = (handler: keyof CommentsController) =>
      Reflect.getMetadata('permissions', CommentsController.prototype[handler] as any);

    it('guard metadata accepts projects:select', () => {
      expect(perms('list')).toEqual([
        { module: 'projects', action: 'select' },
      ]);
    });

    it('create and reactions accept projects:insert', () => {
      expect(perms('create')).toContainEqual({ module: 'projects', action: 'insert' });
      expect(perms('toggleReaction')).toContainEqual({ module: 'projects', action: 'insert' });
    });

    it('resolve requires update permission', () => {
      for (const handler of ['update', 'resolve', 'unresolve'] as const) {
        expect(perms(handler)).toEqual([
          { module: 'projects', action: 'update' },
        ]);
      }
    });

    it('delete accepts projects:delete (author rule stays in the service)', () => {
      expect(perms('delete')).toEqual([
        { module: 'projects', action: 'delete' },
      ]);
    });
  });
});
