import { SocialGateService, type ProviderSessionUser, type SocialFlags } from '../../../../access/gate/social-gate.service.js';
import type { SignupSettings } from '../../../../access/gate/gate.config.js';
import { captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { IP, LIMITS, buildSignup, refusal, type Person } from './signup.harness.js';

const NOW = Date.parse('2026-10-26T12:00:00.000Z');
const EMAIL = 'jane@corp.test';

function build(options: { settings?: SignupSettings; people?: Person[] } = {}) {
  const h = buildSignup(options);
  h.provider.users.set('gt-1', EMAIL);
  const service = new SocialGateService(h.gate, h.cleanup);
  const resolve = (flags: Partial<SocialFlags> | null = {}, email = EMAIL) =>
    service.resolveUnknown({
      email,
      name: 'Jane Doe',
      flags: flags === null ? undefined : { emailVerified: true, provider: 'google', createdHere: true, ...flags },
      challenge: 'c'.repeat(43),
      session: { access_token: 'at', refresh_token: 'rt' },
      providerUserId: 'gt-1',
      ip: IP,
    });
  return { ...h, service, resolve };
}

const identity = (provider: string, over: Record<string, unknown> = {}) => ({ provider, id: '4242', identity_data: { email: EMAIL, email_verified: true, ...over } });
const sessionUser = (provider: 'google' | 'github', over: Partial<ProviderSessionUser> = {}): ProviderSessionUser => ({
  id: 'gt-1',
  created_at: new Date(NOW + 1000).toISOString(),
  app_metadata: { provider, providers: [provider] },
  identities: [identity(provider)],
  user_metadata: { full_name: 'Jane Doe' },
  ...over,
});

let logs: LogCapture;
beforeEach(() => (logs = captureLogs()));
afterEach(() => logs.restore());

describe('SocialGateService.computeFlags (BR-04, BR-12, BR-14)', () => {
  const flagsOf = (user: ProviderSessionUser | undefined) => build().service.computeFlags({ user, email: EMAIL, callbackStartedAtMs: NOW });

  it.each(['google', 'github'] as const)('%s with a verified matching identity', (provider) => {
    expect(flagsOf(sessionUser(provider))).toEqual({ emailVerified: true, provider, createdHere: true });
  });

  it.each([
    ['missing email_verified', { email_verified: undefined }],
    ['email_verified as a string', { email_verified: 'true' }],
    ['identity email differs from the session email', { email: 'other@corp.test' }],
  ])('BR-12: %s is not verified', (_n, over) => {
    expect(flagsOf(sessionUser('google', { identities: [identity('google', over)] })).emailVerified).toBe(false);
  });

  it('BR-12: only the identity matching app_metadata.provider counts', () => {
    expect(flagsOf(sessionUser('google', { identities: [identity('github'), identity('google', { email_verified: false })] })).emailVerified).toBe(false);
  });

  it.each([['facebook'], [undefined], [42]])('provider %j is not google or github', (p) => {
    expect(flagsOf(sessionUser('google', { app_metadata: { provider: p as unknown as string } })).provider).toBeNull();
  });

  it('no session user gives an ineligible flag set', () => {
    expect(flagsOf(undefined)).toEqual({ emailVerified: false, provider: null, createdHere: false });
  });

  it('BR-14: createdHere needs one identity of the provider, no email identity, created at or after the callback start', () => {
    const createdHere = (over: Partial<ProviderSessionUser>) => flagsOf(sessionUser('google', over)).createdHere;
    expect(createdHere({})).toBe(true);
    expect(createdHere({ created_at: new Date(NOW - 3600_000).toISOString() })).toBe(false);
    expect(createdHere({ identities: [identity('google'), identity('email')] })).toBe(false);
    expect(createdHere({ identities: [identity('google'), identity('github')] })).toBe(false);
    expect(createdHere({ created_at: undefined })).toBe(false);
    expect(createdHere({ app_metadata: { provider: 'google', providers: ['google', 'email'] } })).toBe(false);
    expect(createdHere({ app_metadata: { provider: 'google' } })).toBe(false);
  });
});

describe('SocialGateService.deriveName', () => {
  it('uses full_name, then name, then the email local part, trimmed and bounded', () => {
    const { service } = build();
    expect(service.deriveName({ user_metadata: { full_name: '  Jane Doe ' } }, 'j@x.test')).toBe('Jane Doe');
    expect(service.deriveName({ user_metadata: { name: 'Jo' } }, 'j@x.test')).toBe('Jo');
    expect(service.deriveName({}, 'jane@x.test')).toBe('jane');
    expect(service.deriveName({ user_metadata: { full_name: 'x'.repeat(500) } }, 'j@x.test')).toHaveLength(100);
  });
});

describe('SocialGateService.resolveUnknown (ALY-377)', () => {
  const RESTART = [400, 'INTENT_EXPIRED'];
  const intents = (h: ReturnType<typeof build>) => [...h.store.rows.values()].filter((r) => r.kind === 'social_intent');

  it('a new person gets the terms step; the intent keeps the session and the provider user stays', async () => {
    const h = build();
    expect(await h.resolve({ provider: 'github' })).toEqual({ outcome: 'terms_required', intent: expect.any(String), email: EMAIL, name: 'Jane Doe', termsVersion: expect.any(String), privacyVersion: expect.any(String) });
    expect(intents(h).map((r) => r.payload)).toEqual([{ email: EMAIL, challenge: 'c'.repeat(43), social: { provider: 'github', name: 'Jane Doe', session: { access_token: 'at', refresh_token: 'rt' } } }]);
    expect(h.people).toEqual([]);
    expect([...h.provider.users.keys()]).toEqual(['gt-1']);
  });

  it.each([
    ['closed sign-up', { settings: { open: false, limits: null } }, EMAIL, [403, 'SIGNUP_CLOSED']],
    ['a disposable address', {}, 'jane@mailinator.com', [403, 'SIGNUP_EMAIL_NOT_ACCEPTED']],
    ['another spelling of a mailbox with an account', { people: [{ id: 'a', email: 'jane+1@corp.test', status: 'active' }] }, EMAIL, [409, 'SIGNUP_MAILBOX_IN_USE']],
    ['a limit', { settings: { open: true, limits: { ...LIMITS, address: 0 } } }, EMAIL, [429, 'SIGNUP_LIMITED']],
  ])('%s: the real reason, no intent, and the new provider user is deleted (AC-06, AC-07)', async (_name, options, email, expected) => {
    for (const createdHere of [true, false]) {
      const h = build(options);
      expect(await refusal(h.resolve({ provider: 'github', createdHere }, email))).toEqual(expected);
      expect(intents(h)).toEqual([]);
      expect(h.provider.users.size).toBe(0);
    }
  });

  it('a provider user that was there before is deleted, never adopted, and the person starts again', async () => {
    const h = build();
    expect(await refusal(h.resolve({ createdHere: false }))).toEqual(RESTART);
    expect(h.provider.users.size).toBe(0);
    expect(intents(h)).toEqual([]);
  });

  it('an address that was not verified proves nothing: no reason is told, and only a user of this callback is deleted', async () => {
    for (const flags of [{ emailVerified: false }, { provider: null }, { emailVerified: false, createdHere: false }, null]) {
      const h = build({ settings: { open: false, limits: null } });
      expect(await refusal(h.resolve(flags))).toEqual(RESTART);
      expect(h.provider.users.size).toBe(flags && flags.createdHere !== false ? 0 : 1);
    }
  });

  it('keeps the provider user of an account, and the one of a sign-up that is being finished', async () => {
    const moved = build({ people: [{ id: 'gt-1', email: 'moved@corp.test', status: 'active' }] });
    expect(await refusal(moved.resolve({ createdHere: false }))).toEqual(RESTART);
    expect(moved.provider.users.size).toBe(1);

    const busy = build();
    await busy.gate.exclusively(EMAIL, async () => expect(await refusal(busy.resolve({ createdHere: false }))).toEqual(RESTART));
    expect(busy.provider.users.size).toBe(1);
  });

  it('a failing deletion does not change the answer, and logs hold no address or token', async () => {
    const h = build();
    h.provider.deleteAuthUser.mockRejectedValueOnce(new Error(EMAIL));
    expect(await refusal(h.resolve({ createdHere: false }))).toEqual(RESTART);
    const { intent } = await h.resolve();
    expect(logs.text()).toContain('social.restart');
    for (const secret of [EMAIL, '"at"', '"rt"', intent]) expect(logs.text()).not.toContain(secret);
  });
});
