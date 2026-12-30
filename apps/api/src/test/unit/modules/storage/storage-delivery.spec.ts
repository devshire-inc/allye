/**
 * ALY-219.1 attachment delivery over HTTP (AC-01..AC-08, AC-10, BR-02, BR-03, D-10..D-12). The real
 * StorageController and StorageService behind the global validation pipe and GlobalExceptionsFilter;
 * the repository, ProjectAccessService and the Supabase client are mocks, and the clock is frozen
 * (fake timers) so `expires_at` and the throttle window are exact. AuthGuard is a stub that builds
 * `req.user` from headers. Every id, URL and token is a throwaway value.
 */
import { CanActivate, ExecutionContext, INestApplication, NotFoundException } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { StorageController } from '../../../../modules/storage/storage.controller.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { StorageRepository } from '../../../../modules/storage/storage.repository.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { ConfigService } from '@nestjs/config';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { ResponseEnvelopeInterceptor } from '../../../../common/http/response.interceptor.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

const mockStorage = { from: jest.fn() };
jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({ storage: mockStorage })),
}));

const TENANT = '22222222-2222-4222-8222-222222222222';
const OTHER_TENANT = '33333333-3333-4333-8333-333333333333';
const USER = '11111111-1111-4111-8111-111111111111';
const TEAM = '44444444-4444-4444-8444-444444444444';
const OTHER_TEAM = '55555555-5555-4555-8555-555555555555';
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID_UNKNOWN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ENTITY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const T0 = new Date('2026-10-24T12:00:00.000Z');
const SIGNED = 'https://signed.example.test/object?token=throwaway-token';

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  tenant_id: TENANT,
  team_id: TEAM,
  entity_type: 'task',
  entity_id: ENTITY,
  storage_path: `${TENANT}/task/${ENTITY}/${id}.png`,
  filename: 'a.png',
  mime_type: 'image/png',
  size_bytes: 10,
  created_by: USER,
  ...over,
});

const authStub: CanActivate = {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const teams = String(req.headers['x-test-teams'] ?? TEAM).split(',');
    req.user = { userId: USER, tenantId: TENANT, teamId: teams[0], teamIds: teams };
    return true;
  },
};

