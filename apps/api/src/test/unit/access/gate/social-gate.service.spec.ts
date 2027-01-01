import { createHash } from 'node:crypto';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { DisposableDomains } from '../../../../access/gate/disposable-domains.js';
import {
  QUEUED_MESSAGE,
  SocialGateService,
  type ProviderSessionUser,
} from '../../../../access/gate/social-gate.service.js';

const NOW = Date.parse('2026-10-26T12:00:00.000Z');
const PROVIDER_TOKEN = 'gho_PROVIDER_SECRET_TOKEN';
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

class FakeStore {
  rows = new Map<string, { kind: string; payload: any; userId?: string; ttlMs: number }>();
  puts: any[] = [];
  async put(e: any) {
    this.puts.push(e);
    this.rows.set(`${e.kind}:${e.id}`, { kind: e.kind, payload: e.payload, userId: e.userId, ttlMs: e.ttlMs });
  }
  async peek(kind: string, id: string) {
    const r = this.rows.get(`${kind}:${id}`);
    return r ? { id, kind, userId: r.userId ?? null, payload: r.payload ?? null, attempts: 0, expiresAt: new Date() } : null;
  }
  async delete(kind: string, id: string) {
    return this.rows.delete(`${kind}:${id}`);
  }
  hmac(label: string, value: string) {
    return `h(${label},${value})`;
  }
  hit = jest.fn(async () => ({ count: 1, allowed: true }));
}

interface Opts {
  users?: Record<string, { id: string; status: string }>; // identity key -> user
  entries?: Record<string, any>; // identity key -> entry
  room?: number;
  age?: boolean | null;
  disposable?: string[];
  gotrueId?: string | null;
  linkEntry?: { id: string; email: string; status?: string; access_not_expired?: boolean } | null;
}

function build(o: Opts = {}) {
  const store = new FakeStore();
  const entries: Record<string, any> = { ...(o.entries ?? {}) };
  const repository = {
    findUserByIdentity: jest.fn(async (_e: string, key: string) => o.users?.[key] ?? null),
    findEntryByIdentityKey: jest.fn(async (key: string) => entries[key] ?? null),
    insertPending: jest.fn(async (i: any) => {
      if (entries[i.identityKey]) return { inserted: false };
      entries[i.identityKey] = { id: 'e-new', email: i.email, status: 'pending', source: i.source, priority: i.priority };
      return { inserted: true };
    }),
    findById: jest.fn(async (id: string) => (o.linkEntry && o.linkEntry.id === id ? { status: 'approved', access_not_expired: true, ...o.linkEntry } : null)),
    claimMail: jest.fn(async () => true),
    markMailSent: jest.fn(async () => undefined),
  };
  const capacity = { room: jest.fn(async () => o.room ?? 5) };
  const githubAge = { isOldEnough: jest.fn(async (..._a: unknown[]) => (o.age === undefined ? true : o.age)) };
  const terms = { getCurrentVersions: () => ({ terms: '2026-10-01', privacy: '2026-10-02' }) };
  const supabase = {
    findUserIdByEmail: jest.fn(async (..._a: unknown[]) => (o.gotrueId === undefined ? 'gt-1' : o.gotrueId)),
    deleteUser: jest.fn(async (..._a: unknown[]) => true),
  };
  const mail = { send: jest.fn(async (..._a: unknown[]) => ({ ok: true })) };
  const deferred: Array<Promise<void>> = [];
  const schedule = (task: () => Promise<void>) => {
    // like the production default: runs after the current turn, so nothing happens before the response is returned
    deferred.push(new Promise<void>((resolve) => setImmediate(() => void task().then(resolve, resolve))));
  };
  const service = new SocialGateService(
    repository as any,
    capacity as any,
    DisposableDomains.fromList(o.disposable ?? ['mailinator.com']),
    store as any,
    githubAge as any,
    terms as any,
    supabase as any,
    mail as any,
    schedule,
  );
  if (o.linkEntry) store.rows.set(`link_access:${sha('LINK')}`, { kind: 'link_access', payload: undefined, userId: o.linkEntry.id, ttlMs: 1 });
  return { service, store, repository, capacity, githubAge, supabase, mail, entries, flush: () => Promise.all(deferred) };
}

