jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: () => 'https://app.test.com', env: {} }));

import { HttpStatus } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import request from 'supertest';
import { TEST_TENANT_ID } from '../../../factories.js';
import { AcceptInviteDto } from '../../../../access/auth/dto/accept-invite.dto.js';
import { RedeemDto } from '../../../../access/gate/dto/redeem.dto.js';
import { isPasswordsEnded } from '../../../../access/auth-bridge/auth-bridge.config.js';
import { LINK_EXPIRED_MESSAGE, bridgeError } from '../../../../access/auth-bridge/auth-bridge.types.js';
import { SignInCodeModule } from '../../../../access/sign-in-code/sign-in-code.module.js';
import { FakeGoTrue, captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { TOTP, buildCodeFlow, type CodeFlow } from './code-flow.harness.js';

const ANA = { id: '11111111-1111-4111-8111-111111111111', email: 'ana@example.test' };
const now = () => Math.floor(Date.now() / 1000);

describe('the end of passwords (ALY-373 AC-10, AC-18, BR-07)', () => {
  const gotrue = new FakeGoTrue();
  let flow: CodeFlow;
  let logs: LogCapture;

  beforeAll(() => gotrue.start());
  afterAll(() => gotrue.close());
  beforeEach(async () => {
    gotrue.reset();
    logs = captureLogs();
    flow = await buildCodeFlow(gotrue);
    flow.users.push({ ...ANA, status: 'active' });
    flow.provider.add({ ...ANA, confirmed: true, enrolled: true });
  });
  afterEach(async () => {
    delete process.env.AUTH_PASSWORDS_ENDED;
    delete process.env.AUTH_LEGACY_SUPABASE_TOKENS_ENABLED;
    await flow.app.close();
    logs.restore();
  });
  const end = (value = 'true') => void (process.env.AUTH_PASSWORDS_ENDED = value);
  const http = () => request(flow.app.getHttpServer());

  it.each([[undefined, false], ['', false], ['false', false], ['1', false], ['yes', false], ['on', false], ['true', true], [' TRUE ', true]])('the setting %p means %p: only true turns it on', (value, expected) => {
    if (value !== undefined) end(value);
    expect(isPasswordsEnded()).toBe(expected);
  });

  it('the API does not start with the legacy token paths on as well', () => {
    const start = () => new SignInCodeModule().onModuleInit();
    process.env.AUTH_LEGACY_SUPABASE_TOKENS_ENABLED = 'true';
    expect(start).not.toThrow();
    end();
    expect(start).toThrow('AUTH_LEGACY_SUPABASE_TOKENS_ENABLED');
    delete process.env.AUTH_LEGACY_SUPABASE_TOKENS_ENABLED;
    expect(start).not.toThrow();
  });

  describe.each(['login', 'forgot-password', 'reset-password', 'change-password'])('POST /auth/%s', (route) => {
    it('on: 410 before the body, the session and the provider', async () => {
      end();
      for (const body of [{}, { email: ANA.email, password: 'Password123!' }, { unknown: 1 }]) {
        const answer = await http().post(`/auth/${route}`).send(body);
        expect([answer.status, answer.body.code]).toEqual([410, 'PASSWORDS_ENDED']);
      }
      expect(gotrue.requests).toEqual([]);
    });

    it('off: the route checks the request as before', async () => {
      const answer = await http().post(`/auth/${route}`).send({});
      expect(answer.status).toBe(route === 'change-password' ? 401 : 400);
    });
  });

  it('on: a password sent to turn the second factor on or off is ignored, and a fresh confirmation is needed', async () => {
    end();
    flow.session.user = { principal: 'jwt', userId: ANA.id, email: ANA.email, name: 'Ana', tenantId: TEST_TENANT_ID, authTime: now() - 3600, sessionStart: now() - 3600 };
    const body = { password: 'Password123!' };
    for (const answer of [await http().post('/auth/mfa/setup-session').send(body), await http().delete('/auth/mfa/factor').send(body)]) {
      expect([answer.status, answer.body.code]).toEqual([403, 'REAUTH_REQUIRED']);
    }
    expect(gotrue.requests.map((r) => r.path)).not.toContain('/token');
  });

  it('a password counts as a first factor only while it is off: the session starts when it was checked', async () => {
    const passwordAt = now() - 120;
    async function startOfSession() {
      const session = flow.provider.session(flow.provider.accounts.get(ANA.id)!, 'aal1', [{ method: 'password', timestamp: passwordAt }]);
      const mfaTicket = await flow.tickets.issue({ userId: ANA.id, purpose: 'login_mfa', session: { accessToken: session.access_token, refreshToken: session.refresh_token } });
      await flow.mfaBridge.verify(mfaTicket, undefined, TOTP);
      await http().post('/auth/mfa/complete').send({ mfaTicket }).expect(200);
      const claims = flow.jwt.sign.mock.calls.at(-1)![0];
      return claims.session_start ?? claims.auth_time;
    }
    expect(await startOfSession()).toBe(passwordAt);
    end();
    expect(await startOfSession()).toBeGreaterThan(passwordAt);
  });

  describe('bodies that may have a password', () => {
    const refused = async (type: new () => object, body: object) => (await validate(plainToInstance(type, body), { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property);
    const invite = { linkToken: 'LT', acceptedTerms: true };
    const redeem = { linkToken: 'LT', name: 'Ana' };

    it('off: a weak or empty one is refused; an invitation needs none, an access link does', async () => {
      for (const password of ['short', '', 12345678]) {
        expect(await refused(AcceptInviteDto, { ...invite, password })).toEqual(['password']);
        expect(await refused(RedeemDto, { ...redeem, password })).toEqual(['password']);
      }
      expect(await refused(AcceptInviteDto, invite)).toEqual([]);
      expect(await refused(RedeemDto, redeem)).toEqual(['password']);
    });

    it('on: none is needed and none is checked', async () => {
      end();
      for (const more of [{}, { password: 'short' }, { password: '' }, { password: 12345678 }]) {
        expect(await refused(AcceptInviteDto, { ...invite, ...more })).toEqual([]);
        expect(await refused(RedeemDto, { ...redeem, ...more })).toEqual([]);
      }
    });
  });

  it('the answer for an expired link speaks of a password only while there are passwords', () => {
    const message = () => (bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE).getResponse() as { message: string }).message;
    expect(message()).toBe(LINK_EXPIRED_MESSAGE);
    end();
    expect(message()).not.toMatch(/password/i);
  });
});
