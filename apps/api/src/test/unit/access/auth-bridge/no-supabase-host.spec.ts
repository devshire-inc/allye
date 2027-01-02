import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { AuthController } from '../../../../access/auth/auth.controller.js';
import { AuthService } from '../../../../access/auth/auth.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { MfaBridgeController } from '../../../../access/auth-bridge/mfa-bridge.controller.js';
import { MfaBridgeService } from '../../../../access/auth-bridge/mfa-bridge.service.js';
import { OAuthBridgeController } from '../../../../access/auth/oauth-bridge/oauth-bridge.controller.js';
import { OAuthBridgeService } from '../../../../access/auth/oauth-bridge/oauth-bridge.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { renderInviteMail } from '../../../../common/mail/templates/invite.template.js';
import { renderRecoveryMail } from '../../../../common/mail/templates/recovery.template.js';
import { renderSignupMail } from '../../../../common/mail/templates/signup.template.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import {
  SupabaseMfaCodeRejectedError,
  SupabaseService,
  SupabaseSignInError,
  isCredentialRejection,
} from '../../../../access/supabase/supabase.service.js';
import {
  ALL_CANARY_VALUES,
  APP_HOST,
  APP_URL,
  CANARY,
  FAKE_SUPABASE_HOST,
  FakeGoTrue,
  SUPABASE_HOST_PATTERNS,
  USER_ID,
  buildFlowHarness,
  buildSessionHarness,
  captureLogs,
  flushAsync,
  wireSessionRoutes,
  fakeJwt,
  fakeSession,
  findLeaks,
  gotrueError,
  serialize,
  urlsIn,
  type LogCapture,
} from './fake-gotrue.js';

jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: jest.fn().mockReturnValue('https://app.test.com') }));

/**
 * ALY-225.10 AC-18 / BR-01: no API response, header, swagger example, email or log carries the Supabase host, every URL
 * in an email is on the app host, and the GoTrue action_link / hashed_token never leave the Supabase service.
 * Interpretation of AC-18's "read" prohibition for action_link / hashed_token: they are never read outside the
 * verifyOtp step of SupabaseService.revokeAllSessions (the spec's own BR-13/BR-15 fallback); they are never returned,
 * emailed or logged anywhere, and createLinkTarget never reads them at all.
 * Only fakes: a loopback fake GoTrue (ephemeral port) and a fake fetch for the mailer. No real network, no real mail.
 */

const UUID = '11111111-1111-4111-8111-111111111111';
const gotrue = new FakeGoTrue();
let logs: LogCapture;

const hostNeedles = () => [FAKE_SUPABASE_HOST, gotrue.host, ...SUPABASE_HOST_PATTERNS];

function newSupabase(): SupabaseService {
  const values: Record<string, string> = {
    SUPABASE_URL: gotrue.url,
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    SUPABASE_ANON_KEY: 'fake-anon-key',
  };
  return new SupabaseService({ get: (key: string) => values[key] } as unknown as ConfigService);
}

beforeAll(async () => {
  await gotrue.start();
});
afterAll(async () => {
  await gotrue.close();
});
beforeEach(() => {
  gotrue.reset();
  logs = captureLogs();
});
afterEach(() => {
  logs.restore();
});

