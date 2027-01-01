import { randomUUID } from 'node:crypto';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PatService } from '../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { clearAllUserContext } from '../../../common/cache/user-context.cache.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../common/plan-limits/plan-limits.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { EventsController } from '../../../modules/events/events.controller.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { cleanupHookSeeds, createHookSeedTracker, describeDb, seedUserTenantMembership } from './hook-credentials-db.harness.js';

/**
 * ALY-331 AC-01, AC-02, AC-03, AC-15 on real PostgreSQL: one person in organization A (older) and B (newer), with the
 * real guard, token service and users repository. Needs the disposable loopback *_oauth_test database; a skipped run
 * is never evidence.
 */
// ciOnly
// The access tokens of this file have no scopes, like the ones from before scopes existed.
Object.assign(process.env, { PAT_REQUIRE_SCOPES: 'false', PAT_LEGACY_FULL_ACCESS_UNTIL: '2999-01-01T00:00:00Z' });

describeDb('an access token serves one organization (ALY-331)', () => {
  const prisma = new PrismaService();
  const tracker = createHookSeedTracker();
  const pats = new PatService(prisma, new PlanLimitsService(prisma));
  const users = new UsersRepository(prisma);
  // a bearer that is no token row is no session either
  const jwt = {
    verifySkillDistributionExecutionBearer: async () => null,
    verifyBearer: async () => {
      throw new UnauthorizedException();
    },
  };
  let person: string;
  let a: string;
  let b: string;
  let teamOfB: string;

  /** A request through the real guard; answers the principal. */
  const call = async (token: string, handler: unknown = () => undefined, controller: unknown = AuthGuard) => {
    const req: any = { headers: { authorization: `Bearer ${token}` }, query: {}, method: 'GET', originalUrl: '/api/x' };
    const guard = new AuthGuard(jwt as never, pats, prisma, {} as never, new Reflector());
    await guard.canActivate({
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => handler,
      getClass: () => controller,
    } as unknown as ExecutionContext);
    return req.user;
  };
  const create = async (tenantId: string, name: string) => (await pats.create(person, tenantId, { name } as never)).token;
  const names = async (tenantId: string) => (await pats.list(person, tenantId)).map((row) => row.name).sort();
  const setMembership = (tenantId: string, status: 'active' | 'suspended' | 'inactive') =>
    prisma.tenantUser.updateMany({ where: { tenant_id: tenantId, user_id: person }, data: { status } });

  beforeAll(() => prisma.$connect());

  beforeEach(async () => {
    for (const level of ['logInfo', 'logWarn'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    clearAllUserContext();
    const inA = await seedUserTenantMembership(prisma, tracker);
    person = inA.userId;
    a = inA.tenantId;
    await prisma.tenantUser.updateMany({ where: { tenant_id: a }, data: { created_at: new Date('2020-01-01T00:00:00Z') } });
    b = (await seedUserTenantMembership(prisma, tracker, { userId: person })).tenantId;
    teamOfB = randomUUID();
    await prisma.team.create({ data: { id: teamOfB, tenant_id: b, name: 'B team', prefix: 'BT' } });
    await prisma.teamMember.create({ data: { user_id: person, team_id: teamOfB } });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    const inTenants = { tenant_id: { in: [...tracker.tenantIds] } };
    await prisma.teamMember.deleteMany({ where: { team: inTenants } });
    await prisma.team.deleteMany({ where: inTenants });
    await prisma.authPat.deleteMany({ where: { user_id: { in: [...tracker.userIds] } } });
    await cleanupHookSeeds(prisma, tracker);
    await prisma.$disconnect();
  });

  it('AC-01: a token created in B serves B on a normal route and on the event stream, also with an older membership in A', async () => {
    const token = await create(b, 'ci');
    const expected = { userId: person, tenantId: b, teamId: teamOfB, teamIds: [teamOfB], isPat: true };

    await expect(call(token)).resolves.toMatchObject(expected);
    const streamUser = await call(token, EventsController.prototype.stream, EventsController);
    expect(streamUser).toMatchObject(expected);

    // the recheck of an open stream
    const stillServed = () => (new EventsController({} as never, prisma) as any).isStreamStillServed(streamUser);
    await expect(stillServed()).resolves.toBe(true);
    await setMembership(b, 'suspended');
    await expect(stillServed()).resolves.toBe(false);
  });

  it('AC-02: a deactivated person, a closed organization and a token that names none are refused with 401, never served from A', async () => {
    const token = await create(b, 'ci');

    await setMembership(b, 'suspended');
    await expect(call(token)).rejects.toMatchObject({ status: 401 });
    await setMembership(b, 'active');
    await expect(call(token)).resolves.toMatchObject({ tenantId: b });

    await prisma.tenant.update({ where: { id: b }, data: { status: 'cancelled' } });
    await expect(call(token)).rejects.toMatchObject({ status: 401, response: { code: 'TENANT_INACTIVE' } });
    await prisma.tenant.update({ where: { id: b }, data: { status: 'active' } });

    await prisma.authPat.updateMany({ where: { user_id: person }, data: { tenant_id: null } });
    await expect(call(token)).rejects.toMatchObject({ status: 401 });
  });

  it('AC-03: a person sees and revokes only the tokens of the current organization, and may use a name again in another one', async () => {
    await create(a, 'ci');
    await create(b, 'ci');
    await create(b, 'laptop');
    expect([await names(a), await names(b)]).toEqual([['ci'], ['ci', 'laptop']]);

    const [ofA] = await pats.list(person, a);
    await pats.revoke(person, b, ofA.id);
    expect(await names(a)).toEqual(['ci']);
    await pats.revoke(person, a, ofA.id);
    expect([await names(a), await names(b)]).toEqual([[], ['ci', 'laptop']]);
  });

  it('AC-15, AC-02: a removal from B deletes the tokens of B only, and a later invite brings none back', async () => {
    const [ofA, ofB] = [await create(a, 'ci'), await create(b, 'ci')];

    await expect(users.deleteInTenant(b, person, true)).resolves.toMatchObject({ mode: 'partial', counts: { authPats: 1 } });

    await expect(call(ofB)).rejects.toMatchObject({ status: 401 });
    await expect(call(ofA)).resolves.toMatchObject({ tenantId: a });
    expect([await names(a), await names(b)]).toEqual([['ci'], []]);

    // a token the earlier build left behind
    const left = { user_id: person, tenant_id: b, name: 'left', prefix: randomUUID(), hash: randomUUID() };
    await prisma.authPat.create({ data: left });
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: person } });
    await users.writePendingMembership(b, { userId: person, account: 'live', email, name: 'P' }, () => undefined);
    expect([await names(a), await names(b)]).toEqual([['ci'], []]);
  });

  it('AC-15: a token asked for while the person is being removed waits for the removal and is refused', async () => {
    let creation: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await UsersRepository.lockUserRow(tx, person);
      await tx.tenantUser.updateMany({ where: { tenant_id: b, user_id: person }, data: { status: 'inactive' } });
      creation = create(b, 'late').then(() => 'created', (error) => error.getStatus?.() ?? error);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await expect(creation).resolves.toBe(401);
    expect(await prisma.authPat.count({ where: { user_id: person } })).toBe(0);
  });
});
