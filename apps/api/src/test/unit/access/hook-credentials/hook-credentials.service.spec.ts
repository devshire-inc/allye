/**
 * ALY-193.6 device service (AC-15, AC-16, AC-20, BR-08, BR-09, D-06, D-22, D-26). The real HookCredentialsService
 * on the real HookCredentialsRepository with a Prisma double, so the statements (membership filter, both
 * expiries, conditional revoke, audit in the same transaction) are asserted at the Prisma call. The real-DB
 * proof is hook-credentials.db.devices.integration.spec.ts (CI-only).
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { HookCredentialsService, HOOK_DEVICES_PER_TENANT } from '../../../../access/hook-credentials/hook-credentials.service.js';
import {
  HOOK_CREDENTIAL_AUDIT_ENTITY,
  HOOK_CREDENTIAL_AUDIT_RESOURCE,
  HookCredentialsRepository,
} from '../../../../access/hook-credentials/infrastructure/hook-credentials.repository.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import type { PrismaService } from '../../../../database/prisma.service.js';

const USER = '11111111-1111-4111-8111-111111111111';
const TENANT_A = '22222222-2222-4222-8222-222222222222';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const CREDENTIAL_ID = '7d3c1f9e-2b4a-4c8d-9e1f-0a2b3c4d5e6f';
const T0 = new Date('2026-10-22T12:00:00.000Z');
const WEB = { userId: USER, tenantId: TENANT_A, principal: 'jwt' };

function row(index: number, tenantId: string, tenantName: string) {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    device_name: `device-${index}`,
    client_kind: 'claude-code',
    oauth_client_name: 'Claude Code',
    tenant_id: tenantId,
    created_at: new Date(T0.getTime() - index * 60_000),
    last_used_at: null,
    expires_at: new Date(T0.getTime() + 86_400_000),
    tenant: { name: tenantName },
  };
}

describe('HookCredentialsService (ALY-193.6)', () => {
  let tx: {
    hookCredential: { updateMany: jest.Mock; findUniqueOrThrow: jest.Mock };
    auditLog: { create: jest.Mock };
  };
  let prisma: {
    tenantUser: { findMany: jest.Mock };
    hookCredential: { findMany: jest.Mock };
    $transaction: jest.Mock;
  };
  let service: HookCredentialsService;
  let logWarn: jest.SpyInstance;
  let logInfo: jest.SpyInstance;

  beforeEach(() => {
    logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    logInfo = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    tx = {
      hookCredential: {
        updateMany: jest.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: jest.fn(async () => ({ tenant_id: TENANT_B })),
      },
      auditLog: { create: jest.fn(async () => ({})) },
    };
    prisma = {
      tenantUser: { findMany: jest.fn(async () => [{ tenant_id: TENANT_A }, { tenant_id: TENANT_B }]) },
      hookCredential: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
    };
    service = new HookCredentialsService(new HookCredentialsRepository(prisma as unknown as PrismaService), { now: () => new Date(T0) });
  });

  afterEach(() => jest.restoreAllMocks());

  describe('list', () => {
    it('reads only active memberships, then unrevoked credentials unexpired at now on both expiries, newest first (AC-15, D-06)', async () => {
      prisma.hookCredential.findMany.mockResolvedValue([row(1, TENANT_B, 'Org B'), row(2, TENANT_A, 'Org A')]);

      const result = await service.list(WEB);

      expect(prisma.tenantUser.findMany).toHaveBeenCalledWith({ where: { user_id: USER, status: 'active' }, select: { tenant_id: true } });
      const query = prisma.hookCredential.findMany.mock.calls[0][0];
      expect(query.where).toEqual({
        user_id: USER,
        tenant_id: { in: [TENANT_A, TENANT_B] },
        revoked_at: null,
        expires_at: { gt: T0 },
        absolute_expires_at: { gt: T0 },
      });
      expect(query.orderBy[0]).toEqual({ created_at: 'desc' });
      expect(query.select.token_hash).toBeUndefined();
      expect(result.items).toEqual([
        {
          id: row(1, TENANT_B, 'Org B').id,
          deviceName: 'device-1',
          clientKind: 'claude-code',
          clientName: 'Claude Code',
          tenantId: TENANT_B,
          tenantName: 'Org B',
          createdAt: row(1, TENANT_B, 'Org B').created_at,
          lastUsedAt: null,
          expiresAt: row(1, TENANT_B, 'Org B').expires_at,
        },
        expect.objectContaining({ tenantId: TENANT_A, tenantName: 'Org A', deviceName: 'device-2' }),
      ]);
    });

    it('returns an empty list without reading credentials when no membership is active (BR-09)', async () => {
      prisma.tenantUser.findMany.mockResolvedValue([]);
      await expect(service.list(WEB)).resolves.toEqual({ items: [] });
      expect(prisma.hookCredential.findMany).not.toHaveBeenCalled();
    });

    it('keeps at most 10 per organization, the newest ones (D-06)', async () => {
      const rows = [
        ...Array.from({ length: 12 }, (_, index) => row(index, TENANT_A, 'Org A')),
        row(20, TENANT_B, 'Org B'),
      ];
      prisma.hookCredential.findMany.mockResolvedValue(rows);

      const { items } = await service.list(WEB);

      expect(items.filter((item) => item.tenantId === TENANT_A).map((item) => item.deviceName)).toEqual(
        Array.from({ length: HOOK_DEVICES_PER_TENANT }, (_, index) => `device-${index}`),
      );
      expect(items.filter((item) => item.tenantId === TENANT_B)).toHaveLength(1);
    });
  });

  describe('revoke', () => {
    it('revokes by id and owner only while unrevoked, with reason user and the caller as actor (AC-15, BR-08)', async () => {
      await service.revoke(WEB, CREDENTIAL_ID);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.hookCredential.updateMany).toHaveBeenCalledWith({
        where: { id: CREDENTIAL_ID, user_id: USER, revoked_at: null },
        data: { revoked_at: T0, revoked_by: USER, revoke_reason: 'user' },
      });
    });

    it('writes exactly one HOOK_CREDENTIAL_REVOKED audit in the same transaction, owner and credential tenant (AC-20, D-26)', async () => {
      await service.revoke(WEB, CREDENTIAL_ID);

      expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
      const { data } = tx.auditLog.create.mock.calls[0][0];
      expect(data).toMatchObject({
        action: 'HOOK_CREDENTIAL_REVOKED',
        entity: HOOK_CREDENTIAL_AUDIT_ENTITY,
        entity_id: CREDENTIAL_ID,
        resource: HOOK_CREDENTIAL_AUDIT_RESOURCE,
        tenant_id: TENANT_B,
        user_id: USER,
        created_at: T0,
      });
      expect(JSON.parse(data.metadata)).toEqual({ credentialId: CREDENTIAL_ID, reason: 'user', actorUserId: USER, tenantId: TENANT_B, userId: USER });
    });

    it('answers 404 and audits nothing when no unrevoked credential of the caller matched (unknown, other user, already revoked, concurrent loser) (AC-15)', async () => {
      tx.hookCredential.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.revoke(WEB, CREDENTIAL_ID)).rejects.toBeInstanceOf(NotFoundException);

      expect(tx.hookCredential.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(tx.auditLog.create).not.toHaveBeenCalled();
      expect(logInfo).not.toHaveBeenCalled();
    });

    it('logs the revoke with the user and reason only, never the credential id or a secret (AC-20)', async () => {
      await service.revoke(WEB, CREDENTIAL_ID);
      expect(logInfo).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(logInfo.mock.calls)).not.toContain(CREDENTIAL_ID);
    });
  });

  describe('interactive web session only (BR-09, D-22)', () => {
    it.each([
      ['pat', { userId: USER, tenantId: TENANT_A, principal: 'pat', isPat: true }],
      ['delegation', { userId: USER, tenantId: TENANT_A, principal: 'delegation', isMcpDelegation: true }],
      ['execution', { userId: USER, tenantId: null, principal: 'execution', isSkillDistributionExecution: true }],
      ['hook', { userId: USER, tenantId: TENANT_A, principal: 'hook', isHookCredential: true }],
      ['missing principal', { userId: USER, tenantId: TENANT_A }],
      ['jwt without a user id', { principal: 'jwt' }],
    ])('refuses a %s with 403 INTERACTIVE_SESSION_REQUIRED on list and revoke, touching nothing (AC-16)', async (_label, caller) => {
      for (const call of [() => service.list(caller), () => service.revoke(caller, CREDENTIAL_ID)]) {
        const error = await call().catch((thrown: unknown) => thrown);
        expect(error).toBeInstanceOf(ForbiddenException);
        expect((error as ForbiddenException).getResponse()).toMatchObject({ code: 'INTERACTIVE_SESSION_REQUIRED' });
      }
      expect(prisma.tenantUser.findMany).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(logWarn).toHaveBeenCalledWith('auth.rejected', expect.objectContaining({
        data: expect.objectContaining({ event: 'auth.rejected', reason: 'interactive_session_required' }),
      }));
    });
  });
});
