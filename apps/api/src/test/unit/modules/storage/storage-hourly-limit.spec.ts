/**
 * ALY-238.5 AC-21 / BR-13: the per-tenant hourly signing cap is consumed inside
 * StorageService.createSignedUploadUrl, only right before the URL is signed. Requests refused by
 * authorization (403/404), validation (400) or the plan limit must not spend the tenant's budget.
 */
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { SIGNING_TENANT_HOURLY_LIMIT, TenantHourlyLimiter } from '../../../../modules/storage/storage-rate-limiter.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

const mockStorage = { from: jest.fn() };
jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn(() => ({ storage: mockStorage })) }));

describe('StorageService hourly tenant signing cap (ALY-238.5 AC-21)', () => {
  const tenantId = 'tenant-1';
  const ctx = { tenantId, userId: 'user-1', teamId: 'team-1', teamIds: ['team-1'], source: 'web' as const };
  const dto = { mimeType: 'image/png', sizeBytes: 1000, entityType: 'task', entityId: 'item-1' };
  let service: StorageService;
  let limiter: TenantHourlyLimiter;
  let consume: jest.SpyInstance;
  let access: Record<string, jest.Mock>;
  let usedBytes: jest.Mock;
  let planFeature: { findFirst: jest.Mock };
  let bucket: Record<string, jest.Mock>;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    usedBytes = jest.fn().mockResolvedValue([{ n: 0 }]);
    planFeature = { findFirst: jest.fn().mockResolvedValue(null) };
    access = {
      resolveTargetProject: jest.fn().mockResolvedValue({ id: 'proj-1', team_id: 'team-1' }),
      assertCanWrite: jest.fn().mockResolvedValue(undefined),
    };
    const config = {
      get: jest.fn((k: string) => (k === 'SUPABASE_URL' ? 'https://t.supabase.co' : k === 'SUPABASE_SERVICE_ROLE_KEY' ? 'k' : undefined)),
    };
    limiter = new TenantHourlyLimiter();
    consume = jest.spyOn(limiter, 'consume');
    service = new StorageService(
      config as never,
      {} as never,
      access as never,
      new PlanLimitsService({ planFeature, $queryRaw: usedBytes } as never),
      limiter,
    );
    bucket = {
      createSignedUploadUrl: jest.fn().mockResolvedValue({ data: { signedUrl: 'https://s', token: 't' }, error: null }),
    };
    mockStorage.from.mockReturnValue(bucket);
  });
  afterEach(() => jest.useRealTimers());

  it('consumes the hourly budget once on a successful signing', async () => {
    await service.createSignedUploadUrl(ctx, dto as never);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(bucket.createSignedUploadUrl).toHaveBeenCalledTimes(1);
  });

  it('does not consume when authorization refuses with 403', async () => {
    access.assertCanWrite.mockRejectedValue(Object.assign(new Error('x'), { getStatus: () => 403 }));
    await expect(service.createSignedUploadUrl(ctx, dto as never)).rejects.toBeDefined();
    expect(consume).not.toHaveBeenCalled();
  });

  it('does not consume when the entity is not found (404)', async () => {
    access.resolveTargetProject.mockRejectedValue(Object.assign(new Error('x'), { getStatus: () => 404 }));
    await expect(service.createSignedUploadUrl(ctx, dto as never)).rejects.toBeDefined();
    expect(consume).not.toHaveBeenCalled();
  });

  it.each([
    ['mime type', { ...dto, mimeType: 'application/pdf' }],
    ['size', { ...dto, sizeBytes: 11 * 1024 * 1024 }],
  ])('does not consume when the %s is invalid (400)', async (_n, bad) => {
    await expect(service.createSignedUploadUrl(ctx, bad as never)).rejects.toMatchObject({ status: 400 });
    expect(consume).not.toHaveBeenCalled();
  });

  it('does not consume when the plan limit refuses', async () => {
    usedBytes.mockResolvedValue([{ n: 500 * 1048576 }]);
    await expect(service.createSignedUploadUrl(ctx, dto as never)).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'PLAN_LIMIT_REACHED' }),
    });
    expect(consume).not.toHaveBeenCalled();
    expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it('rejected requests leave the full budget for later successful signings', async () => {
    access.assertCanWrite.mockRejectedValue(Object.assign(new Error('x'), { getStatus: () => 403 }));
    for (let i = 0; i < SIGNING_TENANT_HOURLY_LIMIT + 5; i++) {
      await service.createSignedUploadUrl(ctx, dto as never).catch(() => undefined);
    }
    access.assertCanWrite.mockResolvedValue(undefined);
    for (let i = 0; i < SIGNING_TENANT_HOURLY_LIMIT; i++) {
      await service.createSignedUploadUrl(ctx, dto as never);
    }
    expect(bucket.createSignedUploadUrl).toHaveBeenCalledTimes(SIGNING_TENANT_HOURLY_LIMIT);
  });

  it('answers 429 storage.rate_limited_hourly on the 101st successful signing and recovers after an hour', async () => {
    for (let i = 0; i < SIGNING_TENANT_HOURLY_LIMIT; i++) {
      await service.createSignedUploadUrl(ctx, dto as never);
    }
    const refused = await service.createSignedUploadUrl(ctx, dto as never).catch((e) => e);
    expect(refused).toMatchObject({ status: 429 });
    expect(refused.message).toBe('storage.rate_limited_hourly');
    expect(bucket.createSignedUploadUrl).toHaveBeenCalledTimes(SIGNING_TENANT_HOURLY_LIMIT);

    jest.advanceTimersByTime(60 * 60_000);
    await expect(service.createSignedUploadUrl(ctx, dto as never)).resolves.toBeDefined();
  });

  it('is scoped per tenant', async () => {
    for (let i = 0; i < SIGNING_TENANT_HOURLY_LIMIT; i++) {
      await service.createSignedUploadUrl(ctx, dto as never);
    }
    await expect(service.createSignedUploadUrl({ ...ctx, tenantId: 'tenant-2' }, dto as never)).resolves.toBeDefined();
  });
});
