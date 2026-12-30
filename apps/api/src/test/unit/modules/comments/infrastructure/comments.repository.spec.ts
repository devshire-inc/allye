import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { CommentsRepository } from '../../../../../modules/comments/infrastructure/comments.repository.js';

const TEST_TENANT_ID = 'test-tenant-id';
const TEST_USER_ID = 'test-user-id';
const TEST_COMMENT_ID = 'comment-001';

const authorSelect = {
  id: true,
  name: true,
  email: true,
};

const createMockComment = (overrides: Record<string, any> = {}) => ({
  id: TEST_COMMENT_ID,
  content: 'This is a comment',
  entity_type: 'TASK',
  entity_id: 'wi-1',
  tenant_id: TEST_TENANT_ID,
  author_id: TEST_USER_ID,
  mentions: [],
  reactions: {},
  edited_at: null,
  created_at: new Date('2026-01-15T10:00:00Z'),
  updated_at: new Date('2026-01-15T10:00:00Z'),
  author: { id: TEST_USER_ID, name: 'John Doe', email: 'john@example.com' },
  ...overrides,
});

describe('CommentsRepository', () => {
  let repository: CommentsRepository;
  let db: {
    comment: {
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
    $executeRaw: jest.Mock;
  };

  beforeEach(async () => {
    db = {
      comment: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      $executeRaw: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommentsRepository,
        { provide: PrismaService, useValue: db },
      ],
    }).compile();

    repository = module.get<CommentsRepository>(CommentsRepository);
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create a comment with author included', async () => {
      const data = {
        content: 'New comment',
        entity_type: 'TASK',
        entity_id: 'wi-1',
        tenant: { connect: { id: TEST_TENANT_ID } },
        team: { connect: { id: 'team-1' } },
        author: { connect: { id: TEST_USER_ID } },
      } as any;
      const created = createMockComment({ content: 'New comment' });
      db.comment.create.mockResolvedValue(created);

      const result = await repository.create(data);

      expect(result).toEqual(created);
      expect(db.comment.create).toHaveBeenCalledWith({
        data,
        include: {
          author: { select: authorSelect },
          resolver: { select: { id: true, name: true } },
        },
      });
    });
  });

  // ─── findByEntity() ───────────────────────────────────────────────────

  describe('findByEntity()', () => {
    it('should find comments by entity type and id with pagination', async () => {
      const comments = [createMockComment(), createMockComment({ id: 'comment-002' })];
      db.comment.findMany.mockResolvedValue(comments);

      const result = await repository.findByEntity(
        'TASK' as any,
        'wi-1',
        TEST_TENANT_ID,
        { limit: 20, offset: 0 },
      );

      expect(result).toEqual(comments);
      expect(db.comment.findMany).toHaveBeenCalledWith({
        where: {
          entity_type: 'TASK',
          entity_id: 'wi-1',
          tenant_id: TEST_TENANT_ID,
        },
        include: {
          author: { select: authorSelect },
          resolver: { select: { id: true, name: true } },
        },
        orderBy: { created_at: 'desc' },
        take: 20,
        skip: 0,
      });
    });

    it('should apply custom pagination values', async () => {
      db.comment.findMany.mockResolvedValue([]);

      await repository.findByEntity(
        'TASK' as any,
        'wi-1',
        TEST_TENANT_ID,
        { limit: 5, offset: 10 },
      );

      expect(db.comment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 5,
          skip: 10,
        }),
      );
    });
  });

  // ─── findById() ────────────────────────────────────────────────────────

  describe('findById()', () => {
    it('should find a comment by id and tenantId', async () => {
      const comment = createMockComment();
      db.comment.findFirst.mockResolvedValue(comment);

      const result = await repository.findById(TEST_COMMENT_ID, TEST_TENANT_ID);

      expect(result).toEqual(comment);
      expect(db.comment.findFirst).toHaveBeenCalledWith({
        where: {
          id: TEST_COMMENT_ID,
          tenant_id: TEST_TENANT_ID,
        },
        include: {
          author: { select: authorSelect },
          resolver: { select: { id: true, name: true } },
        },
      });
    });

    it('should return null when comment is not found', async () => {
      db.comment.findFirst.mockResolvedValue(null);

      const result = await repository.findById('nonexistent', TEST_TENANT_ID);

      expect(result).toBeNull();
    });
  });

  // ─── update() ──────────────────────────────────────────────────────────

  describe('update()', () => {
    it('should update content, edited_at, and mentions', async () => {
      const editedAt = new Date('2026-01-16T12:00:00Z');
      const updateData = {
        content: 'Updated comment text',
        edited_at: editedAt,
        mentions: [{ userId: 'user-2', name: 'Jane' }],
      };
      const updated = createMockComment({
        content: 'Updated comment text',
        edited_at: editedAt,
      });
      db.comment.update.mockResolvedValue(updated);

      const result = await repository.update(TEST_COMMENT_ID, updateData);

      expect(result).toEqual(updated);
      expect(db.comment.update).toHaveBeenCalledWith({
        where: { id: TEST_COMMENT_ID },
        data: {
          content: 'Updated comment text',
          edited_at: editedAt,
          mentions: [{ userId: 'user-2', name: 'Jane' }],
        },
        include: {
          author: { select: authorSelect },
          resolver: { select: { id: true, name: true } },
        },
      });
    });
  });

  // ─── delete() ──────────────────────────────────────────────────────────

  describe('delete()', () => {
    it('should delete a comment by id', async () => {
      const deleted = createMockComment();
      db.comment.delete.mockResolvedValue(deleted);

      const result = await repository.delete(TEST_COMMENT_ID, TEST_TENANT_ID);

      expect(result).toEqual(deleted);
      expect(db.comment.delete).toHaveBeenCalledWith({
        where: { id: TEST_COMMENT_ID },
      });
    });
  });
});
