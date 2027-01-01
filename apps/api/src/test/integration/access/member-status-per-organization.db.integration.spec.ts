import { randomUUID } from 'node:crypto';
import { ExecutionContext } from '@nestjs/common';
import { PasswordService } from '../../../access/auth/password.service.js';
import { AuthenticationService } from '../../../access/auth/authentication.service.js';
import { SignupService } from '../../../access/auth/signup.service.js';
import { RedeemService } from '../../../access/gate/redeem.service.js';
import { HookCredentialAuthService } from '../../../access/hook-credentials/hook-credential-auth.service.js';
import { HookCredentialAuthRepository } from '../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { loadIdentityContext } from '../../../access/identity/identity-context.js';
import { HookCredentialGuard, type HookRequest } from '../../../access/permissions/guards/hook-credential.guard.js';
import { McpDelegationService } from '../../../access/permissions/mcp-delegation.service.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../common/plan-limits/plan-limits.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { MemoriesController } from '../../../modules/memories/memories.controller.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { UsersService } from '../../../modules/users/users.service.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedCredentialWithToken,
  seedGrant,
  seedUserTenantMembership,
} from './hook-credentials-db.harness.js';

/**
 * ALY-305 AC-01, AC-02, AC-03, AC-05, AC-06, AC-11 (DELETE), AC-17, AC-18 on real PostgreSQL, with two organizations:
 * the conditional writes, the two locks, the seat count and every reader of the membership. Needs the disposable
 * loopback *_oauth_test database (`node scripts/oauth-v2/database.cjs prepare`); a skipped run is never evidence.
 * Run alone: bunx jest --runInBand --forceExit --testPathPatterns "member-status-per-organization.db"
 */
