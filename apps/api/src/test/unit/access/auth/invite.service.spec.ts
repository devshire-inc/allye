import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  GoneException,
  Logger,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { JoinPassService } from '../../../../access/auth-bridge/join-pass.service.js';
import { bridgeError } from '../../../../access/auth-bridge/auth-bridge.types.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { TermsRepository } from '../../../../modules/terms/infrastructure/terms.repository.js';
import { ReadOnlyCheck } from '../../../../access/permissions/read-only-check.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';

/** Current acceptance fields every invite acceptance now carries (ALY-241 AC-10). */
const ACCEPT = { acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION } as const;

// ── Helpers ──────────────────────────────────────────────────────────

// ── Mocks ────────────────────────────────────────────────────────────

function createMockUser(overrides: Record<string, any> = {}) {
  return {
    id: 'user-uuid-1',
    name: 'John Doe',
    email: 'john@example.com',
    status: 'invited',
    tenant_users: [
      {
        id: 'tu-tenant-uuid-1',
        tenant_id: 'tenant-uuid-1',
        name: 'Typed Name',
        status: 'invited',
        created_at: new Date('2026-01-01T00:00:00Z'),
        tenant: {
          id: 'tenant-uuid-1',
          user_id: 'owner-1',
          status: 'active',
          name: 'Acme Corp',
          type: 'enterprise',
          plan: { id: 'plan-1', name: 'Pro', type: 'paid' },
        },
      },
    ],
    team_members: [
      {
        role: 'member',
        team: {
          id: 'team-uuid-1',
          name: 'Engineering',
          prefix: 'ENG',
          tenant_id: 'tenant-uuid-1',
        },
      },
    ],
    ...overrides,
  };
}

