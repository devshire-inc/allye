import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { SocialCompleteService } from '../../../../access/gate/social-complete.service.js';
import { QUEUED_MESSAGE } from '../../../../access/gate/social-gate.service.js';
import { OrphanGotrueCleanup } from '../../../../access/gate/orphan-gotrue.cleanup.js';
import { OAuthBridgeService } from '../../../../access/auth/oauth-bridge/oauth-bridge.service.js';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const EMAIL = 'jane@example.com';
const KEY = 'jane@example.com';
const GOTRUE_ID = '22222222-2222-4222-8222-222222222222';
const ENTRY_ID = '11111111-1111-4111-8111-111111111111';
const INTENT = 'intent-secret-value';
const ACCESS = 'access-token-secret';
const REFRESH = 'refresh-token-secret';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const okBody = (over: Record<string, unknown> = {}) => ({
  intent: INTENT,
  acceptedTerms: true,
  termsVersion: TERMS_VERSION,
  privacyVersion: PRIVACY_VERSION,
  ...over,
});

const fail = async (p: Promise<unknown>): Promise<{ status: number; body: any }> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
  throw new Error('expected rejection');
};

class FakeStore {
  rows = new Map<string, { kind: string; userId?: string; payload: any }>();
  puts: any[] = [];
  async put(e: any) {
    this.puts.push(e);
    this.rows.set(`${e.kind}:${e.id}`, { kind: e.kind, userId: e.userId, payload: e.payload });
  }
  async consume(kind: string, id: string) {
    const r = this.rows.get(`${kind}:${id}`);
    if (!r) return null;
    this.rows.delete(`${kind}:${id}`);
    return { id, kind, userId: r.userId ?? null, payload: r.payload ?? null, attempts: 0, expiresAt: new Date() };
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
  has(kind: string, id: string) {
    return this.rows.has(`${kind}:${id}`);
  }
}

interface Opts {
  room?: number;
  entry?: Record<string, unknown> | null;
  failCreate?: boolean;
  intentExtra?: Record<string, unknown>;
  tokenUser?: { userId: string; email: string } | 'invalid';
  claim?: boolean;
  existingUser?: boolean;
}

function build(o: Opts = {}) {
  const store = new FakeStore();
  const intentId = sha(INTENT);
  const pointerId = `ie:h(social-intent-email,${EMAIL})`;
  store.rows.set(`social_intent:${intentId}`, {
    kind: 'social_intent',
    payload: { email: EMAIL, provider: 'google', name: 'Jane G', challenge: CHALLENGE, session: { access_token: ACCESS, refresh_token: REFRESH }, ...(o.intentExtra ?? {}) },
  });
  store.rows.set(`social_intent:${pointerId}`, { kind: 'social_intent', payload: { intent: intentId } });

  const events: string[] = [];
  const committed = { users: [] as string[], terms: [] as string[] };
  const tx = { staged: { users: [] as string[], terms: [] as string[] } };
  const prisma: any = {
    $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => {
      events.push('tx:begin');
      tx.staged = { users: [], terms: [] };
      try {
        const r = await fn(tx);
        committed.users.push(...tx.staged.users);
        committed.terms.push(...tx.staged.terms);
        events.push('tx:commit');
        return r;
      } catch (e) {
        events.push('tx:rollback');
        throw e;
      }
    }),
    user: { findUnique: jest.fn(async ({ where }: any) => (committed.users.length && where.email === EMAIL ? { id: GOTRUE_ID, email: EMAIL, status: 'active', tenant_users: [], team_members: [] } : null)) },
  };
  const entryState: Record<string, any> | null = o.entry === undefined ? null : o.entry === null ? null : { id: ENTRY_ID, email: EMAIL, status: 'approved', approval_mode: 'manual', access_not_expired: true, user_id: null, ...o.entry };
  const waitlist: any = {
    lockWave: jest.fn(async () => {
      events.push('lock');
    }),
    findEntryByIdentityKey: jest.fn(async () => entryState),
    findById: jest.fn(async () => entryState),
    findUserByIdentity: jest.fn(async () => (o.existingUser ? { id: 'x', status: 'active' } : null)),
    claimForRedeem: jest.fn(async () => {
      events.push('claim');
      return o.claim === false ? null : { id: ENTRY_ID, email: EMAIL, claim_token: 'ts1' };
    }),
    revertClaim: jest.fn(async () => {
      events.push('revert');
      return true;
    }),
    markRedeemed: jest.fn(async () => {
      events.push('markRedeemed');
      return true;
    }),
    insertPending: jest.fn(async () => {
      events.push('insertPending');
      return { inserted: true };
    }),
    deletePending: jest.fn(async () => undefined),
  };
  const capacity: any = {
    snapshot: jest.fn(async () => {
      events.push('snapshot');
      const room = o.room ?? 5;
      return { cap: room, used: 0, reserved: 0, autoReserved: 0, room };
    }),
  };
  const terms = new TermsService({ insertMany: jest.fn() } as any);
  const redeem: any = {
    createAccountTx: jest.fn(async (input: any, t: any) => {
      events.push('createAccount');
      t.staged.users.push(input.userId);
      t.staged.terms.push(input.terms.terms);
      if (o.failCreate) throw new Error('boom after staging');
      return { userId: input.userId, tenantId: 't1', teamId: 'tm1', adopted: false };
    }),
  };
  const supabase: any = {
    validateSupabaseTokenAndGetAal: jest.fn(async () => {
      if (o.tokenUser === 'invalid') throw new Error('invalid');
      return { aal: 'aal1', ...(o.tokenUser ?? { userId: GOTRUE_ID, email: EMAIL }) };
    }),
    deleteUser: jest.fn(async () => undefined),
  };
  const mail: any = { send: jest.fn() };
  const deferred: Array<() => Promise<void>> = [];
  const schedule = (task: () => Promise<void>) => void deferred.push(task);
  const orphan = new OrphanGotrueCleanup(waitlist, supabase);
  const service = new SocialCompleteService(prisma, waitlist, capacity, store as any, terms, supabase, mail, redeem, orphan, schedule);
  const flush = async () => {
    while (deferred.length) await deferred.shift()!();
  };
  return { service, store, events, committed, prisma, waitlist, capacity, redeem, supabase, mail, flush, intentId, pointerId, terms, tx };
}