// ciOnly
describeDb('member status per organization on PostgreSQL (ALY-305)', () => {
  const ROUNDS = 10;
  const DAY = 86_400_000;
  const RESOURCE = 'https://mcp.allye.test/mcp';
  // Two clients, so two reactivations run on different connections like two replicas.
  const one = new PrismaService();
  const two = new PrismaService();
  const tracker = createHookSeedTracker();
  const planIds: string[] = [];
  let freePlanCreated: string | undefined;

  const identityProvider = { deleteUser: jest.fn() };
  const usersService = (prisma: PrismaService) =>
    new UsersService(
      new UsersRepository(prisma), {} as never, {} as never, identityProvider as never,
      { listActiveGrantIdsForUser: async () => [], revoke: async () => undefined } as never,
      {} as never, {} as never, {} as never, {} as never, new PlanLimitsService(prisma),
    );
  const users = usersService(one);
  const setStatus = (tenantId: string, userId: string, status: string, service = users) =>
    service.updateStatusInTenant(tenantId, userId, status, 'operator', ['access_management:manage']);
  const remove = (tenantId: string, userId: string) => users.deleteInTenant(tenantId, userId, ['access_management:manage']);

  async function limitMembers(tenantId: string, limit: number): Promise<void> {
    const plan = await one.plan.create({
      data: {
        name: `Seats ${randomUUID()}`,
        type: 'free',
        plan_features: { create: { feature_name: 'max_members', limit_value: limit } },
      },
    });
    planIds.push(plan.id);
    await one.tenant.update({ where: { id: tenantId }, data: { plan_id: plan.id } });
  }

  /** A person in organization A, and in B when asked. */
  async function person(options: { second?: boolean } = {}) {
    const a = await seedUserTenantMembership(one, tracker);
    const b = options.second ? await seedUserTenantMembership(one, tracker, { userId: a.userId }) : undefined;
    return { userId: a.userId, email: a.email, a: a.tenantId, b: b?.tenantId ?? '' };
  }

  async function join(tenantId: string, status: 'active' | 'suspended' = 'active'): Promise<string> {
    const own = await seedUserTenantMembership(one, tracker, { membershipStatus: 'inactive' });
    await one.tenantUser.create({ data: { tenant_id: tenantId, user_id: own.userId, email: own.email, name: 'Seat', status } });
    return own.userId;
  }

  const membership = async (tenantId: string, userId: string) =>
    (await one.tenantUser.findFirstOrThrow({ where: { tenant_id: tenantId, user_id: userId } })).status;
  const account = async (userId: string) => (await one.user.findUniqueOrThrow({ where: { id: userId } })).status;
  const stored = (userId: string) =>
    Promise.all([
      one.user.findUniqueOrThrow({ where: { id: userId } }),
      one.tenantUser.findMany({ where: { user_id: userId }, orderBy: { tenant_id: 'asc' } }),
    ]);

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const helper = require('./hook-credentials-apply.cjs') as { applyHookCredentials(): Promise<{ present: boolean; error?: string }> };
    const applied = await helper.applyHookCredentials();
    if (!applied.present) throw new Error(`hook credentials objects could not be applied: ${applied.error ?? 'unknown error'}`);
    await Promise.all([one.$connect(), two.$connect()]);
    // the redemption of a waitlist link needs the Free plan to exist
    if (!(await one.plan.findFirst({ where: { name: 'Free' } }))) {
      freePlanCreated = (await one.plan.create({ data: { name: 'Free', type: 'free' } })).id;
    }
  }, 60_000);

  beforeEach(() => {
    for (const level of ['logInfo', 'logWarn', 'logError', 'logDebug', 'logOperationStart', 'logOperationEnd'] as const) {
      jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    }
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    const inTenants = { tenant_id: { in: [...tracker.tenantIds] } };
    await one.kbSpace.deleteMany({ where: inTenants });
    await one.tenantUserAccessGroup.deleteMany({ where: { group: inTenants } });
    await one.accessGroup.deleteMany({ where: inTenants });
    await cleanupHookSeeds(one, tracker);
    await one.planFeature.deleteMany({ where: { plan_id: { in: planIds } } });
    await one.plan.deleteMany({ where: { id: { in: [...planIds, ...(freePlanCreated ? [freePlanCreated] : [])] } } });
    await Promise.all([one.$disconnect(), two.$disconnect()]);
  }, 60_000);

  it('AC-01, AC-02, AC-03: a deactivation in A closes A only, and the same credentials work again after it is undone', async () => {
    const p = await person({ second: true });
    const tu = await one.tenantUser.findFirstOrThrow({ where: { tenant_id: p.a, user_id: p.userId } });
    const group = await one.accessGroup.create({ data: { tenant_id: p.a, name: 'Members' } });
    await one.tenantUserAccessGroup.create({ data: { user_id: tu.id, group_id: group.id } });
    for (const tenantId of [p.a, p.b]) {
      await one.kbSpace.create({ data: { tenant_id: tenantId, kind: 'personal', owner_user_id: p.userId } });
    }
    const now = Date.now();
    const grantId = await seedGrant(one, tracker, {
      userId: p.userId, tenantId: p.a, createdAt: new Date(now - DAY), expiresAt: new Date(now + 30 * DAY),
    });
    const { token } = await seedCredentialWithToken(one, { userId: p.userId, tenantId: p.a, grantId, createdAt: new Date(now - DAY) });

    const guard = new HookCredentialGuard(new HookCredentialAuthService(new HookCredentialAuthRepository(one), { now: () => new Date() }));
    const hook = async (): Promise<string> => {
      const authorization = `Bearer ${token}`;
      const req = { method: 'GET', headers: { authorization }, rawHeaders: ['Authorization', authorization], query: {} } as unknown as HookRequest;
      await guard.canActivate({
        switchToHttp: () => ({ getRequest: () => req }),
        getClass: () => MemoriesController,
        getHandler: () => MemoriesController.prototype.getPreferences,
      } as unknown as ExecutionContext);
      return req.hookPrincipal ? 'accepted' : 'refused';
    };
    // The real membership check of an MCP call; the signing setup and the grant store are stood in by the stored row.
    const mcp = new McpDelegationService(
      { config: { resources: [RESOURCE], serviceClientId: 'mcp', internalResource: 'internal' } } as never,
      {
        requireActive: async (id: string) => {
          const grant = await one.oAuthGrant.findFirstOrThrow({ where: { id, revoked_at: null } });
          return { id, userId: grant.user_id, tenantId: grant.tenant_id, clientId: grant.client_id, resource: RESOURCE, scopes: ['mcp:tools'], expiresAt: grant.expires_at };
        },
      } as never,
      one,
    );
    const mcpCall = () =>
      mcp
        .checkGrant({
          servicePrincipal: { clientId: 'mcp', resource: 'internal', scopes: ['mcp:delegate'], expiresAt: Math.floor(now / 1000) + 600 } as never,
          grantId,
          resource: RESOURCE,
        })
        .then(() => 'accepted', () => 'refused');
    // session and PAT: the loader the guard uses
    const served = async (tenantId: string) =>
      loadIdentityContext(one, p.userId, { tenantId, sessionStart: undefined }).then((identity) => identity.tenantId, () => 'refused');
    const spaces = async () =>
      (await one.kbSpace.findMany({ where: { owner_user_id: p.userId } }))
        .map((space) => `${space.tenant_id === p.a ? 'A' : 'B'}:${space.orphaned_at ? 'closed' : 'open'}`)
        .sort();

    expect([await served(p.a), await hook(), await mcpCall()]).toEqual([p.a, 'accepted', 'accepted']);

    await expect(setStatus(p.a, p.userId, 'inactive')).resolves.toMatchObject({ status: 'inactive' });

    expect([await membership(p.a, p.userId), await membership(p.b, p.userId), await account(p.userId)]).toEqual([
      'suspended', 'active', 'active',
    ]);
    expect(await spaces()).toEqual(['A:closed', 'B:open']);
    expect([await served(p.b), await served(p.a), await hook(), await mcpCall()]).toEqual([p.b, 'refused', 'refused', 'refused']);

    await expect(setStatus(p.a, p.userId, 'active')).resolves.toMatchObject({ status: 'active' });

    expect(await membership(p.a, p.userId)).toBe('active');
    expect(await one.tenantUserAccessGroup.findMany({ where: { user_id: tu.id }, select: { group_id: true } })).toEqual([
      { group_id: group.id },
    ]);
    expect([await served(p.a), await hook(), await mcpCall()]).toEqual([p.a, 'accepted', 'accepted']);
  });

  it('AC-05, AC-04: a deactivated member frees a seat, and a full plan cannot bring one back', async () => {
    const p = await person();
    const second = await join(p.a);
    const third = await join(p.a, 'suspended');
    await limitMembers(p.a, 2);
    const before = await stored(third);

    await expect(setStatus(p.a, third, 'active')).rejects.toMatchObject({ response: { code: 'PLAN_LIMIT_REACHED' } });
    expect(await stored(third)).toEqual(before);

    await setStatus(p.a, second, 'suspended');
    await expect(setStatus(p.a, third, 'active')).resolves.toMatchObject({ status: 'active' });
  });

  it('AC-06: of two simultaneous reactivations for one free seat, exactly one succeeds', async () => {
    const other = usersService(two);
    for (let round = 0; round < ROUNDS; round += 1) {
      const p = await person();
      await one.tenantUser.updateMany({ where: { tenant_id: p.a, user_id: p.userId }, data: { status: 'suspended' } });
      const second = await join(p.a, 'suspended');
      await limitMembers(p.a, 1);

      const results = await Promise.allSettled([setStatus(p.a, p.userId, 'active'), setStatus(p.a, second, 'active', other)]);

      const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(refused.map((r) => r.reason.response?.code)).toEqual(['PLAN_LIMIT_REACHED']);
      expect(await one.tenantUser.count({ where: { tenant_id: p.a, status: 'active' } })).toBe(1);
    }
  });

  it('AC-18, AC-11: a removal keeps what another organization needs, and never removes twice', async () => {
    const p = await person({ second: true });
    await setStatus(p.b, p.userId, 'inactive');

    await expect(remove(p.a, p.userId)).resolves.toEqual({ mode: 'partial' });
    await expect(remove(p.a, p.userId)).resolves.toEqual({ mode: 'partial' });
    expect([await membership(p.a, p.userId), await membership(p.b, p.userId), await account(p.userId)]).toEqual([
      'inactive', 'suspended', 'active',
    ]);

    await one.tenant.update({ where: { id: p.b }, data: { status: 'cancelled' } });
    const before = await stored(p.userId);
    // the same answer as the first time, and nothing else ends (ALY-332 AC-07)
    await expect(remove(p.a, p.userId)).resolves.toEqual({ mode: 'partial' });
    expect(await stored(p.userId)).toEqual(before);
    expect(identityProvider.deleteUser).not.toHaveBeenCalled();
  });

  it('AC-17: no recovery link, email verification or waitlist link brings a deactivated person back', async () => {
    const p = await person();
    await setStatus(p.a, p.userId, 'inactive');
    const before = (await stored(p.userId))[1];
    // The identity provider and the link store are stood in; GoTrue says "unconfirmed", the worst case.
    const goTrue = {
      isEmailConfirmed: async () => false,
      updateUserPassword: async () => undefined,
      revokeAllSessions: async () => undefined,
      confirmUserEmail: async () => undefined,
      findUserIdByEmail: async () => p.userId,
      signInWithPassword: async () => ({ user: { id: p.userId }, session: { access_token: 'a', refresh_token: 'r' } }),
      deleteUser: jest.fn(),
      createConfirmedUser: jest.fn(),
    };
    const links = { peek: async () => ({ userId: p.userId }), consume: async () => undefined, revokeOthers: async () => undefined };
    const config = { get: () => undefined };

    const password = new PasswordService({} as never, goTrue as never, one, links as never, {} as never, config as never, { endAll: async () => undefined } as never);
    await password.resetPassword({ linkToken: 'link', newPassword: 'another-password' } as never);

    const signup = new SignupService(
      {} as never, {} as never, {} as never, {} as never, goTrue as never, {} as never, one, links as never, {} as never, config as never,
    );
    await signup.redeemSignupLink('link');

    const redeem = new RedeemService(
      one,
      {
        findById: async () => ({ id: 'entry', status: 'approved', user_id: null, access_not_expired: true }),
        claimForRedeem: async () => ({ email: p.email, claim_token: 'claim' }),
        revertClaim: async () => undefined,
      } as never,
      { peekEntryId: async () => 'entry', registerAttempt: async () => undefined } as never,
      links as never,
      { assertCurrentPayload: () => undefined } as never,
      goTrue as never,
      new UsersRepository(one),
      {} as never,
    );
    await expect(redeem.redeem({ linkToken: 'link', name: 'Back', password: 'another-password' } as never, {})).rejects.toMatchObject({
      status: 409,
    });
    expect(goTrue.deleteUser).not.toHaveBeenCalled();
    expect(goTrue.createConfirmedUser).not.toHaveBeenCalled();

    expect((await stored(p.userId))[1]).toEqual(before);
    const signIn = new AuthenticationService(
      {} as never, {} as never, goTrue as never, one, {} as never,
      { isBlocked: () => false, clear: () => undefined, recordFailure: () => undefined, keyFor: () => 'k' } as never,
      {} as never, config as never,
    );
    await expect(signIn.login({ email: p.email, password: 'another-password' })).rejects.toMatchObject({
      response: { code: 'MEMBERSHIP_INACTIVE' },
    });
  });
});