describe('storage delivery routes (ALY-219.1)', () => {
  let app: INestApplication;
  let repo: Record<string, jest.Mock>;
  let access: Record<string, jest.Mock>;
  let bucket: { createSignedUrl: jest.Mock };
  let logError: jest.SpyInstance;

  beforeEach(async () => {
    jest.useFakeTimers({ now: T0, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    logError = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    repo = {
      findById: jest.fn(async (id: string) => (id === ID_A ? row(ID_A) : id === ID_B ? row(ID_B) : null)),
      findByIds: jest.fn(async (_tenant: string, ids: string[]) =>
        ids.filter((id) => id === ID_A || id === ID_B).map((id) => row(id)),
      ),
      findByEntity: jest.fn(async () => [row(ID_A)]),
      findCommentEntity: jest.fn(),
    };
    access = {
      resolveTargetProject: jest.fn(async () => ({ id: 'proj-1', team_id: TEAM })),
      assertCanRead: jest.fn(async () => undefined),
    };
    bucket = { createSignedUrl: jest.fn(async () => ({ data: { signedUrl: SIGNED }, error: null })) };
    mockStorage.from.mockReturnValue(bucket);

    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100_000 }])],
      controllers: [StorageController],
      providers: [
        StorageService,
        { provide: PlanLimitsService, useValue: { assertRoomEarly: jest.fn(), assertRoom: jest.fn() } },
        { provide: StorageRepository, useValue: repo },
        { provide: ProjectAccessService, useValue: access },
        { provide: ConfigService, useValue: { get: (key: string) => (key.startsWith('SUPABASE') ? 'throwaway' : undefined) } },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    })
      .overrideGuard(AuthGuard).useValue(authStub)
      .overrideGuard(TenantSecurityGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor()); // as main.ts: must not swallow the redirect
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const get = (id: string) => request(app.getHttpServer()).get(`/storage/${id}`);
  const sign = (ids: unknown) => request(app.getHttpServer()).post('/storage/sign').send({ ids });
  const headersOf = (res: request.Response) => ({
    'cache-control': res.headers['cache-control'],
    'content-type': res.headers['content-type'],
  });

  describe('GET /storage/:id', () => {
    it('AC-01: answers 302 to the signed URL with no-store, nosniff and no-referrer', async () => {
      const res = await get(ID_A).expect(302);
      expect(res.headers.location).toBe(SIGNED);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(bucket.createSignedUrl).toHaveBeenCalledWith(row(ID_A).storage_path, 60);
      expect(bucket.createSignedUrl.mock.calls[0]).toHaveLength(2); // no download option
    });

    it('answers 400 to a malformed id and signs nothing', async () => {
      await get('not-a-uuid').expect(400);
      expect(bucket.createSignedUrl).not.toHaveBeenCalled();
    });

    it('AC-11: GET /storage/attachments keeps listing (not captured by /:id)', async () => {
      const res = await request(app.getHttpServer())
        .get('/storage/attachments')
        .query({ entityType: 'task', entityId: ENTITY })
        .expect(200);
      expect(res.body.data.data[0].id).toBe(ID_A);
      expect(bucket.createSignedUrl).not.toHaveBeenCalled();
    });
  });

  describe('uniform 404 (AC-03, AC-04, AC-05, AC-06, BR-02)', () => {
    const denials: Array<[string, () => void, string]> = [
      ['unknown id', () => undefined, ID_UNKNOWN],
      ['another tenant (not found under the caller tenant)', () => repo.findById.mockResolvedValue(null), ID_A],
      ['a team the caller is not in', () => repo.findById.mockResolvedValue(row(ID_A, { team_id: OTHER_TEAM })), ID_A],
      [
        'a path outside the tenant prefix',
        () => repo.findById.mockResolvedValue(row(ID_A, { storage_path: `${OTHER_TENANT}/task/${ENTITY}/x.png` })),
        ID_A,
      ],
      [
        'an entity that is gone',
        () => access.resolveTargetProject.mockRejectedValue(new NotFoundException('task not found')),
        ID_A,
      ],
      [
        'a comment whose parent is gone',
        () => {
          repo.findById.mockResolvedValue(row(ID_A, { entity_type: 'comment' }));
          repo.findCommentEntity.mockResolvedValue(null);
        },
        ID_A,
      ],
      [
        'an unreadable parent (membership revoked)',
        () => access.assertCanRead.mockRejectedValue(new NotFoundException('project not found')),
        ID_A,
      ],
      [
        'a creator who left the team (no creator exception)',
        () => repo.findById.mockResolvedValue(row(ID_A, { team_id: OTHER_TEAM, created_by: USER })),
        ID_A,
      ],
      ['a non-image mime type', () => repo.findById.mockResolvedValue(row(ID_A, { mime_type: 'text/html' })), ID_A],
    ];

    it.each(denials)('answers the identical 404 for %s', async (_name, arrange, id) => {
      const baseline = await get(ID_UNKNOWN).expect(404);
      arrange();
      const res = await get(id).expect(404);
      expect(res.body.error).toEqual(baseline.body.error);
      expect(headersOf(res)).toEqual(headersOf(baseline));
      expect(JSON.stringify(res.body)).toContain('storage.attachment_not_found');
      expect(JSON.stringify(res.body)).not.toContain(ENTITY);
      expect(bucket.createSignedUrl).not.toHaveBeenCalled();
    });

    it('AC-05: a caller outside the attachment team gets 404 although membership authorization is off', async () => {
      // assertCanRead passes here; only the teamIds check can deny.
      await request(app.getHttpServer()).get(`/storage/${ID_A}`).set('x-test-teams', OTHER_TEAM).expect(404);
      expect(bucket.createSignedUrl).not.toHaveBeenCalled();
    });
  });

  describe('POST /storage/sign', () => {
    it('AC-02: answers items in request order, deduplicated, with expires_at at the sampled clock plus 60 s', async () => {
      const res = await sign([ID_B, ID_A, ID_B.toUpperCase()]).expect(200);
      expect(res.body.data.items).toEqual([
        { id: ID_B, url: SIGNED, expires_at: new Date(T0.getTime() + 60_000).toISOString() },
        { id: ID_A, url: SIGNED, expires_at: new Date(T0.getTime() + 60_000).toISOString() },
      ]);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(repo.findByIds).toHaveBeenCalledTimes(1);
      expect(access.resolveTargetProject).toHaveBeenCalledTimes(1); // one resolution per distinct entity
      for (const call of bucket.createSignedUrl.mock.calls) expect(call).toHaveLength(2);
      expect(bucket.createSignedUrl.mock.calls.map((c) => c[1])).toEqual([60, 60]);
    });

    it('AC-07: one unknown id makes the whole call the same 404 and signs nothing', async () => {
      const baseline = await get(ID_UNKNOWN).expect(404);
      const res = await sign([ID_A, ID_UNKNOWN]).expect(404);
      expect(res.body.error).toEqual(baseline.body.error);
      expect(JSON.stringify(res.body)).not.toContain(ID_UNKNOWN);
      expect(bucket.createSignedUrl).not.toHaveBeenCalled();
    });

    it('AC-07: one denied id makes the whole call 404 and signs nothing', async () => {
      repo.findByIds.mockResolvedValue([row(ID_A), row(ID_B, { team_id: OTHER_TEAM })]);
      const res = await sign([ID_A, ID_B]).expect(404);
      expect(JSON.stringify(res.body)).not.toContain(ID_B);
      expect(bucket.createSignedUrl).not.toHaveBeenCalled();
    });

    it.each([
      ['empty list', []],
      ['not an array', 'x'],
      ['more than 50', Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)],
      ['a malformed id', [ID_A, 'nope']],
    ])('answers 400 to %s', async (_name, ids) => {
      await sign(ids).expect(400);
      expect(repo.findByIds).not.toHaveBeenCalled();
    });
  });

  describe('AC-10: no signed URL in logs or errors', () => {
    it('a Supabase failure answers 503, logging ids and codes only', async () => {
      const leaky = `boom ${SIGNED}`;
      bucket.createSignedUrl.mockResolvedValue({ data: null, error: { message: leaky, status: 500 } });
      const res = await get(ID_A).expect(503);
      const logged = JSON.stringify(logError.mock.calls.map(([message, meta]) => [message, String(meta?.error?.message), meta?.data]));
      expect(logged).toContain(ID_A);
      expect(logged).not.toContain('signed.example.test');
      expect(logged).not.toContain('throwaway-token');
      expect(JSON.stringify(res.body)).not.toContain('signed.example.test');
    });

    it('an object missing at signing time is the same 404', async () => {
      bucket.createSignedUrl.mockResolvedValue({ data: null, error: { message: 'Object not found', status: 404 } });
      const baseline = await get(ID_UNKNOWN).expect(404);
      const res = await get(ID_A).expect(404);
      expect(res.body.error).toEqual(baseline.body.error);
    });
  });

  describe('AC-08: throttling (frozen clock)', () => {
    it('answers 429 past 600 GET calls and accepts again after the window', async () => {
      for (let i = 0; i < 600; i += 1) await get(ID_A).expect(302);
      const blocked = await get(ID_A).expect(429);
      expect(blocked.headers['retry-after']).toBeDefined();
      await jest.advanceTimersByTimeAsync(60_001);
      await get(ID_A).expect(302);
    });

    it('answers 429 past 120 sign calls and accepts again after the window', async () => {
      for (let i = 0; i < 120; i += 1) await sign([ID_A]).expect(200);
      await sign([ID_A]).expect(429);
      await jest.advanceTimersByTimeAsync(60_001);
      await sign([ID_A]).expect(200);
    });
  });
});