describe('findLeaks (negative controls: the scanner bites)', () => {
  it('detects the configured host, the generic hosts and the canaries, and passes clean text', () => {
    expect(findLeaks(`<a href="https://${FAKE_SUPABASE_HOST}/auth/v1/verify?token=x">go</a>`, hostNeedles())).toContain(FAKE_SUPABASE_HOST);
    expect(findLeaks('see https://abc.supabase.in/x', hostNeedles())).toHaveLength(1);
    expect(findLeaks('see https://xyz.SUPABASE.CO/x', hostNeedles()).length).toBeGreaterThan(0);
    expect(findLeaks(`mail to ${CANARY.email}`, ALL_CANARY_VALUES)).toEqual([CANARY.email]);
    expect(findLeaks(`https://${APP_HOST}/accept-invite?t=abc`, [...hostNeedles(), ...ALL_CANARY_VALUES])).toEqual([]);
  });

  it('urlsIn finds hrefs and plain-text urls, and a foreign host is visible', () => {
    const urls = urlsIn(`<a href="https://${APP_HOST}/a?x=1&amp;y=2">a</a> text: https://evil.test/b`);
    expect(urls.map((u) => new URL(u).host)).toEqual([APP_HOST, 'evil.test']);
  });

  it('captureLogs sees a leak through every channel (so a clean capture means something)', () => {
    console.log(`c ${CANARY.linkToken}`);
    console.warn({ nested: { email: CANARY.email } });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LoggerService } = require('../../../../common/logging/logger.service.js');
    LoggerService.logInfo('x', { data: { actionLink: CANARY.actionLink } });
    const text = logs.text();
    expect(findLeaks(text, [CANARY.linkToken, CANARY.email, CANARY.actionLink])).toHaveLength(3);
  });
});

describe('rendered email templates (AC-18)', () => {
  const link = (path: string) => `${APP_URL}${path}?t=${CANARY.linkToken}`;
  const cases: Array<[string, () => { subject: string; html: string; text: string }]> = [
    ['invite', () => renderInviteMail({ linkUrl: link('/accept-invite'), tenantName: 'Acme' })],
    ['signup', () => renderSignupMail({ linkUrl: link('/verify-email') })],
    ['recovery', () => renderRecoveryMail({ linkUrl: link('/reset-password') })],
  ];

  it.each(cases)('%s: no Supabase host anywhere and every URL is on the app host', (_name, render) => {
    const mail = render();
    for (const part of [mail.subject, mail.html, mail.text]) expect(findLeaks(part, hostNeedles())).toEqual([]);
    const urls = [...urlsIn(mail.html), ...urlsIn(mail.text)];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(new URL(url).host).toBe(new URL(APP_URL).host);
  });

  it.each(cases)('%s: a link on another host is refused before anything is rendered', (name) => {
    const renders: Record<string, typeof renderInviteMail> = { invite: renderInviteMail, signup: renderSignupMail, recovery: renderRecoveryMail };
    const render = renders[name];
    expect(() => render({ linkUrl: `https://${FAKE_SUPABASE_HOST}/auth/v1/verify?token=x` })).toThrow('mail.invalid_link_host');
    expect(() => render({ linkUrl: 'https://app.test.com.evil.test/x' })).toThrow('mail.invalid_link_host');
  });
});

describe('MailService request captured by a fake fetch (AC-18)', () => {
  let fetchSpy: jest.SpyInstance;
  const config = {
    get: (key: string) =>
      ({
        RESEND_API_KEY: 're_test_fake_key',
        MAIL_FROM: 'Allye <no-reply@app.test.com>',
        MAIL_REPLY_TO: 'support@app.test.com',
        SUPABASE_URL: `https://${FAKE_SUPABASE_HOST}`,
      })[key],
  } as unknown as ConfigService;

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }));
  });
  afterEach(() => fetchSpy.mockRestore());

  it('sends only the app-host mail to the mail provider; nothing in the request names Supabase', async () => {
    const mailer = new MailService(config);
    const rendered = renderRecoveryMail({ linkUrl: `${APP_URL}/reset-password?t=${CANARY.linkToken}` });
    await expect(mailer.send({ to: CANARY.email, type: 'recovery', ...rendered })).resolves.toEqual({ ok: true });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).host).toBe('api.resend.com');
    const sent = String(init.body);
    expect(findLeaks(sent + serialize(init.headers), hostNeedles())).toEqual([]);
    const body = JSON.parse(sent);
    for (const u of [...urlsIn(body.html), ...urlsIn(body.text)]) expect(new URL(u).host).toBe(APP_HOST);
    expect(body.to).toEqual([CANARY.email]);
  });

  it('a failing mailer logs only type and code: no recipient, link token or provider text', async () => {
    fetchSpy.mockImplementation(async () => {
      throw new Error(`connect ECONNREFUSED ${CANARY.email} ${CANARY.linkToken}`);
    });
    const mailer = new MailService(config);
    const rendered = renderInviteMail({ linkUrl: `${APP_URL}/accept-invite?t=${CANARY.linkToken}` });
    await expect(mailer.send({ to: CANARY.email, type: 'invite', ...rendered })).resolves.toEqual({ ok: false, code: 'MAIL_UNAVAILABLE' });
    expect(logs.text()).toContain('mail_failed');
    expect(findLeaks(logs.text(), [...ALL_CANARY_VALUES, ...hostNeedles()])).toEqual([]);
  });

  it('negative control: a mailer that leaked the recipient into its log would be caught', () => {
    console.error(`mail_failed to=${CANARY.email}`);
    expect(findLeaks(logs.text(), [CANARY.email])).toEqual([CANARY.email]);
  });
});

