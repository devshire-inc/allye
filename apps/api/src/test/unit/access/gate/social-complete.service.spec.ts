import { createHash } from 'node:crypto';
import { OAuthBridgeService } from '../../../../access/auth/oauth-bridge/oauth-bridge.service.js';
import type { SignupSettings } from '../../../../access/gate/gate.config.js';
import { SocialCompleteService } from '../../../../access/gate/social-complete.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import { captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { held } from '../sign-in-code/code-flow.harness.js';
import { IP, LIMITS, buildSignup, refusal, type Person } from './signup.harness.js';

const EMAIL = 'jane@corp.test';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const RESTART = [400, 'INTENT_EXPIRED'];

function build(options: { settings?: SignupSettings; people?: Person[] } = {}) {
  const h = buildSignup(options);
  const sessions = new Map<string, string>();
  const supabase = Object.assign(h.provider, {
    validateSupabaseTokenAndGetAal: jest.fn(async (token: string) => {
      const userId = token.replace('at-', '');
      if (!h.provider.users.has(userId)) throw new Error('invalid');
      return { userId, email: h.provider.users.get(userId), aal: 'aal1' };
    }),
    findUserIdByEmail: jest.fn(async (email: string) => [...h.provider.users].find(([, address]) => address === email)?.[0] ?? null),
    createConfirmedUser: jest.fn(async (user: { id: string; email: string; password: string; name: string }) => (h.provider.users.set(user.id, user.email), { id: user.id })),
    createSessionFor: jest.fn(async (id: string) => (sessions.set(id, 'open'), { access_token: `at-${id}`, refresh_token: `rt-${id}` })),
  });
  const authentication = {
    getUserWithTenant: jest.fn(async (id: string) => h.people.find((p) => p.id === id) ?? null),
    buildLoginResult: jest.fn(async (...args: unknown[]) => ({ accessToken: `api-${(args[0] as Person).id}` })),
  };
  const service = new SocialCompleteService(h.prisma as never, h.gate, h.store as never, h.terms, supabase as never, h.users, h.redeem, h.cleanup, authentication as never);
  const finish = (intent: string, over: Record<string, unknown> = {}) =>
    service.complete({ intent, acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, ...over }, { ip: IP, userAgent: 'UA' });
  const coded = async (challenge?: string, email = EMAIL) => (await h.gate.openIntent({ email, ...(challenge && { challenge }) })).intent;
  const social = async (email = EMAIL) => {
    h.provider.users.set('gt-1', email);
    return (await h.gate.openIntent({ email, challenge: CHALLENGE, social: { provider: 'google', name: 'Jane G', session: { access_token: 'at-gt-1', refresh_token: 'rt-gt-1' } } })).intent;
  };
  const oauth = new OAuthBridgeService(
    h.store as never,
    supabase as never,
    { user: { findUnique: async ({ where }: { where: { email: string } }) => h.people.find((p) => p.email === where.email) ?? null, findMany: async () => [] } } as never,
    authentication as never,
    {} as never,
    {} as never,
  );
  return { ...h, supabase, authentication, finish, coded, social, oauth };
}

