/**
 * ALY-40.1 — red tests for entity authorization on attachments (NFR-01: public seam =
 * StorageService, mocked Supabase storage client + mocked ProjectAccessService).
 *
 * Contract (implemented by ALY-40.2+):
 *   new StorageService(config, repository, projectAccess)
 *   createSignedUploadUrl(ctx, dto) / createAttachment(ctx, dto) / listAttachments(ctx, type, id)
 *   deleteAttachment(ctx, id) / deleteAttachmentsForEntity(tenantId, type, id)
 * The service is built through `build()` with `any` casts so the suite compiles against the legacy
 * signatures and fails on assertions.
 *
 * ACs: AC-01 sign/create/list/delete authz; AC-02 foreign-tenant path 403 + path/entity mismatch 400;
 * AC-03 object missing 400; AC-04 bytes/size; AC-05 non-creator delete; AC-06 filename;
 * AC-08 cascade; AC-10 dims; AC-11 valid upload. (AC-07 rate limit: controller spec; AC-09 cleanup spec.)
 * Where the spec names no i18n key only the HTTP status is asserted.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

const mockStorage = { from: jest.fn() };
jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({ storage: mockStorage })),
}));
jest.mock('crypto', () => ({
  ...jest.requireActual('crypto'),
  randomUUID: () => '11111111-1111-4111-8111-111111111111',
}));

const TENANT = 'tenant-1';
const USER = 'user-1';
const PROJECT_TEAM = 'team-of-project';
const ctx = { tenantId: TENANT, userId: USER, teamId: 'team-1', teamIds: ['team-1'], source: 'web' as const };
const MB10 = 10 * 1024 * 1024;

function pad(head: Buffer, total: number): Buffer {
  return total > head.length ? Buffer.concat([head, Buffer.alloc(total - head.length)]) : head;
}
function pngBytes(width: number, height: number, total = 33): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = 6;
  return pad(b, total);
}
function gifBytes(width: number, height: number): Buffer {
  const b = Buffer.alloc(13);
  b.write('GIF89a', 0, 'ascii');
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}
function jpegBytes(width: number, height: number): Buffer {
  const app = Buffer.from([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app, sof, Buffer.from([0xff, 0xd9])]);
}
function webpBytes(width: number, height: number): Buffer {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0);
  b.writeUInt32LE(22, 4);
  b.write('WEBP', 8);
  b.write('VP8X', 12);
  b.writeUInt32LE(10, 16);
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}
const toBlob = (buf: Buffer) => new Blob([new Uint8Array(buf)]);

describe('StorageService entity authorization (ALY-40)', () => {
  let service: any;
  let repo: Record<string, jest.Mock>;
  let access: Record<string, jest.Mock>;
  let bucket: Record<string, jest.Mock>;

  const build = () => {
    const config = {
      get: jest.fn((key: string) =>
        key === 'SUPABASE_URL' ? 'https://test.supabase.co' : key === 'SUPABASE_SERVICE_ROLE_KEY' ? 'k' : undefined,
      ),
    };
    return new (StorageService as any)(config, repo, access, { assertRoomEarly: jest.fn(), assertRoom: jest.fn() });
  };

  const setObject = (buf: Buffer, size = buf.length) => {
    const contentType =
      buf[0] === 0xff ? 'image/jpeg' : buf[0] === 0x47 ? 'image/gif' : buf[0] === 0x52 ? 'image/webp' : 'image/png';
    bucket.info.mockResolvedValue({ data: { size, contentType }, error: null });
    bucket.download.mockResolvedValue({ data: toBlob(buf), error: null });
  };

  const PATH = `${TENANT}/task/item-1/11111111-1111-4111-8111-111111111111.png`;
  const attachmentDto = (over: Record<string, unknown> = {}) => ({
    storagePath: PATH,
    entityType: 'task',
    entityId: 'item-1',
    filename: 'photo.png',
    mimeType: 'image/png',
    sizeBytes: 33,
    width: 10,
    height: 20,
    ...over,
  });
  const persisted = () => repo.create.mock.calls[0][0] as Record<string, any>;

  beforeEach(() => {
    repo = {
      create: jest.fn().mockImplementation(async (d: any) => ({ id: 'att-1', ...d })),
      findByEntity: jest.fn().mockResolvedValue([]),
      findById: jest.fn(),
      delete: jest.fn().mockResolvedValue(undefined),
      countOthersWithStoragePath: jest.fn().mockResolvedValue(0),
      findByStoragePath: jest.fn().mockResolvedValue(null),
      existsByStoragePath: jest.fn().mockResolvedValue(false),
      findCommentEntity: jest.fn(),
    };
    access = {
      resolveTargetProject: jest.fn().mockResolvedValue({ id: 'proj-1', team_id: PROJECT_TEAM }),
      assertCanRead: jest.fn().mockResolvedValue(undefined),
      assertCanWrite: jest.fn().mockResolvedValue(undefined),
    };
    bucket = {
      createSignedUploadUrl: jest.fn().mockResolvedValue({ data: { signedUrl: 'https://signed', token: 'tok' }, error: null }),
      info: jest.fn(),
      download: jest.fn(),
      list: jest.fn().mockResolvedValue({ data: [], error: null }),
      remove: jest.fn().mockResolvedValue({ data: [], error: null }),
    };
    mockStorage.from.mockReturnValue(bucket);
    service = build();
  });

  // ------------------------------------------------------------ signing
  describe('createSignedUploadUrl', () => {
    const dto = { mimeType: 'image/png', sizeBytes: 1024, entityType: 'task', entityId: 'item-1' };

    it('AC-11: a valid request is authorized on the entity project and signed under the tenant/entity path', async () => {
      const result = await service.createSignedUploadUrl(ctx, dto);
      expect(access.resolveTargetProject).toHaveBeenCalledWith(ctx, 'task', 'item-1');
      expect(access.assertCanWrite).toHaveBeenCalled();
      expect(result.path).toBe(PATH);
      expect(result.signedUrl).toBe('https://signed');
    });

    it('AC-01: 404 for an entity that does not exist, nothing signed', async () => {
      access.resolveTargetProject.mockRejectedValue(new NotFoundException('task not found'));
      await expect(service.createSignedUploadUrl(ctx, dto)).rejects.toMatchObject({ status: 404 });
      expect(access.resolveTargetProject).toHaveBeenCalled();
      expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
    });

    it('AC-01: 403 when the caller has no write access to the entity, nothing signed', async () => {
      access.assertCanWrite.mockRejectedValue(new ForbiddenException('MISSING_PERMISSION'));
      await expect(service.createSignedUploadUrl(ctx, dto)).rejects.toMatchObject({ status: 403 });
      expect(access.assertCanWrite).toHaveBeenCalled();
      expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
    });

    it('AC-01: a comment attachment resolves through the comment row entity', async () => {
      repo.findCommentEntity.mockResolvedValue({ entity_type: 'spec', entity_id: 'spec-9' });
      await service.createSignedUploadUrl(ctx, { ...dto, entityType: 'comment', entityId: 'c-1' });
      expect(repo.findCommentEntity).toHaveBeenCalledWith(TENANT, 'c-1');
      expect(access.resolveTargetProject).toHaveBeenCalledWith(ctx, 'spec', 'spec-9');
    });

    it('AC-01: 404 for a comment that does not exist, nothing signed', async () => {
      repo.findCommentEntity.mockResolvedValue(null);
      await expect(
        service.createSignedUploadUrl(ctx, { ...dto, entityType: 'comment', entityId: 'nope' }),
      ).rejects.toMatchObject({ status: 404 });
      expect(repo.findCommentEntity).toHaveBeenCalledWith(TENANT, 'nope');
      expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
    });

    it.each(['image/svg+xml', 'text/html', 'application/octet-stream'])(
      'AC-04: declaring %s at signing is a 400 while a png signs',
      async (mimeType) => {
        await expect(service.createSignedUploadUrl(ctx, dto)).resolves.toBeDefined();
        bucket.createSignedUploadUrl.mockClear();
        await expect(service.createSignedUploadUrl(ctx, { ...dto, mimeType })).rejects.toMatchObject({ status: 400 });
        expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
      },
    );

    it('AC-04: declaring more than 10MB at signing is a 400 while the limit itself signs', async () => {
      await expect(service.createSignedUploadUrl(ctx, { ...dto, sizeBytes: MB10 })).resolves.toBeDefined();
      await expect(service.createSignedUploadUrl(ctx, { ...dto, sizeBytes: MB10 + 1 })).rejects.toMatchObject({
        status: 400,
      });
    });
  });

  // ------------------------------------------------------------ create
  describe('createAttachment', () => {
    it('AC-11: a valid upload persists with the project team, creator and a public url', async () => {
      setObject(pngBytes(10, 20));
      const result = await service.createAttachment(ctx, attachmentDto());
      expect(access.assertCanWrite).toHaveBeenCalled();
      expect(persisted()).toMatchObject({
        tenant_id: TENANT,
        team_id: PROJECT_TEAM,
        entity_type: 'task',
        entity_id: 'item-1',
        storage_path: PATH,
        created_by: USER,
      });
      expect(result.url).toBe('/api/storage/att-1');
    });

    it('AC-01: 404 for a missing entity, nothing persisted, nothing removed', async () => {
      access.resolveTargetProject.mockRejectedValue(new NotFoundException('task not found'));
      await expect(service.createAttachment(ctx, attachmentDto())).rejects.toMatchObject({ status: 404 });
      expect(access.resolveTargetProject).toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
    });

    it('AC-01: 403 without write access, nothing persisted', async () => {
      access.assertCanWrite.mockRejectedValue(new ForbiddenException('MISSING_PERMISSION'));
      await expect(service.createAttachment(ctx, attachmentDto())).rejects.toMatchObject({ status: 403 });
      expect(access.assertCanWrite).toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    // AC-02 foreign tenant: D-04 hypothesis not reproduced, already fixed by ALY-54.8 -> guards.
    it.each([
      ['another tenant prefix', 'tenant-2/task/item-1/11111111-1111-4111-8111-111111111111.png'],
      ['traversal to another tenant', `${TENANT}/../tenant-2/task/item-1/x.png`],
      ['traversal inside the tenant prefix', `${TENANT}/task/item-1/../../tenant-2/x.png`],
      ['encoded traversal', `${TENANT}/task/item-1/%2e%2e/x.png`],
      ['backslash separators', `${TENANT}\\task\\item-1\\x.png`],
      ['absolute path', `/${TENANT}/task/item-1/x.png`],
    ])('AC-02 guard (already fixed): 403 storage.path_outside_tenant for %s', async (_n, storagePath) => {
      setObject(pngBytes(10, 20));
      await expect(service.createAttachment(ctx, attachmentDto({ storagePath }))).rejects.toMatchObject({
        status: 403,
        message: 'storage.path_outside_tenant',
      });
      expect(repo.create).not.toHaveBeenCalled();
      expect(bucket.download).not.toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
    });

    // ALY-97 AC-03 / D-03: tenant-prefix pinning for the `uploads` bucket (assertUnderTenantPrefix).
    const UUID_PNG = '11111111-1111-4111-8111-111111111111.png';
    const dto = { mimeType: 'image/png', sizeBytes: 1024, entityType: 'task', entityId: 'item-1' };
    it.each([
      ['a tenant id that merely starts with the caller tenant id (prefix collision)', `${TENANT}0/task/item-1/${UUID_PNG}`],
      ['a tenant id that extends the caller tenant id after a dash', `${TENANT}-evil/task/item-1/${UUID_PNG}`],
      ['a tenant id that is a prefix of the caller tenant id', `tenant/task/item-1/${UUID_PNG}`],
      ['a doubled slash after the tenant', `${TENANT}//task/item-1/${UUID_PNG}`],
      ['a doubled slash inside the path', `${TENANT}/task//item-1/${UUID_PNG}`],
      ['a doubled leading slash', `//${TENANT}/task/item-1/${UUID_PNG}`],
      ['a trailing slash', `${TENANT}/task/item-1/${UUID_PNG}/`],
      ['only the entity folder (trailing slash)', `${TENANT}/task/item-1/`],
      ['an empty path', ''],
      ['the bare tenant id', TENANT],
      ['the tenant id with a trailing slash only', `${TENANT}/`],
      ['a dot segment', `${TENANT}/./task/item-1/${UUID_PNG}`],
      ['a dot-dot segment right after the tenant', `${TENANT}/../${TENANT}/task/item-1/${UUID_PNG}`],
      ['upper-case encoded traversal %2E%2E', `${TENANT}/task/item-1/%2E%2E/${UUID_PNG}`],
      ['encoded slash %2f', `${TENANT}%2ftask/item-1/${UUID_PNG}`],
      ['encoded slash after the tenant', `${TENANT}/task%2f..%2f..%2ftenant-2/${UUID_PNG}`],
      ['double-encoded traversal %252e%252e', `${TENANT}/task/item-1/%252e%252e/${UUID_PNG}`],
      ['a query string', `${TENANT}/task/item-1/${UUID_PNG}?x=1`],
      ['a fragment', `${TENANT}/task/item-1/${UUID_PNG}#x`],
      ['a NUL byte', `${TENANT}/task/item-1/${UUID_PNG}\u0000.txt`],
      ['a leading space on the tenant segment', ` ${TENANT}/task/item-1/${UUID_PNG}`],
    ])('AC-03: createAttachment rejects %s with 403 storage.path_outside_tenant before any storage call', async (_n, storagePath) => {
      setObject(pngBytes(10, 20));
      await expect(service.createAttachment(ctx, attachmentDto({ storagePath }))).rejects.toMatchObject({
        status: 403,
        message: 'storage.path_outside_tenant',
      });
      expect(bucket.info).not.toHaveBeenCalled();
      expect(bucket.download).not.toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
      expect(repo.findByStoragePath).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('AC-03: a tenant whose id is a prefix of another (abc vs abcd) cannot register the other tenant path', async () => {
      const abc = { ...ctx, tenantId: 'abc' };
      service = build();
      setObject(pngBytes(10, 20));
      await expect(
        service.createAttachment(abc, attachmentDto({ storagePath: `abcd/task/item-1/${UUID_PNG}` })),
      ).rejects.toMatchObject({ status: 403, message: 'storage.path_outside_tenant' });
      expect(repo.create).not.toHaveBeenCalled();
      await expect(
        service.createAttachment(abc, attachmentDto({ storagePath: `abc/task/item-1/${UUID_PNG}` })),
      ).resolves.toBeDefined();
      expect(persisted().storage_path).toBe(`abc/task/item-1/${UUID_PNG}`);
    });

    // assertPathMatchesEntity: in-tenant paths that are not exactly <tenant>/<type>/<id>/<uuid>.<ext>
    it.each([
      ['an entity id that extends the real one', `${TENANT}/task/item-10/${UUID_PNG}`],
      ['a nested object under the entity', `${TENANT}/task/item-1/sub/${UUID_PNG}`],
      ['a client-chosen file name instead of a uuid', `${TENANT}/task/item-1/evil.png`],
      ['a uuid with an upper-case digit', `${TENANT}/task/item-1/1111111A-1111-4111-8111-111111111111.png`],
      ['an extension outside the image set', `${TENANT}/task/item-1/11111111-1111-4111-8111-111111111111.svg`],
      ['a double extension', `${TENANT}/task/item-1/11111111-1111-4111-8111-111111111111.png.html`],
      ['no extension', `${TENANT}/task/item-1/11111111-1111-4111-8111-111111111111`],
    ])('AC-03: createAttachment rejects an in-tenant path with %s (400 storage.path_mismatch)', async (_n, storagePath) => {
      setObject(pngBytes(10, 20));
      await expect(service.createAttachment(ctx, attachmentDto({ storagePath }))).rejects.toMatchObject({
        status: 400,
      });
      expect(bucket.download).not.toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    // Signing: the path is built by the server from the caller tenant; a hostile entity id never escapes it.
    it.each([
      ['dot-dot', '..'],
      ['traversal to another tenant', '../tenant-2/task/x'],
      ['dot', '.'],
      ['empty', ''],
      ['a doubled slash', 'a//b'],
      ['an encoded traversal', '%2e%2e'],
      ['a backslash', 'a\\b'],
      ['a leading slash', '/tenant-2'],
    ])('AC-03: createSignedUploadUrl never signs a path built from an entity id that is %s', async (_n, entityId) => {
      await expect(service.createSignedUploadUrl(ctx, { ...dto, entityId })).rejects.toBeDefined();
      expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
    });

    it('AC-03: createSignedUploadUrl signs only a path under the caller tenant and ignores any client path', async () => {
      await service.createSignedUploadUrl(ctx, { ...dto, storagePath: 'tenant-2/task/item-1/x.png', tenantId: 'tenant-2' });
      expect(bucket.createSignedUploadUrl).toHaveBeenCalledTimes(1);
      expect(bucket.createSignedUploadUrl).toHaveBeenCalledWith(PATH);
      expect(mockStorage.from).toHaveBeenCalledWith('uploads');
      expect(PATH.startsWith(`${TENANT}/`)).toBe(true);
    });

    it('AC-03: createSignedUploadUrl with a context whose tenant id is empty signs nothing', async () => {
      await expect(service.createSignedUploadUrl({ ...ctx, tenantId: '' }, dto)).rejects.toBeDefined();
      expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
    });

    it.each([
      ['another entity id', `${TENANT}/task/other-item/11111111-1111-4111-8111-111111111111.png`, {}],
      ['another entity type', `${TENANT}/spec/item-1/11111111-1111-4111-8111-111111111111.png`, {}],
    ])('AC-02: 400 when the in-tenant path names %s, nothing persisted', async (_n, storagePath, over) => {
      setObject(pngBytes(10, 20));
      await expect(service.createAttachment(ctx, attachmentDto({ storagePath, ...over }))).rejects.toMatchObject({
        status: 400,
      });
      expect(access.assertCanWrite).toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('AC-02: a comment attachment path must carry the comment id', async () => {
      repo.findCommentEntity.mockResolvedValue({ entity_type: 'task', entity_id: 't-1' });
      setObject(pngBytes(10, 20));
      const dto = { entityType: 'comment', entityId: 'c-1' };
      await expect(
        service.createAttachment(ctx, attachmentDto({ ...dto, storagePath: `${TENANT}/comment/c-2/11111111-1111-4111-8111-111111111111.png` })),
      ).rejects.toMatchObject({ status: 400 });
      expect(repo.findCommentEntity).toHaveBeenCalledWith(TENANT, 'c-1');
      expect(repo.create).not.toHaveBeenCalled();
      await expect(
        service.createAttachment(ctx, attachmentDto({ ...dto, storagePath: `${TENANT}/comment/c-1/11111111-1111-4111-8111-111111111111.png` })),
      ).resolves.toBeDefined();
    });

    it('AC-02: a storage_path already registered by another row is a 400, nothing created or removed', async () => {
      setObject(pngBytes(10, 20));
      repo.findByStoragePath.mockResolvedValue({ id: 'other-row', storage_path: PATH });
      repo.existsByStoragePath.mockResolvedValue(true);
      repo.countOthersWithStoragePath.mockResolvedValue(1);
      await expect(service.createAttachment(ctx, attachmentDto())).rejects.toMatchObject({ status: 400 });
      expect(repo.create).not.toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
    });

    it('AC-03: 400 when the object was never uploaded, nothing persisted', async () => {
      bucket.info.mockResolvedValue({ data: null, error: { message: 'Object not found' } });
      bucket.download.mockResolvedValue({ data: null, error: { message: 'Object not found' } });
      await expect(service.createAttachment(ctx, attachmentDto())).rejects.toMatchObject({ status: 400 });
      expect(access.assertCanWrite).toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
    });

    // ---- AC-04 bytes / size
    it('AC-04: rejects and removes an object whose bytes are not an image', async () => {
      setObject(Buffer.from('<?php echo 1; ?> not an image at all, just text bytes......'));
      await expect(service.createAttachment(ctx, attachmentDto())).rejects.toMatchObject({ status: 400 });
      expect(bucket.remove).toHaveBeenCalledWith([PATH]);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('AC-04: rejects and removes a real PNG object larger than 10MB (size consistent with the bytes)', async () => {
      const big = pngBytes(10, 20, MB10 + 1);
      setObject(big);
      await expect(service.createAttachment(ctx, attachmentDto({ sizeBytes: 100 }))).rejects.toMatchObject({
        status: 400,
      });
      expect(bucket.remove).toHaveBeenCalledWith([PATH]);
      expect(repo.create).not.toHaveBeenCalled();
    });

    it('AC-04: an object of exactly 10MB is accepted', async () => {
      setObject(pngBytes(10, 20, MB10));
      await service.createAttachment(ctx, attachmentDto({ sizeBytes: MB10 }));
      expect(persisted().size_bytes).toBe(MB10);
      expect(bucket.remove).not.toHaveBeenCalled();
    });

    it.each([
      ['image/jpeg', 'jpg', jpegBytes(10, 20)],
      ['image/webp', 'webp', webpBytes(10, 20)],
      ['image/gif', 'gif', gifBytes(10, 20)],
    ])('AC-04: valid %s magic bytes are accepted', async (mimeType, ext, bytes) => {
      setObject(bytes);
      const storagePath = `${TENANT}/task/item-1/11111111-1111-4111-8111-111111111111.${ext}`;
      await service.createAttachment(ctx, attachmentDto({ storagePath, mimeType, sizeBytes: bytes.length }));
      expect(persisted()).toMatchObject({ storage_path: storagePath, mime_type: mimeType, width: 10, height: 20 });
    });

    it('AC-04: jpeg bytes declared as image/png are a 400 or persist the detected type, never the client one', async () => {
      const bytes = jpegBytes(10, 20);
      setObject(bytes);
      const outcome: any = await service
        .createAttachment(ctx, attachmentDto({ mimeType: 'image/png', sizeBytes: bytes.length }))
        .then(() => 'ok', (e: unknown) => e);
      if (outcome === 'ok') {
        expect(persisted().mime_type).toBe('image/jpeg');
      } else {
        expect(outcome.status).toBe(400);
        expect(repo.create).not.toHaveBeenCalled();
      }
    });

    it('AC-04: persisted size_bytes comes from the stored object, not from the client', async () => {
      const bytes = pngBytes(10, 20, 4096);
      setObject(bytes);
      await service.createAttachment(ctx, attachmentDto({ sizeBytes: 1 }));
      expect(persisted().size_bytes).toBe(4096);
    });

    // ---- AC-10 dimensions
    it('AC-10: omitted width/height are stored with the server-computed values', async () => {
      setObject(pngBytes(10, 20));
      await service.createAttachment(ctx, attachmentDto({ width: undefined, height: undefined }));
      expect(persisted()).toMatchObject({ width: 10, height: 20 });
    });

    it('AC-10: client-declared dims that differ from the real image never get stored', async () => {
      setObject(pngBytes(10, 20));
      const outcome: any = await service
        .createAttachment(ctx, attachmentDto({ width: 4000, height: 4000 }))
        .then(() => 'ok', (e: unknown) => e);
      if (outcome === 'ok') {
        expect(persisted()).toMatchObject({ width: 10, height: 20 });
      } else {
        expect(outcome.status).toBe(400);
        expect(bucket.remove).toHaveBeenCalledWith([PATH]);
      }
    });

    it.each([
      [0, 0],
      [100000, 100000],
    ])('AC-10: header dims %ix%i are out of bounds -> 400 and the object is removed', async (w, h) => {
      setObject(pngBytes(w, h));
      await expect(service.createAttachment(ctx, attachmentDto({ width: undefined, height: undefined }))).rejects
        .toMatchObject({ status: 400 });
      expect(bucket.remove).toHaveBeenCalledWith([PATH]);
      expect(repo.create).not.toHaveBeenCalled();
    });

    // ---- AC-06 filename
    it('AC-06: path separators, control chars and markup are removed from the stored filename', async () => {
      setObject(pngBytes(10, 20));
      await service.createAttachment(ctx, attachmentDto({ filename: '../../etc/pass\u0000wd<script>.png' }));
      const stored = persisted().filename as string;
      expect(stored).not.toMatch(/[\\/\u0000<>]|\.\./);
      expect(stored.length).toBeGreaterThan(0);
    });

    it.each([[''], ['///'], ['\\\\..\\']])('AC-06: filename %j falls back to a safe non-empty name', async (filename) => {
      setObject(pngBytes(10, 20));
      await service.createAttachment(ctx, attachmentDto({ filename }));
      const stored = persisted().filename as string;
      expect(stored.length).toBeGreaterThan(0);
      expect(stored).not.toMatch(/[\\/]|^\./);
    });

    it('AC-06: a filename over 255 chars is truncated keeping its extension', async () => {
      setObject(pngBytes(10, 20));
      await service.createAttachment(ctx, attachmentDto({ filename: `${'a'.repeat(300)}.png` }));
      const stored = persisted().filename as string;
      expect(stored.length).toBeLessThanOrEqual(255);
      expect(stored.endsWith('.png')).toBe(true);
    });

    it('AC-06: RTL override, control chars and leading dots are removed', async () => {
      setObject(pngBytes(10, 20));
      await service.createAttachment(ctx, attachmentDto({ filename: '...‮hid\u0001den.png' }));
      const stored = persisted().filename as string;
      expect(stored).not.toMatch(/[‮\u0001-\u001f]/);
      expect(stored.startsWith('.')).toBe(false);
      expect(stored.length).toBeGreaterThan(0);
    });
  });

  // ------------------------------------------------------------ list
  describe('listAttachments', () => {
    const row = (path: string) => ({ id: 'a1', tenant_id: TENANT, storage_path: path, entity_type: 'task', entity_id: 'item-1' });

    it('AC-01: requires read access to the entity project and returns urls', async () => {
      repo.findByEntity.mockResolvedValue([row(`${TENANT}/task/item-1/a.png`)]);
      const result = await service.listAttachments(ctx, 'task', 'item-1');
      expect(access.resolveTargetProject).toHaveBeenCalledWith(ctx, 'task', 'item-1');
      expect(access.assertCanRead).toHaveBeenCalled();
      expect(repo.findByEntity).toHaveBeenCalledWith(TENANT, 'task', 'item-1');
      expect(result[0].url).toBe('/api/storage/a1');
    });

    it('AC-01: nothing is listed when the caller cannot read the entity', async () => {
      access.assertCanRead.mockRejectedValue(new NotFoundException('task not found'));
      await expect(service.listAttachments(ctx, 'task', 'item-1')).rejects.toMatchObject({ status: 404 });
      expect(access.assertCanRead).toHaveBeenCalled();
      expect(repo.findByEntity).not.toHaveBeenCalled();
    });

    it('AC-01: 404 for an unknown comment, nothing listed', async () => {
      repo.findCommentEntity.mockResolvedValue(null);
      await expect(service.listAttachments(ctx, 'comment', 'nope')).rejects.toMatchObject({ status: 404 });
      expect(repo.findCommentEntity).toHaveBeenCalledWith(TENANT, 'nope');
      expect(repo.findByEntity).not.toHaveBeenCalled();
    });

    it('existing contract guard: a row stored outside the tenant prefix keeps no public url', async () => {
      repo.findByEntity.mockResolvedValue([row('tenant-2/task/item-1/a.png')]);
      const result = await service.listAttachments(ctx, 'task', 'item-1');
      expect(result[0].url).toBeNull();
    });
  });

  // ------------------------------------------------------------ delete
  describe('deleteAttachment', () => {
    const stored = (over: Record<string, unknown> = {}) => ({
      id: 'att-1',
      tenant_id: TENANT,
      entity_type: 'task',
      entity_id: 'item-1',
      storage_path: `${TENANT}/task/item-1/a.png`,
      created_by: USER,
      ...over,
    });

    it('AC-01: the entity must resolve and be readable, then the creator deletes row and object', async () => {
      repo.findById.mockResolvedValue(stored());
      await service.deleteAttachment(ctx, 'att-1');
      expect(repo.findById).toHaveBeenCalledWith('att-1', TENANT);
      expect(access.resolveTargetProject).toHaveBeenCalledWith(ctx, 'task', 'item-1');
      expect(access.assertCanRead).toHaveBeenCalled();
      expect(bucket.remove).toHaveBeenCalledWith([`${TENANT}/task/item-1/a.png`]);
      expect(repo.delete).toHaveBeenCalledWith('att-1');
    });

    it('AC-01: the creator needs read access only (no write check)', async () => {
      repo.findById.mockResolvedValue(stored());
      access.assertCanWrite.mockRejectedValue(new ForbiddenException('MISSING_PERMISSION'));
      await service.deleteAttachment(ctx, 'att-1');
      expect(access.assertCanRead).toHaveBeenCalled();
      expect(access.assertCanWrite).not.toHaveBeenCalled();
      expect(repo.delete).toHaveBeenCalledWith('att-1');
    });

    it('AC-01: a gone entity is a 404, row and object kept', async () => {
      repo.findById.mockResolvedValue(stored());
      access.resolveTargetProject.mockRejectedValue(new NotFoundException('task not found'));
      await expect(service.deleteAttachment(ctx, 'att-1')).rejects.toMatchObject({ status: 404 });
      expect(access.resolveTargetProject).toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    });

    it('AC-01: an unreadable entity is refused, row and object kept', async () => {
      repo.findById.mockResolvedValue(stored());
      access.assertCanRead.mockRejectedValue(new ForbiddenException('nope'));
      await expect(service.deleteAttachment(ctx, 'att-1')).rejects.toMatchObject({ status: 403 });
      expect(access.assertCanRead).toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    });

    it('AC-01: a comment attachment resolves through the comment row entity', async () => {
      repo.findById.mockResolvedValue(
        stored({ entity_type: 'comment', entity_id: 'c-1', storage_path: `${TENANT}/comment/c-1/a.png` }),
      );
      repo.findCommentEntity.mockResolvedValue({ entity_type: 'spec', entity_id: 'spec-9' });
      await service.deleteAttachment(ctx, 'att-1');
      expect(repo.findCommentEntity).toHaveBeenCalledWith(TENANT, 'c-1');
      expect(access.resolveTargetProject).toHaveBeenCalledWith(ctx, 'spec', 'spec-9');
      expect(access.assertCanRead).toHaveBeenCalled();
      expect(repo.delete).toHaveBeenCalledWith('att-1');
    });

    it('AC-05: a non-creator with write access may delete', async () => {
      repo.findById.mockResolvedValue(stored({ created_by: 'someone-else' }));
      await service.deleteAttachment(ctx, 'att-1');
      expect(access.assertCanWrite).toHaveBeenCalled();
      expect(bucket.remove).toHaveBeenCalled();
      expect(repo.delete).toHaveBeenCalledWith('att-1');
    });

    it('AC-05: a non-creator without write access gets 403 storage.forbidden, object and row kept', async () => {
      repo.findById.mockResolvedValue(stored({ created_by: 'someone-else' }));
      access.assertCanWrite.mockRejectedValue(new ForbiddenException('MISSING_PERMISSION'));
      await expect(service.deleteAttachment(ctx, 'att-1')).rejects.toMatchObject({
        status: 403,
        message: 'storage.forbidden',
      });
      expect(bucket.remove).not.toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    });

    it('keeps the object when another row shares the storage_path, still deletes the row', async () => {
      repo.findById.mockResolvedValue(stored());
      repo.countOthersWithStoragePath.mockResolvedValue(1);
      await service.deleteAttachment(ctx, 'att-1');
      expect(access.assertCanRead).toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
      expect(repo.delete).toHaveBeenCalledWith('att-1');
    });

    it('AC-01: when the bucket removal throws the failure surfaces and the row survives', async () => {
      repo.findById.mockResolvedValue(stored());
      bucket.remove.mockRejectedValue(new Error('storage down'));
      await expect(service.deleteAttachment(ctx, 'att-1')).rejects.toThrow();
      expect(bucket.remove).toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    });

    it('existing contract guard: 404 when the attachment does not exist', async () => {
      repo.findById.mockResolvedValue(null);
      await expect(service.deleteAttachment(ctx, 'att-1')).rejects.toMatchObject({ status: 404 });
    });

    // AC-02 / D-04: "cross-tenant delete removes another tenant's object" not reproduced (ALY-54.8).
    it('AC-02 guard (already fixed): a foreign-tenant row -> 403 storage.path_outside_tenant, object and row untouched', async () => {
      repo.findById.mockResolvedValue(stored({ storage_path: 'tenant-2/task/item-1/a.png' }));
      await expect(service.deleteAttachment(ctx, 'att-1')).rejects.toMatchObject({
        status: 403,
        message: 'storage.path_outside_tenant',
      });
      expect(bucket.remove).not.toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    });
  });

  describe('ALY-97 AC-03: stored paths that only look like the caller tenant are never removed', () => {
    it.each([
      [`${TENANT}0/task/item-1/a.png`],
      [`${TENANT}/../tenant-2/a.png`],
      [`${TENANT}//a.png`],
      [`${TENANT}/task/%2e%2e/a.png`],
      [''],
    ])('deleteAttachment: row path %j -> 403, object and row untouched', async (storagePath) => {
      repo.findById.mockResolvedValue({
        id: 'att-1', tenant_id: TENANT, entity_type: 'task', entity_id: 'item-1', storage_path: storagePath, created_by: USER,
      });
      await expect(service.deleteAttachment(ctx, 'att-1')).rejects.toMatchObject({
        status: 403,
        message: 'storage.path_outside_tenant',
      });
      expect(bucket.remove).not.toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    });

    it('deleteAttachmentsForEntity removes only paths provably under the tenant prefix', async () => {
      const good = `${TENANT}/comment/c-1/a.png`;
      repo.findByEntity.mockResolvedValue([
        { id: 'a', storage_path: good },
        { id: 'b', storage_path: `${TENANT}0/comment/c-1/b.png` },
        { id: 'c', storage_path: `${TENANT}/../tenant-2/c.png` },
        { id: 'd', storage_path: '' },
      ]);
      await service.deleteAttachmentsForEntity(TENANT, 'comment', 'c-1');
      expect(bucket.remove).toHaveBeenCalledTimes(1);
      expect(bucket.remove).toHaveBeenCalledWith([good]);
    });

    it.each([[`${TENANT}0/task/item-1/a.png`], [`${TENANT}//a.png`], [`${TENANT}/task/%2e%2e/a.png`], ['']])(
      'listAttachments gives no public url to row path %j',
      async (storagePath) => {
        repo.findByEntity.mockResolvedValue([
          { id: 'a1', tenant_id: TENANT, storage_path: storagePath, entity_type: 'task', entity_id: 'item-1' },
        ]);
        const result = await service.listAttachments(ctx, 'task', 'item-1');
        expect(result[0].url).toBeNull();
      },
    );
  });

  // ------------------------------------------------------------ cascade
  describe('deleteAttachmentsForEntity', () => {
    it('AC-08: removes rows and objects, except objects shared with another row', async () => {
      expect(typeof service.deleteAttachmentsForEntity).toBe('function');
      repo.findByEntity.mockResolvedValue([
        { id: 'a', storage_path: `${TENANT}/comment/c-1/a.png` },
        { id: 'b', storage_path: `${TENANT}/comment/c-1/b.png` },
      ]);
      repo.countOthersWithStoragePath.mockImplementation(async (_p: string, id: string) => (id === 'b' ? 1 : 0));

      await service.deleteAttachmentsForEntity(TENANT, 'comment', 'c-1');

      expect(repo.findByEntity).toHaveBeenCalledWith(TENANT, 'comment', 'c-1');
      expect(bucket.remove).toHaveBeenCalledTimes(1);
      expect(bucket.remove).toHaveBeenCalledWith([`${TENANT}/comment/c-1/a.png`]);
      expect(repo.delete).toHaveBeenCalledWith('a');
      expect(repo.delete).toHaveBeenCalledWith('b');
    });
  });

  // ------------------------------------------------------------ existing contract
  describe('existing contract guards', () => {
    it('the constructor requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY', () => {
      const config = { get: jest.fn().mockReturnValue(undefined) };
      expect(() => new (StorageService as any)(config, repo, access)).toThrow(/SUPABASE_URL/);
    });
  });
});