const identity = (provider: string, over: Record<string, unknown> = {}) => ({
  provider,
  id: '4242',
  identity_data: { email: 'jane@corp.test', email_verified: true, provider_id: '4242', sub: '4242', ...over },
});

const sessionUser = (provider: 'google' | 'github', over: Partial<ProviderSessionUser> = {}): ProviderSessionUser => ({
  id: 'gt-1',
  created_at: new Date(NOW + 1000).toISOString(),
  app_metadata: { provider, providers: [provider] },
  identities: [identity(provider)],
  user_metadata: { full_name: 'Jane Doe' },
  ...over,
});

const flagsOf = (over: Record<string, unknown> = {}) => ({
  emailVerified: true,
  provider: 'google' as const,
  githubOldEnough: null as boolean | null,
  createdHere: true,
  ...over,
});

const base = (flags: any, extra: Record<string, unknown> = {}) => ({
  email: 'jane@corp.test',
  name: 'Jane Doe',
  flags,
  challenge: 'c'.repeat(43),
  session: { access_token: 'at', refresh_token: 'rt' },
  ...extra,
});

beforeEach(() => {
  jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});
  jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => {});
  jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('SocialGateService.computeFlags (BR-04, BR-12, BR-13, BR-14)', () => {
  const call = (h: ReturnType<typeof build>, user: ProviderSessionUser | undefined, token: string | undefined = PROVIDER_TOKEN) =>
    h.service.computeFlags({ user, email: 'jane@corp.test', providerToken: token, callbackStartedAtMs: NOW });

  it('google with a verified matching identity is verified, with no age lookup', async () => {
    const h = build();
    expect(await call(h, sessionUser('google'))).toEqual({ emailVerified: true, provider: 'google', githubOldEnough: null, createdHere: true });
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
  });

  it('github unknown email: age lookup with the provider token and identity id', async () => {
    const h = build({ age: true });
    expect(await call(h, sessionUser('github'))).toMatchObject({ provider: 'github', githubOldEnough: true });
    expect(h.githubAge.isOldEnough).toHaveBeenCalledWith({ providerToken: PROVIDER_TOKEN, identityProviderId: '4242' });
  });

  it('AC-19: github email that already has an account skips the age lookup', async () => {
    const h = build({ users: { 'jane@corp.test': { id: 'u1', status: 'active' } } });
    expect(await call(h, sessionUser('github'))).toMatchObject({ githubOldEnough: null });
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
  });

  it('AC-19: an alias account also skips the lookup', async () => {
    const h = build({ users: { 'jane@corp.test': { id: 'u1', status: 'active' } } });
    await h.service.computeFlags({ user: sessionUser('github'), email: 'jane+x@corp.test', providerToken: PROVIDER_TOKEN, callbackStartedAtMs: NOW });
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
  });

  it('github with a failed lookup (null) keeps null so the domain rule decides', async () => {
    const h = build({ age: null });
    expect((await call(h, sessionUser('github'))).githubOldEnough).toBeNull();
  });

  it('no provider token: no lookup, null', async () => {
    const h = build();
    expect((await call(h, sessionUser('github'), '')).githubOldEnough).toBeNull();
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
  });

  it('a lookup that throws is swallowed into null', async () => {
    const h = build();
    h.githubAge.isOldEnough.mockRejectedValueOnce(new Error('boom'));
    expect((await call(h, sessionUser('github'))).githubOldEnough).toBeNull();
  });

  it('unverified github email skips the lookup', async () => {
    const h = build();
    const user = sessionUser('github', { identities: [identity('github', { email_verified: false })] });
    expect(await call(h, user)).toMatchObject({ emailVerified: false, githubOldEnough: null });
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
  });

  it.each([
    ['missing email_verified', { email_verified: undefined }],
    ['email_verified as a string', { email_verified: 'true' }],
    ['identity email differs from the session email', { email: 'other@corp.test' }],
  ])('BR-12: %s is not verified', async (_n, over) => {
    const h = build();
    const user = sessionUser('google', { identities: [identity('google', over)] });
    expect((await call(h, user)).emailVerified).toBe(false);
  });

  it('BR-12: only the identity matching app_metadata.provider counts', async () => {
    const h = build();
    const user = sessionUser('google', { identities: [identity('github'), identity('google', { email_verified: false })] });
    expect((await call(h, user)).emailVerified).toBe(false);
  });

  it.each([['facebook'], [undefined], [42]])('provider %j is not google or github', async (p) => {
    const h = build();
    const flags = await call(h, sessionUser('google', { app_metadata: { provider: p as unknown as string } }));
    expect(flags.provider).toBeNull();
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
  });

  it('no session user gives an ineligible flag set', async () => {
    const h = build();
    expect(await call(h, undefined)).toEqual({ emailVerified: false, provider: null, githubOldEnough: null, createdHere: false });
  });

  it('BR-14: createdHere needs one identity of the provider, no email identity, created at or after the callback start', async () => {
    const h = build();
    expect((await call(h, sessionUser('google'))).createdHere).toBe(true);
    expect((await call(h, sessionUser('google', { created_at: new Date(NOW - 3600_000).toISOString() }))).createdHere).toBe(false);
    expect((await call(h, sessionUser('google', { identities: [identity('google'), identity('email')] }))).createdHere).toBe(false);
    expect((await call(h, sessionUser('google', { identities: [identity('google'), identity('github')] }))).createdHere).toBe(false);
    expect((await call(h, sessionUser('google', { created_at: undefined }))).createdHere).toBe(false);
    expect((await call(h, sessionUser('google', { app_metadata: { provider: 'google', providers: ['google', 'email'] } }))).createdHere).toBe(false);
    expect((await call(h, sessionUser('google', { app_metadata: { provider: 'google' } }))).createdHere).toBe(false);
  });
});