describe('SocialCompleteService (ALY-377)', () => {
  let logs: LogCapture;
  beforeEach(() => (logs = captureLogs()));
  afterEach(() => logs.restore());

  it('after a mailed code: a confirmed provider user with a password nobody knows, the account and a session (AC-01)', async () => {
    const h = build();
    const answer = await h.finish(await h.coded(), { name: '  Jane Doe ' });
    const [person] = h.people;
    expect(person).toMatchObject({ email: EMAIL, name: 'Jane Doe', status: 'active' });
    expect(answer).toEqual({ accessToken: `api-${person.id}` });
    expect(h.tables.made.tenant).toMatchObject([{ user_id: person.id, type: 'individual' }]);
    expect(h.accepted).toHaveLength(1);
    expect(h.supabase.createConfirmedUser).toHaveBeenCalledWith({ id: person.id, email: EMAIL, name: 'Jane Doe', password: expect.stringMatching(/^[\w-]{43}$/) });
    const at = expect.any(Number);
    expect(h.authentication.buildLoginResult).toHaveBeenCalledWith(person, { access_token: `at-${person.id}`, refresh_token: `rt-${person.id}` }, undefined, at, undefined, at);
  });

  it('a name is taken from the address when nobody gave one', async () => {
    const h = build();
    await h.finish(await h.coded());
    expect(h.people[0]).toMatchObject({ name: 'jane' });
  });

  it('for an app with a challenge: only the one-time code, which opens this account with the verifier (AC-19)', async () => {
    const h = build();
    const answer = await h.finish(await h.coded(CHALLENGE));
    expect(answer).toEqual({ code: expect.stringMatching(/^[\w-]{43}$/) });
    expect(h.authentication.buildLoginResult).not.toHaveBeenCalled();
    const { code } = answer as { code: string };
    expect(await h.oauth.exchange(code, VERIFIER)).toEqual({ accessToken: `api-${h.people[0].id}` });
    await expect(h.oauth.exchange(code, VERIFIER)).rejects.toMatchObject({ status: 400 });
  });

  it('after Google: the provider user of the session gets the account, and the answer is a code', async () => {
    const h = build();
    const answer = (await h.finish(await h.social())) as { code: string };
    expect(Object.keys(answer)).toEqual(['code']);
    expect(h.people).toMatchObject([{ id: 'gt-1', email: EMAIL, name: 'Jane G' }]);
    expect(h.supabase.createConfirmedUser).not.toHaveBeenCalled();
    expect(await h.oauth.exchange(answer.code, VERIFIER)).toEqual({ accessToken: 'api-gt-1' });
  });

  it('terms that are missing or old do not spend the intent', async () => {
    const h = build();
    const intent = await h.coded();
    expect(await refusal(h.finish(intent, { acceptedTerms: false }))).toEqual([422, 'TERMS_NOT_ACCEPTED']);
    expect(await refusal(h.finish(intent, { termsVersion: 'old' }))).toEqual([409, 'TERMS_VERSION_STALE']);
    await expect(h.finish(intent)).resolves.toBeDefined();
  });

  it('an intent works once, also when it is sent twice at the same time', async () => {
    const h = build();
    const intent = await h.coded();
    const results = await Promise.allSettled([h.finish(intent), h.finish(intent)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await refusal(h.finish(intent))).toEqual(RESTART);
    expect(await refusal(h.finish('unknown'))).toEqual(RESTART);
    expect(h.people).toHaveLength(1);
  });

  it('two proofs of one address at the same time make one account, and its provider user stays', async () => {
    const h = build();
    const [first, second] = [await h.coded(), await h.coded()];
    const creating = held<void>();
    const create = h.supabase.createConfirmedUser.getMockImplementation()!;
    h.supabase.createConfirmedUser.mockImplementationOnce(async (user) => {
      const made = await create(user);
      await creating.promise;
      return made;
    });
    const slow = h.finish(first);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await refusal(h.finish(second))).toEqual(RESTART);
    creating.release();
    await slow;
    expect([...h.provider.users.keys()]).toEqual([h.people[0].id]);
  });

  it('a leftover provider user is deleted before, never adopted; the one of an account is not touched', async () => {
    const h = build();
    h.provider.users.set('left', EMAIL);
    await h.finish(await h.coded());
    expect([...h.provider.users.keys()]).toEqual([h.people[0].id]);
    expect(h.people[0].id).not.toBe('left');

    const moved = build({ people: [{ id: 'gt-9', email: 'moved@corp.test', status: 'active' }] });
    moved.provider.users.set('gt-9', EMAIL);
    expect(await refusal(moved.finish(await moved.coded()))).toEqual([409, 'ACCESS_ALREADY_REDEEMED']);
    expect([...moved.provider.users.keys()]).toEqual(['gt-9']);
  });

  it.each([
    ['closed since', { settings: { open: false, limits: null } }, [403, 'SIGNUP_CLOSED']],
    ['a limit reached since', { settings: { open: true, limits: { ...LIMITS, total: 0 } } }, [429, 'SIGNUP_LIMITED']],
    ['another spelling got an account since', { people: [{ id: 'a', email: 'jane+1@corp.test', status: 'active' }] }, [409, 'SIGNUP_MAILBOX_IN_USE']],
    ['the address got an account since', { people: [{ id: 'a', email: 'Jane@corp.test', status: 'active' }] }, [409, 'ACCESS_ALREADY_REDEEMED']],
  ])('%s: refused, and nothing is left (AC-06)', async (_name, options, expected) => {
    for (const way of ['coded', 'social'] as const) {
      const h = build(options);
      const before = [...h.people];
      expect(await refusal(h.finish(await h[way]()))).toEqual(expected);
      expect(h.people).toEqual(before);
      // the address with an account may be linked to this provider user: then it stays
      expect(h.provider.users.size).toBe(way === 'social' && expected[1] === 'ACCESS_ALREADY_REDEEMED' ? 1 : 0);
    }
  });

  it('the place is lost between the check and the transaction: the new provider user is deleted (AC-08)', async () => {
    const h = build({ settings: { open: true, limits: { ...LIMITS, total: 1 } } });
    const [a, b] = [await h.coded(undefined, 'a@one.test'), await h.coded(undefined, 'b@two.test')];
    const results = await Promise.allSettled([h.finish(a), h.finish(b)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await refusal(Promise.reject((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason))).toEqual([429, 'SIGNUP_LIMITED']);
    expect([...h.provider.users.keys()]).toEqual(h.people.map((p) => p.id));
    expect(h.people).toHaveLength(1);
  });

  it.each(['coded', 'social'] as const)('a failure while the account is written leaves nothing (%s)', async (way) => {
    const h = build();
    h.tables.broken.add('subscription');
    await expect(h.finish(await h[way]())).rejects.toMatchObject({ status: 500 });
    expect([h.people, h.provider.users.size]).toEqual([[], 0]);
    expect([...h.store.rows.values()].filter((r) => r.kind === 'oauth_code' || r.id.startsWith('signup:'))).toEqual([]);
    h.tables.broken.clear();
    await expect(h.finish(await h[way]())).resolves.toBeDefined();
  });

  it('a lost answer of the provider: the user it made anyway is deleted', async () => {
    for (const step of ['createConfirmedUser', 'createSessionFor'] as const) {
      const h = build();
      const real = h.supabase[step].getMockImplementation() as unknown as (...args: never[]) => Promise<never>;
      h.supabase[step].mockImplementationOnce((async (...args: never[]) => (await real(...args), Promise.reject(new Error('timeout')))) as never);
      await expect(h.finish(await h.coded())).rejects.toMatchObject({ status: 500 });
      expect([h.people, h.provider.users.size]).toEqual([[], 0]);
    }
  });

  it('a lost answer to the commit: the account exists, so its provider user stays', async () => {
    const h = build();
    const run = h.prisma.$transaction.getMockImplementation()!;
    h.prisma.$transaction.mockImplementationOnce(async (work) => (await run(work), Promise.reject(new Error('connection lost'))));
    await expect(h.finish(await h.coded())).rejects.toMatchObject({ status: 500 });
    expect([...h.provider.users.keys()]).toEqual(h.people.map((p) => p.id));
  });

  it('a session that is not valid any more, or of another address, starts again', async () => {
    const gone = build();
    const intent = await gone.social();
    gone.provider.users.clear();
    expect(await refusal(gone.finish(intent))).toEqual(RESTART);
    const other = build();
    const changed = await other.social();
    other.provider.users.set('gt-1', 'other@corp.test');
    expect(await refusal(other.finish(changed))).toEqual(RESTART);
    expect([...gone.people, ...other.people]).toEqual([]);
  });

  it('logs no address, token, code or intent', async () => {
    const h = build();
    const intent = await h.coded(CHALLENGE);
    const { code } = (await h.finish(intent)) as { code: string };
    h.tables.broken.add('tenant');
    await h.finish(await h.coded(undefined, 'ben@corp.test')).catch(() => undefined);
    expect(logs.text()).toContain('signup.failed');
    for (const secret of ['corp.test', 'at-', 'rt-', code, intent]) expect(logs.text()).not.toContain(secret);
  });
});
