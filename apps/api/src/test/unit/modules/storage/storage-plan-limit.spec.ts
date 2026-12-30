/**
 * ALY-238.5 (AC-10, AC-11, AC-12, AC-18, BR-07, BR-12): storage_mb enforcement in StorageService, driven
 * through the real PlanLimitsService (mocked Prisma plan read) so a bytes/MB unit mix-up is caught.
 */
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});
jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});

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

const mockStorage = { from: jest.fn() };
jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn(() => ({ storage: mockStorage })) }));
jest.mock('crypto', () => ({
  ...jest.requireActual('crypto'),
  randomUUID: () => '11111111-1111-4111-8111-111111111111',
}));

const LIMIT_BYTES = 500 * 1048576;

describe('StorageService plan limit (ALY-238.5)', () => {
  const tenantId = 'tenant-1';
  const teamId = 'team-1';
  const ctx = { tenantId, userId: 'user-1', teamId, teamIds: [teamId], source: 'web' as const };
  let service: StorageService;
  let repository: Record<string, jest.Mock>;
  let planFeature: { findFirst: jest.Mock };
  let db: { planFeature: { findFirst: jest.Mock }; $queryRaw: jest.Mock; $executeRaw: jest.Mock };
  let stored: jest.Mock;
  let bucket: Record<string, jest.Mock>;

  const setLimit = (row: { limit_value: number | null; is_enabled: boolean } | null) =>
    planFeature.findFirst.mockResolvedValue(row);

  /** What is used, in bytes; the plan lock reads its isolation level through the same raw query. */
  const setUsed = (n: number) => db.$queryRaw.mockResolvedValue([{ n, isolation: 'read committed' }]);

  beforeEach(() => {
    stored = jest.fn();
    repository = {
      // the real transaction checks the plan right before the row (storage.repository.spec)
      create: jest.fn(async (_data: unknown, assertRoom: (tx: unknown) => Promise<void>) => {
        await assertRoom(db);
        stored();
        return { id: 'att-1' };
      }),
      findByStoragePath: jest.fn().mockResolvedValue(null),
      countOthersWithStoragePath: jest.fn().mockResolvedValue(0),
      findById: jest.fn(),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    planFeature = { findFirst: jest.fn().mockResolvedValue(null) }; // built-in default: 500 MB
    db = { planFeature, $queryRaw: jest.fn(), $executeRaw: jest.fn() };
    setUsed(0);
    const access = {
      resolveTargetProject: jest.fn().mockResolvedValue({ id: 'proj-1', team_id: teamId }),
      assertCanRead: jest.fn().mockResolvedValue(undefined),
      assertCanWrite: jest.fn().mockResolvedValue(undefined),
    };
    const config = {
      get: jest.fn((k: string) => (k === 'SUPABASE_URL' ? 'https://t.supabase.co' : k === 'SUPABASE_SERVICE_ROLE_KEY' ? 'k' : undefined)),
    };
    const planLimits = new PlanLimitsService(db as never);
    service = new StorageService(config as never, repository as never, access as never, planLimits);
    bucket = {
      createSignedUploadUrl: jest.fn().mockResolvedValue({ data: { signedUrl: 'https://s', token: 't' }, error: null }),
      info: jest.fn().mockResolvedValue({ data: { size: PNG_10X20.length, contentType: 'image/png' }, error: null }),
      download: jest.fn().mockResolvedValue({ data: new Blob([new Uint8Array(PNG_10X20)]), error: null }),
      remove: jest.fn().mockResolvedValue({ error: null }),
    };
    mockStorage.from.mockReturnValue(bucket);
  });

  describe('createSignedUploadUrl (AC-10)', () => {
    const dto = (sizeBytes: number) => ({ mimeType: 'image/png', sizeBytes, entityType: 'task', entityId: 'item-1' });

    it('allows usage + declared == limit exactly and signs', async () => {
      setUsed(LIMIT_BYTES - 1000);
      await expect(service.createSignedUploadUrl(ctx, dto(1000) as never)).resolves.toBeDefined();
      expect(db.$queryRaw.mock.calls[0][0].values).toContain(tenantId);
      expect(bucket.createSignedUploadUrl).toHaveBeenCalledTimes(1);
    });

    it('refuses at limit + 1 byte with PLAN_LIMIT_REACHED for storage_mb, before signing', async () => {
      setUsed(LIMIT_BYTES - 999);
      await expect(service.createSignedUploadUrl(ctx, dto(1000) as never)).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({
          code: 'PLAN_LIMIT_REACHED',
          details: { feature: 'storage_mb', limit: 500, current: 500 },
        }),
      });
      expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
    });

    it('does not read usage when the mime type is invalid (validation first)', async () => {
      await expect(
        service.createSignedUploadUrl(ctx, { ...dto(1), mimeType: 'application/pdf' } as never),
      ).rejects.toMatchObject({ status: 400 });
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it('owner/unlimited plan (NULL limit) never refuses', async () => {
      setLimit({ limit_value: null, is_enabled: true });
      setUsed(LIMIT_BYTES * 10);
      await expect(service.createSignedUploadUrl(ctx, dto(1000) as never)).resolves.toBeDefined();
    });
  });

  describe('createAttachment (AC-11)', () => {
    const path = 'tenant-1/task/item-1/11111111-1111-4111-8111-111111111111.png';
    const dto = { entityType: 'task', entityId: 'item-1', storagePath: path, filename: 'a.png', mimeType: 'image/png', sizeBytes: 1 };

    it('registers when usage + verified size == limit exactly', async () => {
      setUsed(LIMIT_BYTES - PNG_10X20.length);
      await expect(service.createAttachment(ctx, dto as never)).resolves.toBeDefined();
      expect(stored).toHaveBeenCalledTimes(1);
      expect(bucket.remove).not.toHaveBeenCalled();
    });

    it('refuses at limit + 1 byte using the verified size, removes the object and creates no row', async () => {
      setUsed(LIMIT_BYTES - PNG_10X20.length + 1);
      await expect(service.createAttachment(ctx, { ...dto, sizeBytes: 1 } as never)).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ code: 'PLAN_LIMIT_REACHED' }),
      });
      expect(stored).not.toHaveBeenCalled();
      expect(bucket.remove).toHaveBeenCalledWith([path]);
    });

    it('does not delete an object shared with another row when refusing', async () => {
      setUsed(LIMIT_BYTES);
      repository.countOthersWithStoragePath.mockResolvedValue(1);
      await expect(service.createAttachment(ctx, dto as never)).rejects.toMatchObject({ status: 403 });
      expect(bucket.remove).not.toHaveBeenCalled();
      expect(stored).not.toHaveBeenCalled();
    });

    it('keeps the object when the answer is "busy", so the same registration can be sent again', async () => {
      db.$executeRaw.mockRejectedValue({ code: 'P2010', meta: { code: '55P03' } });
      await expect(service.createAttachment(ctx, dto as never)).rejects.toMatchObject({ status: 503, response: { code: 'PLAN_LIMIT_BUSY' } });
      expect(stored).not.toHaveBeenCalled();
      expect(bucket.remove).not.toHaveBeenCalled();
    });

    it('still rethrows the limit error when the cleanup fails (logged, not thrown)', async () => {
      setUsed(LIMIT_BYTES);
      bucket.remove.mockResolvedValue({ error: { message: 'boom' } });
      await expect(service.createAttachment(ctx, dto as never)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'PLAN_LIMIT_REACHED' }),
      });
      expect(LoggerService.logError).toHaveBeenCalledWith('Failed to remove rejected upload', expect.anything());
    });
  });

  describe('deleting while over the limit (AC-18, BR-12)', () => {
    it('deleteAttachment works and never checks the limit', async () => {
      setUsed(LIMIT_BYTES * 2);
      repository.findById.mockResolvedValue({
        id: 'att-1', entity_type: 'task', entity_id: 'item-1', created_by: 'user-1',
        storage_path: 'tenant-1/task/item-1/file.png',
      });
      await expect(service.deleteAttachment(ctx, 'att-1')).resolves.toBeUndefined();
      expect(repository.delete).toHaveBeenCalledWith('att-1');
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(planFeature.findFirst).not.toHaveBeenCalled();
    });
  });
});