describe('InviteService', () => {
  let service: InviteService;
  let mockI18n: { translate: jest.Mock };
  let mockSupabaseService: {
    updateUserPassword: jest.Mock;
    confirmUserEmail: jest.Mock;
  };
  let termsRepo: { insertMany: jest.Mock };
  let terms: TermsService;
  let recordSpy: jest.SpyInstance;
  let passes: { redeem: jest.Mock };
  let links: { peek: jest.Mock; consume: jest.Mock; revokeOthers: jest.Mock };
  let mockPrisma: {
    user: { findUnique: jest.Mock; findFirst: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    $queryRaw: jest.Mock;
    tenantUser: { updateMany: jest.Mock };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    mockI18n = { translate: jest.fn().mockImplementation((key: string) => key) };
    mockSupabaseService = {
      updateUserPassword: jest.fn().mockResolvedValue(undefined),
      confirmUserEmail: jest.fn().mockResolvedValue(undefined),
    };
    mockPrisma = {
      user: {
        findUnique: jest.fn(),
        // the read under the lock: the same person, unless a test says otherwise
        findFirst: jest.fn(async () => mockPrisma.user.findUnique()),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'u' }]),
      tenantUser: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      $transaction: jest.fn(),
    };
    mockPrisma.$transaction.mockImplementation(async (arg: any) =>
      typeof arg === 'function' ? arg(mockPrisma) : arg,
    );
    links = {
      peek: jest.fn().mockResolvedValue({ userId: 'user-uuid-1', payload: { tenantId: 'tenant-uuid-1' } }),
      consume: jest.fn().mockResolvedValue(undefined),
      revokeOthers: jest.fn().mockResolvedValue(undefined),
    };
    passes = { redeem: jest.fn().mockResolvedValue('user-uuid-1') };
    termsRepo = { insertMany: jest.fn().mockResolvedValue(undefined) };
    terms = new TermsService(termsRepo as unknown as TermsRepository);
    recordSpy = jest.spyOn(terms, 'record');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InviteService,
        { provide: I18nService, useValue: mockI18n },
        { provide: SupabaseService, useValue: mockSupabaseService },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: LinkService, useValue: links },
        { provide: TermsService, useValue: terms },
        { provide: JoinPassService, useValue: passes },
      ],
    }).compile();

    service = module.get<InviteService>(InviteService);
  });

  /** Accepts with the link of one organization of the user: by default the first whose membership can accept. */
  const accept = (user: ReturnType<typeof createMockUser>, userAgent?: string) => {
    const memberships = user.tenant_users as Array<{ tenant_id: string; status: string }>;
    const chosen = memberships.find((m) => m.status === 'invited' || m.status === 'active') ?? memberships[0];
    links.peek.mockResolvedValue({ userId: user.id, payload: { tenantId: chosen?.tenant_id } });
    return service.acceptInvite({ linkToken: 'LT', password: 'Password123!', ...ACCEPT }, userAgent);
  };

  describe('acceptInvite() — without a password (ALY-373 AC-12)', () => {
    const body = { linkToken: 'LT', ...ACCEPT };
    beforeEach(() => mockPrisma.user.findUnique.mockResolvedValue(createMockUser()));
    afterEach(() => delete process.env.AUTH_PASSWORDS_ENDED);

    async function joinsWithoutTheProvider(extra: object) {
      await expect(service.acceptInvite({ ...body, ...extra })).resolves.toEqual({ message: 'users.invite_accepted' });
      expect(mockPrisma.user.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'active' }) }));
      expect(links.revokeOthers).toHaveBeenCalledWith('user-uuid-1');
      expect(links.consume).toHaveBeenCalledWith('invite', 'LT');
      expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
      expect(mockSupabaseService.confirmUserEmail).not.toHaveBeenCalled();
    }

    it('joins and leaves the address unconfirmed at the provider', () => joinsWithoutTheProvider({}));

    it('while passwords ended, ignores a password that an older app sends', async () => {
      process.env.AUTH_PASSWORDS_ENDED = 'true';
      await joinsWithoutTheProvider({ password: 'Password123!' });
    });

    it('while passwords ended, a password next to a pass is ignored too: the pass decides', async () => {
      process.env.AUTH_PASSWORDS_ENDED = 'true';
      await service.acceptInvite({ ...body, joinPass: 'JP', password: 'Password123!' }).catch(() => undefined);
      expect(passes.redeem).toHaveBeenCalledWith('JP', 'LT');
    });

    it('still needs the terms', async () => {
      await expect(service.acceptInvite({ linkToken: 'LT' })).rejects.toMatchObject({ status: 422 });
      expect(links.peek).not.toHaveBeenCalled();
    });
  });

  // ── acceptInvite — terms acceptance (ALY-241 AC-10, AC-11, D-82) ───
  describe('ALY-380 AC-10: an invitation to a read-only organization', () => {
    const findUnique = jest.fn();
    const readOnlyService = () => {
      Object.assign(mockPrisma, { organizationEntitlement: { findUnique } });
      const check = new ReadOnlyCheck(mockPrisma as unknown as PrismaService, { enforceReadOnly: true });
      return new InviteService(mockI18n as never, mockSupabaseService as never, mockPrisma as never, links as never, terms, passes as never, check);
    };
    const nothingUsed = () => {
      for (const write of [mockPrisma.user.update, mockPrisma.tenantUser.updateMany, links.consume, links.revokeOthers, mockSupabaseService.updateUserPassword]) expect(write).not.toHaveBeenCalled();
    };
    const day = 24 * 3_600_000;
    beforeEach(() => {
      jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
      findUnique.mockReset().mockResolvedValue({ plan: 'team', read_only_at: new Date(Date.now() - day), checked_at: new Date(Date.now() - day), reason: 'cancelled' });
    });

    it('is refused for a new account and is not used up', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser());
      await expect(readOnlyService().acceptInvite({ linkToken: 'LT', password: 'Password123!', ...ACCEPT })).rejects.toMatchObject({ status: 403, response: { code: 'ORGANIZATION_READ_ONLY' } });
      expect(findUnique.mock.calls).toEqual([[expect.objectContaining({ where: { tenant_id: 'tenant-uuid-1' } })]]);
      nothingUsed();
    });

    it('is refused for somebody who is signed in to another organization', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser({ status: 'active' }));
      await expect(readOnlyService().joinInvite({ principal: 'jwt', userId: 'user-uuid-1' }, 'LT')).rejects.toMatchObject({ response: { code: 'ORGANIZATION_READ_ONLY' } });
      nothingUsed();
    });

    it('answers 503 and claims nothing when the state cannot be read', async () => {
      jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
      findUnique.mockRejectedValue(new Error('down'));
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser({ status: 'active' }));
      await expect(readOnlyService().joinInvite({ principal: 'jwt', userId: 'user-uuid-1' }, 'LT')).rejects.toMatchObject({ status: 503 });
      nothingUsed();
    });
  });

  describe('acceptInvite() — terms acceptance', () => {
    const bodyOf = (e: any) => e.getResponse() as Record<string, unknown>;
    const payloads: Array<[string, (extra: Record<string, unknown>) => any]> = [
      ['link', (extra) => ({ linkToken: 'LT', password: 'Password123!', ...extra })],
    ];
    const stale = { acceptedTerms: true, termsVersion: '1999-01-01', privacyVersion: PRIVACY_VERSION };

    function expectNothingTouched() {
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
      expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
      expect(mockSupabaseService.confirmUserEmail).not.toHaveBeenCalled();
      expect(links.peek).not.toHaveBeenCalled();
      expect(links.consume).not.toHaveBeenCalled();
      expect(termsRepo.insertMany).not.toHaveBeenCalled();
    }

    beforeEach(() => {
      mockPrisma.user.findUnique.mockResolvedValue(createMockUser());
    });

    it.each(payloads)('%s path: missing acceptance -> 422 TERMS_NOT_ACCEPTED, nothing claimed or written', async (_n, make) => {
      const err = await service.acceptInvite(make({})).catch((e) => e);
      expect(err.getStatus()).toBe(422);
      expect(bodyOf(err)).toMatchObject({ code: 'TERMS_NOT_ACCEPTED', termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
      expectNothingTouched();
    });

    it.each(payloads)('%s path: acceptedTerms false -> 422', async (_n, make) => {
      const err = await service.acceptInvite(make({ ...ACCEPT, acceptedTerms: false })).catch((e) => e);
      expect(err.getStatus()).toBe(422);
      expectNothingTouched();
    });

    it.each(payloads)('%s path: stale version -> 409 TERMS_VERSION_STALE with current versions, nothing claimed or written', async (_n, make) => {
      const err = await service.acceptInvite(make(stale)).catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(bodyOf(err)).toMatchObject({ code: 'TERMS_VERSION_STALE', termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
      expectNothingTouched();
    });

    it('link path: records once with the membership tenant of the record after the password write', async () => {
      const user = createMockUser();
      user.tenant_users.push({
        id: 'tu-tenant-uuid-2',
        tenant_id: 'tenant-uuid-2',
        name: 'Typed Name',
        status: 'invited',
        created_at: new Date('2026-01-02T00:00:00Z'),
        tenant: { id: 'tenant-uuid-2', user_id: 'owner-2', status: 'active', name: 'Other', type: 'enterprise', plan: null as any },
      });
      mockPrisma.user.findUnique.mockResolvedValue(user);
      links.peek.mockResolvedValue({ userId: user.id, payload: { tenantId: 'tenant-uuid-2' } });
      await service.acceptInvite({ linkToken: 'LT', password: 'Password123!', ...ACCEPT }, 'agent/2');
      expect(recordSpy).toHaveBeenCalledTimes(1);
      expect(recordSpy).toHaveBeenCalledWith(user.id, { terms: TERMS_VERSION, privacy: PRIVACY_VERSION }, 'tenant-uuid-2', 'agent/2');
      expect(recordSpy.mock.invocationCallOrder[0]).toBeGreaterThan(mockSupabaseService.confirmUserEmail.mock.invocationCallOrder[0]);
    });

    it('a failing password write records nothing', async () => {
      const user = createMockUser();
      mockSupabaseService.updateUserPassword.mockRejectedValue(new Error('provider'));
      await accept(user).catch(() => undefined);
      expect(recordSpy).not.toHaveBeenCalled();
    });

    it.each(payloads)('%s path: a record failure is logged as terms_record_failed (user id only) and the invite still succeeds (D-82)', async (_n, make) => {
      const logError = jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});
      try {
        recordSpy.mockRejectedValue(new Error('db down secret@example.com'));
        await expect(service.acceptInvite(make(ACCEPT))).resolves.toBeDefined();
        expect(logError).toHaveBeenCalledWith('terms_record_failed', { data: { userId: 'user-uuid-1' } });
        expect(JSON.stringify(logError.mock.calls)).not.toContain('secret@example.com');
        if (_n === 'link') expect(links.consume).toHaveBeenCalled();
      } finally {
        logError.mockRestore();
      }
    });
  });

  // ── acceptInvite — tenant scoping (ALY-52) ─────────────────────────
  describe('acceptInvite() — tenant scoping', () => {
    const membership = (tenantId: string, status: string, createdAt = '2026-01-01T00:00:00Z') => ({
      id: `tu-${tenantId}`,
      tenant_id: tenantId,
      name: 'Typed Name',
      status,
      created_at: new Date(createdAt),
      tenant: { id: tenantId, user_id: 'owner-1', status: 'active', name: `Tenant ${tenantId}`, type: 'enterprise', plan: null },
    });
    const expectNoWrites = () => {
      expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
      expect(mockSupabaseService.confirmUserEmail).not.toHaveBeenCalled();
      expect(mockPrisma.tenantUser.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    };

    it('AC-01: activates only the invited tenant membership, with the name typed in that invite', async () => {
      const user = createMockUser({
        tenant_users: [membership('tenant-A', 'inactive'), membership('tenant-B', 'invited')],
        team_members: [],
      });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await accept(user);

      expect(mockPrisma.tenantUser.updateMany.mock.calls).toEqual([
        [{ where: { id: 'tu-tenant-B', status: 'invited' }, data: { status: 'active', name: 'Typed Name', updated_at: expect.any(Date) } }],
      ]);
      expect(mockPrisma.user.update.mock.calls).toEqual([
        [{ where: { id: user.id }, data: { status: 'active', name: 'Typed Name', updated_at: expect.any(Date) } }],
      ]);
    });

    it('AC-02: an active membership of an account that was never activated (an invite of before ALY-332) is accepted too', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'active')], team_members: [] });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await accept(user);

      expect(mockPrisma.tenantUser.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'tu-tenant-1', status: 'active' } }));
    });

    it('ALY-332 AC-04, AC-24: other organizations never get a member by this acceptance; one the person owns stays', async () => {
      const own = membership('own', 'active');
      own.tenant.user_id = 'user-uuid-1';
      const user = createMockUser({
        tenant_users: [membership('here', 'invited'), membership('old', 'active'), membership('off', 'suspended'), membership('new', 'invited'), membership('gone', 'inactive'), own],
      });
      mockPrisma.user.findUnique.mockResolvedValue(user);
      const changes = () => mockPrisma.tenantUser.updateMany.mock.calls.map(([{ where, data }]) => `${where.id} ${where.status}>${data.status}`);

      await accept(user);
      expect(changes()).toEqual(['tu-here invited>active', 'tu-old active>invited', 'tu-off suspended>inactive']);

      // AC-26: the same rows go back when the provider fails, only as the claim left them
      mockPrisma.tenantUser.updateMany.mockClear();
      mockSupabaseService.updateUserPassword.mockRejectedValue(new Error('boom'));
      await expect(accept(user)).rejects.toThrow(InternalServerErrorException);
      expect(changes().slice(3)).toEqual(['tu-here active>invited', 'tu-old invited>active', 'tu-off inactive>suspended']);
      const at = mockPrisma.tenantUser.updateMany.mock.calls[0][0].data.updated_at;
      for (const [{ where }] of mockPrisma.tenantUser.updateMany.mock.calls.slice(3)) expect(where.updated_at).toBe(at);
      expect(mockPrisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: user.id, status: 'active' },
        data: { status: 'invited', name: 'John Doe', updated_at: expect.any(Date) },
      });
    });

    it('ends the open signup and recovery links before the password is written', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await accept(user);

      expect(links.revokeOthers).toHaveBeenCalledWith(user.id);
      expect(links.revokeOthers.mock.invocationCallOrder[0]).toBeLessThan(mockSupabaseService.updateUserPassword.mock.invocationCallOrder[0]);
    });

    it('a link that cannot be ended after the acceptance is logged with ids only, and the person has joined', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      links.consume.mockRejectedValue(new Error('store down LT'));
      const log = jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

      await expect(accept(user)).resolves.toBeDefined();

      expect(log.mock.calls).toEqual([['invite_link_not_ended', { tenant: { id: 'tenant-uuid-1' }, user: { id: user.id } }]]);
      log.mockRestore();
    });

    it('a single suspended membership is rejected (400) with no writes', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-A', 'suspended')] });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await expect(
        accept(user),
      ).rejects.toThrow('auth.invite.membership_not_active');

      expectNoWrites();
    });

    it('a single inactive membership is rejected (400) with no writes', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-A', 'inactive')] });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await expect(
        accept(user),
      ).rejects.toThrow('auth.invite.membership_not_active');

      expectNoWrites();
    });

    it('claims the invite before writing the password to Supabase', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')], team_members: [] });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await accept(user);

      const claimOrder = mockPrisma.tenantUser.updateMany.mock.invocationCallOrder[0];
      const supabaseOrder = mockSupabaseService.updateUserPassword.mock.invocationCallOrder[0];
      expect(claimOrder).toBeLessThan(supabaseOrder);
    });

    it('ALY-214 D-01: locks the user row before any claim write', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')], team_members: [] });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await accept(user);

      expect(mockPrisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        mockPrisma.user.findFirst.mock.invocationCallOrder[0],
      );
      expect(String((mockPrisma.$queryRaw.mock.calls[0][0] as any).text ?? (mockPrisma.$queryRaw.mock.calls[0][0] as any).join('?'))).toMatch(/FOR UPDATE/);
    });

    it('ALY-214 D-01: refuses to claim a user deleted by a concurrent removal', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')], team_members: [] });
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockPrisma.user.findFirst.mockResolvedValue({ status: 'deleted', name: '', tenant_users: [] });

      await expect(
        accept(user),
      ).rejects.toThrow('auth.invite.claim_failed');

      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.tenantUser.updateMany).not.toHaveBeenCalled();
      expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
    });

    it('a lost claim (user already activated concurrently) is rejected before Supabase', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')] });
      mockPrisma.user.findUnique.mockResolvedValue(user);
      const winner = { ...user, status: 'active', tenant_users: [membership('tenant-1', 'active')] };
      mockPrisma.user.findFirst.mockResolvedValue(winner);

      await expect(
        accept(user),
      ).rejects.toThrow('auth.invite.already_used');

      expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
      expect(mockPrisma.tenantUser.updateMany).not.toHaveBeenCalled();
    });

    it('a lost membership claim (count 0) is rejected before Supabase', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')] });
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockPrisma.tenantUser.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        accept(user),
      ).rejects.toThrow('auth.invite.claim_failed');

      expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
    });

    describe('ALY-245 AC-08: the invite tenant was purged', () => {
      const lockRowThen = (tenantRows: Array<{ status: string }>) =>
        mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: 'u' }]).mockResolvedValueOnce(tenantRows);
      const expectGone = async (call: () => Promise<unknown>) => {
        const error = await call().catch((e) => e);
        expect(error).toBeInstanceOf(GoneException);
        expect((error as GoneException).getStatus()).toBe(410);
        expect((error as GoneException).getResponse()).toMatchObject({ code: 'INVITE_TENANT_GONE' });
        expect(mockPrisma.user.update).not.toHaveBeenCalled();
        expect(mockPrisma.tenantUser.updateMany).not.toHaveBeenCalled();
        expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
      };

      it.each([
        ['cancelled', [{ status: 'cancelled' }]],
        ['missing', []],
      ])('a %s tenant answers 410 INVITE_TENANT_GONE before any write', async (_name, rows) => {
        const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')], team_members: [] });
        mockPrisma.user.findUnique.mockResolvedValue(user);
        lockRowThen(rows);
        await expectGone(() => accept(user));
      });

      it('link path: a cancelled tenant answers 410 INVITE_TENANT_GONE and the link is not consumed', async () => {
        const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')], team_members: [] });
        mockPrisma.user.findUnique.mockResolvedValue(user);
        lockRowThen([{ status: 'cancelled' }]);
        await expectGone(() => accept(user));
        expect(links.consume).not.toHaveBeenCalled();
      });

      it('an active tenant is still accepted and the check locks the tenant row FOR SHARE', async () => {
        const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')], team_members: [] });
        mockPrisma.user.findUnique.mockResolvedValue(user);
        lockRowThen([{ status: 'active' }]);
        await accept(user);
        const sql = mockPrisma.$queryRaw.mock.calls[1][0] as { sql?: string; strings?: string[] };
        expect(String(sql.sql ?? sql.strings?.join('?'))).toMatch(/FROM tenants WHERE id = .*FOR SHARE/);
        expect(mockPrisma.tenantUser.updateMany).toHaveBeenCalledTimes(1);
      });
    });

    it('ALY-225 AC-15: the update failure message is neutral, actionable and free of Supabase', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')] });
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabaseService.updateUserPassword.mockRejectedValue(
        new Error('Supabase Admin error at https://proj.supabase.co'),
      );

      const failure = await accept(user).catch((e) => e);

      expect(failure).toBeInstanceOf(InternalServerErrorException);
      expect(JSON.stringify(failure.getResponse())).not.toMatch(/supabase/i);
      expect(failure.message).toMatch(/try again|resend/i);
    });

    it('Supabase failure releases the claim and propagates the generic error', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')] });
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabaseService.updateUserPassword.mockRejectedValue(new Error('boom'));

      await expect(
        accept(user),
      ).rejects.toThrow('We could not finish setting up your account. Try again in a moment, or ask your admin to resend the invite.');

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2); // claim + release
    });

    it('a failing release still propagates the original error and is logged', async () => {
      const user = createMockUser({ tenant_users: [membership('tenant-1', 'invited')] });
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabaseService.updateUserPassword.mockRejectedValue(new Error('boom'));
      const logSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const base = mockPrisma.$transaction.getMockImplementation()!;
      mockPrisma.$transaction
        .mockImplementationOnce(base)
        .mockRejectedValueOnce(new Error('release failed'));

      await expect(
        accept(user),
      ).rejects.toThrow('We could not finish setting up your account. Try again in a moment, or ask your admin to resend the invite.');

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to release invite claim'));
      logSpy.mockRestore();
    });

  });

  // ── acceptInvite — user lookup errors ──────────────────────────────
  describe('acceptInvite() — user lookup', () => {
    it('should throw NotFoundException when user not found', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect(
        accept(createMockUser()),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException when user is already active', async () => {
      const user = createMockUser({ status: 'active' });
      user.tenant_users[0].status = 'active';
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await expect(
        accept(user),
      ).rejects.toThrow(BadRequestException);

      // Check specific message
      try {
        await accept(user);
      } catch (e: any) {
        expect(e.message).toBe('auth.invite.already_used');
      }
    });

    it('should throw BadRequestException when user status is suspended', async () => {
      const user = createMockUser({ status: 'suspended' });
      mockPrisma.user.findUnique.mockResolvedValue(user);

      await expect(
        accept(user),
      ).rejects.toThrow(BadRequestException);

      try {
        await accept(user);
      } catch (e: any) {
        expect(e.message).toBe('auth.invite.membership_not_active');
      }
    });
  });

  // ── acceptInvite — supabase failures ───────────────────────────────
  describe('acceptInvite() — supabase errors', () => {
    it('should throw InternalServerErrorException when updateUserPassword fails', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabaseService.updateUserPassword.mockRejectedValue(
        new Error('Supabase connection timeout'),
      );

      await expect(
        accept(user),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('should throw InternalServerErrorException when confirmUserEmail fails', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabaseService.confirmUserEmail.mockRejectedValue(
        new Error('Email confirmation error'),
      );

      await expect(
        accept(user),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('should wrap supabase error as InternalServerErrorException with i18n message', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      mockSupabaseService.updateUserPassword.mockRejectedValue(
        new Error('Rate limit exceeded'),
      );

      try {
        await accept(user);
        fail('Expected to throw');
      } catch (e: any) {
        // The outer catch in acceptInvite wraps InternalServerErrorException
        // with the i18n-translated message (since it's not BadRequest or NotFound)
        expect(e).toBeInstanceOf(InternalServerErrorException);
        expect(e.message).toBe('We could not finish setting up your account. Try again in a moment, or ask your admin to resend the invite.');
      }
    });
  });

  // ── acceptInvite — unexpected errors ───────────────────────────────
  describe('acceptInvite() — unexpected errors', () => {
    it('should wrap unexpected errors in InternalServerErrorException', async () => {
      const user = createMockUser();
      mockPrisma.user.findUnique.mockResolvedValue(user);
      // activateUser will fail because $transaction throws unexpected error
      mockPrisma.$transaction.mockRejectedValue(new Error('DB connection lost'));

      await expect(
        accept(user),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('should re-throw NotFoundException as-is', async () => {
      mockPrisma.user.findUnique.mockResolvedValue(null);

      await expect(
        accept(createMockUser()),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ── preview and join (ALY-332 D-04) ────────────────────────────────
  describe('previewInvite() and joinInvite()', () => {
    const person = (account: string, membership: string) => {
      const user = createMockUser({ status: account });
      user.tenant_users[0].status = membership;
      mockPrisma.user.findUnique.mockResolvedValue(user);
      return user;
    };
    const webSession = { principal: 'jwt', userId: 'user-uuid-1' };
    const outcome = (call: Promise<unknown>) => call.then((value) => value, (e) => [e.getStatus(), e.getResponse().code ?? e.message]);
    const nothingWritten = () => {
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockPrisma.tenantUser.updateMany).not.toHaveBeenCalled();
      expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
      expect(links.consume).not.toHaveBeenCalled();
      expect(links.revokeOthers).not.toHaveBeenCalled();
    };
    const NOT_ACTIVE = [400, 'auth.invite.membership_not_active'];
    const USED = [400, 'auth.invite.already_used'];

    it.each<[string, string, unknown]>([
      ['invited', 'invited', { organizationName: 'Acme Corp', step: 'password' }],
      ['invited', 'active', { organizationName: 'Acme Corp', step: 'password' }],
      ['active', 'invited', { organizationName: 'Acme Corp', step: 'sign_in' }],
      ['active', 'active', USED],
      ['active', 'inactive', NOT_ACTIVE],
      ['active', 'suspended', NOT_ACTIVE],
      ['invited', 'inactive', NOT_ACTIVE],
      ['invited', 'suspended', NOT_ACTIVE],
      ['inactive', 'invited', NOT_ACTIVE],
      ['suspended', 'invited', NOT_ACTIVE],
      ['deleted', 'inactive', NOT_ACTIVE],
    ])('preview of account %s with membership %s changes nothing', async (account, membership, expected) => {
      person(account, membership);

      expect(await outcome(service.previewInvite('LT'))).toEqual(expected);

      nothingWritten();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('preview of a closed organization answers 410', async () => {
      person('active', 'invited').tenant_users[0].tenant.status = 'cancelled';

      expect(await outcome(service.previewInvite('LT'))).toEqual([410, 'INVITE_TENANT_GONE']);
    });

    it('AC-03, BR-07: join activates that membership with the name of the account, and touches nothing else', async () => {
      const user = person('active', 'invited');
      user.tenant_users.push({ ...user.tenant_users[0], id: 'tu-other', tenant_id: 'other', status: 'suspended' });
      const log = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});

      await expect(service.joinInvite(webSession, 'LT')).resolves.toEqual({ message: 'users.invite_accepted' });

      expect(mockPrisma.tenantUser.updateMany.mock.calls).toEqual([
        [{ where: { id: 'tu-tenant-uuid-1', status: 'invited' }, data: { status: 'active', name: 'John Doe', updated_at: expect.any(Date) } }],
      ]);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
      expect(links.revokeOthers).not.toHaveBeenCalled();
      expect(links.consume).toHaveBeenCalledWith('invite', 'LT');
      expect(log.mock.calls).toEqual([['invite_accepted', { tenant: { id: 'tenant-uuid-1' }, user: { id: user.id }, data: { step: 'sign_in' } }]]);
      log.mockRestore();
    });

    it.each([undefined, 'pat', 'mcp_delegation'])('AC-16: join with principal %s is refused before the link is read', async (principal) => {
      person('active', 'invited');

      expect(await outcome(service.joinInvite({ ...webSession, principal }, 'LT'))).toEqual([403, 'INTERACTIVE_SESSION_REQUIRED']);

      expect(links.peek).not.toHaveBeenCalled();
      nothingWritten();
    });

    it('AC-16: another signed-in person learns nothing of the invite, not even that it is closed', async () => {
      person('suspended', 'inactive');

      expect(await outcome(service.joinInvite({ ...webSession, userId: 'somebody-else' }, 'LT'))).toEqual([403, 'INVITE_OTHER_PERSON']);

      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
      nothingWritten();
    });

    it.each<[string, () => Promise<unknown>, string, string]>([
      ['join of an account that must set a password', () => service.joinInvite(webSession, 'LT'), 'invited', 'invited'],
      ['a password for a working account', () => service.acceptInvite({ linkToken: 'LT', password: 'Password123!', ...ACCEPT }), 'active', 'active'],
    ])('%s: 409 INVITE_STEP_CHANGED, seen before or under the lock', async (_name, call, before, underLock) => {
      const other = before === 'active' ? 'invited' : 'active';
      person(before, 'invited');
      expect(await outcome(call())).toEqual([409, 'INVITE_STEP_CHANGED']);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();

      const user = person(other, 'invited');
      mockPrisma.user.findFirst.mockResolvedValue({ ...user, status: underLock });
      expect(await outcome(call())).toEqual([409, 'INVITE_STEP_CHANGED']);
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      nothingWritten();
    });

    describe('accept with the one-time pass (AC-18, D-08)', () => {
      const withPass = (extra: object = {}) => service.acceptInvite({ linkToken: 'LT', joinPass: 'PASS', ...extra });

      it('joins as the person of the pass, without password and terms', async () => {
        person('active', 'invited');

        await expect(withPass()).resolves.toEqual({ message: 'users.invite_accepted' });

        expect(passes.redeem).toHaveBeenCalledWith('PASS', 'LT');
        expect(mockPrisma.tenantUser.updateMany).toHaveBeenCalledTimes(1);
        expect(mockSupabaseService.updateUserPassword).not.toHaveBeenCalled();
        expect(termsRepo.insertMany).not.toHaveBeenCalled();
      });

      it('a pass that is refused changes nothing, and the link is not read', async () => {
        person('active', 'invited');
        passes.redeem.mockRejectedValue(bridgeError(401, 'JOIN_PASS_INVALID', 'x'));

        expect(await outcome(withPass())).toEqual([401, 'JOIN_PASS_INVALID']);

        expect(links.peek).not.toHaveBeenCalled();
        nothingWritten();
      });

      it('never sets up an account that has not been activated, and never joins for another person', async () => {
        person('invited', 'invited');
        expect(await outcome(withPass())).toEqual([409, 'INVITE_STEP_CHANGED']);

        person('active', 'invited');
        passes.redeem.mockResolvedValue('somebody-else');
        expect(await outcome(withPass())).toEqual([403, 'INVITE_OTHER_PERSON']);
        nothingWritten();
      });

      it('both password and pass: 400, the pass is kept', async () => {
        expect(await outcome(withPass({ password: 'Password123!', ...ACCEPT }))).toEqual([400, 'VALIDATION_FAILED']);
        expect(passes.redeem).not.toHaveBeenCalled();
        expect(links.peek).not.toHaveBeenCalled();
      });
    });

    it('AC-17: the join that loses the conditional write changes nothing more', async () => {
      person('active', 'invited');
      mockPrisma.tenantUser.updateMany.mockResolvedValue({ count: 0 });

      expect(await outcome(service.joinInvite(webSession, 'LT'))).toEqual([400, 'auth.invite.claim_failed']);
      expect(links.consume).not.toHaveBeenCalled();
    });
  });
});
