import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';
import { redactSensitive } from '../../../../common/logging/redact-sensitive.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import {
  ALL_CANARY_VALUES,
  CANARY,
  FakeGoTrue,
  USER_ID,
  buildFlowHarness,
  buildSessionHarness,
  captureLogs,
  fakeSession,
  findLeaks,
  flushAsync,
  gotrueError,
  linkTokenOf,
  wireSessionRoutes,
  type LogCapture,
} from './fake-gotrue.js';

jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: jest.fn().mockReturnValue('https://app.test.com') }));

/**
 * ALY-225.10 AC-20: mail and auth logs never contain recipient emails, link tokens, MFA tickets, OAuth code / state /
 * verifier, passwords or Supabase tokens. Every logger channel is captured (console, Nest Logger, LoggerService); the
 * secrets are unmistakable canaries plus the REAL tokens the flows generate (read from the mail the fake fetch saw).
 * Flags are always explicit.
 */

const gotrue = new FakeGoTrue();
let logs: LogCapture;
const prevIssuer = process.env.OAUTH_ISSUER_URL;

beforeAll(async () => {
  process.env.OAUTH_ISSUER_URL = 'https://api.issuer.test/oauth/v2';
  await gotrue.start();
});
afterAll(async () => {
  if (prevIssuer === undefined) delete process.env.OAUTH_ISSUER_URL;
  else process.env.OAUTH_ISSUER_URL = prevIssuer;
  await gotrue.close();
});
beforeEach(() => {
  gotrue.reset();
  logs = captureLogs();
});
afterEach(() => logs.restore());

const swallow = (promise: Promise<unknown>) => promise.then(() => undefined, () => undefined);
const secretsPlus = (...extra: string[]) => [...ALL_CANARY_VALUES, ...extra];

describe('findLeaks as a log scrubber (negative control)', () => {
  it('flags a log line that carries a recipient or a link token, across channels', () => {
    console.log('Invite resent', { user: { email: CANARY.email } });
    console.warn(`token=${CANARY.linkToken}`);
    expect(findLeaks(logs.text(), [CANARY.email, CANARY.linkToken])).toEqual([CANARY.email, CANARY.linkToken]);
  });

  it('LoggerService prints no address of a caller that passes one (ALY-337 BR-05)', () => {
    LoggerService.logInfo('Invite resent', { user: { email: CANARY.email } });
    const lines = logs.calls().filter((call) => call.channel === 'console.log');
    expect(lines).toHaveLength(1);
    expect(findLeaks(JSON.stringify(lines), [CANARY.email])).toEqual([]);
  });
});