describe('action_link and hashed_token are discarded (AC-18)', () => {
  const generateLinkReply = {
    user: { id: 'user-link-1', email: CANARY.email },
    properties: { action_link: CANARY.actionLink, hashed_token: CANARY.hashedToken, email_otp: '123456', verification_type: 'signup', redirect_to: '' },
  };

  it('createLinkTarget never reads action_link, hashed_token or properties, and returns only the user id', async () => {
    const supabase = newSupabase();
    const reads: string[] = [];
    const trap = (target: Record<string, unknown>, name: string): Record<string, unknown> =>
      new Proxy(target, {
        get(obj, key, receiver) {
          if (typeof key === 'string') reads.push(`${name}.${key}`);
          return Reflect.get(obj, key, receiver);
        },
      });
    const reply = trap(
      { user: trap({ id: 'user-link-1' }, 'user'), properties: trap({ action_link: CANARY.actionLink, hashed_token: CANARY.hashedToken }, 'properties') },
      'data',
    );
    (supabase as unknown as { adminClient: unknown }).adminClient = {
      auth: { admin: { generateLink: async () => ({ data: reply, error: null }) } },
    };

    const result = await supabase.createLinkTarget('invite', CANARY.email);

    expect(result).toEqual({ userId: 'user-link-1' });
    expect(reads.filter((r) => /action_link|hashed_token|properties/.test(r))).toEqual([]);
    expect(findLeaks(serialize(result) + logs.text(), [CANARY.actionLink, CANARY.hashedToken, CANARY.email])).toEqual([]);
  });

  it('negative control: the read trap records a read of hashed_token', () => {
    const reads: string[] = [];
    const probe = new Proxy({ hashed_token: CANARY.hashedToken }, { get: (o, k, r) => (reads.push(String(k)), Reflect.get(o, k, r)) });
    void (probe as { hashed_token: string }).hashed_token;
    expect(reads).toContain('hashed_token');
  });

  it('negative control: a mutant createLinkTarget that logs or returns the action_link is caught by the same checks', async () => {
    class LeakySupabase extends SupabaseService {
      async createLinkTarget(): Promise<{ userId: string; actionLink?: string }> {
        LoggerService.logInfo('link target', { data: { link: CANARY.actionLink, hash: CANARY.hashedToken } });
        return { userId: 'user-link-1', actionLink: CANARY.actionLink };
      }
    }
    const leaky = new LeakySupabase({ get: () => gotrue.url } as unknown as ConfigService);
    const result = await leaky.createLinkTarget();
    expect(findLeaks(serialize(result) + logs.text(), [CANARY.actionLink, CANARY.hashedToken])).toEqual([CANARY.actionLink, CANARY.hashedToken]);
  });

  it('createLinkTarget through a real auth-js client: result and logs are free of the GoTrue link material', async () => {
    gotrue.on('POST', '/admin/generate_link', { status: 200, body: { ...generateLinkReply.user, ...generateLinkReply.properties, action_link: CANARY.actionLink, hashed_token: CANARY.hashedToken } });
    const result = await newSupabase().createLinkTarget('signup', CANARY.email, { redirectTo: `${APP_URL}/verify-email` });

    expect(result).toEqual({ userId: 'user-link-1' });
    expect(findLeaks(serialize(result) + logs.text(), [CANARY.actionLink, CANARY.hashedToken, CANARY.email, ...hostNeedles()])).toEqual([]);
    expect(gotrue.requests.some((r) => r.path === '/admin/generate_link')).toBe(true);
  });

  it('createLinkTarget failure: neutral error, no provider text, no link material in the logs', async () => {
    gotrue.on('POST', '/admin/generate_link', gotrueError(422, 'email_exists', `A user with this email exists at ${FAKE_SUPABASE_HOST} ${CANARY.actionLink}`));
    const failure = await newSupabase().createLinkTarget('invite', CANARY.email).catch((e: Error) => e);

    expect((failure as Error).message).toBe('auth.link_target_failed');
    expect(findLeaks(serialize(failure) + logs.text(), [CANARY.actionLink, CANARY.hashedToken, CANARY.email, FAKE_SUPABASE_HOST])).toEqual([]);
  });

  it('revokeAllSessions uses hashed_token only inside the call: not returned, not logged, even when a step fails', async () => {
    gotrue.on('GET', '/admin/users/*', { status: 200, body: { id: 'u1', email: CANARY.email, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' } });
    gotrue.on('POST', '/admin/generate_link', { status: 200, body: { id: 'u1', email: CANARY.email, action_link: CANARY.actionLink, hashed_token: CANARY.hashedToken } });
    gotrue.on('POST', '/verify', { status: 200, body: fakeSession('u1', CANARY.email) });
    gotrue.on('POST', '/logout', { status: 204 });

    await expect(newSupabase().revokeAllSessions(UUID)).resolves.toBeUndefined();
    const verify = gotrue.requests.find((r) => r.path === '/verify');
    expect(verify?.body.token_hash).toBe(CANARY.hashedToken);
    expect(findLeaks(logs.text(), [...ALL_CANARY_VALUES, ...hostNeedles()])).toEqual([]);

    gotrue.on('POST', '/verify', gotrueError(403, 'otp_expired', `expired ${FAKE_SUPABASE_HOST} ${CANARY.hashedToken}`));
    const failure = await newSupabase().revokeAllSessions(UUID).catch((e: Error) => e);
    expect((failure as Error).message).toBe('auth.session_revoke_failed');
    expect(findLeaks(serialize(failure) + logs.text(), [...ALL_CANARY_VALUES, ...hostNeedles()])).toEqual([]);
  });
});

describe('GoTrue error-code mapping through a real auth-js client on the loopback fake', () => {
  it('sign-in: invalid_credentials is a credential rejection; 429 and 5xx are not', async () => {
    const supabase = newSupabase();

    gotrue.on('POST', '/token', gotrueError(400, 'invalid_credentials', 'Invalid login credentials'));
    const rejected = await supabase.signInWithPassword('a@example.test', 'pw').catch((e) => e);
    expect(rejected).toBeInstanceOf(SupabaseSignInError);
    expect(rejected).toMatchObject({ status: 400, code: 'invalid_credentials' });
    expect(isCredentialRejection(rejected)).toBe(true);

    gotrue.on('POST', '/token', gotrueError(429, 'over_request_rate_limit', 'Too many requests'));
    const limited = await supabase.signInWithPassword('a@example.test', 'pw').catch((e) => e);
    // merge (ALY-226): a GoTrue 429 is now the AUTH_PROVIDER_RATE_LIMITED boundary error
    expect(limited).toMatchObject({ status: 429, response: { code: 'AUTH_PROVIDER_RATE_LIMITED' } });
    expect(isCredentialRejection(limited)).toBe(false);

    gotrue.on('POST', '/token', gotrueError(500, 'unexpected_failure', 'database error'));
    const outage = await supabase.signInWithPassword('a@example.test', 'pw').catch((e) => e);
    expect(outage).toMatchObject({ status: 500 });
    expect(isCredentialRejection(outage)).toBe(false);

    gotrue.on('POST', '/token', gotrueError(400, 'email_not_confirmed', 'Email not confirmed'));
    const unconfirmed = await supabase.signInWithPassword('a@example.test', 'pw').catch((e) => e);
    expect(isCredentialRejection(unconfirmed)).toBe(false);
    expect((unconfirmed as Error).message).toContain('Email not confirmed');
  });

  it('createPendingUser / createLinkTarget: email_exists and 5xx become the neutral link-target error', async () => {
    const supabase = newSupabase();
    for (const reply of [gotrueError(422, 'email_exists', `exists at ${FAKE_SUPABASE_HOST}`), gotrueError(500, 'unexpected_failure', 'boom')]) {
      gotrue.on('POST', '/admin/users', reply);
      gotrue.on('POST', '/admin/generate_link', reply);
      await expect(supabase.createPendingUser(CANARY.email, { name: 'N' })).rejects.toThrow('auth.link_target_failed');
      await expect(supabase.createLinkTarget('invite', CANARY.email)).rejects.toThrow('auth.link_target_failed');
    }
    expect(findLeaks(logs.text(), [CANARY.email, FAKE_SUPABASE_HOST])).toEqual([]);
  });

  it('refreshSupabaseSession: an invalid refresh token is a neutral error and logs only op and status', async () => {
    gotrue.on('POST', '/token', gotrueError(400, 'refresh_token_not_found', `Invalid Refresh Token: ${CANARY.supabaseRefresh} ${FAKE_SUPABASE_HOST}`));
    const failure = await newSupabase().refreshSupabaseSession(CANARY.supabaseRefresh, 'u1').catch((e: Error) => e);

    expect((failure as Error).message).toBe('auth.mfa_session_unavailable');
    expect(logs.text()).toContain('op=refresh status=400');
    expect(findLeaks(serialize(failure) + logs.text(), [CANARY.supabaseRefresh, FAKE_SUPABASE_HOST])).toEqual([]);
  });

  it('refreshSupabaseSession: a session of another user is refused', async () => {
    gotrue.on('POST', '/token', { status: 200, body: fakeSession('other-user') });
    const failure = await newSupabase().refreshSupabaseSession('rt', 'u1').catch((e: Error) => e);
    expect((failure as Error).message).toBe('auth.mfa_session_mismatch');
  });

  it('mfaVerifyWithSession: a rejected code is its own error, an outage is the generic one, neither carries provider text', async () => {
    const supabase = newSupabase();
    const session = { accessToken: fakeJwt({ sub: 'u1', aal: 'aal1', exp: Math.floor(Date.now() / 1000) + 3600 }), refreshToken: CANARY.supabaseRefresh };
    gotrue.on('GET', '/user', { status: 200, body: fakeSession('u1').user });
    gotrue.on('POST', '/factors/*', (req) =>
      req.path.endsWith('/challenge')
        ? { status: 200, body: { id: 'challenge-1', type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 } }
        : gotrueError(422, 'mfa_verification_failed', `Invalid TOTP code ${FAKE_SUPABASE_HOST}`),
    );
    const rejected = await supabase.mfaVerifyWithSession(session, 'f1', '000000').catch((e) => e);
    expect(rejected).toBeInstanceOf(SupabaseMfaCodeRejectedError);

    gotrue.on('POST', '/factors/*', (req) =>
      req.path.endsWith('/challenge') ? { status: 200, body: { id: 'challenge-1', type: 'totp', expires_at: 1 } } : gotrueError(500, 'unexpected_failure', `down ${FAKE_SUPABASE_HOST}`),
    );
    const outage = await supabase.mfaVerifyWithSession(session, 'f1', '000000').catch((e) => e);
    expect(outage).not.toBeInstanceOf(SupabaseMfaCodeRejectedError);
    expect((outage as Error).message).toBe('auth.mfa_verify_unavailable');
    expect(findLeaks(serialize(outage) + logs.text(), [FAKE_SUPABASE_HOST, CANARY.supabaseRefresh, session.accessToken])).toEqual([]);
  });
});

describe('covered mail flows with a real mailer on a fake fetch (AC-18, BR-01)', () => {
  const dto = { email: CANARY.email, password: CANARY.password, name: 'Alice', tenantName: 'AliceCorp', teamName: 'Dev', language: 'en-US' } as never;

  it.each([[true], [false]])('legacy flag %s: neutral bodies, three-template mails and the invite mails carry only the app host', async (legacy) => {
    // flags are explicit: nothing here relies on a default
    const h = buildFlowHarness({ ownMail: true, legacy });
    try {
      const bodies: unknown[] = [];
      bodies.push(await h.password.forgotPassword({ email: CANARY.email }));
      // ALY-237: signup is closed (its 403 body carries no host) and resend-verification sends no mail
      bodies.push(await h.signup.signup(dto).catch((e) => e.getResponse()));
      bodies.push(await h.signup.resendVerification(CANARY.email2));
      await flushAsync();
      bodies.push(await h.users.createUserInTenant('tenant-1', { name: 'Invited', email: CANARY.email3, teamId: 'team-1' } as never));
      await h.users.resendInvite('tenant-1', USER_ID);
      await flushAsync();

      expect(h.mailRequests.map((m) => m.body.subject)).toEqual(
        expect.arrayContaining([expect.stringMatching(/Reset your Allye password/), expect.stringMatching(/invited/i)]),
      );
      expect(h.mailRequests.length).toBe(3);
      for (const mail of h.mailRequests) {
        expect(new URL(mail.url).host).toBe('api.resend.com');
        const everything = serialize(mail.body) + serialize(mail.headers);
        expect(findLeaks(everything, hostNeedles())).toEqual([]);
        const urls = [...urlsIn(mail.body.html), ...urlsIn(mail.body.text)];
        expect(urls.length).toBeGreaterThan(0);
        for (const url of urls) expect(new URL(url).host).toBe(APP_HOST);
      }
      expect(findLeaks(serialize(bodies), [...hostNeedles(), CANARY.password])).toEqual([]);
    } finally {
      h.restore();
    }
  });
});

describe('login, MFA and OAuth responses (AC-18, BR-01, BR-07)', () => {
  const prevIssuer = process.env.OAUTH_ISSUER_URL;
  beforeAll(() => {
    process.env.OAUTH_ISSUER_URL = 'https://api.issuer.test/oauth/v2';
  });
  afterAll(() => {
    if (prevIssuer === undefined) delete process.env.OAUTH_ISSUER_URL;
    else process.env.OAUTH_ISSUER_URL = prevIssuer;
  });

  const supabaseKeys = (body: object) => Object.keys(body).filter((k) => /supabase/i.test(k));

  it('flag OFF: login and setup-session expose no supabase* field and no Supabase host or token', async () => {
    wireSessionRoutes(gotrue, { enrolled: true });
    const h = buildSessionHarness(gotrue, { ownMail: true, legacy: false });
    const login = (await h.authentication.login({ email: 'user@example.test', password: CANARY.password })) as object;
    expect(login).toMatchObject({ mfaRequired: true, mfaEnrolled: true, mfaTicket: expect.any(String) });
    expect(supabaseKeys(login)).toEqual([]);

    const setup = (await h.authentication.createMfaSetupSession({ userId: USER_ID } as never, CANARY.password)) as object;
    expect(supabaseKeys(setup)).toEqual([]);

    const raw = serialize(login) + serialize(setup);
    expect(findLeaks(raw, [...hostNeedles(), 'fake-refresh', 'supabase'])).toEqual([]);
  });

  it('flag ON (BR-07 compatibility window): only the documented supabaseAccessToken / supabaseRefreshToken fields exist', async () => {
    wireSessionRoutes(gotrue, { enrolled: true });
    const h = buildSessionHarness(gotrue, { ownMail: true, legacy: true });
    const login = (await h.authentication.login({ email: 'user@example.test', password: CANARY.password })) as object;
    const setup = (await h.authentication.createMfaSetupSession({ userId: USER_ID } as never, CANARY.password)) as object;

    for (const body of [login, setup]) {
      expect(supabaseKeys(body).sort()).toEqual(['supabaseAccessToken', 'supabaseRefreshToken']);
      const rest = Object.fromEntries(Object.entries(body).filter(([k]) => !/supabase/i.test(k)));
      expect(findLeaks(serialize(rest), [...hostNeedles(), 'fake-refresh', 'supabase'])).toEqual([]);
    }
  });

  it('MFA bridge responses (enroll, factors, verify) carry no Supabase host, token or session', async () => {
    wireSessionRoutes(gotrue, { enrolled: true });
    gotrue.on('POST', '/factors', { status: 200, body: { id: 'factor-2', type: 'totp', totp: { qr_code: '<svg/>', secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/Allye:user@example.test?secret=JBSWY3DPEHPK3PXP&issuer=Allye' } } });
    const h = buildSessionHarness(gotrue, { ownMail: true, legacy: false });
    const setupTicket = await h.tickets.issue({ userId: USER_ID, purpose: 'setup', session: { accessToken: fakeSession(USER_ID).access_token, refreshToken: 'fake-refresh-x' } });
    gotrue.on('GET', '/admin/users/*', (req) =>
      req.path.endsWith('/factors')
        ? { status: 200, body: [{ id: 'factor-2', factor_type: 'totp', status: 'unverified', friendly_name: 'Phone' }] }
        : { status: 200, body: fakeSession(USER_ID).user },
    );
    const enroll = await h.mfaBridge.enroll(setupTicket);
    const factors = await h.mfaBridge.factors(setupTicket);
    const loginTicket = await h.tickets.issue({ userId: USER_ID, purpose: 'login_mfa', session: { accessToken: fakeSession(USER_ID).access_token, refreshToken: 'fake-refresh-x' } });
    gotrue.on('GET', '/admin/users/*', (req) =>
      req.path.endsWith('/factors') ? { status: 200, body: [{ id: 'factor-1', factor_type: 'totp', status: 'verified', friendly_name: 'Phone' }] } : { status: 200, body: fakeSession(USER_ID).user },
    );
    gotrue.on('GET', '/user', { status: 200, body: fakeSession(USER_ID).user });
    gotrue.on('POST', '/factors/*', (req) =>
      req.path.endsWith('/challenge')
        ? { status: 200, body: { id: 'ch-1', type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 } }
        : { status: 200, body: fakeSession(USER_ID, 'user@example.test', { aal: 'aal2', exp: Math.floor(Date.now() / 1000) + 3600 }) },
    );
    const verified = await h.mfaBridge.verify(loginTicket, 'factor-1', '123456');

    const raw = serialize([enroll, factors, verified]);
    expect(findLeaks(raw, [...hostNeedles(), 'fake-refresh', 'access_token', 'accessToken', 'refreshToken'])).toEqual([]);
  });

  describe('API-owned OAuth over HTTP (start, callback, exchange)', () => {
    let app: INestApplication;
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    // the top-level beforeEach resets the fake's routes, so they are wired again per test
    beforeEach(() => wireSessionRoutes(gotrue, { enrolled: false }));
    beforeAll(async () => {
      const h = buildSessionHarness(gotrue, { ownMail: true, legacy: false });
      const moduleRef = await Test.createTestingModule({
        controllers: [OAuthBridgeController],
        providers: [{ provide: OAuthBridgeService, useValue: h.oauth }],
      }).compile();
      app = moduleRef.createNestApplication();
      app.setGlobalPrefix('api');
      await app.init();
    });
    afterAll(async () => {
      await app.close();
    });

    it('only the start redirect names the provider hop (D-05a); cookie, callback redirect and exchange body are clean', async () => {
      const server = app.getHttpServer();
      const start = await request(server).get('/api/auth/oauth/google/start').query({ code_challenge: challenge, target: 'web' });
      expect(start.status).toBe(302);
      // D-05(a): the provider consent hop is the single accepted residual; assert it is that and nothing else
      expect(new URL(start.headers.location).pathname).toBe('/auth/v1/authorize');
      // Express repeats the Location in the redirect body; strip it, everything else must be clean
      const withoutHop = (text: string) => text.split(start.headers.location).join('<provider-hop>');
      expect(findLeaks(withoutHop(serialize({ ...start.headers, location: undefined }) + start.text), hostNeedles())).toEqual([]);
      const cookie = (start.headers['set-cookie'] as unknown as string[])[0];
      expect(cookie).toMatch(/^__Host-ob_state=/);
      expect(cookie).toMatch(/HttpOnly/i);

      const callback = await request(server).get('/api/auth/oauth/callback').query({ code: 'provider-auth-code' }).set('Cookie', cookie.split(';')[0]);
      expect(callback.status).toBe(302);
      const landing = new URL(callback.headers.location);
      expect(landing.host).toBe(APP_HOST);
      expect([...landing.searchParams.keys()]).toEqual(['code']);
      expect(findLeaks(serialize(callback.headers) + callback.text, hostNeedles())).toEqual([]);

      const exchange = await request(server).post('/api/auth/oauth/exchange').send({ code: landing.searchParams.get('code'), codeVerifier: verifier });
      expect(exchange.status).toBe(200);
      expect(exchange.body).toMatchObject({ accessToken: 'api-access-token' });
      expect(findLeaks(serialize(exchange.headers) + exchange.text, [...hostNeedles(), 'fake-refresh', 'supabase'])).toEqual([]);
    });

    it('an invalid code answers OAUTH_CODE_INVALID without echoing the code or any host', async () => {
      const res = await request(app.getHttpServer()).post('/api/auth/oauth/exchange').send({ code: CANARY.oauthCode, codeVerifier: verifier });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
      expect(findLeaks(serialize(res.headers) + res.text, [...hostNeedles(), CANARY.oauthCode])).toEqual([]);
    });
  });
});

describe('swagger document (AC-18, BR-01)', () => {
  it('the auth, mfa and oauth routes (descriptions, examples, schemas) never name a Supabase host', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController, MfaBridgeController, OAuthBridgeController],
      providers: [
        { provide: AuthService, useValue: {} },
        { provide: MfaBridgeService, useValue: {} },
        { provide: OAuthBridgeService, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    try {
      const document = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('t').setVersion('0').addBearerAuth().build());
      const json = JSON.stringify(document);
      expect(Object.keys(document.paths).some((p) => p.includes('/auth/oauth/'))).toBe(true);
      expect(Object.keys(document.paths).some((p) => p.includes('/auth/mfa/'))).toBe(true);
      expect(Object.keys(document.paths).some((p) => p.includes('/auth/login'))).toBe(true);
      expect(findLeaks(json, hostNeedles())).toEqual([]);
      // every example / default value in the document is clean on its own, too
      const examples: string[] = [];
      JSON.stringify(document, (key, value) => {
        if (key === 'example' || key === 'examples' || key === 'default') examples.push(JSON.stringify(value));
        return value;
      });
      expect(findLeaks(examples.join('\n'), hostNeedles())).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('negative control: a document with a Supabase host in an example is caught', () => {
    const leaky = JSON.stringify({ paths: { '/x': { post: { requestBody: { content: { 'application/json': { example: { url: `https://${FAKE_SUPABASE_HOST}/auth/v1/verify` } } } } } } } });
    expect(findLeaks(leaky, hostNeedles()).length).toBeGreaterThan(0);
  });
});

// keeps the unused-import linter honest if a block above is trimmed
void LoggerService;
