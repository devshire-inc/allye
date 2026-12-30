import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PAT_SCOPES } from '../../../../access/pat/pat-scopes';
import { PatService } from '../../../../access/pat/pat.service';
import { PAT_DEFAULT_LIFETIME_DAYS, PAT_MAX_LIFETIME_DAYS } from '../../../../access/pat/pat-lifetime';
import { PrismaService } from '../../../../database/prisma.service';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service';
import { PLAN_FEATURES } from '../../../../common/plan-limits/plan-limits.constants';
import { LoggerService } from '../../../../common/logging/logger.service';
import { createHash } from 'crypto';
import {
  TEST_USER_ID,
  TEST_TENANT_ID,
  TEST_TEAM_ID,
  TEST_PAT_ID,
  TEST_TENANT_USER_ID,
} from '../../../factories';

// Mock the user-context cache module
jest.mock('../../../../common/cache/user-context.cache', () => ({
  getUserContext: jest.fn(),
  setUserContext: jest.fn(),
  invalidateUserContext: jest.fn(),
  clearAllUserContext: jest.fn(),
}));

import {
  getUserContext,
  setUserContext,
} from '../../../../common/cache/user-context.cache';

const mockGetUserContext = getUserContext as jest.MockedFunction<typeof getUserContext>;
const mockSetUserContext = setUserContext as jest.MockedFunction<typeof setUserContext>;

// Suppress LoggerService static methods
jest.spyOn(LoggerService, 'logInfo').mockImplementation();
jest.spyOn(LoggerService, 'logDebug').mockImplementation();
jest.spyOn(LoggerService, 'logWarn').mockImplementation();
jest.spyOn(LoggerService, 'logError').mockImplementation();

const NO_LONGER_A_MEMBER = 'You are no longer a member of this organization. Ask an admin of it to invite you again.';

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

const createMockPrismaService = () => ({
  $transaction: jest.fn(),
  $queryRaw: jest.fn().mockResolvedValue([]),
  tenantUser: { findFirst: jest.fn().mockResolvedValue({ id: 'membership' }) },
  authPat: {
    create: jest.fn().mockResolvedValue({}),
    count: jest.fn().mockResolvedValue(0),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    deleteMany: jest.fn(),
    update: jest.fn(),
  },
  user: {
    findFirst: jest.fn(),
  },
});

