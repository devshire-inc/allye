import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { TestingModule } from '@nestjs/testing';
import { AuthenticationService } from '../../../access/auth/authentication.service.js';
import { PasswordService } from '../../../access/auth/password.service.js';
import { SessionEndService } from '../../../access/auth/session-end.service.js';
import { JwtService } from '../../../access/jwt/jwt.service.js';
import { EventsController, STREAM_REVALIDATE_MS } from '../../../modules/events/events.controller.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { PatService } from '../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { SupabaseService } from '../../../access/supabase/supabase.service.js';
import { clearAllUserContext } from '../../../common/cache/user-context.cache.js';
import { PlanLimitsService } from '../../../common/plan-limits/plan-limits.service.js';
import { IdentityForConsentService } from '../../../modules/oauth/identity-for-consent.service.js';
import { OAuthGrantRepository } from '../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { OAuthTransactionService } from '../../../modules/oauth/infrastructure/oauth-transaction.service.js';
import { AuditAction } from '../../../modules/audit/types/audit.types.js';
import {
  PrismaService,
  ProjectsDbSeed,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../modules/projects/projects-db.harness.js';

/**
 * Ended sessions on PostgreSQL: the real token service, guard, refresh, sign-out, consent check and OAuth grants; only the
 * login provider is a stub. Needs the disposable loopback *_oauth_test database
 * (`node scripts/oauth-v2/database.cjs prepare`); a skipped run is never evidence.
 */
// ciOnly
describeDb('ended sessions on PostgreSQL', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let seed: ProjectsDbSeed;
  let oauthTx: OAuthTransactionService;
  let grants: OAuthGrantRepository;
  let jwt: JwtService;
  const clientId = `sessions-${randomUUID()}`;
  const revokeAllSessions = jest.fn(async () => undefined);
  const supabase = { listMfaFactors: async () => ({ factors: [] }), revokeAllSessions } as unknown as SupabaseService;

  const now = () => Math.floor(Date.now() / 1000);

  async function signIn(authTime: number) {
    const claims = { sub: seed.owner, email: 'owner@example.invalid', name: 'owner', tenantId: seed.tenantId };
    return {
      authTime,
      access: await jwt.sign({ ...claims, auth_time: authTime }),
      refresh: await jwt.signRefreshToken({ userId: seed.owner, tenantId: seed.tenantId, authTime }),
    };
  }

  const request = (access: string) => {
    const req: any = { headers: { authorization: `Bearer ${access}` }, query: {}, method: 'GET', originalUrl: '/api/x' };
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ({}),
      getClass: () => AuthGuard,
    } as unknown as ExecutionContext;
    const guard = new AuthGuard(
      jwt,
      new PatService(prisma, { assertWithinLimit: async () => undefined } as unknown as PlanLimitsService),
      prisma,
      supabase,
      { getAllAndOverride: () => undefined } as unknown as Reflector,
    );
    return guard.canActivate(context).then(() => req.user);
  };

  const sessions = () =>
    new AuthenticationService(
      {} as never, jwt, supabase, prisma, { getPermissionsAsStrings: async () => [] } as never, {} as never, {} as never,
      { get: () => undefined } as never,
    );
  const ended = { status: 401, response: { code: 'SESSION_ENDED' } };
  const serves = async (s: { access: string; refresh: string }) => {
    await expect(request(s.access)).resolves.toMatchObject({ userId: seed.owner });
    await expect(sessions().refreshToken({ refreshToken: s.refresh } as never)).resolves.toBeDefined();
  };
  const refuses = async (s: { access: string; refresh: string }) => {
    await expect(request(s.access)).rejects.toMatchObject(ended);
    await expect(sessions().refreshToken({ refreshToken: s.refresh } as never)).rejects.toMatchObject(ended);
  };
  const consent = (access: string) => new IdentityForConsentService(jwt, oauthTx).authenticate(`Bearer ${access}`);

  beforeAll(async () => {
    const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    seed = await seedProjectsTenant(prisma);
    oauthTx = new OAuthTransactionService(new ConfigService({ OAUTH_DATABASE_URL: testDatabaseUrl() }));
    grants = new OAuthGrantRepository(oauthTx);
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const settings: Record<string, string> = {
      API_JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      API_JWT_KID: 'sessions-test',
    };
    jwt = new JwtService({ get: (k: string) => settings[k] } as unknown as ConfigService);
  }, 180_000);

  beforeEach(async () => {
    clearAllUserContext();
    await prisma.endedSession.deleteMany({ where: { user_id: seed.owner } });
    await prisma.user.update({ where: { id: seed.owner }, data: { sessions_valid_from: null } });
  });

  afterAll(async () => {
    if (prisma && seed) {
      await prisma.auditLog.deleteMany({ where: { user_id: seed.owner } });
      await prisma.oAuthGrant.deleteMany({ where: { user_id: seed.owner } });
      await cleanupProjectsTenant(prisma, seed);
    }
    await oauthTx?.onModuleDestroy();
    await moduleRef?.close();
  });

  it('AC-01, AC-07: a sign-out ends that sign-in only, also with its identity cached', async () => {
    const here = await signIn(now() - 100);
    const elsewhere = await signIn(now() - 200);
    await serves(here);

    await sessions().logout({ token: here.refresh } as never);

    await refuses(here);
    await serves(elsewhere);
    await expect(consent(here.access)).rejects.toMatchObject({ status: 401 });
    await expect(consent(elsewhere.access)).resolves.toBeDefined();
    // repeating it is harmless
    await expect(sessions().logout({ token: here.refresh } as never)).resolves.toBeDefined();
  });

  it('AC-02, AC-04, AC-07: after a password change every older sign-in is refused, a new one of the same second is not', async () => {
    const older = [await signIn(now() - 100), await signIn(now() - 5000)];
    await serves(older[0]);

    await new SessionEndService(prisma, supabase, grants).endAll(seed.owner, AuditAction.PASSWORD_CHANGE);

    for (const session of older) await refuses(session);
    await expect(consent(older[0].access)).rejects.toMatchObject({ status: 401 });
    const { sessions_valid_from } = await prisma.user.findUniqueOrThrow({ where: { id: seed.owner }, select: { sessions_valid_from: true } });
    const sameSecond = await signIn(Math.floor(sessions_valid_from!.getTime() / 1000));
    await serves(sameSecond);
    await expect(consent(sameSecond.access)).resolves.toBeDefined();
  });

  it('AC-03: a password reset ends the access tokens, the AI tool connections and the provider sessions', async () => {
    await prisma.authPat.create({ data: { user_id: seed.owner, tenant_id: seed.tenantId, name: 'ci', prefix: randomUUID().slice(0, 12), hash: randomUUID() } });
    const grant = await prisma.oAuthGrant.create({
      data: {
        id: randomUUID(),
        user_id: seed.owner,
        tenant_id: seed.tenantId,
        client_id: clientId,
        resource: 'https://mcp.example.invalid',
        scopes: ['mcp:tools'],
        created_at: new Date(),
        expires_at: new Date(Date.now() + 86_400_000),
      } as never,
    });
    revokeAllSessions.mockClear();

    await new SessionEndService(prisma, supabase, grants).endAll(seed.owner, AuditAction.PASSWORD_RESET);

    expect(await prisma.authPat.count({ where: { user_id: seed.owner } })).toBe(0);
    expect((await prisma.oAuthGrant.findUniqueOrThrow({ where: { id: grant.id } })).revoked_at).not.toBeNull();
    expect(revokeAllSessions).toHaveBeenCalledWith(seed.owner);
    const actions = (await prisma.auditLog.findMany({ where: { user_id: seed.owner } })).map((entry) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(['PASSWORD_RESET', 'OAUTH_GRANT_REVOKED']));
  });

  it('AC-08: a later step that fails is not reported as success, and the change can be repeated', async () => {
    const before = await signIn(now() - 100);
    revokeAllSessions.mockRejectedValueOnce(new Error('provider down'));
    const provider = { verifyPassword: async () => true, updateUserPassword: async () => true };
    const password = new PasswordService(
      {} as never, provider as never, prisma, {} as never, {} as never,
      { get: (key: string) => (key === 'AUTH_OWN_MAIL_ENABLED' ? 'false' : undefined) } as never,
      new SessionEndService(prisma, supabase, grants), undefined,
    );
    const change = () => password.changePassword(seed.owner, { currentPassword: 'a', newPassword: 'b' } as never);

    await expect(change()).rejects.toMatchObject({ status: 503, response: { code: 'SESSION_END_FAILED' } });
    await refuses(before);
    await expect(change()).resolves.toBeDefined();
  });

  const epoch = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

  /** A step-up of the signed-in caller: the provider answers aal2 with a code entered just now. */
  async function stepUp(access: string) {
    const caller = await request(access);
    const provider = {
      validateSupabaseTokenAndGetAal: async () => ({ userId: seed.owner, aal: 'aal2', amr: [{ method: 'totp', timestamp: now() }] }),
    };
    const service = new AuthenticationService(
      {} as never, jwt, provider as never, prisma, {} as never, {} as never, {} as never, { get: () => 'true' } as never,
    );
    const tokens = await service.sudoVerify(caller, 'provider-token');
    return { access: tokens.accessToken, refresh: tokens.refreshToken };
  }

  it('after a step-up, a sign-out ends the old and the new tokens, also the refreshed ones', async () => {
    const older = await signIn(now() - 1000);
    const elsewhere = await signIn(now() - 2000);
    const stepped = await stepUp(older.access);

    expect(epoch(stepped.access)).toMatchObject({ session_start: older.authTime });
    // the 300 second rule still sees a sign-in of now
    expect(now() - epoch(stepped.access).auth_time).toBeLessThan(300);
    const renewed = await sessions().refreshToken({ refreshToken: stepped.refresh } as never);
    expect(epoch(renewed.accessToken)).toMatchObject({ session_start: older.authTime });
    expect(epoch(renewed.refreshToken)).toMatchObject({ session_start: older.authTime });

    await sessions().logout({ token: stepped.refresh } as never);

    await refuses(older);
    await refuses(stepped);
    await refuses({ access: renewed.accessToken, refresh: renewed.refreshToken });
    await expect(consent(stepped.access)).rejects.toMatchObject({ status: 401 });
    await serves(elsewhere);
  });

  it('a password change ends the tokens of before and after a step-up', async () => {
    const older = await signIn(now() - 1000);
    const stepped = await stepUp(older.access);

    await new SessionEndService(prisma, supabase, grants).endAll(seed.owner, AuditAction.PASSWORD_CHANGE);

    await refuses(older);
    await refuses(stepped);
  });

  /** The provider checks the old password, and the password is changed while its answer is on the way. */
  async function changedMeanwhile() {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await new SessionEndService(prisma, supabase, grants).endAll(seed.owner, AuditAction.PASSWORD_CHANGE);
  }

  it('a password sign-in that the old password started before a change is refused', async () => {
    const provider = {
      listMfaFactors: async () => ({ factors: [] }),
      signInWithPassword: async () => {
        await changedMeanwhile();
        return { user: { id: seed.owner }, session: { access_token: 'a', refresh_token: 'r' } };
      },
    };
    const service = new AuthenticationService(
      {} as never, jwt, provider as never, prisma, { getPermissionsAsStrings: async () => [] } as never,
      { isBlocked: () => false, clear: () => undefined } as never, {} as never, { get: () => undefined } as never,
    );

    const result = (await service.login({ email: 'owner@example.invalid', password: 'old' } as never)) as never as {
      accessToken: string;
      refreshToken: string;
    };

    await refuses({ access: result.accessToken, refresh: result.refreshToken });
  }, 20_000);

  it('the code of the second factor, entered after a change, does not revive a password checked before it', async () => {
    const passwordAt = now() - 30;
    await new SessionEndService(prisma, supabase, grants).endAll(seed.owner, AuditAction.PASSWORD_CHANGE);
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: seed.owner }, select: { email: true } });
    const provider = {
      validateSupabaseTokenAndGetAal: async () => ({
        userId: seed.owner, email, aal: 'aal2',
        amr: [{ method: 'password', timestamp: passwordAt }, { method: 'totp', timestamp: now() }],
      }),
    };
    const service = new AuthenticationService(
      {} as never, jwt, provider as never, prisma, { getPermissionsAsStrings: async () => [] } as never, {} as never,
      { consume: async () => ({ userId: seed.owner, session: { accessToken: 'a' } }) } as never, { get: () => undefined } as never,
    );

    const result = (await service.completeMfaWithTicket('ticket')) as never as { accessToken: string; refreshToken: string };

    await refuses({ access: result.accessToken, refresh: result.refreshToken });
  });

  it.each(['sign-out', 'password change'])('an open live stream closes at its next recheck after a %s', async (event) => {
    const here = await signIn(now() - 100);
    const req = { user: await request(here.access) };
    let recheck: () => void = () => undefined;
    const realSetInterval = global.setInterval;
    const spy = jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === STREAM_REVALIDATE_MS) recheck = fn;
      return realSetInterval(() => undefined, 1 << 30);
    }) as never);
    const res = { setHeader: jest.fn(), flushHeaders: jest.fn(), write: jest.fn(), end: jest.fn(), status: jest.fn(), on: jest.fn() };
    const events = { subscribe: () => ({ unsubscribe: jest.fn() }), subscribeUser: () => ({ unsubscribe: jest.fn() }) };
    const controller = new EventsController(events as never, prisma);
    req.user.teamId = seed.teamA;
    controller.stream(req, res as never);
    spy.mockRestore();
    const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

    recheck();
    await settle();
    expect(res.end).not.toHaveBeenCalled();

    if (event === 'sign-out') await sessions().logout({ token: here.refresh } as never);
    else await new SessionEndService(prisma, supabase, grants).endAll(seed.owner, AuditAction.PASSWORD_CHANGE);
    recheck();
    await settle();

    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('a returned user row does not carry sessions_valid_from', async () => {
    await new SessionEndService(prisma, supabase, grants).endAll(seed.owner, AuditAction.PASSWORD_CHANGE);

    const updated = await new UsersRepository(prisma).updateInTenant(seed.tenantId, seed.owner, { name: 'Owner' } as never, seed.owner);
    const member = await prisma.tenantUser.findFirstOrThrow({ where: { user_id: seed.owner }, include: { user: true } });

    expect(updated).not.toHaveProperty('sessions_valid_from');
    expect(member.user).not.toHaveProperty('sessions_valid_from');
  });

  it('a sign-out after the account was deleted succeeds and records nothing', async () => {
    const here = await signIn(now() - 100);
    await prisma.user.update({ where: { id: seed.owner }, data: { status: 'deleted' } });
    try {
      await expect(sessions().logout({ token: here.refresh } as never)).resolves.toBeDefined();
      expect(await prisma.endedSession.count({ where: { user_id: seed.owner } })).toBe(0);
    } finally {
      await prisma.user.update({ where: { id: seed.owner }, data: { status: 'active' } });
    }
  });

  it('a sign-out that crosses the deletion waits for it and records nothing', async () => {
    const here = await signIn(now() - 100);
    let signedOut: Promise<unknown> = Promise.resolve();
    try {
      await prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: seed.owner }, data: { status: 'deleted' } });
        await tx.endedSession.deleteMany({ where: { user_id: seed.owner } });
        signedOut = sessions().logout({ token: here.refresh } as never);
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await signedOut;
      expect(await prisma.endedSession.count({ where: { user_id: seed.owner } })).toBe(0);
    } finally {
      await prisma.user.update({ where: { id: seed.owner }, data: { status: 'active' } });
    }
  });

  it('the record of a sign-out holds UTC, whatever the time zone of the server', async () => {
    const here = await signIn(now() - 100);
    await sessions().logout({ token: here.refresh } as never);

    const row = await prisma.endedSession.findFirstOrThrow({ where: { user_id: seed.owner } });
    expect(Math.abs(row.ended_at.getTime() - Date.now())).toBeLessThan(60_000);
  });
});