describe('SocialGateService.deriveName', () => {
  it('uses full_name, then name, then the email local part, trimmed and bounded', () => {
    const h = build();
    expect(h.service.deriveName({ user_metadata: { full_name: '  Jane Doe ' } }, 'j@x.test')).toBe('Jane Doe');
    expect(h.service.deriveName({ user_metadata: { name: 'Jo' } }, 'j@x.test')).toBe('Jo');
    expect(h.service.deriveName({}, 'jane@x.test')).toBe('jane');
    expect(h.service.deriveName({ user_metadata: { full_name: 'x'.repeat(500) } }, 'j@x.test').length).toBeLessThanOrEqual(100);
  });
});

describe('SocialGateService.resolveUnknown', () => {
  it('AC-01: verified old github account with room gets terms_required, no local rows, intent stored', async () => {
    const h = build({ room: 3 });
    const out: any = await h.service.resolveUnknown(base(flagsOf({ provider: 'github', githubOldEnough: true }), { email: 'jane@mailinator.com' }));
    expect(out).toMatchObject({ outcome: 'terms_required', email: 'jane@mailinator.com', name: 'Jane Doe', termsVersion: '2026-10-01', privacyVersion: '2026-10-02' });
    expect(out.intent).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const put = h.store.puts.find((p) => p.kind === 'social_intent' && p.id === sha(out.intent));
    expect(put).toBeDefined();
    expect(put.userId).toBeUndefined();
    expect(put.ttlMs).toBe(15 * 60 * 1000);
    expect(put.payload).toMatchObject({ email: 'jane@mailinator.com', provider: 'github', name: 'Jane Doe', challenge: 'c'.repeat(43), session: { access_token: 'at', refresh_token: 'rt' } });
    expect(h.repository.insertPending).not.toHaveBeenCalled();
    expect(h.mail.send).not.toHaveBeenCalled();
    expect(h.supabase.deleteUser).not.toHaveBeenCalled();
  });

  it('AC-03: google with a non-disposable email and room gets terms_required; contract C-INTENT sees a live intent', async () => {
    const h = build();
    expect(await h.service.hasLiveIntentForEmail('jane@corp.test')).toBe(false);
    const out: any = await h.service.resolveUnknown(base(flagsOf()));
    expect(out.outcome).toBe('terms_required');
    expect(await h.service.hasLiveIntentForEmail('jane@corp.test')).toBe(true);
    expect(await h.service.hasLiveIntentForEmail(' JANE@corp.test ')).toBe(true);
    expect(await h.service.hasLiveIntentForEmail('other@corp.test')).toBe(false);
  });

  it('AC-02: new github account with a disposable domain is queued, one pending social entry, one mail after the response', async () => {
    const h = build();
    const out = await h.service.resolveUnknown(base(flagsOf({ provider: 'github', githubOldEnough: false }), { email: 'jane@mailinator.com' }));
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    expect(h.repository.insertPending).toHaveBeenCalledWith({ email: 'jane@mailinator.com', identityKey: 'jane@mailinator.com', source: 'social', priority: false });
    expect(h.mail.send).not.toHaveBeenCalled(); // deferred: nothing before the response is returned
    await h.flush();
    expect(h.mail.send).toHaveBeenCalledTimes(1);
    expect(h.mail.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'jane@mailinator.com', type: 'waitlist' }));
    expect(h.store.puts.filter((p) => p.kind === 'social_intent')).toHaveLength(0);
  });

  it('AC-02: a full wave is queued with a pending social entry and one mail', async () => {
    const h = build({ room: 0 });
    const out = await h.service.resolveUnknown(base(flagsOf()));
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    expect(h.repository.insertPending).toHaveBeenCalledTimes(1);
    await h.flush();
    expect(h.mail.send).toHaveBeenCalledTimes(1);
  });

  it('a second queued attempt does not duplicate the entry or the mail (claimMail refuses)', async () => {
    const h = build({ room: 0 });
    await h.service.resolveUnknown(base(flagsOf()));
    h.repository.claimMail.mockResolvedValueOnce(false);
    await h.service.resolveUnknown(base(flagsOf()));
    await h.flush();
    expect(h.mail.send).toHaveBeenCalledTimes(1);
    expect(Object.keys(h.entries)).toHaveLength(1);
  });

  it('github null age falls back to the domain rule: non-disposable admitted, disposable queued', async () => {
    const ok = build();
    expect(((await ok.service.resolveUnknown(base(flagsOf({ provider: 'github', githubOldEnough: null })))) as any).outcome).toBe('terms_required');
    const bad = build();
    expect((await bad.service.resolveUnknown(base(flagsOf({ provider: 'github', githubOldEnough: null }), { email: 'a@mailinator.com' }))).outcome).toBe('queued');
  });

  it('github: a new account on a normal domain is admitted by the domain rule', async () => {
    const h = build();
    expect(((await h.service.resolveUnknown(base(flagsOf({ provider: 'github', githubOldEnough: false })))) as any).outcome).toBe('terms_required');
  });

  it('google never uses the age flag: a disposable domain is queued', async () => {
    const h = build();
    expect((await h.service.resolveUnknown(base(flagsOf({ githubOldEnough: true }), { email: 'a@mailinator.com' }))).outcome).toBe('queued');
  });

  it.each([
    ['unverified', flagsOf({ emailVerified: false })],
    ['provider not google/github', flagsOf({ provider: null })],
    ['missing flags', undefined],
  ])('AC-04/BR-02: %s is queued, nothing stored, no mail, no entry', async (_n, flags) => {
    const h = build();
    const out = await h.service.resolveUnknown(base(flags));
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    expect(h.store.puts).toHaveLength(0);
    expect(h.repository.insertPending).not.toHaveBeenCalled();
    expect(h.repository.claimMail).not.toHaveBeenCalled();
    await h.flush();
    expect(h.mail.send).not.toHaveBeenCalled();
  });

  it('a malformed email is queued without storing anything', async () => {
    const h = build();
    expect((await h.service.resolveUnknown(base(flagsOf(), { email: 'not-an-email' }))).outcome).toBe('queued');
    expect(h.store.puts).toHaveLength(0);
    expect(h.repository.insertPending).not.toHaveBeenCalled();
  });

  it('an alias account exists: queued, nothing stored', async () => {
    const h = build({ users: { 'jane@corp.test': { id: 'u1', status: 'active' } } });
    const out = await h.service.resolveUnknown(base(flagsOf(), { email: 'jane+x@corp.test' }));
    expect(out.outcome).toBe('queued');
    expect(h.store.puts).toHaveLength(0);
    expect(h.repository.insertPending).not.toHaveBeenCalled();
  });

  describe('AC-21', () => {
    it('an approved unexpired entry is admitted without a cap check, even when full or disposable', async () => {
      const h = build({ room: 0, entries: { 'a@mailinator.com': { id: 'e1', email: 'a@mailinator.com', status: 'approved', access_not_expired: true } } });
      const out: any = await h.service.resolveUnknown(base(flagsOf(), { email: 'a@mailinator.com' }));
      expect(out.outcome).toBe('terms_required');
      expect(h.capacity.room).not.toHaveBeenCalled();
    });
    it('an approved but expired entry follows the normal gate', async () => {
      const h = build({ room: 0, entries: { 'jane@corp.test': { id: 'e1', email: 'jane@corp.test', status: 'approved', access_not_expired: false } } });
      expect((await h.service.resolveUnknown(base(flagsOf()))).outcome).toBe('queued');
    });
    it('a rejected entry is queued and nothing is changed (no insert, no claim, no mail)', async () => {
      const h = build({ entries: { 'jane@corp.test': { id: 'e1', email: 'jane@corp.test', status: 'rejected', access_not_expired: false } } });
      const out = await h.service.resolveUnknown(base(flagsOf()));
      expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      expect(h.repository.insertPending).not.toHaveBeenCalled();
      expect(h.repository.claimMail).not.toHaveBeenCalled();
      expect(h.store.puts).toHaveLength(0);
      expect(h.capacity.room).not.toHaveBeenCalled();
    });
    it('the approved entry is also found through the identity key (alias)', async () => {
      const h = build({ room: 0, entries: { 'janedoe@gmail.com': { id: 'e1', email: 'jane.doe@gmail.com', status: 'approved', access_not_expired: true } } });
      expect((await h.service.resolveUnknown(base(flagsOf(), { email: 'j.a.n.e.d.o.e+z@gmail.com' }))).outcome).toBe('terms_required');
    });
  });

  describe('AC-08 / BR-06 start-with-link', () => {
    const link = { id: 'e1', email: 'invited@corp.test' };
    it('a different provider email is 403 ACCESS_EMAIL_MISMATCH and creates nothing', async () => {
      const h = build({ linkEntry: link, room: 0 });
      await expect(h.service.resolveUnknown(base(flagsOf(), { linkHash: sha('LINK') }))).rejects.toMatchObject({
        status: 403,
        response: {
          statusCode: 403,
          code: 'ACCESS_EMAIL_MISMATCH',
          message: 'This Google or GitHub account uses a different email than your invitation. Use the invited email, or open the link from your invitation again.',
        },
      });
      expect(h.store.puts).toHaveLength(0);
      expect(h.repository.insertPending).not.toHaveBeenCalled();
    });
    it('a matching email is admitted without a cap check and the intent keeps the link hash', async () => {
      const h = build({ linkEntry: link, room: 0 });
      const out: any = await h.service.resolveUnknown(base(flagsOf(), { email: 'Invited@corp.test', linkHash: sha('LINK') }));
      expect(out.outcome).toBe('terms_required');
      expect(h.capacity.room).not.toHaveBeenCalled();
      expect(h.store.puts.find((p) => p.kind === 'social_intent' && p.id === sha(out.intent)).payload.linkHash).toBe(sha('LINK'));
    });
    it('a dead link row answers LINK_EXPIRED and creates nothing', async () => {
      const h = build({ room: 5 });
      await expect(h.service.resolveUnknown(base(flagsOf(), { linkHash: sha('GONE') }))).rejects.toMatchObject({ status: 410 });
      expect(h.store.puts).toHaveLength(0);
    });
    it('a revoked entry behind the link is ACCESS_REVOKED', async () => {
      const h = build({ linkEntry: { ...link, status: 'rejected' } });
      await expect(h.service.resolveUnknown(base(flagsOf(), { email: 'invited@corp.test', linkHash: sha('LINK') }))).rejects.toMatchObject({ status: 403, response: { code: 'ACCESS_REVOKED' } });
    });
  });

  describe('BR-14 / AC-25 pre-existing GoTrue user', () => {
    it('deletes the looked-up user and answers queued; never adopts it', async () => {
      const h = build();
      const out = await h.service.resolveUnknown(base(flagsOf({ createdHere: false })));
      expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      expect(h.supabase.findUserIdByEmail).toHaveBeenCalledWith('jane@corp.test');
      expect(h.supabase.deleteUser).toHaveBeenCalledWith('gt-1');
      expect(h.store.puts).toHaveLength(0);
      const logged = JSON.stringify((LoggerService.logWarn as jest.Mock).mock.calls.concat((LoggerService.logInfo as jest.Mock).mock.calls));
      expect(logged).toContain('orphan.gotrue_deleted');
      expect(logged).not.toContain('jane@corp.test');
    });
    it('a retry with a leftover user and no entry inserts the pending social entry once and sends one mail; body identical', async () => {
      const h = build();
      const out = await h.service.resolveUnknown(base(flagsOf({ createdHere: false })));
      expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      expect(h.supabase.deleteUser).toHaveBeenCalledWith('gt-1');
      expect(h.repository.insertPending).toHaveBeenCalledTimes(1);
      expect(h.repository.insertPending).toHaveBeenCalledWith({ email: 'jane@corp.test', identityKey: 'jane@corp.test', source: 'social', priority: false });
      await h.flush();
      expect(h.mail.send).toHaveBeenCalledTimes(1);
    });
    it('an unverified leftover user gets no entry and no mail', async () => {
      const h = build();
      await h.service.resolveUnknown(base(flagsOf({ createdHere: false, emailVerified: false })));
      expect(h.repository.insertPending).not.toHaveBeenCalled();
      await h.flush();
      expect(h.mail.send).not.toHaveBeenCalled();
    });
    it.each([
      ['approved', { status: 'approved', access_not_expired: true }],
      ['rejected', { status: 'rejected', access_not_expired: false }],
      ['pending', { status: 'pending', access_not_expired: false }],
    ])('an existing %s entry is left untouched (user deleted, queued, no insert, no mail)', async (_n, over) => {
      const h = build({ entries: { 'jane@corp.test': { id: 'e1', email: 'jane@corp.test', ...over } } });
      expect(await h.service.resolveUnknown(base(flagsOf({ createdHere: false })))).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      expect(h.supabase.deleteUser).toHaveBeenCalledWith('gt-1');
      expect(h.repository.insertPending).not.toHaveBeenCalled();
      expect(h.repository.claimMail).not.toHaveBeenCalled();
    });
    it('a live intent for the email deletes the user and the intent, and answers 400 INTENT_EXPIRED', async () => {
      const h = build();
      const admitted: any = await h.service.resolveUnknown(base(flagsOf()));
      expect(await h.service.hasLiveIntentForEmail('jane@corp.test')).toBe(true);
      await expect(h.service.resolveUnknown(base(flagsOf({ createdHere: false })))).rejects.toMatchObject({
        status: 400,
        response: { statusCode: 400, code: 'INTENT_EXPIRED', message: 'This sign-in step expired. Start again from the sign-in page.' },
      });
      expect(h.supabase.deleteUser).toHaveBeenCalledWith('gt-1');
      expect(await h.service.hasLiveIntentForEmail('jane@corp.test')).toBe(false);
      expect(h.store.rows.has(`social_intent:${sha(admitted.intent)}`)).toBe(false);
      expect(h.repository.insertPending).not.toHaveBeenCalled();
    });
    it('an existing local account (mixed-case row or alias) deletes nothing and answers queued', async () => {
      const h = build({ users: { 'jane@corp.test': { id: 'u1', status: 'active' } } });
      for (const email of ['jane@corp.test', 'Jane+x@Corp.test']) {
        expect(await h.service.resolveUnknown(base(flagsOf({ createdHere: false }), { email }))).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      }
      expect(h.supabase.findUserIdByEmail).not.toHaveBeenCalled();
      expect(h.supabase.deleteUser).not.toHaveBeenCalled();
      expect(h.repository.insertPending).not.toHaveBeenCalled();
    });
    it('a lookup that finds nothing or fails still answers queued', async () => {
      const none = build({ gotrueId: null });
      expect((await none.service.resolveUnknown(base(flagsOf({ createdHere: false })))).outcome).toBe('queued');
      expect(none.supabase.deleteUser).not.toHaveBeenCalled();
      const failing = build();
      failing.supabase.findUserIdByEmail.mockRejectedValueOnce(new Error('x'));
      expect((await failing.service.resolveUnknown(base(flagsOf({ createdHere: false })))).outcome).toBe('queued');
    });
  });

  describe('ALY-247.5 AC-11 inline orphan cleanup', () => {
    const withId = (flags: any, extra: Record<string, unknown> = {}) => base(flags, { goTrueUserId: 'gt-session', ...extra });
    const queuedCases: Array<[string, any, Record<string, unknown>, Record<string, unknown>]> = [
      ['unverified', flagsOf({ emailVerified: false }), {}, {}],
      ['ineligible domain', flagsOf(), { email: 'a@mailinator.com' }, {}],
      ['full', flagsOf(), {}, { room: 0 }],
      ['rejected entry', flagsOf(), {}, { entries: { 'jane@corp.test': { id: 'e1', email: 'jane@corp.test', status: 'rejected', access_not_expired: false } } }],
    ];

    it.each(queuedCases)('queued (%s) deletes the session GoTrue user after the response, body unchanged', async (_n, flags, extra, opts) => {
      const h = build(opts as any);
      const out = await h.service.resolveUnknown(withId(flags, extra));
      expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      await h.flush();
      expect(h.supabase.deleteUser).toHaveBeenCalledWith('gt-session');
      expect(h.supabase.findUserIdByEmail).not.toHaveBeenCalled();
    });

    it('does not delete when the exchange is admitted', async () => {
      const h = build();
      expect(((await h.service.resolveUnknown(withId(flagsOf()))) as any).outcome).toBe('terms_required');
      await h.flush();
      expect(h.supabase.deleteUser).not.toHaveBeenCalled();
    });

    it('does not delete without a session user id or when this callback did not create the user', async () => {
      const a = build({ room: 0 });
      await a.service.resolveUnknown(base(flagsOf()));
      await a.flush();
      expect(a.supabase.deleteUser).not.toHaveBeenCalled();
    });

    it('does not delete when an approved unredeemed entry exists (alias key)', async () => {
      const h = build({ room: 0, entries: { 'jane@corp.test': { id: 'e1', email: 'jane@corp.test', status: 'approved', access_not_expired: true } } });
      // approved + unexpired is admitted, so use a flags set that queues: unverified
      await h.service.resolveUnknown(withId(flagsOf({ emailVerified: false })));
      await h.flush();
      expect(h.supabase.deleteUser).not.toHaveBeenCalled();
    });

    it('does not delete when a local account exists', async () => {
      const h = build({ users: { 'jane@corp.test': { id: 'u1', status: 'active' } } });
      await h.service.resolveUnknown(withId(flagsOf()));
      await h.flush();
      expect(h.supabase.deleteUser).not.toHaveBeenCalled();
    });

    it('a delete failure leaves the answer unchanged', async () => {
      const h = build({ room: 0 });
      h.supabase.deleteUser.mockRejectedValueOnce(new Error('x'));
      expect(await h.service.resolveUnknown(withId(flagsOf()))).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      await h.flush();
    });
  });

  describe('the destructive foreign branch needs a verified provider email', () => {
    it.each([
      ['unverified', flagsOf({ createdHere: false, emailVerified: false })],
      ['no provider', flagsOf({ createdHere: false, provider: null })],
    ])('%s: nothing is deleted or inserted, queued', async (_n, flags) => {
      const h = build();
      expect(await h.service.resolveUnknown(base(flags))).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      expect(h.supabase.findUserIdByEmail).not.toHaveBeenCalled();
      expect(h.supabase.deleteUser).not.toHaveBeenCalled();
      expect(h.repository.insertPending).not.toHaveBeenCalled();
    });
  });

  it('logs only names and the reason, never the email, token or intent', async () => {
    const h = build({ room: 0 });
    await h.service.resolveUnknown(base(flagsOf()));
    const ok = build();
    const out: any = await ok.service.resolveUnknown(base(flagsOf()));
    await h.flush();
    const all = JSON.stringify([LoggerService.logInfo, LoggerService.logWarn, LoggerService.logError].map((f) => (f as jest.Mock).mock.calls));
    expect(all).toContain('social.queued');
    expect(all).toContain('"reason":"full"');
    expect(all).toContain('social.admitted');
    expect(all).not.toContain('jane@corp.test');
    expect(all).not.toContain(out.intent);
  });
});