describe('PatService', () => {
  // The scope list has its own block below; the other tests create tokens without one.
  const savedRequireScopes = process.env.PAT_REQUIRE_SCOPES;
  beforeEach(() => { process.env.PAT_REQUIRE_SCOPES = 'false'; });
  afterAll(() => {
    if (savedRequireScopes === undefined) delete process.env.PAT_REQUIRE_SCOPES;
    else process.env.PAT_REQUIRE_SCOPES = savedRequireScopes;
  });
  let service: PatService;
  let prisma: ReturnType<typeof createMockPrismaService>;
  let planLimits: { assertRoom: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrismaService();
    prisma.$transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(prisma));
    planLimits = { assertRoom: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PatService,
        { provide: PrismaService, useValue: prisma },
        { provide: PlanLimitsService, useValue: planLimits },
      ],
    }).compile();

    service = module.get<PatService>(PatService);

    // Reset cache mocks
    mockGetUserContext.mockReset();
    mockSetUserContext.mockReset();
  });

  // ==================== create() ====================

  describe('create', () => {
    const dto = {
      name: 'test-token',
      scopes: ['read:memories', 'write:memories'],
      source: 'cursor',
      expiresAt: '2026-12-01T00:00:00.000Z',
    };

    // Fixed clock for the whole block: lifetimes are asserted as exact instants (ALY-213 D-06).
    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    describe('plan limit (ALY-238 AC-15)', () => {
      it('checks max_pats of this person in this organization, after the membership check and before the write (ALY-342 BR-12)', async () => {
        await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

        expect(planLimits.assertRoom).toHaveBeenCalledWith(prisma, {
          tenantId: TEST_TENANT_ID,
          feature: PLAN_FEATURES.MAX_PATS,
          userId: TEST_USER_ID,
        });
        const order = (mock: jest.Mock) => mock.mock.invocationCallOrder[0];
        expect(order(prisma.tenantUser.findFirst)).toBeLessThan(order(planLimits.assertRoom));
        expect(order(planLimits.assertRoom)).toBeLessThan(order(prisma.authPat.create));
      });

      it('creates nothing when the limit is reached', async () => {
        const refusal = new Error('PLAN_LIMIT_REACHED');
        planLimits.assertRoom.mockRejectedValue(refusal);

        await expect(service.create(TEST_USER_ID, TEST_TENANT_ID, dto)).rejects.toBe(refusal);

        expect(prisma.authPat.create).not.toHaveBeenCalled();
      });

      it('does not count or check the limit when validation already failed', async () => {
        await expect(
          service.create(TEST_USER_ID, TEST_TENANT_ID, { ...dto, expiresAt: '2026-05-01T00:00:00.000Z' }),
        ).rejects.toThrow(BadRequestException);

        expect(prisma.authPat.count).not.toHaveBeenCalled();
        expect(planLimits.assertRoom).not.toHaveBeenCalled();
      });
    });

    it('should generate a token with fnx_ prefix', async () => {
      const result = await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      expect(result.token).toMatch(/^fnx_/);
    });

    it('should generate token in format fnx_{prefix}.{secret}', async () => {
      const result = await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      // fnx_ + 12 hex chars + . + 48 hex chars
      expect(result.token).toMatch(/^fnx_[a-f0-9]{12}\.[a-f0-9]{48}$/);
    });

    it('should store a SHA256 hash in the database, not the plaintext token', async () => {
      const result = await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      const createCall = prisma.authPat.create.mock.calls[0][0];
      const storedHash = createCall.data.hash;

      // Hash should NOT be the plaintext token
      expect(storedHash).not.toBe(result.token);

      // Independent SHA256 should match
      const expectedHash = sha256Hex(result.token);
      expect(storedHash).toBe(expectedHash);
    });

    it('should store the correct prefix (first 12 hex chars)', async () => {
      const result = await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      const createCall = prisma.authPat.create.mock.calls[0][0];
      const storedPrefix = createCall.data.prefix;

      // Token format: fnx_{prefix}.{secret}
      const tokenPrefix = result.token.slice(4).split('.')[0]; // remove 'fnx_' then get before '.'
      expect(storedPrefix).toBe(tokenPrefix);
      expect(storedPrefix).toHaveLength(12);
    });

    it('writes the organization, and only for a person who is active in it (ALY-331 D-07, AC-15)', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);
      expect(prisma.authPat.create.mock.calls[0][0].data).toMatchObject({ user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID });
      expect(prisma.tenantUser.findFirst).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID, status: 'active' },
        select: { id: true },
      });

      prisma.authPat.create.mockClear();
      prisma.tenantUser.findFirst.mockResolvedValue(null);
      await expect(service.create(TEST_USER_ID, TEST_TENANT_ID, dto)).rejects.toMatchObject({ status: 401 });
      expect(prisma.authPat.create).not.toHaveBeenCalled();
    });

    it('should pass correct owner ID to database', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      const createCall = prisma.authPat.create.mock.calls[0][0];
      expect(createCall.data.user_id).toBe(TEST_USER_ID);
    });

    it('should store dto.name in database', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      const createCall = prisma.authPat.create.mock.calls[0][0];
      expect(createCall.data.name).toBe('test-token');
    });

    it('should store scopes as JSON string', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      const createCall = prisma.authPat.create.mock.calls[0][0];
      expect(createCall.data.scopes).toBe('["read:memories","write:memories"]');
    });

    it('should default scopes to empty array when not provided', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'no-scopes' });

      const createCall = prisma.authPat.create.mock.calls[0][0];
      expect(createCall.data.scopes).toBe('[]');
    });

    it('should store source from dto', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      const createCall = prisma.authPat.create.mock.calls[0][0];
      expect(createCall.data.source).toBe('cursor');
    });

    it('should default source to "api" when not provided', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'no-source' });

      const createCall = prisma.authPat.create.mock.calls[0][0];
      expect(createCall.data.source).toBe('api');
    });

    it('should handle expiresAt correctly', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      const createCall = prisma.authPat.create.mock.calls[0][0];
      expect(createCall.data.expires_at).toBeInstanceOf(Date);
      expect(createCall.data.expires_at.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    });

    it('should set expires_at to now + 90 days when not provided (ALY-213 AC-10)', async () => {
      await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'no-expiry' });

      const createCall = prisma.authPat.create.mock.calls[0][0];
      expect(createCall.data.expires_at).toBeInstanceOf(Date);
      expect(createCall.data.expires_at.toISOString()).toBe('2026-08-30T12:00:00.000Z');
    });

    it('should return only the token (no hash, no id, no prefix)', async () => {
      const result = await service.create(TEST_USER_ID, TEST_TENANT_ID, dto);

      expect(Object.keys(result)).toEqual(['token']);
      expect(result.token).toBeDefined();
    });

    describe('PAT_REQUIRE_SCOPES (ALY-213 AC-07)', () => {
      const original = process.env.PAT_REQUIRE_SCOPES;
      const base = { name: 'scoped', source: 'api' };

      afterEach(() => {
        if (original === undefined) delete process.env.PAT_REQUIRE_SCOPES;
        else process.env.PAT_REQUIRE_SCOPES = original;
      });

      async function rejection(scopes: string[] | undefined) {
        const error = await service.create(TEST_USER_ID, TEST_TENANT_ID, { ...base, scopes }).catch((e) => e);
        expect(error).toBeInstanceOf(BadRequestException);
        expect(prisma.authPat.create).not.toHaveBeenCalled();
        return (error as BadRequestException).getResponse() as Record<string, unknown>;
      }

      it('flag off stores the scopes exactly as given, even unknown or empty', async () => {
        process.env.PAT_REQUIRE_SCOPES = 'false';
        await service.create(TEST_USER_ID, TEST_TENANT_ID, { ...base, scopes: ['agent_runs:read', 'read:modes'] });
        await service.create(TEST_USER_ID, TEST_TENANT_ID, { ...base });
        const stored = prisma.authPat.create.mock.calls.map((c: any[]) => c[0].data.scopes);
        expect(stored).toEqual([JSON.stringify(['agent_runs:read', 'read:modes']), '[]']);
      });

      it('flag off keeps an explicit empty list a 400 in the ValidationPipe shape', async () => {
        process.env.PAT_REQUIRE_SCOPES = 'false';
        const error = await service.create(TEST_USER_ID, TEST_TENANT_ID, { ...base, scopes: [] }).catch((e) => e);
        expect(error).toBeInstanceOf(BadRequestException);
        const body = error.getResponse();
        expect(body.code).toBe('VALIDATION_FAILED');
        expect(body.details.fields).toEqual([
          { field: 'scopes', constraints: ['arrayNotEmpty'], messages: ['scopes should not be empty'] },
        ]);
        expect(prisma.authPat.create).not.toHaveBeenCalled();
      });

      it('flag on rejects a missing list, an empty list, unknown and removed scopes with the allowed list', async () => {
        process.env.PAT_REQUIRE_SCOPES = 'true';
        for (const scopes of [undefined, [], ['bogus'], ['read:modes'], ['write:modes', 'read:memories']]) {
          prisma.authPat.create.mockClear();
          const body = await rejection(scopes);
          expect(body.message).toBe('pat.scopes_invalid');
          expect(body.allowed_scopes).toEqual([...PAT_SCOPES]);
        }
      });

      it('flag on names the invalid scopes in the error', async () => {
        process.env.PAT_REQUIRE_SCOPES = 'true';
        const body = await rejection(['read:memories', 'read:modes']);
        expect(body.invalid_scopes).toEqual(['read:modes']);
      });

      it('flag on stores the normalized canonical deduplicated list', async () => {
        process.env.PAT_REQUIRE_SCOPES = 'true';
        await service.create(TEST_USER_ID, TEST_TENANT_ID, {
          ...base,
          scopes: ['agent_runs:read', 'write:projects', 'read:agent_runs'],
        });
        const data = prisma.authPat.create.mock.calls[0][0].data;
        expect(JSON.parse(data.scopes)).toEqual(['read:agent_runs', 'write:projects']);
      });
    });

    describe('expiry at creation (ALY-99 AC-03)', () => {
      const NOW = new Date('2026-06-01T12:00:00.000Z');

      beforeEach(() => {
        jest.useFakeTimers().setSystemTime(NOW);
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it.each([
        ['in the past', new Date(NOW.getTime() - 1000).toISOString()],
        ['equal to now', NOW.toISOString()],
      ])('should reject an expiry %s with 400 and persist nothing', async (_label, expiresAt) => {
        await expect(service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'late', expiresAt })).rejects.toMatchObject({
          status: 400,
          message: 'pat.expires_in_past',
        });
        expect(prisma.authPat.create).not.toHaveBeenCalled();
      });

      it('should accept an expiry one millisecond in the future', async () => {
        const expiresAt = new Date(NOW.getTime() + 1).toISOString();

        await expect(service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'ok', expiresAt })).resolves.toHaveProperty('token');
        expect(prisma.authPat.create.mock.calls[0][0].data.expires_at.toISOString()).toBe(expiresAt);
      });

      it('should accept an omitted expiry and default it to 90 days', async () => {
        await expect(service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'forever' })).resolves.toHaveProperty('token');
        expect(prisma.authPat.create.mock.calls[0][0].data.expires_at.toISOString()).toBe('2026-08-30T12:00:00.000Z');
      });
    });

    describe('lifetime bounds (ALY-213 D-06, AC-10)', () => {
      const NOW = new Date('2026-06-01T12:00:00.000Z');
      const DAY = 24 * 60 * 60 * 1000;

      it('exports the lifetime constants', () => {
        expect(PAT_DEFAULT_LIFETIME_DAYS).toBe(90);
        expect(PAT_MAX_LIFETIME_DAYS).toBe(365);
      });

      it('accepts exactly 365 days and stores it unchanged', async () => {
        const expiresAt = new Date(NOW.getTime() + 365 * DAY).toISOString();
        await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'max', expiresAt });
        expect(prisma.authPat.create.mock.calls[0][0].data.expires_at.toISOString()).toBe(expiresAt);
      });

      it.each([
        ['one millisecond over 365 days', 365 * DAY + 1],
        ['10 years', 3650 * DAY],
      ])('rejects %s with 400 naming the maximum and persists nothing', async (_label, offset) => {
        const expiresAt = new Date(NOW.getTime() + offset).toISOString();
        const error = await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'long', expiresAt }).catch((e) => e);
        expect(error).toBeInstanceOf(BadRequestException);
        expect(error.getStatus()).toBe(400);
        expect(error.getResponse()).toEqual({
          message: 'pat.expires_too_far',
          max_days: 365,
        });
        expect(prisma.authPat.create).not.toHaveBeenCalled();
      });

      it('checks the past before the maximum', async () => {
        await expect(
          service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'late', expiresAt: new Date(NOW.getTime() - 1).toISOString() }),
        ).rejects.toMatchObject({ message: 'pat.expires_in_past' });
      });
    });

    it('should generate unique tokens on consecutive calls', async () => {
      const result1 = await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'token-1' });
      const result2 = await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'token-2' });

      expect(result1.token).not.toBe(result2.token);
    });
  });

  // ==================== list() ====================

  describe('list', () => {
    it('should return PATs of the given owner in the given organization', async () => {
      const mockPats = [
        { id: 'pat-1', name: 'token-1', prefix: 'abc', scopes: '[]', source: 'api', expires_at: null, last_used_at: null, created_at: new Date() },
        { id: 'pat-2', name: 'token-2', prefix: 'def', scopes: '[]', source: 'cursor', expires_at: null, last_used_at: null, created_at: new Date() },
      ];
      prisma.authPat.findMany.mockResolvedValue(mockPats);

      const result = await service.list(TEST_USER_ID, TEST_TENANT_ID);

      expect(result).toEqual(mockPats.map(({ scopes: _raw, ...rest }) => ({ ...rest, scopes: [], legacy: true })));
      expect(prisma.authPat.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID },
        }),
      );
    });

    it('returns parsed scopes and the legacy flag instead of the raw column (ALY-213 D-08)', async () => {
      const row = (id: string, scopes: unknown) => ({ id, name: id, prefix: 'p', scopes, source: 'api', expires_at: null, last_used_at: null, created_at: new Date() });
      prisma.authPat.findMany.mockResolvedValue([
        row('scoped', '["agent_runs:read","bogus","write:kb"]'),
        row('empty', '[]'),
        row('unknown', '["read:modes"]'),
        row('broken', 'not json'),
        row('object', '{}'),
      ]);

      const result = await service.list(TEST_USER_ID, TEST_TENANT_ID);

      const byId = Object.fromEntries(result.map((p) => [p.id, p]));
      expect(byId.scoped).toMatchObject({ scopes: ['read:agent_runs', 'write:kb'], legacy: false });
      expect(byId.empty).toMatchObject({ scopes: [], legacy: true });
      expect(byId.unknown).toMatchObject({ scopes: [], legacy: true });
      expect(byId.broken).toMatchObject({ scopes: [], legacy: false });
      expect(byId.object).toMatchObject({ scopes: [], legacy: false });
      expect(byId.scoped).toHaveProperty('name', 'scoped');
      expect(byId.scoped).toHaveProperty('prefix', 'p');
    });

    it('should select only safe fields (no hash)', async () => {
      prisma.authPat.findMany.mockResolvedValue([]);

      await service.list(TEST_USER_ID, TEST_TENANT_ID);

      const call = prisma.authPat.findMany.mock.calls[0][0];
      const selectedFields = Object.keys(call.select);

      expect(selectedFields).toContain('id');
      expect(selectedFields).toContain('name');
      expect(selectedFields).toContain('prefix');
      expect(selectedFields).toContain('scopes');
      expect(selectedFields).toContain('source');
      expect(selectedFields).toContain('expires_at');
      expect(selectedFields).toContain('last_used_at');
      expect(selectedFields).toContain('created_at');
      expect(selectedFields).not.toContain('hash');
    });

    it('should order by created_at descending', async () => {
      prisma.authPat.findMany.mockResolvedValue([]);

      await service.list(TEST_USER_ID, TEST_TENANT_ID);

      expect(prisma.authPat.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: { created_at: 'desc' },
        }),
      );
    });

    it('should return empty array when owner has no PATs', async () => {
      prisma.authPat.findMany.mockResolvedValue([]);

      const result = await service.list(TEST_USER_ID, TEST_TENANT_ID);

      expect(result).toEqual([]);
    });
  });

  // ==================== revoke() ====================

  describe('revoke', () => {
    it('should delete PAT matching id, owner and organization (ownership validation)', async () => {
      prisma.authPat.deleteMany.mockResolvedValue({ count: 1 });

      await service.revoke(TEST_USER_ID, TEST_TENANT_ID, TEST_PAT_ID);

      expect(prisma.authPat.deleteMany).toHaveBeenCalledWith({
        where: {
          id: TEST_PAT_ID,
          user_id: TEST_USER_ID,
          tenant_id: TEST_TENANT_ID,
        },
      });
    });

    it('should use deleteMany (not delete) for safe ownership check', async () => {
      prisma.authPat.deleteMany.mockResolvedValue({ count: 0 });

      await service.revoke(TEST_USER_ID, TEST_TENANT_ID, 'non-existent-id');

      // deleteMany doesn't throw on 0 matches, delete would throw
      expect(prisma.authPat.deleteMany).toHaveBeenCalled();
    });
  });

  it('refuses to create, list or revoke without an organization: an undefined filter would mean all of them (ALY-331 AC-03)', async () => {
    for (const none of [undefined, null, ''] as never[]) {
      await expect(service.create(TEST_USER_ID, none, { name: 'x' })).rejects.toMatchObject({ status: 401 });
      await expect(service.list(TEST_USER_ID, none)).rejects.toMatchObject({ status: 401 });
      await expect(service.revoke(TEST_USER_ID, none, TEST_PAT_ID)).rejects.toMatchObject({ status: 401 });
    }
    for (const method of ['create', 'count', 'findMany', 'deleteMany'] as const) expect(prisma.authPat[method]).not.toHaveBeenCalled();
  });

  // ==================== resolveBearer() ====================

  describe('resolveBearer', () => {
    it('should return null when authorization is undefined', async () => {
      const result = await service.resolveBearer(undefined);
      expect(result).toBeNull();
    });

    it('should return null when authorization is empty string', async () => {
      const result = await service.resolveBearer('');
      expect(result).toBeNull();
    });

    it('should return null when scheme is not Bearer', async () => {
      const result = await service.resolveBearer('Basic pat_abc123.secret456');
      expect(result).toBeNull();
      expect(prisma.authPat.findFirst).not.toHaveBeenCalled();
    });

    it('should return null when token does not start with fnx_ or pat_', async () => {
      const result = await service.resolveBearer('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.xxx.yyy');
      expect(result).toBeNull();
      expect(prisma.authPat.findFirst).not.toHaveBeenCalled();
    });

    it('should accept legacy pat_ prefix tokens', async () => {
      const token = 'pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef';
      prisma.authPat.findFirst.mockResolvedValue(null);
      await service.resolveBearer(`Bearer ${token}`);
      expect(prisma.authPat.findFirst).toHaveBeenCalled();
    });

    it('should compute SHA256 hash of the token and query database', async () => {
      const token = 'fnx_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef';
      const expectedHash = sha256Hex(token);

      prisma.authPat.findFirst.mockResolvedValue(null);

      await service.resolveBearer(`Bearer ${token}`);

      expect(prisma.authPat.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            hash: expectedHash,
          }),
        }),
      );
    });

    it('should filter out expired PATs in the database query', async () => {
      prisma.authPat.findFirst.mockResolvedValue(null);

      await service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef');

      const call = prisma.authPat.findFirst.mock.calls[0][0];
      expect(call.where.OR).toEqual([
        { expires_at: null },
        { expires_at: { gt: expect.any(Date) } },
      ]);
    });

    it('should return null when PAT not found in database', async () => {
      prisma.authPat.findFirst.mockResolvedValue(null);

      const result = await service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef');

      expect(result).toBeNull();
      expect(prisma.authPat.update).not.toHaveBeenCalled();
    });

    /** A user row as the identity loader selects it: active user, active membership of an active tenant. */
    const activeUserRow = (overrides: Record<string, unknown> = {}) => ({
      status: 'active',
      tenant_users: [{ status: 'active', tenant: { id: TEST_TENANT_ID, status: 'active', mfa_required: false } }],
      team_members: [{ team_id: TEST_TEAM_ID, team: { tenant_id: TEST_TENANT_ID } }],
      ...overrides,
    });

    beforeEach(() => {
      prisma.authPat.findFirst.mockResolvedValue({ id: TEST_PAT_ID, user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID });
      prisma.authPat.update.mockResolvedValue({});
      prisma.user.findFirst.mockResolvedValue(activeUserRow());
    });

    it('should update last_used_at when PAT is valid', async () => {
      await service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef');

      expect(prisma.authPat.update).toHaveBeenCalledWith({
        where: { id: TEST_PAT_ID },
        data: { last_used_at: expect.any(Date) },
      });
    });

    it('should return ownerId, tenantId, teamId and teamIds from the status-checked loader, never from the cache (ALY-192 BR-03)', async () => {
      // Even a cached context for the user is ignored on the PAT path.
      mockGetUserContext.mockReturnValue({ userId: TEST_USER_ID, tenantId: 'cached-tenant', teamIds: ['cached-team'] });

      const result = await service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef');

      expect(result).toEqual({
        ownerId: TEST_USER_ID,
        patId: TEST_PAT_ID,
        tenantId: TEST_TENANT_ID,
        teamId: TEST_TEAM_ID,
        teamIds: [TEST_TEAM_ID],
        scopes: [],
        scopeState: 'malformed',
      });
      expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
      expect(mockGetUserContext).not.toHaveBeenCalled();
      expect(mockSetUserContext).not.toHaveBeenCalled();
    });

    it.each([
      ['a JSON array text', '["agent_runs:read","read:memories"]', ['read:agent_runs', 'read:memories'], 'scoped'],
      ['an array', ['agent_runs:read'], ['read:agent_runs'], 'scoped'],
      ['unknown extras beside a recognized scope', '["read:kb","bogus"]', ['read:kb'], 'scoped'],
      ['an empty array', '[]', [], 'legacy'],
      ['unknown only', '["bogus"]', [], 'legacy'],
      ['the removed modes scope', '["read:modes"]', [], 'legacy'],
      ['malformed text', 'agent_runs:read', [], 'malformed'],
      ['a non-array JSON', '{"a":1}', [], 'malformed'],
      ['null text', 'null', [], 'malformed'],
    ])('should expose normalized scopes and scopeState (ALY-213 D-03, AC-09) from %s', async (_label, stored, expected, state) => {
      prisma.authPat.findFirst.mockResolvedValue({ id: TEST_PAT_ID, user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID, scopes: stored });

      const result = await service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef');

      expect(result?.scopes).toEqual(expected);
      expect(result?.scopeState).toBe(state);
    });

    it('should ask the database for active memberships only (ALY-192 BR-04)', async () => {
      await service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef');

      const query = prisma.user.findFirst.mock.calls[0][0];
      expect(query.where).toEqual({ id: TEST_USER_ID });
      expect(query.select.status).toBe(true);
      expect(query.select.tenant_users.where).toEqual({ status: 'active' });
      expect(query.select.tenant_users.select.tenant.select).toEqual({ id: true, status: true, mfa_required: true });
    });

    it('should reject a user without an active membership with 401 and cache nothing', async () => {
      prisma.user.findFirst.mockResolvedValue(activeUserRow({ tenant_users: [], team_members: [] }));

      await expect(
        service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef'),
      ).rejects.toMatchObject({ status: 401, message: NO_LONGER_A_MEMBER });
      expect(mockSetUserContext).not.toHaveBeenCalled();
    });

    it('should refuse a token that names no organization with 401 before the person is read (ALY-331 D-07)', async () => {
      prisma.authPat.findFirst.mockResolvedValue({ id: TEST_PAT_ID, user_id: TEST_USER_ID, tenant_id: null });

      await expect(
        service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef'),
      ).rejects.toMatchObject({ status: 401 });
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });

    it('should reject an inactive user with 401 USER_INACTIVE (ALY-192 AC-10)', async () => {
      prisma.user.findFirst.mockResolvedValue(activeUserRow({ status: 'suspended' }));

      await expect(
        service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef'),
      ).rejects.toMatchObject({ status: 401, response: { code: 'USER_INACTIVE' } });
    });

    it('should handle user with no team (teamId undefined)', async () => {
      prisma.user.findFirst.mockResolvedValue(activeUserRow({ team_members: [] }));

      const result = await service.resolveBearer('Bearer pat_abcdef012345.0123456789abcdef0123456789abcdef0123456789abcdef');

      expect(result?.teamId).toBeUndefined();
      expect(result?.teamIds).toEqual([]);
    });
  });

  // ==================== Security ====================

  describe('Security', () => {
    it('should never expose the hash value in any return', async () => {
      // create returns only { token }
      const createResult = await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'sec-test' });
      expect(Object.keys(createResult)).toEqual(['token']);

      // list selects without hash
      prisma.authPat.findMany.mockResolvedValue([]);
      await service.list(TEST_USER_ID, TEST_TENANT_ID);
      const listCall = prisma.authPat.findMany.mock.calls[0][0];
      expect(listCall.select.hash).toBeUndefined();
    });

    it('should use SHA256 for hashing (verifiable)', async () => {
      const result = await service.create(TEST_USER_ID, TEST_TENANT_ID, { name: 'hash-test' });

      const createCall = prisma.authPat.create.mock.calls[0][0];
      const storedHash = createCall.data.hash;

      // Independently compute SHA256
      const independentHash = sha256Hex(result.token);

      expect(storedHash).toBe(independentHash);
      expect(storedHash).toHaveLength(64); // SHA256 hex is always 64 chars
    });
  });
});