describe('mail flows and link redemption (own mail ON, legacy OFF, both explicit)', () => {
  const dto = { email: CANARY.email, password: CANARY.password, name: 'Alice', tenantName: 'AliceCorp', teamName: 'Dev', language: 'en-US' } as never;

  it('forgot-password, signup, resend-verification, redemption and failures log no recipient, token or password', async () => {
    const h = buildFlowHarness({ ownMail: true, legacy: false });
    try {
      await h.password.forgotPassword({ email: CANARY.email });
      // ALY-237: signup is closed (403) and resend-verification sends nothing, so only the recovery mail exists here
      await swallow(h.signup.signup(dto));
      await h.signup.resendVerification(CANARY.email2);
      await flushAsync();
      const tokens = h.mailRequests.map((m) => linkTokenOf(m.body));
      expect(tokens).toHaveLength(1);
      const tokenOf = (subject: RegExp) => linkTokenOf(h.mailRequests.filter((m) => subject.test(m.body.subject)).slice(-1)[0].body);

      // redemption of every kind (a redeemed link revokes the user's other links, so each kind gets a fresh one)
      const recoveryToken = tokenOf(/Reset your/);
      await h.password.resetPassword({ linkToken: recoveryToken, newPassword: CANARY.password } as never);
      await swallow(h.password.resetPassword({ linkToken: recoveryToken, newPassword: CANARY.password } as never));
      await swallow(h.signup.redeemSignupLink(recoveryToken));
      h.store.rows.clear();
      // a signup link issued before the closure can still be redeemed (verify-email stays, ALY-237 D-42)
      const signupToken = (await h.links.issue('signup', USER_ID)).linkToken;
      tokens.push(signupToken);
      await h.signup.redeemSignupLink(signupToken);
      await swallow(h.signup.redeemSignupLink(signupToken));
      await swallow(h.invite.acceptInvite({ linkToken: CANARY.linkToken, password: CANARY.password, acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION } as never));

      // failing mailer and failing lookup
      h.store.rows.clear();
      const failing = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        throw new Error(`ECONNREFUSED ${CANARY.email} ${CANARY.linkToken}`);
      });
      await h.password.forgotPassword({ email: CANARY.email });
      await flushAsync();
      failing.mockImplementation(async () => new Response(`bad ${CANARY.email}`, { status: 500 }));
      h.store.rows.clear();
      await h.signup.resendVerification(CANARY.email2);
      await flushAsync();
      failing.mockRestore();

      expect(findLeaks(logs.text(), secretsPlus(...tokens))).toEqual([]);
      // sanity: the harness really ran the flows (the mailer saw the recipients)
      expect(h.mailRequests.some((m) => m.body.to[0] === CANARY.email)).toBe(true);
      expect(logs.text()).toContain('auth_mail_failed');
    } finally {
      h.restore();
    }
  });

  it('invite and resend-invite log no recipient, link token or password', async () => {
    const h = buildFlowHarness({ ownMail: true, legacy: false });
    try {
      await h.users.createUserInTenant('tenant-1', { name: 'Invited', email: CANARY.email3, teamId: 'team-1' } as never);
      await h.users.resendInvite('tenant-1', USER_ID);
      const tokens = h.mailRequests.map((m) => linkTokenOf(m.body));
      expect(tokens).toHaveLength(2);

      expect(findLeaks(logs.text(), secretsPlus(...tokens))).toEqual([]);
    } finally {
      h.restore();
    }
  });
});

