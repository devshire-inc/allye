import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthController } from '../../../access/auth/auth.controller.js';
import { AuthService } from '../../../access/auth/auth.service.js';
import { AuthenticationService } from '../../../access/auth/authentication.service.js';
import { JwtService } from '../../../access/jwt/jwt.service.js';
import { PAT_SCOPES } from '../../../access/pat/pat-scopes.js';
import { PatService } from '../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { mustKeepAuthenticator } from '../../../access/permissions/second-step.js';
import { clearAllUserContext } from '../../../common/cache/user-context.cache.js';
import { createValidationPipe } from '../../../common/http/api-error.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../common/plan-limits/plan-limits.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { EventsController } from '../../../modules/events/events.controller.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { turnPasskeysOn } from '../../support/passkey-table.js';
import { cleanupHookSeeds, createHookSeedTracker, describeDb, seedUserTenantMembership } from './hook-credentials-db.harness.js';

/**
 * ALY-331 AC-05 to AC-07 and AC-10 to AC-13 on real PostgreSQL: one person in organization A (older) and B (newer), with the real
 * token service, guard, refresh and step-up; only the login provider is stood in. Needs the disposable loopback
 * *_oauth_test database; a skipped run is never evidence.
 */
// ciOnly
// The access tokens of this file have no scopes, like the ones from before scopes existed.
Object.assign(process.env, { PAT_REQUIRE_SCOPES: 'false', PAT_LEGACY_FULL_ACCESS_UNTIL: '2999-01-01T00:00:00Z' });

