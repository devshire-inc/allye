import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { StoragePathAlreadyRegisteredError } from '../../../../modules/storage/storage.repository.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

// A minimal valid 10x20 PNG header (ALY-40.4: registration verifies the stored bytes).
const PNG_10X20 = (() => {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(10, 16);
  b.writeUInt32BE(20, 20);
  b[24] = 8;
  b[25] = 6;
  return b;
})();

// Mock LoggerService static methods
jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

// Mock @supabase/supabase-js
const mockStorage = {
  from: jest.fn(),
};

const mockSupabaseClient = {
  storage: mockStorage,
};

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => mockSupabaseClient),
}));

// Mock crypto
jest.mock('crypto', () => ({
  ...jest.requireActual('crypto'),
  randomUUID: () => '11111111-1111-4111-8111-111111111111',
}));

describe('StorageService', () => {
  let service: StorageService;
  let mockRepository: Record<string, jest.Mock>;
  let mockConfigService: Record<string, jest.Mock>;
  let mockAccess: Record<string, jest.Mock>;

  const tenantId = 'tenant-1';
  const teamId = 'team-1';
  const userId = 'user-1';
  const ctx = { tenantId, userId, teamId, teamIds: [teamId], source: 'web' as const };

  beforeEach(() => {
    mockRepository = {
      create: jest.fn(),
      findByEntity: jest.fn(),
      findById: jest.fn(),
      delete: jest.fn(),
      countOthersWithStoragePath: jest.fn().mockResolvedValue(0),
      findByStoragePath: jest.fn().mockResolvedValue(null),
    };

    mockAccess = {
      resolveTargetProject: jest.fn().mockResolvedValue({ id: 'proj-1', team_id: teamId }),
      assertCanRead: jest.fn().mockResolvedValue(undefined),
      assertCanWrite: jest.fn().mockResolvedValue(undefined),
    };

    mockConfigService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'SUPABASE_URL') return 'https://test.supabase.co';
        if (key === 'SUPABASE_SERVICE_ROLE_KEY') return 'service-key';
        if (key === 'STORAGE_PUBLIC_URL') return undefined;
        return undefined;
      }),
    };

    service = new StorageService(mockConfigService as any, mockRepository as any, mockAccess as any, { assertRoomEarly: jest.fn(), assertRoom: jest.fn() } as any);
  });

  describe('createSignedUploadUrl', () => {
    const validDto = {
      mimeType: 'image/png',
      sizeBytes: 1024,
      entityType: 'task',
      entityId: 'item-1',
    };

    it('should create signed URL for valid request', async () => {
      const fromMock = {
        createSignedUploadUrl: jest.fn().mockResolvedValue({
          data: { signedUrl: 'https://signed-url', token: 'upload-token' },
          error: null,
        }),
      };
      mockStorage.from.mockReturnValue(fromMock);

      const result = await service.createSignedUploadUrl(ctx, validDto as any);
      expect(result.signedUrl).toBe('https://signed-url');
      expect(result.token).toBe('upload-token');
      expect(result.path).toContain(`${tenantId}/task/item-1/11111111-1111-4111-8111-111111111111.png`);
      expect(mockStorage.from).toHaveBeenCalledWith('uploads');
    });

    it('should throw BadRequestException for invalid MIME type', async () => {
      const invalidDto = { ...validDto, mimeType: 'application/pdf' };
      await expect(service.createSignedUploadUrl(ctx, invalidDto as any))
        .rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException for file too large', async () => {
      const largeDto = { ...validDto, sizeBytes: 20 * 1024 * 1024 }; // 20MB
      await expect(service.createSignedUploadUrl(ctx, largeDto as any))
        .rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when supabase returns error', async () => {
      const fromMock = {
        createSignedUploadUrl: jest.fn().mockResolvedValue({
          data: null,
          error: { message: 'Bucket not found' },
        }),
      };
      mockStorage.from.mockReturnValue(fromMock);

      const logSpy = LoggerService.logError as jest.Mock;
      logSpy.mockClear();
      const call = service.createSignedUploadUrl(ctx, validDto as any);
      await expect(call).rejects.toThrow(BadRequestException);
      // The body carries only the i18n key; the provider message is logged, never echoed.
      await expect(call).rejects.toMatchObject({ status: 400, message: 'storage.signing_failed' });
      await call.catch((e: any) => expect(JSON.stringify(e.getResponse())).not.toContain('Bucket not found'));
      expect(logSpy).toHaveBeenCalledWith(
        'Failed to create signed upload URL',
        expect.objectContaining({ error: expect.objectContaining({ message: 'Bucket not found' }) }),
      );
    });

    it('should use correct extension for each MIME type', async () => {
      const fromMock = {
        createSignedUploadUrl: jest.fn().mockResolvedValue({
          data: { signedUrl: 'https://url', token: 'tok' },
          error: null,
        }),
      };
      mockStorage.from.mockReturnValue(fromMock);

      const jpegDto = { ...validDto, mimeType: 'image/jpeg' };
      const result = await service.createSignedUploadUrl(ctx, jpegDto as any);
      expect(result.path).toContain('.jpg');
    });

    // ALY-54 D-06 (amended): the same guard runs on the built upload path before any storage call,
    // for an entityId that reaches the service without the DTO's UUID check.
    it.each([
      ['parent traversal', '../../tenant-2'],
      ['nested traversal', 'a/../../tenant-2/x'],
      ['bare parent segment', '..'],
      ['empty entity id', ''],
      ['percent-encoded slash', 'a%2f..%2ftenant-2'],
      ['backslash', '..\\tenant-2'],
    ])('rejects a crafted entityId (%s) with 403 and no storage call', async (_label, entityId) => {
      const call = service.createSignedUploadUrl(ctx, { ...validDto, entityId } as any);
      await expect(call).rejects.toThrow(ForbiddenException);
      await expect(call).rejects.toThrow('storage.path_outside_tenant');
      expect(mockStorage.from).not.toHaveBeenCalled();
    });
  });

  describe('url form (ALY-219 AC-09)', () => {
    it('no longer exposes a public URL builder', () => {
      expect((service as unknown as Record<string, unknown>).getPublicUrl).toBeUndefined();
    });
  });

  describe('createAttachment', () => {
    it('should create attachment and return the API path as url', async () => {
      const dto = {
        entityType: 'task',
        entityId: 'item-1',
        storagePath: 'tenant-1/task/item-1/11111111-1111-4111-8111-111111111111.png',
        filename: 'photo.png',
        mimeType: 'image/png',
        sizeBytes: 1024,
      };

      const createdAttachment = {
        id: 'att-1',
        ...dto,
      };
      mockRepository.create.mockResolvedValue(createdAttachment);

      const fromMock = {
        info: jest.fn().mockResolvedValue({ data: { size: 1024, contentType: 'image/png' }, error: null }),
        download: jest.fn().mockResolvedValue({ data: new Blob([new Uint8Array(PNG_10X20)]), error: null }),
      };
      mockStorage.from.mockReturnValue(fromMock);

      const result = await service.createAttachment(ctx, dto as any);
      expect(result.url).toBe('/api/storage/att-1');
      expect(mockConfigService.get).not.toHaveBeenCalledWith('STORAGE_PUBLIC_URL');
      expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({
        tenant_id: tenantId,
        team_id: teamId,
        created_by: userId,
      }), expect.any(Function));
    });

    describe('storage path shape and verification (ALY-40.3)', () => {
      const U = '11111111-1111-4111-8111-111111111111';
      const dto = (name: string) => ({
        entityType: 'task',
        entityId: 'item-1',
        storagePath: `tenant-1/task/item-1/${name}`,
        filename: 'photo.png',
        mimeType: 'image/png',
        sizeBytes: 1024,
      });
      const bucketMock = (info: jest.Mock) => {
        const fromMock = {
          info,
          download: jest.fn().mockResolvedValue({ data: new Blob([new Uint8Array(PNG_10X20)]), error: null }),
          remove: jest.fn().mockResolvedValue({ error: null }),
        };
        mockStorage.from.mockReturnValue(fromMock);
        return fromMock;
      };

      it.each([
        ['a non-uuid name', 'a.png'],
        ['a dotted name', `${U}.v2.png`],
        ['an uppercase extension', `${U}.PNG`],
        ['the jpeg extension', `${U}.jpeg`],
        ['an extra segment', `sub/${U}.png`],
      ])('400 storage.path_mismatch for %s, nothing persisted', async (_l, name) => {
        const call = service.createAttachment(ctx, dto(name) as any);
        await expect(call).rejects.toMatchObject({ status: 400, message: 'storage.path_mismatch' });
        expect(mockRepository.create).not.toHaveBeenCalled();
      });

      it('400 storage.path_already_registered when another row owns the path', async () => {
        mockRepository.findByStoragePath.mockResolvedValue({ id: 'other' });
        const call = service.createAttachment(ctx, dto(`${U}.png`) as any);
        await expect(call).rejects.toMatchObject({ status: 400, message: 'storage.path_already_registered' });
        expect(mockRepository.create).not.toHaveBeenCalled();
      });

      it('removes a rejected object (bytes are not an image) and stays a 400 even if remove fails', async () => {
        const fromMock = bucketMock(jest.fn().mockResolvedValue({ data: { size: 5, contentType: 'image/png' }, error: null }));
        fromMock.download.mockResolvedValue({ data: new Blob([Buffer.from('<html>')]), error: null });
        fromMock.remove.mockResolvedValue({ error: { message: 'boom' } });
        await expect(service.createAttachment(ctx, dto(`${U}.png`) as any)).rejects.toMatchObject({
          status: 400,
          message: 'storage.invalid_file_type',
        });
        expect(fromMock.remove).toHaveBeenCalledWith([`tenant-1/task/item-1/${U}.png`]);
        expect(mockRepository.create).not.toHaveBeenCalled();
      });

      it('does not remove a rejected object that another row also references', async () => {
        const fromMock = bucketMock(jest.fn().mockResolvedValue({ data: { size: 5, contentType: 'image/png' }, error: null }));
        fromMock.download.mockResolvedValue({ data: new Blob([Buffer.from('<html>')]), error: null });
        mockRepository.countOthersWithStoragePath.mockResolvedValue(1);
        await expect(service.createAttachment(ctx, dto(`${U}.png`) as any)).rejects.toMatchObject({ status: 400 });
        expect(fromMock.remove).not.toHaveBeenCalled();
      });

      it('rejects an oversized object before downloading it', async () => {
        const fromMock = bucketMock(jest.fn().mockResolvedValue({ data: { size: 10 * 1024 * 1024 + 1, contentType: 'image/png' }, error: null }));
        await expect(service.createAttachment(ctx, dto(`${U}.png`) as any)).rejects.toMatchObject({
          status: 400,
          message: 'storage.file_too_large',
        });
        expect(fromMock.download).not.toHaveBeenCalled();
        expect(fromMock.remove).toHaveBeenCalled();
      });

      it('accepts a path extension that differs from the detected type; persists the detected mime', async () => {
        bucketMock(jest.fn().mockResolvedValue({ data: { size: 33, contentType: 'image/png' }, error: null }));
        mockRepository.create.mockResolvedValue({ id: 'a', storage_path: `tenant-1/task/item-1/${U}.jpg` });
        await expect(service.createAttachment(ctx, dto(`${U}.jpg`) as any)).resolves.toBeDefined();
        expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({ mime_type: 'image/png' }), expect.any(Function));
      });

      it.each(['image/jpeg', 'image/jpg', 'IMAGE/JPG; charset=binary', 'image/webp'])(
        'accepts stored content type %s on PNG bytes and persists the detected image/png',
        async (ct) => {
          bucketMock(jest.fn().mockResolvedValue({ data: { size: 33, contentType: ct }, error: null }));
          mockRepository.create.mockResolvedValue({ id: 'a', storage_path: `tenant-1/task/item-1/${U}.png` });
          await expect(service.createAttachment(ctx, dto(`${U}.png`) as any)).resolves.toBeDefined();
          expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({ mime_type: 'image/png' }), expect.any(Function));
        },
      );

      it.each(['image/svg+xml', 'application/octet-stream', ''])(
        'rejects and removes PNG bytes stored with content type %j',
        async (ct) => {
          const fromMock = bucketMock(jest.fn().mockResolvedValue({ data: { size: 33, contentType: ct }, error: null }));
          await expect(service.createAttachment(ctx, dto(`${U}.png`) as any)).rejects.toMatchObject({
            status: 400,
            message: 'storage.invalid_file_type',
          });
          expect(fromMock.remove).toHaveBeenCalled();
          expect(mockRepository.create).not.toHaveBeenCalled();
        },
      );

      it.each([
        ['text/html', 'text/html'],
        ['a missing content type', undefined],
      ])('rejects and removes PNG bytes stored with %s', async (_l, contentType) => {
        const fromMock = bucketMock(jest.fn().mockResolvedValue({ data: { size: 33, contentType }, error: null }));
        await expect(service.createAttachment(ctx, dto(`${U}.png`) as any)).rejects.toMatchObject({
          status: 400,
          message: 'storage.invalid_file_type',
        });
        expect(fromMock.remove).toHaveBeenCalledWith([`tenant-1/task/item-1/${U}.png`]);
        expect(mockRepository.create).not.toHaveBeenCalled();
      });

      it.each(['image/png', 'IMAGE/PNG', 'image/png; charset=binary'])('accepts a matching content type %s', async (ct) => {
        bucketMock(jest.fn().mockResolvedValue({ data: { size: 33, contentType: ct }, error: null }));
        mockRepository.create.mockResolvedValue({ id: 'a', storage_path: `tenant-1/task/item-1/${U}.png` });
        await expect(service.createAttachment(ctx, dto(`${U}.png`) as any)).resolves.toBeDefined();
        expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({ mime_type: 'image/png' }), expect.any(Function));
      });

      it('maps a lost registration race (repository marker) to storage.path_already_registered', async () => {
        bucketMock(jest.fn().mockResolvedValue({ data: { size: 1, contentType: 'image/png' }, error: null }));
        mockRepository.create.mockRejectedValue(new StoragePathAlreadyRegisteredError());
        await expect(service.createAttachment(ctx, dto(`${U}.png`) as any)).rejects.toMatchObject({
          status: 400,
          message: 'storage.path_already_registered',
        });
      });

      it('503 storage.verification_failed on a non-404 storage error: logged, nothing persisted or removed', async () => {
        const fromMock = bucketMock(
          jest.fn().mockResolvedValue({ data: null, error: { message: 'connection reset', status: 500 } }),
        );
        const logSpy = LoggerService.logError as jest.Mock;
        logSpy.mockClear();
        const call = service.createAttachment(ctx, dto(`${U}.png`) as any);
        await expect(call).rejects.toMatchObject({ status: 503, message: 'storage.verification_failed' });
        expect(logSpy).toHaveBeenCalled();
        expect(mockRepository.create).not.toHaveBeenCalled();
        expect(fromMock.remove).not.toHaveBeenCalled();
      });
    });

    // ALY-54 AC-13, BR-06, D-06: a storagePath not provably under `<tenantId>/` answers 403
    // storage.path_outside_tenant before any repository or storage call.
    describe('storagePath outside the caller tenant (AC-13, D-06)', () => {
      const baseDto = {
        entityType: 'task',
        entityId: 'item-1',
        filename: 'photo.png',
        mimeType: 'image/png',
        sizeBytes: 1024,
      };

      const expectRejectedBeforeAnyCall = async (storagePath: string) => {
        const call = service.createAttachment(ctx, { ...baseDto, storagePath } as any);
        await expect(call).rejects.toThrow(ForbiddenException);
        await expect(call).rejects.toThrow('storage.path_outside_tenant');
        expect(mockRepository.create).not.toHaveBeenCalled();
        expect(mockStorage.from).not.toHaveBeenCalled();
        expect(mockConfigService.get).not.toHaveBeenCalledWith('STORAGE_PUBLIC_URL');
      };

      it('rejects a path of another tenant with 403 and no repository or storage call', async () => {
        await expectRejectedBeforeAnyCall('tenant-2/task/item-1/11111111-1111-4111-8111-111111111111.png');
      });

      it.each([
        ['parent traversal', 'tenant-1/../tenant-2/x.png'],
        ['trailing parent segment', 'tenant-1/task/..'],
        ['current-dir segment', 'tenant-1/./x.png'],
        ['empty segment', 'tenant-1//x.png'],
        ['trailing slash', 'tenant-1/task/'],
        ['percent-encoded dots (lowercase)', 'tenant-1/%2e%2e/tenant-2/x.png'],
        ['percent-encoded dots (uppercase)', 'tenant-1/%2E%2E/tenant-2/x.png'],
        ['percent-encoded slash (lowercase)', 'tenant-1/a%2f..%2ftenant-2/x.png'],
        ['percent-encoded slash (uppercase)', 'tenant-1/a%2F..%2Ftenant-2/x.png'],
        ['backslash traversal', 'tenant-1\\..\\tenant-2\\x.png'],
        ['backslash inside the tenant', 'tenant-1/a\\b.png'],
        ['leading slash', '/tenant-1/x.png'],
        ['NUL control character', 'tenant-1/x\u0000.png'],
        ['newline control character', 'tenant-1/x\n.png'],
        ['DEL control character', 'tenant-1/x\u007f.png'],
        ['tenant prefix without remainder', 'tenant-1/'],
        ['bare tenant id', 'tenant-1'],
        ['tenant id as a prefix of another tenant', 'tenant-10/x.png'],
        ['empty path', ''],
        ['query marker', 'tenant-1/..?x'],
        ['fragment marker', 'tenant-1/..#x'],
        ['percent-encoded backslash', 'tenant-1/..%5ctenant-2%5cx.png'],
        ['double-encoded dots', 'tenant-1/%252e%252e/tenant-2/x.png'],
        ['tab between dots', 'tenant-1/.\t./tenant-2/x.png'],
        ['fullwidth dots', 'tenant-1/．．/x.png'],
        ['semicolon path parameter', 'tenant-1/..;/tenant-2/x.png'],
      ])('rejects %s (%j) with 403 and no repository or storage call', async (_label, storagePath) => {
        await expectRejectedBeforeAnyCall(storagePath);
      });

      it('keeps accepting a server-shaped path under the caller tenant', async () => {
        const storagePath = 'tenant-1/task/item-1/11111111-1111-4111-8111-111111111111.png';
        mockRepository.create.mockResolvedValue({ id: 'att-2', storage_path: storagePath });
        mockStorage.from.mockReturnValue({
          info: jest.fn().mockResolvedValue({ data: { size: 1, contentType: 'image/png' }, error: null }),
          download: jest.fn().mockResolvedValue({ data: new Blob([new Uint8Array(PNG_10X20)]), error: null }),
        });

        const result = await service.createAttachment(ctx, { ...baseDto, storagePath } as any);
        expect(result.url).toBe('/api/storage/att-2');
        expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({
          tenant_id: tenantId,
          storage_path: storagePath,
        }), expect.any(Function));
      });

      it('accepts the path a signed upload of the same tenant returned (round trip)', async () => {
        mockStorage.from.mockReturnValue({
          createSignedUploadUrl: jest.fn().mockResolvedValue({
            data: { signedUrl: 'https://signed-url', token: 'upload-token' },
            error: null,
          }),
          info: jest.fn().mockResolvedValue({ data: { size: 1, contentType: 'image/png' }, error: null }),
          download: jest.fn().mockResolvedValue({ data: new Blob([new Uint8Array(PNG_10X20)]), error: null }),
        });
        const { path } = await service.createSignedUploadUrl(
          ctx,
          {
            entityType: 'task',
            entityId: '3f2b8c1e-7d4a-4b6e-9c2f-1a2b3c4d5e6f',
            filename: 'photo.png',
            mimeType: 'image/png',
            sizeBytes: 1024,
          } as any,
        );
        mockRepository.create.mockResolvedValue({ id: 'att-3', storage_path: path });

        await expect(
          service.createAttachment(ctx, {
            ...baseDto,
            entityId: '3f2b8c1e-7d4a-4b6e-9c2f-1a2b3c4d5e6f',
            storagePath: path,
          } as any),
        ).resolves.toEqual(expect.objectContaining({ id: 'att-3' }));
        expect(mockRepository.create).toHaveBeenCalledWith(expect.objectContaining({ storage_path: path }), expect.any(Function));
      });

      it.each(['en-US', 'es-ES', 'pt-BR'])('the %s locale translates storage.path_outside_tenant', (locale) => {
        const json = JSON.parse(
          readFileSync(join(__dirname, '../../../../i18n/locales', `${locale}.json`), 'utf8'),
        ) as { storage?: Record<string, unknown> };
        expect(typeof json.storage?.path_outside_tenant).toBe('string');
        expect((json.storage?.path_outside_tenant as string).trim()).not.toBe('');
      });
    });
  });

  describe('listAttachments', () => {
    it('should list attachments with API path urls', async () => {
      const attachments = [
        { id: 'att-1', storage_path: 'tenant-1/task/item-1/path1.png' },
        { id: 'att-2', storage_path: 'tenant-1/task/item-1/path2.png' },
      ];
      mockRepository.findByEntity.mockResolvedValue(attachments);

      const result = await service.listAttachments(ctx, 'task', 'item-1');
      expect(result).toHaveLength(2);
      expect(result[0].url).toBe('/api/storage/att-1');
      expect(result[1].url).toBe('/api/storage/att-2');
    });

    // ALY-54 D-06: a stored row whose path fails the tenant guard is kept with url null,
    // and no URL is built for it (AC-09: no bucket URL, no STORAGE_PUBLIC_URL read).
    it('keeps a row whose stored path is outside the caller tenant with url null and builds no URL for it', async () => {
      const validPath = 'tenant-1/task/item-1/ok.png';
      mockRepository.findByEntity.mockResolvedValue([
        { id: 'att-1', storage_path: validPath },
        { id: 'att-2', storage_path: 'tenant-2/task/x/f.png' },
        { id: 'att-3', storage_path: 'path/file.png' },
      ]);
      mockStorage.from.mockClear();

      const result = await service.listAttachments(ctx, 'task', 'item-1');
      expect(result.map((a) => [a.id, a.storage_path, a.url])).toEqual([
        ['att-1', validPath, '/api/storage/att-1'],
        ['att-2', 'tenant-2/task/x/f.png', null],
        ['att-3', 'path/file.png', null],
      ]);
      expect(mockStorage.from).not.toHaveBeenCalled();
      expect(mockConfigService.get).not.toHaveBeenCalledWith('STORAGE_PUBLIC_URL');
    });
  });

  describe('deleteAttachment', () => {
    it('should delete from storage and database', async () => {
      const attachment = { id: 'att-1', entity_type: 'task', entity_id: 'item-1', created_by: userId, storage_path: 'tenant-1/task/item-1/file.png' };
      mockRepository.findById.mockResolvedValue(attachment);

      const fromMock = {
        remove: jest.fn().mockResolvedValue({ error: null }),
      };
      mockStorage.from.mockReturnValue(fromMock);
      mockRepository.delete.mockResolvedValue(undefined);

      await service.deleteAttachment(ctx, 'att-1');
      expect(fromMock.remove).toHaveBeenCalledWith(['tenant-1/task/item-1/file.png']);
      expect(mockRepository.delete).toHaveBeenCalledWith('att-1');
    });

    it('keeps the storage object when another attachment row shares it (migration copies)', async () => {
      mockRepository.findById.mockResolvedValue({ id: 'att-1', entity_type: 'task', entity_id: 'item-1', created_by: userId, storage_path: 'tenant-1/task/item-1/file.png' });
      mockRepository.countOthersWithStoragePath.mockResolvedValue(1);
      const fromMock = { remove: jest.fn() };
      mockStorage.from.mockReturnValue(fromMock);

      await service.deleteAttachment(ctx, 'att-1');
      expect(mockRepository.countOthersWithStoragePath).toHaveBeenCalledWith('tenant-1/task/item-1/file.png', 'att-1');
      expect(fromMock.remove).not.toHaveBeenCalled();
      expect(mockRepository.delete).toHaveBeenCalledWith('att-1');
    });

    // ALY-54 D-06 (amended): a stored row whose storage_path is not under the caller tenant is
    // refused before any storage call; nothing is removed or deleted.
    it.each([
      ['another tenant', 'tenant-2/task/item-1/file.png'],
      ['traversal out of the tenant', 'tenant-1/../tenant-2/file.png'],
      ['legacy path without tenant prefix', 'path/file.png'],
    ])('refuses to delete a row whose stored path is outside the caller tenant (%s)', async (_label, storagePath) => {
      mockRepository.findById.mockResolvedValue({ id: 'att-1', entity_type: 'task', entity_id: 'item-1', created_by: userId, storage_path: storagePath });
      const fromMock = { remove: jest.fn().mockResolvedValue({ error: null }) };
      mockStorage.from.mockReturnValue(fromMock);

      const call = service.deleteAttachment(ctx, 'att-1');
      await expect(call).rejects.toThrow(ForbiddenException);
      await expect(call).rejects.toThrow('storage.path_outside_tenant');
      expect(mockStorage.from).not.toHaveBeenCalled();
      expect(fromMock.remove).not.toHaveBeenCalled();
      expect(mockRepository.countOthersWithStoragePath).not.toHaveBeenCalled();
      expect(mockRepository.delete).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when attachment not found', async () => {
      mockRepository.findById.mockResolvedValue(null);
      await expect(service.deleteAttachment(ctx, 'att-1'))
        .rejects.toThrow(NotFoundException);
    });

    it('should still delete from database even if storage delete fails', async () => {
      const attachment = { id: 'att-1', entity_type: 'task', entity_id: 'item-1', created_by: userId, storage_path: 'tenant-1/task/item-1/file.png' };
      mockRepository.findById.mockResolvedValue(attachment);

      const fromMock = {
        remove: jest.fn().mockResolvedValue({ error: { message: 'Storage error' } }),
      };
      mockStorage.from.mockReturnValue(fromMock);
      mockRepository.delete.mockResolvedValue(undefined);

      await service.deleteAttachment(ctx, 'att-1');
      expect(LoggerService.logError).toHaveBeenCalled();
      expect(mockRepository.delete).toHaveBeenCalledWith('att-1');
    });
  });

  // ALY-40.2 correction round 2: action, comment 404 leak, unresolvable legacy rows.
  describe('authorization details', () => {
    const bucket = () => {
      const fromMock = {
        remove: jest.fn().mockResolvedValue({ error: null }),
        info: jest.fn().mockResolvedValue({ data: { size: 1, contentType: 'image/png' }, error: null }),
        download: jest.fn().mockResolvedValue({ data: new Blob([new Uint8Array(PNG_10X20)]), error: null }),
        createSignedUploadUrl: jest.fn().mockResolvedValue({ data: { signedUrl: 's', token: 't' }, error: null }),
      };
      mockStorage.from.mockReturnValue(fromMock);
      return fromMock;
    };
    const signDto = { entityType: 'task', entityId: '3f2b8c1e-7d4a-4b6e-9c2f-1a2b3c4d5e6f', filename: 'a.png', mimeType: 'image/png', sizeBytes: 10 };

    it('signing and registering authorize with the insert action', async () => {
      bucket();
      mockRepository.create.mockResolvedValue({ id: 'a', storage_path: 'tenant-1/task/x/11111111-1111-4111-8111-111111111111.png' });
      await service.createSignedUploadUrl(ctx, signDto as any);
      expect(mockAccess.assertCanWrite).toHaveBeenLastCalledWith(ctx, expect.anything(), expect.anything(), 'insert');
      mockAccess.assertCanWrite.mockClear();
      await service.createAttachment(ctx, {
        storagePath: 'tenant-1/task/x/11111111-1111-4111-8111-111111111111.png', entityType: 'task', entityId: 'x', filename: 'a.png', mimeType: 'image/png', sizeBytes: 1,
      } as any);
      expect(mockAccess.assertCanWrite).toHaveBeenLastCalledWith(ctx, expect.anything(), expect.anything(), 'insert');
    });

    it('a non-creator delete authorizes with the update action', async () => {
      bucket();
      mockRepository.findById.mockResolvedValue({ id: 'att-1', entity_type: 'task', entity_id: 'i', created_by: 'other', team_id: teamId, storage_path: 'tenant-1/task/i/f.png' });
      await service.deleteAttachment(ctx, 'att-1');
      expect(mockAccess.assertCanWrite).toHaveBeenCalledWith(ctx, expect.anything(), expect.anything(), 'update');
    });

    it('a denied comment target 404 never carries the parent id or type', async () => {
      mockRepository.findCommentEntity = jest.fn().mockResolvedValue({ entity_type: 'spec', entity_id: 'parent-spec-77' });
      mockAccess.resolveTargetProject.mockRejectedValue(new NotFoundException('spec parent-spec-77 not found'));
      const err: any = await service
        .listAttachments(ctx, 'comment', 'c-1')
        .then(() => null, (e: unknown) => e);
      expect(err.getStatus()).toBe(404);
      expect(err.message).toBe('storage.entity_not_found');
      expect(JSON.stringify(err.getResponse())).not.toContain('parent-spec-77');
    });

    it('a comment read denial reports the comment, not its parent', async () => {
      mockRepository.findCommentEntity = jest.fn().mockResolvedValue({ entity_type: 'spec', entity_id: 'parent-spec-77' });
      mockRepository.findByEntity.mockResolvedValue([]);
      await service.listAttachments(ctx, 'comment', 'c-1');
      expect(mockAccess.assertCanRead).toHaveBeenCalledWith(ctx, expect.anything(), { entity: 'comment', idOrKey: 'c-1' });
    });

    describe('delete of a row whose entity cannot be resolved', () => {
      beforeEach(() => {
        mockRepository.anyTeamDeleted = jest.fn().mockResolvedValue(false);
      });
      const legacy = (over: Record<string, unknown> = {}) => ({
        id: 'att-1', entity_type: 'document', entity_id: 'd-1', created_by: userId, team_id: 'other-team',
        storage_path: 'tenant-1/document/d-1/f.png', ...over,
      });

      it('lets the creator of a legacy row delete it', async () => {
        const fromMock = bucket();
        mockRepository.findById.mockResolvedValue(legacy());
        await service.deleteAttachment(ctx, 'att-1');
        expect(mockAccess.resolveTargetProject).not.toHaveBeenCalled();
        expect(fromMock.remove).toHaveBeenCalled();
        expect(mockRepository.delete).toHaveBeenCalledWith('att-1');
      });

      it('lets a member of the row team delete it', async () => {
        bucket();
        mockRepository.findById.mockResolvedValue(legacy({ created_by: 'someone', team_id: teamId }));
        await service.deleteAttachment(ctx, 'att-1');
        expect(mockRepository.delete).toHaveBeenCalledWith('att-1');
      });

      it('refuses a user from another team who is not the creator (404)', async () => {
        const fromMock = bucket();
        mockRepository.findById.mockResolvedValue(legacy({ created_by: 'someone' }));
        await expect(service.deleteAttachment(ctx, 'att-1')).rejects.toMatchObject({ status: 404 });
        expect(fromMock.remove).not.toHaveBeenCalled();
        expect(mockRepository.delete).not.toHaveBeenCalled();
      });
    });
  });

  describe('deleteAttachmentsForEntity (ALY-40.7)', () => {
    const rows = [
      { id: 'a', storage_path: 'tenant-1/comment/c-1/a.png' },
      { id: 'b', storage_path: 'tenant-1/comment/c-1/b.png' },
      { id: 'c', storage_path: 'tenant-1/comment/c-1/b.png' }, // same object as b
      { id: 'd', storage_path: 'tenant-2/comment/c-1/d.png' }, // outside the tenant: never removed
    ];
    const fromMock = () => {
      const m = { remove: jest.fn().mockResolvedValue({ error: null }) };
      mockStorage.from.mockReturnValue(m);
      return m;
    };

    it('lists once, counts per distinct path and removes the unshared objects in one call', async () => {
      const bucketMock = fromMock();
      mockRepository.findByEntity.mockResolvedValue(rows);
      mockRepository.delete.mockResolvedValue(undefined);
      mockRepository.countOthersWithStoragePath.mockImplementation(async (p: string) => (p.endsWith('/a.png') ? 1 : 0));

      await service.deleteAttachmentsForEntity('tenant-1', 'comment', 'c-1');

      expect(mockRepository.findByEntity).toHaveBeenCalledTimes(1);
      expect(mockRepository.delete).toHaveBeenCalledTimes(4);
      expect(mockRepository.countOthersWithStoragePath).toHaveBeenCalledTimes(2); // a.png and b.png
      expect(bucketMock.remove).toHaveBeenCalledTimes(1);
      expect(bucketMock.remove).toHaveBeenCalledWith(['tenant-1/comment/c-1/b.png']);
    });

    it('isolates failures: a failing row does not stop the others and nothing throws', async () => {
      const bucketMock = fromMock();
      mockRepository.findByEntity.mockResolvedValue(rows.slice(0, 2));
      mockRepository.delete.mockRejectedValueOnce(new Error('db')).mockResolvedValue(undefined);
      mockRepository.countOthersWithStoragePath.mockResolvedValue(0);

      await expect(service.deleteAttachmentsForEntity('tenant-1', 'comment', 'c-1')).resolves.toBeUndefined();

      expect(mockRepository.delete).toHaveBeenCalledTimes(2);
      expect(bucketMock.remove).toHaveBeenCalledWith(['tenant-1/comment/c-1/b.png']);
    });

    it('does not throw when the bucket removal fails', async () => {
      const bucketMock = fromMock();
      bucketMock.remove.mockResolvedValue({ error: { message: 'boom' } });
      mockRepository.findByEntity.mockResolvedValue(rows.slice(0, 1));
      mockRepository.delete.mockResolvedValue(undefined);
      mockRepository.countOthersWithStoragePath.mockResolvedValue(0);

      await expect(service.deleteAttachmentsForEntity('tenant-1', 'comment', 'c-1')).resolves.toBeUndefined();
    });
  });
  describe('removeTenantObjects (ALY-245.4, AC-07)', () => {
    const T = '11111111-1111-4111-8111-aaaaaaaaaaaa';
    const file = (name: string) => ({ name, id: `id-${name}` });
    const folder = (name: string) => ({ name, id: null });

    function bucketsFake(tree: Record<string, any[]>, removeResult: any = { error: null }) {
      const removed: Record<string, string[]> = {};
      mockStorage.from.mockImplementation((bucket: string) => ({
        list: jest.fn(async (prefix: string, opts: { limit: number; offset: number }) => ({
          data: (tree[`${bucket}:${prefix}`] ?? []).slice(opts.offset, opts.offset + opts.limit),
          error: null,
        })),
        remove: jest.fn(async (paths: string[]) => {
          (removed[bucket] ??= []).push(...paths);
          return removeResult;
        }),
      }));
      return removed;
    }

    it('walks tenant/entityType/entityId/file with pagination and removes in batches in both buckets', async () => {
      const many = Array.from({ length: 150 }, (_, i) => file(`f${i}.png`));
      const removed = bucketsFake({
        [`uploads:${T}`]: [folder('task')],
        [`uploads:${T}/task`]: [folder('e1')],
        [`uploads:${T}/task/e1`]: many,
        [`kb-attachments:kb/${T}`]: [folder('p1')],
        [`kb-attachments:kb/${T}/p1`]: [folder('ready')],
        [`kb-attachments:kb/${T}/p1/ready`]: [file('a1')],
      });
      const result = await service.removeTenantObjects(T);
      expect(removed['uploads']).toHaveLength(150);
      expect(removed['uploads'][0]).toBe(`${T}/task/e1/f0.png`);
      expect(removed['kb-attachments']).toEqual([`kb/${T}/p1/ready/a1`]);
      expect(result).toEqual({ removed: 151, failedBuckets: 0 });
      const removeCalls = mockStorage.from.mock.results.flatMap((r: any) => r.value.remove.mock.calls);
      expect(removeCalls.map((c: any[]) => c[0].length).sort((a: number, b: number) => a - b)).toEqual([1, 50, 100]);
    });

    it('is idempotent: an empty tenant removes nothing and reports zero', async () => {
      const removed = bucketsFake({});
      await expect(service.removeTenantObjects(T)).resolves.toEqual({ removed: 0, failedBuckets: 0 });
      expect(removed).toEqual({});
    });

    it('never throws: a failing removal is counted and the other bucket still runs', async () => {
      bucketsFake({ [`uploads:${T}`]: [file('x.png')], [`kb-attachments:kb/${T}`]: [file('y')] }, { error: { message: 'boom' } });
      await expect(service.removeTenantObjects(T)).resolves.toEqual({ removed: 0, failedBuckets: 2 });
    });

    it.each(['', 'a', '..', '../x', 'abc/def', '11111111-1111-4111-8111-aaaaaaaaaaaa/', ' ', '*'])(
      'refuses the unsafe tenant id %p without any storage call',
      async (bad) => {
        mockStorage.from.mockClear();
        await expect(service.removeTenantObjects(bad)).resolves.toEqual({ removed: 0, failedBuckets: 0 });
        expect(mockStorage.from).not.toHaveBeenCalled();
      },
    );
  });

  describe('signDownloadUrl (ALY-245.6, AC-16)', () => {
    it('signs in the uploads bucket or the KB bucket with the TTL it is given', async () => {
      const createSignedUrl = jest.fn().mockResolvedValue({ data: { signedUrl: 'https://signed.invalid/x' }, error: null });
      mockStorage.from.mockReturnValue({ createSignedUrl });
      await expect(service.signDownloadUrl('uploads', 't/a/b/f.png', 60)).resolves.toBe('https://signed.invalid/x');
      await service.signDownloadUrl('kb', 'kb/t/p/ready/a', 60);
      expect(mockStorage.from.mock.calls.map((c: unknown[]) => c[0])).toEqual(['uploads', 'kb-attachments']);
      expect(createSignedUrl).toHaveBeenNthCalledWith(1, 't/a/b/f.png', 60);
      expect(createSignedUrl).toHaveBeenNthCalledWith(2, 'kb/t/p/ready/a', 60);
    });

    it('returns null on an error, an empty answer or a throw', async () => {
      for (const answer of [{ data: null, error: { message: 'x' } }, { data: { signedUrl: '' }, error: null }]) {
        mockStorage.from.mockReturnValue({ createSignedUrl: jest.fn().mockResolvedValue(answer) });
        await expect(service.signDownloadUrl('uploads', 'p', 60)).resolves.toBeNull();
      }
      mockStorage.from.mockReturnValue({ createSignedUrl: jest.fn().mockRejectedValue(new Error('net')) });
      await expect(service.signDownloadUrl('uploads', 'p', 60)).resolves.toBeNull();
    });
  });
});