describe('MFA ticket flows', () => {
  it('login, setup, enroll, verify (right and wrong code), factors, unenroll and sudo-start log no ticket, token or code', async () => {
    wireSessionRoutes(gotrue, { enrolled: true });
    const h = buildSessionHarness(gotrue, { ownMail: true, legacy: false });
    const login = (await h.authentication.login({ email: 'login-user@example.test', password: CANARY.password })) as { mfaTicket: string };
    const setup = (await h.authentication.createMfaSetupSession({ userId: USER_ID } as never, CANARY.password)) as { mfaTicket: string };
    gotrue.on('POST', '/factors', { status: 200, body: { id: 'factor-2', type: 'totp', totp: { qr_code: '<svg/>', secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' } } });
    gotrue.on('GET', '/admin/users/*', (req) =>
      req.path.endsWith('/factors')
        ? { status: 200, body: [{ id: 'factor-1', factor_type: 'totp', status: 'verified', friendly_name: 'Phone' }] }
        : { status: 200, body: { ...fakeSession(USER_ID).user, email_confirmed_at: '2026-01-01T00:00:00Z' } },
    );
    gotrue.on('POST', '/factors/*', (req) =>
      req.path.endsWith('/challenge')
        ? { status: 200, body: { id: 'ch-1', type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 } }
        : gotrueError(422, 'mfa_verification_failed', `bad code 000000 ${CANARY.supabaseAccess}`),
    );

    await swallow(h.mfaBridge.enroll(setup.mfaTicket));
    await swallow(h.mfaBridge.verify(login.mfaTicket, 'factor-1', '000000'));
    await swallow(h.mfaBridge.verify(login.mfaTicket, 'factor-1', '000000'));
    await swallow(h.mfaBridge.factors(login.mfaTicket));
    await swallow(h.mfaBridge.unenroll(login.mfaTicket, 'factor-1'));
    await swallow(h.mfaBridge.verify(CANARY.mfaTicket, 'factor-1', '123456'));
    await swallow(h.mfaBridge.sudoStart({ userId: USER_ID }));
    gotrue.on('POST', '/factors/*', (req) =>
      req.path.endsWith('/challenge')
        ? { status: 200, body: { id: 'ch-1', type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 } }
        : { status: 200, body: fakeSession(USER_ID, 'user@example.test', { aal: 'aal2', exp: Math.floor(Date.now() / 1000) + 3600 }) },
    );
    await swallow(h.mfaBridge.verify(login.mfaTicket, 'factor-1', '123456'));
    await swallow(h.authentication.completeMfaWithTicket(login.mfaTicket));

    // sanity: the flows really ran against the loopback fake
    expect(gotrue.requests.some((r) => r.path.startsWith('/factors/'))).toBe(true);
    // The email of a password login is logged by the existing login logs (outside AC-20's mail recipients); the
    // canary email is therefore not part of this flow, only tickets, tokens, codes and the password are.
    const needles = secretsPlus(login.mfaTicket, setup.mfaTicket, 'fake-refresh', '000000', '123456');
    expect(findLeaks(logs.text(), needles)).toEqual([]);
  });
});

describe('API-owned OAuth start, callback and exchange', () => {
  it('logs no state id, provider code, one-time code, verifier or token, on success and on every failure', async () => {
    wireSessionRoutes(gotrue, { enrolled: false });
    const h = buildSessionHarness(gotrue, { ownMail: true, legacy: false });
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const providerCode = `provider-${CANARY.oauthCode}`;

    const { stateId } = await h.oauth.start({ provider: 'google', codeChallenge: challenge, target: 'web' });
    const landing = await h.oauth.callback(stateId, providerCode);
    const oneTime = new URL(landing as string).searchParams.get('code') as string;
    await h.oauth.exchange(oneTime, verifier);

    // failures: bad state, replayed state, provider outage, wrong verifier, unknown code
    await swallow(h.oauth.callback(CANARY.oauthState, providerCode));
    await swallow(h.oauth.callback(stateId, providerCode));
    const second = await h.oauth.start({ provider: 'github', codeChallenge: challenge, target: 'desktop' });
    gotrue.on('POST', '/token', gotrueError(500, 'unexpected_failure', `down ${providerCode} ${CANARY.oauthState}`));
    await swallow(h.oauth.callback(second.stateId, providerCode));
    wireSessionRoutes(gotrue, { enrolled: false });
    const third = await h.oauth.start({ provider: 'google', codeChallenge: challenge, target: 'web' });
    const landing3 = await h.oauth.callback(third.stateId, providerCode);
    await swallow(h.oauth.exchange(new URL(landing3 as string).searchParams.get('code'), CANARY.verifier.padEnd(43, 'x')));
    await swallow(h.oauth.exchange(CANARY.oauthCode, verifier));

    expect(oneTime.length).toBeGreaterThan(30);
    const needles = secretsPlus(stateId, second.stateId, third.stateId, providerCode, oneTime, verifier, challenge, 'fake-refresh');
    expect(findLeaks(logs.text(), needles)).toEqual([]);
  });
});

describe('redaction of the shared logger context (AC-20, BR-08)', () => {
  const keys = ['linkToken', 'linktoken', 'mfaTicket', 'x-mfa-ticket', 'ticket', 'email', 'to', 'obState', 'ob_state', 'actionLink', 'action_link'];

  it.each(keys)('masks %s at the top level and when nested in objects and arrays', (key) => {
    const secret = `canary-redact-${key}`;
    const redacted = JSON.stringify(redactSensitive({ [key]: secret, deep: { list: [{ inner: { [key]: secret } }], [key]: secret } }));
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain('[REDACTED]');
  });

  it('masks the same keys inside key=value strings and URLs, and leaves harmless keys alone', () => {
    const text = JSON.stringify(redactSensitive({ line: `linkToken=${CANARY.linkToken} mfaTicket=${CANARY.mfaTicket} ok=1`, url: `https://app.test.com/x?ticket=${CANARY.mfaTicket}&page=2` }));
    expect(findLeaks(text, [CANARY.linkToken, CANARY.mfaTicket])).toEqual([]);
    expect(text).toContain('ok=1');
    expect(text).toContain('page=2');
  });

  it('negative control: a key the function does not know is NOT masked (so the assertions above prove something)', () => {
    expect(JSON.stringify(redactSensitive({ harmlessField: CANARY.linkToken }))).toContain(CANARY.linkToken);
  });
});