describeDb('a web session stays in its own organization (ALY-331)', () => {
  const prisma = new PrismaService();
  const tracker = createHookSeedTracker();
  const pats = new PatService(prisma, new PlanLimitsService(prisma));
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const settings: Record<string, string> = {
    API_JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    API_JWT_KID: 'session-organization-test',
  };
  const jwt = new JwtService({ get: (key: string) => settings[key] } as unknown as ConfigService);
  let person: string;
  let address: string;
  let a: string;
  let b: string;
  let teamOfB: string;

  const now = () => Math.floor(Date.now() / 1000);
  const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  const factor = { factor_type: 'totp', status: 'verified' };
  let factors: () => unknown[];
  const provider = {
    listMfaFactors: async () => ({ factors: factors() }),
    validateSupabaseTokenAndGetAal: async () => ({ userId: person, email: address, aal: 'aal2', amr: [{ method: 'password', timestamp: now() }, { method: 'totp', timestamp: now() }] }),
  };
  const auth = new AuthenticationService(
    {} as never, jwt, provider as never, prisma, { getPermissionsAsStrings: async (_user: string, tenant: string) => [`of:${tenant}`] } as never,
    {} as never, {} as never, { get: () => 'true' } as never,
  );

  const session = async (tenantId: string | undefined, authTime = now() - 100, mfaVerifiedAt?: string) => ({
    access: await jwt.sign({ sub: person, email: 'p@example.invalid', name: 'P', tenantId, auth_time: authTime, mfaVerifiedAt }),
    refresh: await jwt.signRefreshToken({ userId: person, tenantId: tenantId as string, authTime, mfaVerifiedAt }),
  });
  const call = async (token: string, more: { headers?: Record<string, string>; query?: Record<string, unknown>; stream?: boolean; switching?: boolean } = {}) => {
    const req: any = {
      headers: { ...(!more.stream && { authorization: `Bearer ${token}` }), ...more.headers },
      query: { ...(more.stream && { token }), ...more.query },
      method: 'GET',
      originalUrl: '/api/x',
    };
    await new AuthGuard(jwt, pats, prisma, provider as never, new Reflector()).canActivate({
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () =>
        more.stream ? EventsController.prototype.stream : more.switching ? AuthController.prototype.switchOrganization : () => undefined,
      getClass: () => (more.stream ? EventsController : more.switching ? AuthController : AuthGuard),
    } as unknown as ExecutionContext);
    return req.user;
  };
  const refresh = (refreshToken: string) => auth.refreshToken({ refreshToken } as never);
  const stepUp = (tenantId: string | undefined) => auth.sudoVerify({ userId: person, tenantId } as never, 'provider-token');

  /** The switch as the route does it: the real guard answers the principal, the service decides. */
  const switchTo = async (organizationId: string, access: string, refreshToken: unknown) =>
    auth.switchOrganization(await call(access, { switching: true }), { organizationId, refreshToken } as never);

  beforeAll(() => prisma.$connect());

  beforeEach(async () => {
    for (const level of ['logInfo', 'logWarn', 'logOperationStart', 'logOperationEnd'] as const) {
      jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    }
    clearAllUserContext();
    factors = () => [];
    const inA = await seedUserTenantMembership(prisma, tracker);
    person = inA.userId;
    address = inA.email;
    a = inA.tenantId;
    await prisma.tenantUser.updateMany({ where: { tenant_id: a }, data: { created_at: new Date('2020-01-01T00:00:00Z') } });
    b = (await seedUserTenantMembership(prisma, tracker, { userId: person })).tenantId;
    teamOfB = randomUUID();
    await prisma.team.create({ data: { id: teamOfB, tenant_id: b, name: 'B team', prefix: 'BT' } });
    await prisma.teamMember.create({ data: { user_id: person, team_id: teamOfB } });
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    const inTenants = { tenant_id: { in: [...tracker.tenantIds] } };
    await prisma.teamMember.deleteMany({ where: { team: inTenants } });
    await prisma.team.deleteMany({ where: inTenants });
    await prisma.authPat.deleteMany({ where: { user_id: { in: [...tracker.userIds] } } });
    await cleanupHookSeeds(prisma, tracker);
    await prisma.$disconnect();
  });

  it('AC-05: a session of B stays in B on a request, the event stream, a refresh and a step-up, next to a session of A', async () => {
    const [ofA, ofB] = [await session(a), await session(b)];
    const inB = { tenantId: b, teamId: teamOfB, teamIds: [teamOfB] };

    // one after the other: the cached context of one organization never answers for the other
    for (let round = 0; round < 2; round += 1) {
      await expect(call(ofB.access)).resolves.toMatchObject(inB);
      await expect(call(ofA.access)).resolves.toMatchObject({ tenantId: a, teamIds: [] });
    }
    await expect(call(ofB.access, { stream: true })).resolves.toMatchObject(inB);

    const renewed = await refresh(ofB.refresh);
    expect(renewed).toMatchObject({ user: { tenantId: b }, tenant: { id: b }, teams: [{ id: teamOfB }], permissions: [`of:${b}`] });
    const stepped = await stepUp(b);
    for (const pair of [renewed, stepped]) {
      expect([claims(pair.accessToken).tenantId, claims(pair.refreshToken).tenantId]).toEqual([b, b]);
    }
  });

  it('AC-05: the two-step rule is the one of the organization of the session', async () => {
    await prisma.tenant.update({ where: { id: b }, data: { mfa_required: true } });

    await expect(call((await session(b)).access)).rejects.toMatchObject({ status: 401, response: { code: 'MFA_ENROLLMENT_REQUIRED' } });
    // A does not ask for it, but a sensitive action of the person does
    await expect(call((await session(a)).access)).resolves.toMatchObject({ tenantId: a, tenantMfaRequired: false, anyTenantMfaRequired: true });
  });

  it.each([
    ['a deactivation', () => prisma.tenantUser.updateMany({ where: { tenant_id: b }, data: { status: 'suspended' } })],
    ['a removal', () => prisma.tenantUser.updateMany({ where: { tenant_id: b }, data: { status: 'inactive' } })],
    ['the end of the organization', () => prisma.tenant.update({ where: { id: b }, data: { status: 'cancelled' } })],
  ])('AC-06: after %s the request, the refresh and the step-up of B answer 401 and nothing moves to A', async (_label, lose) => {
    const ofB = await session(b);
    await expect(call(ofB.access)).resolves.toMatchObject({ tenantId: b });

    await lose();

    await expect(call(ofB.access)).rejects.toMatchObject({ status: 401 });
    await expect(refresh(ofB.refresh)).rejects.toMatchObject({ status: 401 });
    await expect(stepUp(b)).rejects.toMatchObject({ status: 401 });
    await expect(call((await session(a)).access)).resolves.toMatchObject({ tenantId: a });
  });

  it('BR-02: a session that names no organization is refused, never sent to the oldest one', async () => {
    const none = await session(undefined);
    await expect(call(none.access)).rejects.toMatchObject({ status: 401 });
    await expect(refresh(none.refresh)).rejects.toMatchObject({ status: 401 });
    await expect(stepUp(undefined)).rejects.toMatchObject({ status: 401 });
  });

  it('AC-11: a session or an access token of B that names another organization gets 403 TENANT_FIXED; its own is accepted', async () => {
    const credentials = [(await session(b)).access, (await pats.create(person, b, { name: 'ci' } as never)).token];
    const fixed = { status: 403, response: { code: 'TENANT_FIXED' } };
    for (const token of credentials) {
      await expect(call(token, { headers: { 'x-tenant-id': b }, query: { tenantId: b } })).resolves.toMatchObject({ tenantId: b });
      await expect(call(token, { headers: { 'x-tenant-id': a } })).rejects.toMatchObject(fixed);
      await expect(call(token, { headers: { 'x-tenant-id': '' } })).rejects.toMatchObject(fixed);
      for (const tenantId of [a, '', [b, a], [b]]) {
        // the header is right, the query is not: each one counts on its own
        await expect(call(token, { headers: { 'x-tenant-id': b }, query: { tenantId } })).rejects.toMatchObject(fixed);
      }
    }
  });

  it('AC-07: a switch opens B, keeps the sign-in time and the code, and signing out ends the session in both', async () => {
    const began = now() - 5000;
    const code = new Date((now() - 4000) * 1000).toISOString();
    const ofA = await session(a, began, code);

    const inB = await switchTo(b, ofA.access, ofA.refresh);

    expect(Object.keys(inB).sort()).toEqual(['accessToken', 'refreshToken']);
    for (const token of [inB.accessToken, inB.refreshToken]) {
      expect(claims(token)).toMatchObject({ sub: person, tenantId: b, auth_time: began, mfaVerifiedAt: code });
    }
    await expect(call(inB.accessToken)).resolves.toMatchObject({ tenantId: b, teamIds: [teamOfB], email: 'p@example.invalid', name: 'P' });
    await expect(refresh(inB.refreshToken)).resolves.toMatchObject({ tenant: { id: b } });
    expect(LoggerService.logInfo).toHaveBeenCalledWith(
      'auth.organization_switched',
      expect.objectContaining({ data: { event: 'auth.organization_switched', userId: person, fromTenantId: a, toTenantId: b } }),
    );

    await auth.logout({ token: inB.refreshToken } as never);
    for (const token of [ofA.access, inB.accessToken]) {
      await expect(call(token)).rejects.toMatchObject({ status: 401, response: { code: 'SESSION_ENDED' } });
    }
  });

  it('AC-07: the refresh token from before a step-up is of the same sign-in; the new session keeps its start and the new code', async () => {
    const before = await session(a);
    const stepped = await auth.sudoVerify({ userId: person, tenantId: a, sessionStart: claims(before.access).auth_time } as never, 'provider-token');

    const inB = await switchTo(b, stepped.accessToken, before.refresh);

    const { auth_time, mfaVerifiedAt } = claims(stepped.accessToken);
    expect(mfaVerifiedAt).toEqual(expect.any(String));
    for (const token of [inB.accessToken, inB.refreshToken]) {
      expect(claims(token)).toMatchObject({ tenantId: b, auth_time, mfaVerifiedAt, session_start: claims(before.access).auth_time });
    }
  });

  it('AC-12: an organization that is unknown, closed or not open to the person gets one and the same 404, and A keeps working', async () => {
    const ofA = await session(a);
    const answers: unknown[] = [];
    const attempt = async (organizationId: string) =>
      answers.push(await switchTo(organizationId, ofA.access, ofA.refresh).then(() => 'switched', (error) => [error.getStatus(), error.getResponse()]));

    await attempt(randomUUID());
    for (const status of ['suspended', 'inactive', 'invited'] as const) {
      await prisma.tenantUser.updateMany({ where: { tenant_id: b }, data: { status } });
      await attempt(b);
    }
    await prisma.tenantUser.updateMany({ where: { tenant_id: b }, data: { status: 'active' } });
    await prisma.tenant.update({ where: { id: b }, data: { status: 'cancelled' } });
    await attempt(b);

    expect(answers).toEqual(Array(5).fill([404, { code: 'ORGANIZATION_NOT_AVAILABLE', message: expect.any(String) }]));
    await expect(call(ofA.access)).resolves.toMatchObject({ tenantId: a });
  });

  it('AC-12: the two-step rule of B is checked before the switch: first the factor, then the code; unreadable factors answer 503', async () => {
    await prisma.tenant.update({ where: { id: b }, data: { mfa_required: true } });
    const code = new Date().toISOString();
    const [plain, proven] = [await session(a), await session(a, undefined, code)];
    const signed = jest.spyOn(jwt, 'sign');

    for (const { access, refresh: token } of [plain, proven]) {
      await expect(switchTo(b, access, token)).rejects.toMatchObject({ status: 403, response: { code: 'MFA_ENROLLMENT_REQUIRED' } });
    }
    factors = () => [factor];
    await expect(switchTo(b, plain.access, plain.refresh)).rejects.toMatchObject({ status: 403, response: { code: 'SUDO_REQUIRED' } });
    factors = () => {
      throw new Error('provider down');
    };
    jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    await expect(switchTo(b, proven.access, proven.refresh)).rejects.toMatchObject({ status: 503 });
    expect(signed).not.toHaveBeenCalled();
    await expect(call(plain.access)).resolves.toMatchObject({ tenantId: a });

    factors = () => [factor];
    const inB = await switchTo(b, proven.access, proven.refresh);
    await expect(call(inB.accessToken)).resolves.toMatchObject({ tenantId: b });
  });

  it('AC-12: while B requires two-step, a session without the code is not renewed by a switch to A or to a third organization', async () => {
    const third = (await seedUserTenantMembership(prisma, tracker, { userId: person })).tenantId;
    await prisma.tenant.update({ where: { id: b }, data: { mfa_required: true } });
    const ofA = await session(a);
    const proven = await session(a, undefined, new Date().toISOString());
    const signed = [jest.spyOn(jwt, 'sign'), jest.spyOn(jwt, 'signRefreshToken')];
    jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    const attempt = (organizationId: string) =>
      switchTo(organizationId, ofA.access, ofA.refresh).then(() => 'switched', (error) => [error.getStatus(), error.getResponse().code]);

    // the refresh refuses this session too
    factors = () => [factor];
    await expect(refresh(ofA.refresh)).rejects.toMatchObject({ response: { code: 'MFA_VERIFICATION_REQUIRED' } });
    expect([await attempt(a), await attempt(third)]).toEqual(Array(2).fill([403, 'SUDO_REQUIRED']));
    factors = () => {
      throw new Error('provider down');
    };
    for (const organizationId of [a, third]) {
      await expect(switchTo(organizationId, ofA.access, ofA.refresh)).rejects.toMatchObject({ status: 503 });
    }
    for (const sign of signed) expect(sign).not.toHaveBeenCalled();

    // with the code, or without a factor, the switch goes on as the refresh does
    factors = () => [factor];
    expect(claims((await switchTo(third, proven.access, proven.refresh)).accessToken)).toMatchObject({ tenantId: third });
    factors = () => [];
    expect(claims((await switchTo(third, ofA.access, ofA.refresh)).accessToken)).toMatchObject({ tenantId: third });
  });

  describe('with a passkey and no authenticator app, while B requires two-step (ALY-404)', () => {
    let restore: () => void;
    const addPasskey = (rp_id = 'app.example.test') =>
      prisma.passkey.create({
        data: { user_id: person, rp_id, credential_id: randomUUID(), public_key: Buffer.from('k'), counter: 0n, transports: [], device_type: 'multiDevice', backed_up: true, name: 'Phone' },
      });
    const signIn = async () => auth.buildLoginResult(await auth.getUserWithTenant(person), null);
    beforeEach(async () => {
      restore = turnPasskeysOn();
      await prisma.tenant.update({ where: { id: b }, data: { mfa_required: true } });
    });
    afterEach(() => restore());

    it('AC-04: a proven session works in B, after a renewal and after a switch, while the provider is down', async () => {
      await addPasskey();
      factors = () => {
        throw new Error('provider down');
      };
      const proof = new Date(Date.now() - 3 * 86_400_000).toISOString();
      const ofB = await session(b, now() - 3 * 86_400, proof);
      await expect(call(ofB.access)).resolves.toMatchObject({ tenantId: b });
      const renewed = await refresh(ofB.refresh);
      expect(claims(renewed.accessToken)).toMatchObject({ tenantId: b, mfaVerifiedAt: proof });
      await expect(call(renewed.accessToken)).resolves.toMatchObject({ tenantId: b });
      const ofA = await session(a, undefined, proof);
      await expect(call((await switchTo(b, ofA.access, ofA.refresh)).accessToken)).resolves.toMatchObject({ tenantId: b });
    });

    it('a session without the proof is refused everywhere, never sent to a set-up', async () => {
      await addPasskey();
      const [ofA, ofB] = [await session(a), await session(b)];
      const proofMissing = { status: 401, response: { code: 'MFA_VERIFICATION_REQUIRED' } };
      await expect(call(ofB.access)).rejects.toMatchObject(proofMissing);
      await expect(refresh(ofA.refresh)).rejects.toMatchObject(proofMissing);
      await expect(switchTo(b, ofA.access, ofA.refresh)).rejects.toMatchObject({ status: 403, response: { code: 'SUDO_REQUIRED' } });
    });

    it('AC-10, AC-11: a sign-in into A asks for the passkey because of B, until B no longer requires it', async () => {
      await addPasskey();
      await expect(signIn()).rejects.toMatchObject({ status: 401, response: { code: 'PASSKEY_REQUIRED' } });
      await expect(auth.getMfaStatus(person)).resolves.toMatchObject({ enrolled: false, passkeys: 1, passkeyOnly: true });
      await prisma.tenant.update({ where: { id: b }, data: { mfa_required: false } });
      await expect(signIn()).resolves.toMatchObject({ user: { tenantId: a } });
      await expect(auth.getMfaStatus(person)).resolves.toMatchObject({ enrolled: false, passkeys: 1, passkeyOnly: false });
    });

    it('BR-15, AC-17: a passkey of another host, or a server without the setting, changes nothing', async () => {
      await addPasskey('beta.example.test');
      const proven = await session(b, undefined, new Date().toISOString());
      const setUp = { status: 401, response: { code: 'MFA_ENROLLMENT_REQUIRED' } };
      await expect(call(proven.access)).rejects.toMatchObject(setUp);
      await expect(signIn()).resolves.toMatchObject({ user: { tenantId: a } });
      await expect(auth.getMfaStatus(person)).resolves.toMatchObject({ passkeys: 0, passkeyOnly: false });

      await addPasskey();
      restore();
      await expect(call(proven.access)).rejects.toMatchObject(setUp);
      await expect(signIn()).resolves.toMatchObject({ user: { tenantId: a } });
    });

    it('BR-07: whether the authenticator app is the last proof is read from the organizations the person is active in', async () => {
      await expect(mustKeepAuthenticator(prisma, person)).resolves.toBe(true);
      await prisma.tenantUser.updateMany({ where: { tenant_id: b }, data: { status: 'suspended' } });
      await expect(mustKeepAuthenticator(prisma, person)).resolves.toBe(false);
      await prisma.tenantUser.updateMany({ where: { tenant_id: b }, data: { status: 'active' } });
      await addPasskey();
      await expect(mustKeepAuthenticator(prisma, person)).resolves.toBe(false);
    });
  });

  it('AC-13: without a valid refresh token of the same person and the same sign-in the switch answers 401 and issues nothing', async () => {
    const ofA = await session(a);
    const start = claims(ofA.access).auth_time;
    const old = now() - 31 * 86400;
    const tooOld = await session(a, old);
    const week = now() - 8 * 86400;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(week * 1000);
    const expired = await jwt.signRefreshToken({ userId: person, tenantId: a, authTime: week });
    clock.mockRestore();
    const cases: Array<[string, string, unknown]> = [
      ['missing, past the validation', ofA.access, undefined],
      ['not a token', ofA.access, 'x'],
      ['a session token in its place', ofA.access, ofA.access],
      ['expired', (await session(a, week)).access, expired],
      ['older than 30 days', tooOld.access, tooOld.refresh],
      ['of another person', ofA.access, await jwt.signRefreshToken({ userId: randomUUID(), tenantId: a, authTime: start })],
      ['of another sign-in', ofA.access, await jwt.signRefreshToken({ userId: person, tenantId: a, authTime: start - 1 })],
    ];
    const signed = [jest.spyOn(jwt, 'sign'), jest.spyOn(jwt, 'signRefreshToken')];

    const answers: Record<string, unknown> = {};
    for (const [name, access, token] of cases) {
      answers[name] = await switchTo(b, access, token).then(() => 'switched', (error) => error.getStatus());
    }

    expect(answers).toEqual(Object.fromEntries(cases.map(([name]) => [name, 401])));
    for (const sign of signed) expect(sign).not.toHaveBeenCalled();
  });

  it('AC-13: over HTTP a missing or empty field answers 400 before the switch runs', async () => {
    const run = jest.fn();
    const module = await Test.createTestingModule({ controllers: [AuthController] })
      .useMocker((dependency) => (dependency === AuthService ? { switchOrganization: run } : {}))
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    await app.init();
    try {
      const send = (body: object) => request(app.getHttpServer()).post('/auth/switch-organization').send(body);
      for (const [body, field] of [
        [{ organizationId: b }, 'refreshToken'],
        [{ organizationId: b, refreshToken: '' }, 'refreshToken'],
        [{ refreshToken: 'r' }, 'organizationId'],
      ] as const) {
        const { status, body: answer } = await send(body);
        expect([status, answer]).toEqual([400, expect.objectContaining({ code: 'VALIDATION_FAILED' })]);
        expect(JSON.stringify(answer)).toContain(field);
      }
      expect(run).not.toHaveBeenCalled();
      await send({ organizationId: b, refreshToken: 'r' }).expect(200);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('AC-12: a sign-in that ended, or an account that closed, after the guard stays a 401 in the switch and issues nothing', async () => {
    const ofA = await session(a);
    const caller = await call(ofA.access, { switching: true });
    const signed = jest.spyOn(jwt, 'sign');
    const attempt = () => auth.switchOrganization(caller, { organizationId: b, refreshToken: ofA.refresh } as never);

    await prisma.user.update({ where: { id: person }, data: { status: 'inactive' } });
    await expect(attempt()).rejects.toMatchObject({ status: 401 });
    await prisma.user.update({ where: { id: person }, data: { status: 'active' } });
    await auth.logout({ token: ofA.refresh } as never);
    await expect(attempt()).rejects.toMatchObject({ status: 401, response: { code: 'SESSION_ENDED' } });

    expect(signed).not.toHaveBeenCalled();
  });

  it('BR-01: a session or an access token of B cannot switch to a team of A; its own team is accepted', async () => {
    const teamOfA = randomUUID();
    await prisma.team.create({ data: { id: teamOfA, tenant_id: a, name: 'A team', prefix: 'AT' } });
    await prisma.teamMember.create({ data: { user_id: person, team_id: teamOfA } });
    const service = Object.assign(Object.create(AuthService.prototype), { prisma }) as AuthService;
    const controller = Object.assign(Object.create(AuthController.prototype), { authService: service }) as AuthController;

    for (const token of [(await session(b)).access, (await pats.create(person, b, { name: 'ci' } as never)).token]) {
      const user = await call(token);
      const refusal = { status: 403, message: 'You are not a member of this team' };
      await expect(controller.switchTeam({ teamId: teamOfA }, { user })).rejects.toMatchObject(refusal);
      await expect(controller.switchTeam({ teamId: randomUUID() }, { user })).rejects.toMatchObject(refusal);
      await expect(controller.switchTeam({ teamId: teamOfB }, { user })).resolves.toMatchObject({ team: { id: teamOfB } });
    }
  });

  it.each([
    ['log', 'legacy', 'INTERACTIVE_SESSION_REQUIRED'],
    ['log', 'scoped', 'INTERACTIVE_SESSION_REQUIRED'],
    ['enforce', 'legacy', 'INTERACTIVE_SESSION_REQUIRED'],
    ['enforce', 'scoped', 'PAT_SCOPE_REQUIRED'],
  ])('AC-13: in %s mode a %s access token cannot switch, even with a refresh token of the person', async (mode, kind, code) => {
    const environment = { ...process.env };
    Object.assign(process.env, { PAT_SCOPE_MODE: mode, PAT_LEGACY_FULL_ACCESS_UNTIL: '2999-01-01T00:00:00Z' });
    try {
      const dto = { name: 'ci', ...(kind === 'scoped' && { scopes: [PAT_SCOPES[0]] }) };
      const { token } = await pats.create(person, a, dto as never);
      const { refresh: refreshToken } = await session(a);
      const signed = jest.spyOn(jwt, 'sign');

      await expect(switchTo(b, token, refreshToken)).rejects.toMatchObject({ status: 403, response: { code } });
      expect(signed).not.toHaveBeenCalled();
    } finally {
      process.env = environment;
    }
  });

  it('AC-10: a sign-in, a code, a refresh and a switch change "last active" in the member list of their organization only', async () => {
    const users = new UsersRepository(prisma);
    const list = async (tenantId: string) => (await users.listByTenant(tenantId)).find((user) => user.id === person)!;
    const shown = async (tenantId: string) => (await list(tenantId)).last_active_at;
    /** The write is not awaited by the sign-in, so wait for it, then answer who sees it. */
    const seenAfter = async (action: () => Promise<unknown>) => {
      await prisma.tenantUser.updateMany({ where: { user_id: person }, data: { last_active_at: null } });
      await action();
      for (let left = 40; left > 0 && !(await shown(a)) && !(await shown(b)); left -= 1) await new Promise((done) => setTimeout(done, 25));
      return [(await shown(a)) instanceof Date, (await shown(b)) instanceof Date];
    };
    const account = await prisma.user.findUniqueOrThrow({ where: { id: person }, include: { tenant_users: { include: { tenant: { include: { plan: true } } } } } });
    account.tenant_users.sort((one, other) => one.created_at.getTime() - other.created_at.getTime());
    const [ofA, ofB] = [await session(a), await session(b)];

    expect(await seenAfter(() => auth.buildLoginResult(account, null))).toEqual([true, false]);
    expect(await seenAfter(() => auth.completeMfa('provider-token'))).toEqual([true, false]);
    expect(await seenAfter(() => refresh(ofB.refresh))).toEqual([false, true]);
    expect(await seenAfter(() => switchTo(b, ofA.access, ofA.refresh))).toEqual([false, true]);
    // a request alone changes nothing, and the account column is no longer written
    expect(await seenAfter(() => call(ofB.access))).toEqual([false, false]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: person } })).last_active_at).toBeNull();
    // the membership date is not repeated inside the answer
    expect((await list(b)).tenant_users).toEqual([{ access_groups: [] }]);
  });

  it('AC-10: an edit, a deactivation and a reactivation in A answer with the date of A, never the one of the account or of B', async () => {
    const users = new UsersRepository(prisma);
    const [dateOfA, other] = [new Date('2026-01-01T00:00:00Z'), new Date('2026-06-01T00:00:00Z')];
    await prisma.user.update({ where: { id: person }, data: { last_active_at: other } });
    await prisma.tenantUser.updateMany({ where: { tenant_id: b }, data: { last_active_at: other } });
    await prisma.tenantUser.updateMany({ where: { tenant_id: a }, data: { last_active_at: dateOfA } });

    const answers = [
      await users.updateInTenant(a, person, { name: 'P' }, person),
      await users.updateStatusInTenant(a, person, 'suspended', true),
      await users.updateStatusInTenant(a, person, 'active', true, () => undefined),
    ];
    expect(answers.map((answer) => answer?.last_active_at)).toEqual([dateOfA, dateOfA, dateOfA]);

    // removed and invited again: no date until they accept (ALY-332 AC-10)
    await users.deleteInTenant(a, person, true);
    await users.writePendingMembership(a, { userId: person, account: 'live', email: address, name: 'P' }, () => undefined);
    expect((await users.listByTenant(a)).find((member) => member.id === person)).toMatchObject({ status: 'invited', last_active_at: null });
  });
});
