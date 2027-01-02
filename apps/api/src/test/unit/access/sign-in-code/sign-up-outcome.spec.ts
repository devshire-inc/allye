jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: () => 'https://app.test.com', env: {} }));

import { createHash } from 'node:crypto';
import request from 'supertest';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import { FakeGoTrue, captureLogs, gotrueError, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import type { SignupSettings } from '../../../../access/gate/gate.config.js';
import { LIMITS, OPEN } from '../gate/signup.harness.js';
import { buildCodeFlow, codeIn, type CodeFlow } from './code-flow.harness.js';

const ANA = { id: '11111111-1111-4111-8111-111111111111', email: 'ana@gmail.com' };
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

describe('sign up with a mailed code (ALY-377)', () => {
  const gotrue = new FakeGoTrue();
  let flow: CodeFlow;
  let logs: LogCapture;

  async function open(signup: SignupSettings) {
    await flow?.app.close();
    gotrue.reset();
    flow = await buildCodeFlow(gotrue, { signup });
    flow.users.push({ ...ANA, status: 'active' });
    flow.provider.add({ ...ANA, confirmed: true });
  }
  beforeAll(() => gotrue.start());
  afterAll(async () => {
    await flow.app.close();
    await gotrue.close();
  });
  beforeEach(async () => {
    logs = captureLogs();
    await open(OPEN);
  });
  afterEach(() => logs.restore());

  const http = () => request(flow.app.getHttpServer());
  async function prove(email: string, more: object = {}) {
    const before = flow.mails.length;
    const asked = await http().post('/auth/code').send({ email }).expect(202);
    for (let i = 0; i < 200 && flow.mails.length === before; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return http().post('/auth/code/verify').send({ requestId: asked.body.requestId, code: codeIn(flow.mails[before]), ...more });
  }
  const finish = (intent: string, more: object = {}) =>
    http().post('/access/social/complete').send({ intent, acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, ...more });
  const counted = () => ({ users: flow.users.length, tenants: flow.made.tenant?.length ?? 0, provider: flow.provider.accounts.size });

  it('the right code answers the terms step and creates nothing (AC-05)', async () => {
    const answer = await prove('New.Person@corp.test');
    expect([answer.status, answer.body]).toEqual([
      200,
      { outcome: 'terms_required', intent: expect.any(String), email: 'new.person@corp.test', name: 'new.person', termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION },
    ]);
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(counted()).toEqual({ users: 1, tenants: 0, provider: 1 });
    const intent = [...flow.store.rows.values()].find((r) => r.kind === 'social_intent');
    expect(intent).toMatchObject({ userId: null, payload: { email: 'new.person@corp.test' } });
    expect(Object.keys(intent?.payload as object)).toEqual(['email']);
  });

  it('name and terms give the account and the payload of a sign-in with a code (AC-01)', async () => {
    const { intent } = (await prove('new@corp.test')).body;
    const before = Math.floor(Date.now() / 1000);
    const answer = await finish(intent, { name: 'New Person' });
    expect(answer.status).toBe(201);
    expect(Object.keys(answer.body)).toEqual(['accessToken', 'refreshToken', 'user', 'tenant', 'teams', 'team', 'permissions']);
    expect(counted()).toEqual({ users: 2, tenants: 1, provider: 2 });
    const person = flow.users[1];
    expect(person).toMatchObject({ email: 'new@corp.test', name: 'New Person', status: 'active' });
    expect(flow.provider.accounts.get(person.id)).toMatchObject({ email: 'new@corp.test', confirmed: true });
    const claims = flow.jwt.sign.mock.calls.at(-1)?.[0];
    expect(claims.sub).toBe(person.id);
    expect(claims.auth_time).toBeLessThanOrEqual(before);
    expect(claims.auth_time).toBeGreaterThan(before - 10);
    // and from now on the code signs in
    flow.store.rows.clear();
    expect((await prove('new@corp.test')).body.user.id).toBe(person.id);
  });

  it('started by the desktop app: only its one-time code, nothing for the browser (AC-19)', async () => {
    const proved = await prove('new@corp.test', { codeChallenge: CHALLENGE });
    expect(proved.body.outcome).toBe('terms_required');
    const answer = await finish(proved.body.intent);
    expect([answer.status, answer.body]).toEqual([201, { code: expect.stringMatching(/^[\w-]{43}$/) }]);
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(flow.jwt.sign).not.toHaveBeenCalled();
    expect(await flow.oauth.exchange(answer.body.code, VERIFIER)).toHaveProperty('accessToken');
  });

  it.each([
    ['closed sign-up', { open: false, limits: null }, 'new@corp.test', 403, 'SIGNUP_CLOSED'],
    ['a disposable address', OPEN, 'new@mailinator.com', 403, 'SIGNUP_EMAIL_NOT_ACCEPTED'],
    ['another spelling of a mailbox with an account', OPEN, 'a.n.a+x@gmail.com', 409, 'SIGNUP_MAILBOX_IN_USE'],
    ['a reached limit', { open: true, limits: { ...LIMITS, address: 0 } }, 'new@corp.test', 429, 'SIGNUP_LIMITED'],
  ] as Array<[string, SignupSettings, string, number, string]>)('%s is told only after the proof, and nothing is created (AC-06, AC-07, AC-17)', async (_name, settings, email, status, code) => {
    await open(settings);
    const shape = async (address: string) => {
      const { status: asked, body } = await http().post('/auth/code').send({ email: address });
      return [asked, Object.keys(body)];
    };
    expect(await shape('x@other.test')).toEqual([202, ['requestId', 'expiresAt']]);
    const answer = await prove(email);
    expect([answer.status, answer.body.code]).toEqual([status, code]);
    expect(counted()).toEqual({ users: 1, tenants: 0, provider: 1 });
    expect([...flow.store.rows.values()].filter((r) => r.kind === 'social_intent')).toEqual([]);
    // somebody with an account signs in as always
    flow.store.rows.clear();
    expect((await prove(ANA.email)).body.user.id).toBe(ANA.id);
  });

  it('a provider that fails at the last step leaves nothing', async () => {
    const { intent } = (await prove('new@corp.test')).body;
    flow.provider.broken.add('create');
    expect((await finish(intent)).status).toBe(500);
    expect(counted()).toEqual({ users: 1, tenants: 0, provider: 1 });
  });

  it('a person with a password signs in through our secret key, which the provider asks for no human check (AC-15)', async () => {
    gotrue.on('POST', '/token', (req) =>
      req.headers.authorization === 'Bearer fake-service-role-key' ? { status: 200, body: flow.provider.session(flow.provider.accounts.get(ANA.id)!, 'aal1', [{ method: 'password', timestamp: 1 }]) } : gotrueError(400, 'captcha_failed', 'captcha protection: request disallowed'),
    );
    expect((await flow.supabase.signInWithPassword(ANA.email, 'p')).user.id).toBe(ANA.id);
    expect(await flow.supabase.verifyPassword(ANA.email, 'p')).toBe(true);
    // the shared client still acts as the server, not as the person who just signed in
    await flow.supabase.findUserIdByEmail(ANA.email);
    expect(gotrue.requests.at(-1)).toMatchObject({ path: '/admin/users', headers: { authorization: 'Bearer fake-service-role-key' } });
  });

  it('logs no address, code or intent', async () => {
    const { intent } = (await prove('new@corp.test')).body;
    await finish(intent, { name: 'New Person' });
    await prove('x@mailinator.com');
    const text = logs.text().toLowerCase();
    for (const secret of ['corp.test', 'mailinator', intent.toLowerCase(), codeIn(flow.mails[0])]) expect(text).not.toContain(secret);
    expect(text).toContain('signup.created');
  });
});
