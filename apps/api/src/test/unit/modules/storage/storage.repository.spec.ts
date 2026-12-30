import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../database/prisma.service.js';
import {
  StorageRepository,
  CreateAttachmentData,
} from '../../../../modules/storage/storage.repository.js';

const TEST_TENANT_ID = 'test-tenant-id';

const createMockAttachment = (overrides: Record<string, any> = {}) => ({
  id: 'att-1',
  tenant_id: TEST_TENANT_ID,
  team_id: 'team-1',
  entity_type: 'task',
  entity_id: 'wi-1',
  storage_path: '/uploads/file.png',
  filename: 'file.png',
  mime_type: 'image/png',
  size_bytes: 2048,
  width: null,
  height: null,
  created_by: 'user-1',
  created_at: new Date('2026-01-15T10:00:00Z'),
  updated_at: new Date('2026-01-15T10:00:00Z'),
  ...overrides,
});

describe('StorageRepository', () => {
  let repository: StorageRepository;
  let mockDb: {
    attachment: {
      create: jest.Mock;
      findMany: jest.Mock;
      findFirst: jest.Mock;
      delete: jest.Mock;
      deleteMany: jest.Mock;
    };
    $executeRaw: jest.Mock;
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    mockDb = {
      attachment: {
        create: jest.fn(),
        findMany: jest.fn(),
        findFirst: jest.fn(),
        delete: jest.fn(),
        deleteMany: jest.fn(),
      },
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $transaction: jest.fn(),
    };
    mockDb.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb(mockDb));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StorageRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<StorageRepository>(StorageRepository);
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create an attachment with the provided data', async () => {
      const data: CreateAttachmentData = {
        tenant_id: TEST_TENANT_ID,
        team_id: 'team-1',
        entity_type: 'task',
        entity_id: 'wi-1',
        storage_path: '/uploads/report.pdf',
        filename: 'report.pdf',
        mime_type: 'application/pdf',
        size_bytes: 10240,
        created_by: 'user-1',
      };
      const created = createMockAttachment({
        storage_path: data.storage_path,
        filename: data.filename,
      });
      mockDb.attachment.create.mockResolvedValue(created);

      const assertRoom = jest.fn(async () => expect(mockDb.attachment.create).not.toHaveBeenCalled());
      const result = await repository.create(data, assertRoom);

      expect(result).toEqual(created);
      expect(mockDb.attachment.create).toHaveBeenCalledWith({ data });
      expect(assertRoom).toHaveBeenCalledTimes(1);
      expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
      expect(mockDb.$executeRaw).toHaveBeenCalledTimes(1);
      expect(mockDb.attachment.findFirst).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID, storage_path: data.storage_path },
        select: { id: true },
      });
    });

    it('takes the advisory lock before checking and creating, and refuses an already registered path', async () => {
      const order: string[] = [];
      mockDb.$executeRaw.mockImplementation(async () => {
        order.push('lock');
        return 0;
      });
      mockDb.attachment.findFirst.mockImplementation(async () => {
        order.push('check');
        return { id: 'other' };
      });
      const data: CreateAttachmentData = {
        tenant_id: TEST_TENANT_ID,
        team_id: 'team-1',
        entity_type: 'task',
        entity_id: 'wi-1',
        storage_path: `${TEST_TENANT_ID}/task/wi-1/a.png`,
        filename: 'a.png',
        mime_type: 'image/png',
        size_bytes: 1,
        created_by: 'user-1',
      };

      const assertRoom = jest.fn();
      await expect(repository.create(data, assertRoom)).rejects.toThrow('storage.path_already_registered');
      expect(assertRoom).not.toHaveBeenCalled(); // a duplicate is never a plan refusal, so its object is kept
      expect(order).toEqual(['lock', 'check']);
      expect(mockDb.attachment.create).not.toHaveBeenCalled();
    });
  });

  // ─── findByEntity() ───────────────────────────────────────────────────

  describe('findByEntity()', () => {
    it('should return attachments ordered by created_at desc', async () => {
      const attachments = [
        createMockAttachment({ id: 'att-2' }),
        createMockAttachment({ id: 'att-1' }),
      ];
      mockDb.attachment.findMany.mockResolvedValue(attachments);

      const result = await repository.findByEntity(
        TEST_TENANT_ID,
        'task',
        'wi-1',
      );

      expect(result).toEqual(attachments);
      expect(mockDb.attachment.findMany).toHaveBeenCalledWith({
        where: {
          tenant_id: TEST_TENANT_ID,
          entity_type: 'task',
          entity_id: 'wi-1',
        },
        orderBy: { created_at: 'desc' },
      });
    });
  });

  // ─── findById() ───────────────────────────────────────────────────────

  describe('findById()', () => {
    it('should return an attachment by id and tenantId', async () => {
      const attachment = createMockAttachment();
      mockDb.attachment.findFirst.mockResolvedValue(attachment);

      const result = await repository.findById('att-1', TEST_TENANT_ID);

      expect(result).toEqual(attachment);
      expect(mockDb.attachment.findFirst).toHaveBeenCalledWith({
        where: { id: 'att-1', tenant_id: TEST_TENANT_ID },
      });
    });

    it('should return null when attachment is not found', async () => {
      mockDb.attachment.findFirst.mockResolvedValue(null);

      const result = await repository.findById('nonexistent', TEST_TENANT_ID);

      expect(result).toBeNull();
    });
  });

  // ─── delete() ─────────────────────────────────────────────────────────

  describe('findByStoragePath()', () => {
    it('looks the storage object up scoped to the tenant', async () => {
      const attachment = createMockAttachment();
      mockDb.attachment.findFirst.mockResolvedValue(attachment);

      const result = await repository.findByStoragePath(TEST_TENANT_ID, 'tenant/task/t-1/a.png');

      expect(result).toEqual(attachment);
      expect(mockDb.attachment.findFirst).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID, storage_path: 'tenant/task/t-1/a.png' },
      });
    });
  });

  describe('findRegisteredStoragePaths()', () => {
    it('returns the registered subset, chunked by 500, across tenants', async () => {
      const paths = Array.from({ length: 1001 }, (_, i) => `t/task/e/${i}.png`);
      mockDb.attachment.findMany
        .mockResolvedValueOnce([{ storage_path: paths[0] }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ storage_path: paths[1000] }]);

      const result = await repository.findRegisteredStoragePaths(paths);

      expect(result).toEqual([paths[0], paths[1000]]);
      expect(mockDb.attachment.findMany).toHaveBeenCalledTimes(3);
      expect(mockDb.attachment.findMany.mock.calls[0][0].where).toEqual({ storage_path: { in: paths.slice(0, 500) } });
    });

    it('does not query for an empty list', async () => {
      await expect(repository.findRegisteredStoragePaths([])).resolves.toEqual([]);
      expect(mockDb.attachment.findMany).not.toHaveBeenCalled();
    });
  });

  describe('findOrphanCommentAttachments() / deleteManyByIds()', () => {
    it('queries comment-typed rows without a comment, bounded by the limit', async () => {
      mockDb.$queryRaw.mockResolvedValue([{ id: 'a', tenant_id: 't', storage_path: 'p' }]);
      await expect(repository.findOrphanCommentAttachments(50)).resolves.toEqual([
        { id: 'a', tenant_id: 't', storage_path: 'p' },
      ]);
      const sql = mockDb.$queryRaw.mock.calls[0][0];
      expect(sql.strings.join('?')).toContain("entity_type = 'comment'");
      expect(sql.values).toContain(50);
    });

    it('deletes by ids scoped to the tenant', async () => {
      await repository.deleteManyByIds('t', ['a', 'b']);
      expect(mockDb.attachment.deleteMany).toHaveBeenCalledWith({ where: { tenant_id: 't', id: { in: ['a', 'b'] } } });
      mockDb.attachment.deleteMany.mockClear();
      await repository.deleteManyByIds('t', []);
      expect(mockDb.attachment.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('delete()', () => {
    it('should delete an attachment by id', async () => {
      mockDb.attachment.delete.mockResolvedValue(createMockAttachment());

      await repository.delete('att-1');

      expect(mockDb.attachment.delete).toHaveBeenCalledWith({
        where: { id: 'att-1' },
      });
    });
  });
});