beforeEach(() => {
  jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});
  jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => {});
  jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('SocialCompleteService', () => {
  it('AC-06: creates the account through the shared transaction, deletes the intent and pointer, mints an oauth_code', async () => {
    const h = build();
    const out: any = await h.service.complete(okBody(), { userAgent: 'UA' });
    expect(out.outcome).toBe('created');
    expect(typeof out.code).toBe('string');
    expect(h.redeem.createAccountTx).toHaveBeenCalledWith(
      { email: EMAIL, name: 'Jane G', userId: GOTRUE_ID, terms: { terms: TERMS_VERSION, privacy: PRIVACY_VERSION }, userAgent: 'UA' },
      h.tx,
    );
    expect(h.committed.users).toEqual([GOTRUE_ID]);
    expect(h.committed.terms).toEqual([TERMS_VERSION]);
    expect(h.store.has('social_intent', h.intentId)).toBe(false);
    expect(h.store.has('social_intent', h.pointerId)).toBe(false);
    const code = h.store.puts.find((p) => p.kind === 'oauth_code');
    expect(code.id).toBe(sha(out.code));
    expect(code.userId).toBe(GOTRUE_ID);
    expect(code.payload).toEqual({
      challenge: CHALLENGE,
      email: EMAIL,
      session: { access_token: ACCESS, refresh_token: REFRESH },
      flags: { emailVerified: true, provider: 'google', githubOldEnough: null, createdHere: true },
      name: 'Jane G',
    });
  });

  it('uses the name of the body when given (trimmed, <=100)', async () => {
    const h = build();
    await h.service.complete(okBody({ name: 'Custom Name' }), {});
    expect(h.redeem.createAccountTx.mock.calls[0][0].name).toBe('Custom Name');
  });

  it('takes the advisory lock before the capacity snapshot', async () => {
    const h = build();
    await h.service.complete(okBody(), {});
    expect(h.events.indexOf('lock')).toBeGreaterThan(h.events.indexOf('tx:begin'));
    expect(h.events.indexOf('snapshot')).toBeGreaterThan(h.events.indexOf('lock'));
  });

  describe('terms errors do not burn the intent', () => {
    it.each([
      [{ acceptedTerms: false }, 422, 'TERMS_NOT_ACCEPTED'],
      [{ termsVersion: 'old' }, 409, 'TERMS_VERSION_STALE'],
    ])('%j', async (over, status, code) => {
      const h = build();
      const r = await fail(h.service.complete(okBody(over), {}));
      expect(r.status).toBe(status);
      expect(r.body.code).toBe(code);
      expect(h.store.has('social_intent', h.intentId)).toBe(true);
      expect(h.prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  it('unknown, expired or replayed intent -> 400 INTENT_EXPIRED, nothing created', async () => {
    const h = build();
    const r = await fail(h.service.complete(okBody({ intent: 'nope' }), {}));
    expect(r).toMatchObject({ status: 400, body: { statusCode: 400, code: 'INTENT_EXPIRED' } });
    await h.service.complete(okBody(), {});
    const again = await fail(h.service.complete(okBody(), {}));
    expect(again.body.code).toBe('INTENT_EXPIRED');
    expect(h.redeem.createAccountTx).toHaveBeenCalledTimes(1);
  });

  it('concurrent double submit: exactly one wins, the second gets INTENT_EXPIRED', async () => {
    const h = build();
    const results = await Promise.allSettled([h.service.complete(okBody(), {}), h.service.complete(okBody(), {})]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const bad = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect((bad[0].reason as HttpException).getResponse()).toMatchObject({ code: 'INTENT_EXPIRED' });
    expect(h.redeem.createAccountTx).toHaveBeenCalledTimes(1);
  });

  it('an intent whose session is no longer valid answers INTENT_EXPIRED', async () => {
    const h = build({ tokenUser: 'invalid' });
    expect((await fail(h.service.complete(okBody(), {}))).body.code).toBe('INTENT_EXPIRED');
    expect(h.redeem.createAccountTx).not.toHaveBeenCalled();
  });

  it('a session of another email than the intent answers INTENT_EXPIRED (never adopts)', async () => {
    const h = build({ tokenUser: { userId: GOTRUE_ID, email: 'other@example.com' } });
    expect((await fail(h.service.complete(okBody(), {}))).body.code).toBe('INTENT_EXPIRED');
    expect(h.redeem.createAccountTx).not.toHaveBeenCalled();
  });

  it('AC-07: a failure inside the transaction leaves no rows, no code, and the intent is spent', async () => {
    const h = build({ failCreate: true });
    const err = await h.service.complete(okBody(), {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(500);
    expect(h.committed).toEqual({ users: [], terms: [] });
    expect(h.events).toContain('tx:rollback');
    expect(h.store.puts.some((p) => p.kind === 'oauth_code')).toBe(false);
    expect(h.store.has('social_intent', h.intentId)).toBe(false);
  });

  it('AC-07: a failure after claiming an approved entry reverts the claim', async () => {
    const h = build({ failCreate: true, entry: {} });
    await h.service.complete(okBody(), {}).catch(() => undefined);
    expect(h.waitlist.revertClaim).toHaveBeenCalledWith(ENTRY_ID, 'ts1');
    expect(h.waitlist.markRedeemed).not.toHaveBeenCalled();
  });

  describe('AC-20 full wave', () => {
    it('answers queued, stores a pending social entry, creates no account, mails after the response', async () => {
      const h = build({ room: 0 });
      const out = await h.service.complete(okBody(), {});
      expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
      expect(h.waitlist.insertPending).toHaveBeenCalledWith({ email: EMAIL, identityKey: KEY, source: 'social', priority: false });
      expect(h.redeem.createAccountTx).not.toHaveBeenCalled();
      expect(h.store.puts.some((p) => p.kind === 'oauth_code')).toBe(false);
      expect(h.store.has('social_intent', h.pointerId)).toBe(false);
      await h.flush();
      expect(h.supabase.deleteUser).toHaveBeenCalledWith(GOTRUE_ID); // orphan GoTrue user removed after the response
    });
  });

  describe('AC-21 approved entry', () => {
    it('claims it, skips the capacity check, creates the account and marks it redeemed', async () => {
      const h = build({ room: 0, entry: {} });
      const out: any = await h.service.complete(okBody(), {});
      expect(out.outcome).toBe('created');
      expect(h.redeem.createAccountTx.mock.calls[0][0]).toMatchObject({ entryId: ENTRY_ID, claimToken: 'ts1', userId: GOTRUE_ID });
      expect(h.waitlist.markRedeemed).toHaveBeenCalledWith(ENTRY_ID);
      expect(h.events.indexOf('markRedeemed')).toBeGreaterThan(h.events.indexOf('tx:commit'));
      expect(h.waitlist.insertPending).not.toHaveBeenCalled();
    });

    it('a lost claim answers ACCESS_ALREADY_REDEEMED and creates nothing', async () => {
      const h = build({ entry: {}, claim: false });
      expect((await fail(h.service.complete(okBody(), {}))).body.code).toBe('ACCESS_ALREADY_REDEEMED');
      expect(h.redeem.createAccountTx).not.toHaveBeenCalled();
    });
  });

  it('a rejected entry answers queued and changes nothing', async () => {
    const h = build({ entry: { status: 'rejected' } });
    const out = await h.service.complete(okBody(), {});
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    expect(h.waitlist.insertPending).not.toHaveBeenCalled();
    expect(h.redeem.createAccountTx).not.toHaveBeenCalled();
  });

  it('a pending entry with room creates the account and removes the pending entry', async () => {
    const h = build({ entry: { status: 'pending' } });
    const out: any = await h.service.complete(okBody(), {});
    expect(out.outcome).toBe('created');
    expect(h.redeem.createAccountTx.mock.calls[0][0].entryId).toBeUndefined();
    expect(h.waitlist.deletePending).toHaveBeenCalledWith(KEY);
  });

  it('an existing local account answers ACCESS_ALREADY_REDEEMED', async () => {
    const h = build({ existingUser: true });
    expect((await fail(h.service.complete(okBody(), {}))).body.code).toBe('ACCESS_ALREADY_REDEEMED');
    expect(h.redeem.createAccountTx).not.toHaveBeenCalled();
  });

  it('a link-bound intent uses the entry of the link and consumes the link', async () => {
    const h = build({ room: 0, entry: {}, intentExtra: { linkHash: 'lh' } });
    h.store.rows.set('link_access:lh', { kind: 'link_access', userId: ENTRY_ID, payload: undefined });
    const out: any = await h.service.complete(okBody(), {});
    expect(out.outcome).toBe('created');
    expect(h.redeem.createAccountTx.mock.calls[0][0].entryId).toBe(ENTRY_ID);
    expect(h.store.has('link_access', 'lh')).toBe(false);
  });

  it('logs names only: no email, token, code or intent', async () => {
    const lines: string[] = [];
    const spies = (['logInfo', 'logWarn', 'logError'] as const).map((m) =>
      jest.spyOn(LoggerService, m).mockImplementation(((...a: unknown[]) => void lines.push(JSON.stringify(a))) as never),
    );
    const h = build();
    const out: any = await h.service.complete(okBody(), {});
    const h2 = build({ failCreate: true });
    await h2.service.complete(okBody(), {}).catch(() => undefined);
    const text = lines.join('\n');
    for (const secret of [EMAIL, ACCESS, REFRESH, INTENT, out.code, GOTRUE_ID]) expect(text).not.toContain(secret);
    spies.forEach((s) => s.mockRestore());
  });

  it('AC-06: the returned code exchanges into the normal session for the new local user', async () => {
    const h = build();
    const out: any = await h.service.complete(okBody(), {});
    const authentication = { buildLoginResult: jest.fn(async (user: any, session: any) => ({ user: { id: user.id }, accessToken: session.access_token })) };
    const bridge = new OAuthBridgeService(h.store as any, h.supabase, h.prisma, authentication as any, {} as any, {} as any);
    // the store fake keys by kind:id; the real exchange consumes oauth_code
    const result: any = await bridge.exchange(out.code, VERIFIER);
    expect(result).toEqual({ user: { id: GOTRUE_ID }, accessToken: ACCESS });
    expect(h.prisma.user.findUnique).toHaveBeenCalled();
    await expect(bridge.exchange(out.code, VERIFIER)).rejects.toBeInstanceOf(HttpException); // single use
  });
});
