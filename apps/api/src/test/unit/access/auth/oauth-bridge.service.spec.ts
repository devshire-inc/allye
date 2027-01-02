import 'reflect-metadata';
import { createHash, randomBytes } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { THROTTLER_LIMIT, THROTTLER_TTL } from '@nestjs/throttler/dist/throttler.constants';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { authBridgeUnavailable, type BridgeKind } from '../../../../access/auth-bridge/auth-bridge.types.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { OAuthBridgeService, validateRedirect, webOrigin } from '../../../../access/auth/oauth-bridge/oauth-bridge.service.js';
import { OAuthBridgeController } from '../../../../access/auth/oauth-bridge/oauth-bridge.controller.js';
import { OB_STATE_COOKIE, OB_STATE_COOKIE_PATH, readCookie } from '../../../../access/auth/oauth-bridge/cookie.util.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { DisposableDomains } from '../../../../access/gate/disposable-domains.js';
import { QUEUED_MESSAGE, SocialGateService } from '../../../../access/gate/social-gate.service.js';

jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: jest.fn().mockReturnValue('https://app.test.com/') }));
jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => {});

const ISSUER = 'https://api.issuer.test/oauth/v2';
beforeEach(() => {
  process.env.OAUTH_ISSUER_URL = ISSUER;
});
afterAll(() => {
  delete process.env.OAUTH_ISSUER_URL;
});

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const newVerifier = () => randomBytes(32).toString('base64url');
const codeOf = (url: string) => new URL(url).searchParams.get('code') as string;
const errCode = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as HttpException).getResponse() as { code?: string };
  }
  throw new Error('expected rejection');
};

class FakeStore {
  rows = new Map<string, { kind: BridgeKind; userId?: string; payload: any; expiresAt: number }>();
  down = false;
  puts: Array<{ kind: BridgeKind; id: string; payload: any; ttlMs: number }> = [];
  async put(e: any) {
    if (this.down) throw authBridgeUnavailable();
    this.puts.push(e);
    this.rows.set(e.id, { kind: e.kind, userId: e.userId, payload: e.payload, expiresAt: e.ttlMs });
  }
  async consume(kind: BridgeKind, id: string) {
    if (this.down) throw authBridgeUnavailable();
    const row = this.rows.get(id);
    if (!row || row.kind !== kind) return null;
    this.rows.delete(id);
    return { id, kind, userId: row.userId ?? null, payload: row.payload, attempts: 0, expiresAt: new Date() };
  }
  async peek(kind: BridgeKind, id: string) {
    const row = this.rows.get(id);
    if (!row || row.kind !== kind) return null;
    return { id, kind, userId: row.userId ?? null, payload: row.payload ?? null, attempts: 0, expiresAt: new Date() };
  }
  async delete(_kind: BridgeKind, id: string) {
    return this.rows.delete(id);
  }
  hmac(label: string, value: string) {
    return `h(${label},${value})`;
  }
  hit = jest.fn(async () => ({ count: 1, allowed: true }));
  kinds(kind: BridgeKind) {
    return [...this.rows.values()].filter((r) => r.kind === kind).length;
  }
}

interface ProviderWho {
  email: string;
  userId: string;
  user?: any;
  providerToken?: string;
  providerRefreshToken?: string;
}

/** Fake GoTrue: remembers which verifier a client stored, hands out a session only to the matching verifier. */
class FakeSupabase {
  clients = 0;
  sessionsByProviderCode = new Map<string, ProviderWho>();
  issued = new Map<string, string>(); // providerCode -> verifier that must be presented
  amr: any[] = [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) }];
  createPkceClient(storage: any) {
    this.clients++;
    return {
      auth: {
        signInWithOAuth: async ({ provider, options }: any) => {
          const verifier = newVerifier();
          await storage.setItem('ob-code-verifier', verifier);
          return { data: { provider, url: `https://sb.test/authorize?provider=${provider}&redirect_to=${encodeURIComponent(options.redirectTo)}&cc=${challengeOf(verifier)}` }, error: null };
        },
        exchangeCodeForSession: async (code: string) => {
          const verifier = await storage.getItem('ob-code-verifier');
          const who = this.sessionsByProviderCode.get(code);
          if (!who || this.issued.get(code) !== verifier) return { data: { session: null }, error: new Error('bad') };
          return {
            data: {
              session: {
                access_token: `at-${who.userId}`,
                refresh_token: `rt-${who.userId}`,
                ...(who.user ? { user: who.user } : {}),
                ...(who.providerToken ? { provider_token: who.providerToken } : {}),
                ...(who.providerRefreshToken ? { provider_refresh_token: who.providerRefreshToken } : {}),
              },
            },
            error: null,
          };
        },
      },
    };
  }
  /** Provider code for a user, bound to the verifier of the start redirect (read from its `cc`-independent storage is not possible, so tests bind it). */
  grant(code: string, who: ProviderWho, verifier: string) {
    this.sessionsByProviderCode.set(code, who);
    this.emails.set(who.userId, who.email);
    this.issued.set(code, verifier);
  }
  emails = new Map<string, string>(); // userId -> email the validated token reports
  gotrueUsers = new Map<string, string>(); // email -> id
  deleted: string[] = [];
  async findUserIdByEmail(email: string) {
    return this.gotrueUsers.get(email) ?? null;
  }
  async deleteUser(id: string) {
    this.deleted.push(id);
    return true;
  }
  async validateSupabaseTokenAndGetAal(token: string) {
    const userId = token.replace('at-', '');
    return { userId, email: this.emails.get(userId) ?? `${userId}@x.test`, aal: 'aal1', amr: this.amr };
  }
}

const mkUser = (id: string, status = 'active') => ({
  id,
  email: `${id}@x.test`,
  name: id,
  status,
  tenant_users: [{ tenant_id: 't1', status: 'active', tenant: { id: 't1', name: 'T', type: 'x', plan: null, mfa_required: false } }],
  team_members: [],
});

interface BuildOpts {
  room?: number;
  age?: boolean | null;
  entries?: Record<string, any>;
  linkEntry?: { id: string; email: string; status?: string; access_not_expired?: boolean } | null;
}

function build(o: BuildOpts = {}) {
  const store = new FakeStore();
  const supabase = new FakeSupabase();
  const users = new Map<string, any>();
  const prisma = { user: { findUnique: jest.fn(async ({ where }: any) => users.get(where.email) ?? null), findMany: jest.fn(async () => []) } };
  const authentication = { buildLoginResult: jest.fn(async (user: any, session: any) => ({ loggedIn: user.id, session })) };
  const entries: Record<string, any> = { ...(o.entries ?? {}) };
  const repository = {
    findUserByIdentity: jest.fn(async (email: string) => users.get(email) ?? null),
    findEntryByIdentityKey: jest.fn(async (key: string) => entries[key] ?? null),
    insertPending: jest.fn(async (i: any) => {
      if (entries[i.identityKey]) return { inserted: false };
      entries[i.identityKey] = { id: 'e-new', email: i.email, status: 'pending', source: i.source };
      return { inserted: true };
    }),
    findById: jest.fn(async (id: string) => (o.linkEntry && o.linkEntry.id === id ? { status: 'approved', access_not_expired: true, ...o.linkEntry } : null)),
    claimMail: jest.fn(async () => true),
    markMailSent: jest.fn(async () => undefined),
  };
  const capacity = { room: jest.fn(async () => o.room ?? 5) };
  const githubAge = { isOldEnough: jest.fn(async (..._a: unknown[]) => (o.age === undefined ? true : o.age)) };
  const mail = { send: jest.fn(async (..._a: unknown[]) => ({ ok: true })) };
  const deferred: Array<Promise<void>> = [];
  const social = new SocialGateService(
    repository as any,
    capacity as any,
    DisposableDomains.fromList(['mailinator.com']),
    store as any,
    githubAge as any,
    { getCurrentVersions: () => ({ terms: 'T1', privacy: 'P1' }) } as any,
    supabase as any,
    mail as any,
    (task) => {
      deferred.push(task());
    },
  );
  const accessLinks = {
    peekEntryId: jest.fn(async (token: string) => {
      if (token !== 'LINK') throw new HttpException({ statusCode: 410, code: 'LINK_EXPIRED', message: 'x' }, 410);
      return o.linkEntry?.id ?? 'e1';
    }),
  };
  const service = new OAuthBridgeService(store as any, supabase as any, prisma as any, authentication as unknown as AuthenticationService, social, accessLinks as any);
  const addUser = (id: string, status = 'active') => users.set(`${id}@x.test`, mkUser(id, status));
  if (o.linkEntry) store.rows.set(sha('LINK'), { kind: 'link_access', userId: o.linkEntry.id, payload: undefined, expiresAt: 1 });
  return { store, supabase, prisma, authentication, service, social, addUser, repository, capacity, githubAge, mail, accessLinks, entries, flush: () => Promise.all(deferred) };
}

/** Runs start and returns the state id (the cookie value) and the verifier Supabase stored for it. */
async function startFlow(h: ReturnType<typeof build>, over: Record<string, unknown> = {}) {
  const clientVerifier = newVerifier();
  const out = await h.service.start({
    provider: 'google',
    codeChallenge: challengeOf(clientVerifier),
    target: 'web',
    ...over,
  });
  const record = (h.store.rows.get(sha(out.stateId)) as any).payload;
  return { ...out, clientVerifier, supabaseVerifier: record.verifier as string };
}

describe('redirect and target allow-list (AC-12, BR-06)', () => {
  it.each([
    '//evil.com', '/\\evil.com', 'https://evil.com', 'https://app.test.com/x', '/%2F%2Fevil.com', '/%5Cevil.com',
    'javascript:alert(1)', 'evil', '/a@b', '/a:b', '/x#frag', '/%E0%A4%A', '/ok\n', '/a b', '/a%20b', 'http://app.test.com.evil.com/',
  ])('rejects %j', (value) => {
    expect(() => validateRedirect(value)).toThrow(HttpException);
    try {
      validateRedirect(value);
    } catch (e) {
      expect(((e as HttpException).getResponse() as any).code).toBe('OAUTH_REDIRECT_NOT_ALLOWED');
      expect((e as HttpException).getStatus()).toBe(400);
    }
  });
  it.each(['/', '/projects/ALY-1?tab=specs&x=1', '/auth/callback', '/a%2Fb'])('accepts %j', (value) => {
    expect(validateRedirect(value)).toBe(value);
  });
  it('absent redirect falls back to /auth/callback', () => {
    expect(validateRedirect(undefined)).toBe('/auth/callback');
  });
  it('start rejects an unknown target, a bad redirect and creates no state', async () => {
    const h = build();
    for (const over of [{ target: 'ios' }, { target: undefined }, { redirect: '//evil.com' }, { target: 'web', redirect: 'https://evil.com' }]) {
      expect(await errCode(startFlow(h, over))).toMatchObject({ code: 'OAUTH_REDIRECT_NOT_ALLOWED' });
    }
    expect(h.store.puts).toHaveLength(0);
  });
  it('start rejects a malformed code_challenge and an unsupported provider with 400', async () => {
    const h = build();
    await expect(startFlow(h, { codeChallenge: 'short' })).rejects.toMatchObject({ status: 400 });
    await expect(startFlow(h, { codeChallenge: undefined })).rejects.toMatchObject({ status: 400 });
    await expect(startFlow(h, { provider: 'facebook' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('callback base comes from OAUTH_ISSUER_URL only', () => {
  it('ignores a hostile Host, X-Forwarded-Host and protocol (the controller no longer takes the request)', async () => {
    const h = build();
    const controller = new OAuthBridgeController(h.service);
    const r: any = { cookie: jest.fn(), redirect: jest.fn() };
    await (controller.start as any)('google', challengeOf(newVerifier()), 'web', undefined, r, {
      protocol: 'http',
      get: () => 'evil.example',
      headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' },
    });
    const url = new URL(r.redirect.mock.calls[0][1]);
    expect(url.searchParams.get('redirect_to')).toBe('https://api.issuer.test/api/auth/oauth/callback');
    expect(r.redirect.mock.calls[0][1]).not.toContain('evil');
  });
  it.each([undefined, '', 'not a url', 'ftp://api.test/oauth/v2', 'http://api.test/oauth/v2', 'https://u:p@api.test/oauth/v2'])(
    'issuer %j fails closed with 503, no redirect and no state record',
    async (value) => {
      if (value === undefined) delete process.env.OAUTH_ISSUER_URL;
      else process.env.OAUTH_ISSUER_URL = value;
      const h = build();
      await expect(startFlow(h)).rejects.toMatchObject({ status: 503 });
      expect(await errCode(startFlow(h))).toMatchObject({ code: 'OAUTH_UNAVAILABLE' });
      expect(h.store.puts).toHaveLength(0);
      expect(h.supabase.clients).toBe(0);
    },
  );
  it('allows http only on loopback', async () => {
    process.env.OAUTH_ISSUER_URL = 'http://localhost:3001/oauth/v2';
    const f = await startFlow(build());
    expect(new URL(f.providerUrl).searchParams.get('redirect_to')).toBe('http://localhost:3001/api/auth/oauth/callback');
  });
  it('no separate public-base env var is read by the slice', () => {
    const fs = require('node:fs');
    for (const f of ['oauth-bridge.service.ts', 'oauth-bridge.controller.ts']) {
      expect(fs.readFileSync(`${__dirname}/../../../../access/auth/oauth-bridge/${f}`, 'utf8')).not.toMatch(/process\.env|req\.get\(|x-forwarded/i);
    }
  });
});

describe('start', () => {
  it('stores the record keyed by sha256(state id) with the sealed-by-store payload, and never puts the state id in redirect_to', async () => {
    const h = build();
    const f = await startFlow(h, { target: 'desktop', redirect: '/projects' });
    const put = h.store.puts[0];
    expect(put.kind).toBe('oauth_state');
    expect(put.id).toBe(sha(f.stateId));
    expect(put.payload).toMatchObject({ target: 'desktop', redirect: '/projects', challenge: challengeOf(f.clientVerifier) });
    expect(put.payload.verifier).toBe(f.supabaseVerifier);
    expect(f.providerUrl).not.toContain(f.stateId);
    expect(new URL(f.providerUrl).searchParams.get('redirect_to')).toBe('https://api.issuer.test/api/auth/oauth/callback');
  });
  it('uses a new Supabase client per flow, never shared', async () => {
    const h = build();
    await startFlow(h);
    await startFlow(h);
    expect(h.supabase.clients).toBe(2);
  });
  it('a store failure fails closed with 503', async () => {
    const h = build();
    h.store.down = true;
    await expect(startFlow(h)).rejects.toMatchObject({ status: 503 });
  });
});

async function finishCallback(h: ReturnType<typeof build>, f: Awaited<ReturnType<typeof startFlow>>, who: { email: string; userId: string }, providerCode = `pc-${who.userId}`) {
  h.supabase.grant(providerCode, who, f.supabaseVerifier);
  return (await h.service.callback(f.stateId, providerCode)) as string;
}

describe('callback (AC-12, AC-14, AC-25, BR-05)', () => {
  it('web: redirects to the exact origin + redirect with only ?code=', async () => {
    const h = build();
    h.addUser('u1');
    const f = await startFlow(h, { redirect: '/projects?tab=a' });
    const url = await finishCallback(h, f, { email: 'u1@x.test', userId: 'u1' });
    const u = new URL(url);
    expect(u.origin).toBe('https://app.test.com');
    expect(u.pathname).toBe('/projects');
    expect([...u.searchParams.keys()]).toEqual(['code']);
    expect(url).not.toMatch(/at-u1|rt-u1|access_token|refresh_token/);
  });
  it('desktop: redirects to allye://auth/callback?code= and nothing else', async () => {
    const h = build();
    const f = await startFlow(h, { target: 'desktop' });
    const url = await finishCallback(h, f, { email: 'u1@x.test', userId: 'u1' });
    expect(url).toMatch(/^allye:\/\/auth\/callback\?code=[A-Za-z0-9_-]{43}$/);
  });
  it('the one-time code is stored as sha256(code) with a 60 s TTL and no API session', async () => {
    const h = build();
    const f = await startFlow(h);
    const code = codeOf(await finishCallback(h, f, { email: 'u1@x.test', userId: 'u1' }));
    const put = h.store.puts.find((p) => p.kind === 'oauth_code')!;
    expect(put.id).toBe(sha(code));
    expect(put.ttlMs).toBe(60000);
    expect(JSON.stringify(put.payload)).not.toContain('accessToken');
  });
  it.each([['without a cookie', undefined], ['with a mismatched cookie', randomBytes(32).toString('base64url')], ['with a malformed cookie', 'x']])(
    'desktop callback %s is sign_in_failed and creates no code (AC-25)',
    async (_n, cookie) => {
      const h = build();
      const f = await startFlow(h, { target: 'desktop' });
      h.supabase.grant('pc', { email: 'u1@x.test', userId: 'u1' }, f.supabaseVerifier);
      expect(await h.service.callback(cookie as string | undefined, 'pc')).toEqual({ ok: false, reason: 'sign_in_failed' });
      expect(h.store.kinds('oauth_code')).toBe(0);
      expect(h.store.puts.filter((p) => p.kind === 'oauth_code')).toHaveLength(0);
    },
  );
  it('the state record is single use: a replayed cookie fails', async () => {
    const h = build();
    const f = await startFlow(h);
    await finishCallback(h, f, { email: 'u1@x.test', userId: 'u1' });
    expect(await h.service.callback(f.stateId, 'pc-u1')).toEqual({ ok: false, reason: 'sign_in_failed' });
  });
  it('a provider code that Supabase refuses (wrong verifier, no code) is sign_in_failed with no code created', async () => {
    const h = build();
    const f = await startFlow(h);
    h.supabase.grant('pc', { email: 'u1@x.test', userId: 'u1' }, 'another-verifier');
    expect(await h.service.callback(f.stateId, 'pc')).toEqual({ ok: false, reason: 'sign_in_failed' });
    const g = await startFlow(h);
    expect(await h.service.callback(g.stateId, undefined)).toEqual({ ok: false, reason: 'sign_in_failed' });
    expect(h.store.kinds('oauth_code')).toBe(0);
  });
  it('weak evidence (no oauth/password amr) is refused with no code', async () => {
    const h = build();
    h.supabase.amr = [{ method: 'otp', timestamp: Math.floor(Date.now() / 1000) }];
    const f = await startFlow(h);
    h.supabase.grant('pc', { email: 'u1@x.test', userId: 'u1' }, f.supabaseVerifier);
    expect(await h.service.callback(f.stateId, 'pc')).toEqual({ ok: false, reason: 'sign_in_failed' });
    expect(h.store.kinds('oauth_code')).toBe(0);
  });
  it.each([['empty', ''], ['oversized', 'x'.repeat(2049)], ['not a string', 42]])('a %s provider code is sign_in_failed', async (_n, bad) => {
    const h = build();
    const f = await startFlow(h);
    expect(await h.service.callback(f.stateId, bad)).toEqual({ ok: false, reason: 'sign_in_failed' });
  });

  describe('failure reason classification (ALY-251 AC-01, AC-02, AC-05, BR-02, BR-03)', () => {
    const swapExchange = (h: ReturnType<typeof build>, fn: () => Promise<unknown>) => {
      const original = h.supabase.createPkceClient.bind(h.supabase);
      h.supabase.createPkceClient = ((storage: any) => {
        const client = original(storage) as any;
        client.auth.exchangeCodeForSession = fn;
        return client;
      }) as any;
    };
    const closed = { ok: false, reason: 'signup_closed' };
    const failed = { ok: false, reason: 'sign_in_failed' };

    it('query error_code=signup_disabled with no code is signup_closed, and the state is still consumed', async () => {
      const h = build();
      const f = await startFlow(h);
      expect(await h.service.callback(f.stateId, undefined, 'signup_disabled')).toEqual(closed);
      expect(h.store.rows.has(sha(f.stateId))).toBe(false);
    });
    it('query error_code=signup_disabled is signup_closed even when the cookie is missing', async () => {
      const h = build();
      expect(await h.service.callback(undefined, undefined, 'signup_disabled')).toEqual(closed);
    });
    it.each(['access_denied', 'server_error', 'SIGNUP_DISABLED', ''])('any other query error_code (%j) is sign_in_failed', async (errorCode) => {
      const h = build();
      const f = await startFlow(h);
      expect(await h.service.callback(f.stateId, undefined, errorCode)).toEqual(failed);
    });
    it('a non-string error_code is sign_in_failed; absent it the flow continues as today', async () => {
      const h = build();
      const f = await startFlow(h);
      expect(await finishCallback(h, f, { email: 'u1@x.test', userId: 'u1' })).toMatch(/^https:\/\/app\.test\.com\//);
      const g = await startFlow(h);
      expect(await h.service.callback(g.stateId, undefined, ['signup_disabled'] as unknown as string)).toEqual(failed);
    });
    it('exchange error with code signup_disabled is signup_closed', async () => {
      const h = build();
      const f = await startFlow(h);
      swapExchange(h, async () => ({ data: { session: null }, error: Object.assign(new Error('Signups not allowed for this instance'), { code: 'signup_disabled', status: 422 }) }));
      expect(await h.service.callback(f.stateId, 'pc')).toEqual(closed);
    });
    it('exchange error with status 422 and no code is signup_closed', async () => {
      const h = build();
      const f = await startFlow(h);
      swapExchange(h, async () => ({ data: { session: null }, error: Object.assign(new Error('x'), { status: 422 }) }));
      expect(await h.service.callback(f.stateId, 'pc')).toEqual(closed);
    });
    it.each([
      ['another 422 code', { code: 'validation_failed', status: 422 }],
      ['a 400', { code: 'bad_code_verifier', status: 400 }],
      ['a 500', { status: 500 }],
      ['no code or status', {}],
    ])('exchange error with %s is sign_in_failed', async (_n, extra) => {
      const h = build();
      const f = await startFlow(h);
      swapExchange(h, async () => ({ data: { session: null }, error: Object.assign(new Error('boom'), extra) }));
      expect(await h.service.callback(f.stateId, 'pc')).toEqual(failed);
    });
    it('an exchange that throws is sign_in_failed', async () => {
      const h = build();
      const f = await startFlow(h);
      swapExchange(h, async () => {
        throw new Error('network down');
      });
      expect(await h.service.callback(f.stateId, 'pc')).toEqual(failed);
    });
    it('no session in the exchange result is sign_in_failed', async () => {
      const h = build();
      const f = await startFlow(h);
      swapExchange(h, async () => ({ data: { session: { access_token: 'a' } }, error: null }));
      expect(await h.service.callback(f.stateId, 'pc')).toEqual(failed);
    });
    it('the result and the logs carry no provider text, code, state or error_description (BR-02, BR-03)', async () => {
      const warn = LoggerService.logWarn as jest.Mock;
      warn.mockClear();
      const h = build();
      const f = await startFlow(h);
      swapExchange(h, async () => ({
        data: { session: null },
        error: Object.assign(new Error('PROVIDER-SECRET-TEXT'), { code: 'signup_disabled', status: 422, error_description: 'PROVIDER-SECRET-TEXT' }),
      }));
      const result = await h.service.callback(f.stateId, 'pc-secret-code', 'signup_disabled');
      const again = await startFlow(h);
      const second = await h.service.callback(again.stateId, 'pc-secret-code');
      const dump = JSON.stringify([result, second, warn.mock.calls]);
      expect(dump).not.toMatch(/PROVIDER-SECRET-TEXT|pc-secret-code|Signups not allowed/);
      expect(dump).not.toContain(f.stateId);
      expect(Object.keys(result as object).sort()).toEqual(['ok', 'reason']);
      for (const call of warn.mock.calls) {
        expect(Object.keys((call[1] as any).data).sort()).toEqual(['event', 'op', 'reason']);
      }
    });
    it('a down store is still 503 even with an error_code (503 untouched)', async () => {
      const h = build();
      const f = await startFlow(h);
      h.store.down = true;
      await expect(h.service.callback(f.stateId, 'pc', 'signup_disabled')).rejects.toMatchObject({ status: 503 });
    });
  });
  it('a store failure at the callback is 503', async () => {
    const h = build();
    const f = await startFlow(h);
    h.store.down = true;
    await expect(h.service.callback(f.stateId, 'pc')).rejects.toMatchObject({ status: 503 });
  });
});

describe('exchange (AC-13)', () => {
  async function codeFor(h: ReturnType<typeof build>, id: string, over: Record<string, unknown> = {}) {
    h.addUser(id);
    const f = await startFlow(h, over);
    const code = codeOf(await finishCallback(h, f, { email: `${id}@x.test`, userId: id }));
    return { code, verifier: f.clientVerifier };
  }

  it('returns the buildLoginResult payload for the right verifier and mints nothing before', async () => {
    const h = build();
    const { code, verifier } = await codeFor(h, 'u1');
    expect(h.authentication.buildLoginResult).not.toHaveBeenCalled();
    const out = await h.service.exchange(code, verifier, 'corr');
    expect(out).toEqual({ loggedIn: 'u1', session: { access_token: 'at-u1', refresh_token: 'rt-u1' } });
    // The sign-in time is the callback's, not the exchange's
    expect(h.authentication.buildLoginResult).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), expect.anything(), 'corr', expect.any(Number), undefined, undefined);
  });
  it('hands the invite link to the sign-in, which answers with a pass when no organization is open (ALY-332 AC-18)', async () => {
    const h = build();
    const { code, verifier } = await codeFor(h, 'u1');
    h.authentication.buildLoginResult.mockResolvedValueOnce({ joinPass: 'P' } as never);

    await expect(h.service.exchange(code, verifier, 'corr', 'LT')).resolves.toEqual({ joinPass: 'P' });

    expect(h.authentication.buildLoginResult.mock.calls[0].slice(2)).toEqual(['corr', expect.any(Number), 'LT']);
  });
  it('a wrong verifier burns the code; the right one then fails too', async () => {
    const h = build();
    const { code, verifier } = await codeFor(h, 'u1');
    expect(await errCode(h.service.exchange(code, newVerifier()))).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
    expect(await errCode(h.service.exchange(code, verifier))).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
    expect(h.authentication.buildLoginResult).not.toHaveBeenCalled();
  });
  it('a second use fails with OAUTH_CODE_INVALID', async () => {
    const h = build();
    const { code, verifier } = await codeFor(h, 'u1');
    await h.service.exchange(code, verifier);
    expect(await errCode(h.service.exchange(code, verifier))).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
  });
  it('malformed code or verifier is OAUTH_CODE_INVALID', async () => {
    const h = build();
    expect(await errCode(h.service.exchange('x', newVerifier()))).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
    expect(await errCode(h.service.exchange(undefined, undefined))).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
    const { code } = await codeFor(h, 'u1');
    expect(await errCode(h.service.exchange(code, 'short'))).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
  });
  it('two users with concurrent flows never affect each other', async () => {
    const h = build();
    h.addUser('ua');
    h.addUser('ub');
    const fa = await startFlow(h);
    const fb = await startFlow(h);
    const [ub, ua] = await Promise.all([
      finishCallback(h, fb, { email: 'ub@x.test', userId: 'ub' }),
      finishCallback(h, fa, { email: 'ua@x.test', userId: 'ua' }),
    ]);
    expect(h.supabase.clients).toBe(4); // one client per start and per callback
    const [ra, rb] = await Promise.all([h.service.exchange(codeOf(ua), fa.clientVerifier), h.service.exchange(codeOf(ub), fb.clientVerifier)]);
    expect((ra as any).loggedIn).toBe('ua');
    expect((rb as any).loggedIn).toBe('ub');
    expect((ra as any).session.access_token).toBe('at-ua');
    expect((rb as any).session.access_token).toBe('at-ub');
  });
  it("one user's verifier cannot redeem another user's code, and the failed attempt burns only that code", async () => {
    const h = build();
    h.addUser('ua');
    h.addUser('ub');
    const fa = await startFlow(h);
    const fb = await startFlow(h);
    const ua = await finishCallback(h, fa, { email: 'ua@x.test', userId: 'ua' });
    const ub = await finishCallback(h, fb, { email: 'ub@x.test', userId: 'ub' });
    expect(await errCode(h.service.exchange(codeOf(ub), fa.clientVerifier))).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
    expect(((await h.service.exchange(codeOf(ua), fa.clientVerifier)) as any).loggedIn).toBe('ua');
  });
  it('a challenge of another length is unequal, not an exception (equal-length buffers are compared in constant time)', async () => {
    const h = build();
    const { code } = await codeFor(h, 'u2');
    expect(await errCode(h.service.exchange(code, 'a'.repeat(44)))).toMatchObject({ code: 'OAUTH_CODE_INVALID' });
  });
  it('an inactive user is 401 and a store failure is 503', async () => {
    const h = build();
    const { code, verifier } = await codeFor(h, 'u1');
    h.prisma.user.findUnique.mockResolvedValueOnce(mkUser('u1', 'inactive') as any);
    await expect(h.service.exchange(code, verifier)).rejects.toMatchObject({ status: 401 });
    const { code: c2, verifier: v2 } = await codeFor(h, 'u2');
    h.store.down = true;
    await expect(h.service.exchange(c2, v2)).rejects.toMatchObject({ status: 503 });
  });
  it('an unexpected failure is a generic 500 that logs op and status only', async () => {
    const h = build();
    const { code, verifier } = await codeFor(h, 'u1');
    h.authentication.buildLoginResult.mockRejectedValueOnce(new Error('boom a@b.c secret'));
    const warn = LoggerService.logWarn as jest.Mock;
    warn.mockClear();
    await expect(h.service.exchange(code, verifier)).rejects.toMatchObject({ status: 500 });
    expect(JSON.stringify(warn.mock.calls)).toBe(JSON.stringify([['oauth_bridge_failure', { data: { event: 'oauth_bridge_failure', op: 'exchange', status: 500 } }]]));
  });
});

describe('exchange reuses the login payload, MFA branch included', () => {
  it('returns the MFA challenge with an mfaTicket exactly as buildLoginResult does', async () => {
    const h = build();
    h.addUser('u1');
    const tickets = { issue: jest.fn(async () => 'ticket-1') };
    const real = Object.create(AuthenticationService.prototype) as any;
    real.supabaseService = { listMfaFactors: async () => ({ factors: [{ factor_type: 'totp', status: 'verified' }] }) };
    real.mfaTickets = tickets;
    real.config = { get: () => 'false' };
    const service = new OAuthBridgeService(h.store as any, h.supabase as any, { user: h.prisma.user } as any, real, h.social, h.accessLinks as any);
    const f = await startFlow({ ...h, service } as any);
    h.supabase.grant('pc', { email: 'u1@x.test', userId: 'u1' }, f.supabaseVerifier);
    const code = codeOf((await service.callback(f.stateId, 'pc')) as string);
    const out: any = await service.exchange(code, f.clientVerifier);
    expect(out).toMatchObject({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket-1' });
    expect(tickets.issue).toHaveBeenCalledWith({ userId: 'u1', purpose: 'login_mfa', session: { accessToken: 'at-u1', refreshToken: 'rt-u1' } });
    expect(out.accessToken).toBeUndefined();
  });
});

describe('exchange of a person deactivated in one organization (ALY-305 AC-14)', () => {
  it('signs in to the active organization with its teams only', async () => {
    const h = build();
    const membership = (id: string, status: string) => ({
      tenant_id: id,
      status,
      tenant: { id, name: id, type: 'x', status: 'active', plan: null, mfa_required: status !== 'active' },
    });
    const teamIn = (id: string) => ({ role: 'member', team: { id: `team-${id}`, name: id, prefix: id, tenant_id: id } });
    h.addUser('u1');
    h.prisma.user.findUnique.mockResolvedValue({
      ...mkUser('u1'),
      tenant_users: [membership('org-deactivated', 'suspended'), membership('org-active', 'active')],
      team_members: [teamIn('org-deactivated'), teamIn('org-active')],
    } as any);
    const real = Object.create(AuthenticationService.prototype) as any;
    real.supabaseService = { listMfaFactors: async () => ({ factors: [] }) };
    real.jwtService = { sign: async () => 'access', signRefreshToken: async () => 'refresh' };
    real.prisma = { user: { update: async () => ({}) } };
    real.permissionsService = { getPermissionsAsStrings: async () => [] };
    const service = new OAuthBridgeService(h.store as any, h.supabase as any, { user: h.prisma.user } as any, real, h.social, h.accessLinks as any);
    const f = await startFlow({ ...h, service } as any);
    h.supabase.grant('pc', { email: 'u1@x.test', userId: 'u1' }, f.supabaseVerifier);
    const code = codeOf((await service.callback(f.stateId, 'pc')) as string);

    const out: any = await service.exchange(code, f.clientVerifier);

    expect(out.tenant.id).toBe('org-active');
    expect(out.teams.map((t: any) => t.id)).toEqual(['team-org-active']);
  });
});

describe('cookie helpers and controller', () => {
  it('readCookie returns a single value and treats absent or duplicate as missing', () => {
    expect(readCookie('a=1; __Host-ob_state=xyz; b=2', OB_STATE_COOKIE)).toBe('xyz');
    expect(readCookie(undefined, OB_STATE_COOKIE)).toBeUndefined();
    expect(readCookie('__Host-ob_state=a; __Host-ob_state=b', OB_STATE_COOKIE)).toBeUndefined();
    expect(readCookie('x__Host-ob_state=a', OB_STATE_COOKIE)).toBeUndefined();
  });

  const res = () => {
    const r: any = { cookie: jest.fn(), clearCookie: jest.fn(), redirect: jest.fn() };
    return r;
  };

  it.each(['web', 'desktop'])('start sets the HttpOnly Secure SameSite=Lax ob_state cookie and 302s to the provider (%s)', async (target) => {
    const h = build();
    const controller = new OAuthBridgeController(h.service);
    const r = res();
    await controller.start('google', challengeOf(newVerifier()), target, undefined, r);
    const [name, value, options] = r.cookie.mock.calls[0];
    expect(name).toBe('__Host-ob_state');
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(options).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: OB_STATE_COOKIE_PATH });
    expect(r.redirect).toHaveBeenCalledWith(302, expect.stringContaining('https://sb.test/authorize'));
  });

  it('callback reads the cookie only (never the query), 302 on success, and clears the cookie on both paths', async () => {
    const h = build();
    const controller = new OAuthBridgeController(h.service);
    const f = await startFlow(h, { target: 'desktop' });
    h.supabase.grant('pc', { email: 'u1@x.test', userId: 'u1' }, f.supabaseVerifier);
    const bad = res();
    await controller.callback('pc', { headers: {}, query: { state: f.stateId } } as any, bad);
    expect(bad.clearCookie).toHaveBeenCalledWith('__Host-ob_state', expect.objectContaining({ path: OB_STATE_COOKIE_PATH }));
    expect(bad.redirect).toHaveBeenCalledWith(303, `${webOrigin()}/hq/login?reason=sign_in_failed`);
    const ok = res();
    await controller.callback('pc', { headers: { cookie: `__Host-ob_state=${f.stateId}` } } as any, ok);
    expect(ok.redirect).toHaveBeenCalledWith(302, expect.stringMatching(/^allye:\/\/auth\/callback\?code=/));
    expect(ok.clearCookie).toHaveBeenCalled();
  });

  it('callback failure is a 303 to /hq/login with only the allow-listed reason (AC-02, AC-04)', async () => {
    const h = build();
    const controller = new OAuthBridgeController(h.service);
    const f = await startFlow(h, { target: 'web' });
    const r = res();
    await controller.callback(undefined, { headers: { cookie: `__Host-ob_state=${f.stateId}` }, query: { error: 'access_denied', error_description: 'Secret provider text' } } as any, r);
    const [status, location] = r.redirect.mock.calls[0];
    expect(status).toBe(303);
    expect(location).toBe(`${webOrigin()}/hq/login?reason=sign_in_failed`);
    expect(location).not.toMatch(/provider|Secret|access_denied/i);
    expect(r.clearCookie).toHaveBeenCalled();
  });

  it('callback with query error_code=signup_disabled is a 303 to reason=signup_closed (AC-01)', async () => {
    const h = build();
    const controller = new OAuthBridgeController(h.service);
    const f = await startFlow(h, { target: 'web' });
    const r = res();
    await controller.callback(undefined, { headers: { cookie: `__Host-ob_state=${f.stateId}` } } as any, r, 'signup_disabled');
    expect(r.redirect).toHaveBeenCalledWith(303, `${webOrigin()}/hq/login?reason=signup_closed`);
    expect(r.clearCookie).toHaveBeenCalled();
  });

  it('throttle metadata: start 20, callback 30, exchange 10 per minute', () => {
    const proto = OAuthBridgeController.prototype as any;
    const meta = (fn: string) => [Reflect.getMetadata(THROTTLER_LIMIT + 'default', proto[fn]), Reflect.getMetadata(THROTTLER_TTL + 'default', proto[fn])];
    expect(meta('start')).toEqual([20, 60000]);
    expect(meta('callback')).toEqual([30, 60000]);
    expect(meta('exchange')).toEqual([10, 60000]);
  });
});

describe('constant-time store helper', () => {
  it('AuthBridgeStore.sha256 is the id function used for state and code', () => {
    expect(AuthBridgeStore.sha256('a')).toBe(sha('a'));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// ALY-247.3: social gate in callback and exchange
// ---------------------------------------------------------------------------------------------------------------

const PROVIDER_TOKEN = 'gho_PROVIDER_ACCESS_TOKEN_SECRET';
const PROVIDER_REFRESH = 'ghr_PROVIDER_REFRESH_TOKEN_SECRET';

const gotrueUser = (provider: 'google' | 'github', email: string, over: Record<string, unknown> = {}) => ({
  id: 'gt-new',
  created_at: new Date(Date.now() + 1000).toISOString(),
  app_metadata: { provider, providers: [provider] },
  user_metadata: { full_name: 'Jane Doe' },
  identities: [{ provider, id: '4242', identity_data: { email, email_verified: true, provider_id: '4242' } }],
  ...over,
});

async function socialExchange(
  h: ReturnType<typeof build>,
  who: { email: string; userId?: string; user?: any; providerToken?: string; providerRefreshToken?: string },
  startOver: Record<string, unknown> = {},
) {
  const f = await startFlow(h, startOver);
  const w = { userId: 'gt-new', providerToken: PROVIDER_TOKEN, providerRefreshToken: PROVIDER_REFRESH, ...who };
  h.supabase.grant('pc-social', w, f.supabaseVerifier);
  const code = codeOf((await h.service.callback(f.stateId, 'pc-social')) as string);
  return { f, code, out: (await h.service.exchange(code, f.clientVerifier)) as any };
}

describe('social gate (ALY-247.3)', () => {
  const ghUser = (email = 'jane@corp.test') => gotrueUser('github', email);

  it('AC-01: unknown verified old github account with room gets terms_required and no local rows or login', async () => {
    const h = build({ age: true });
    const { out } = await socialExchange(h, { email: 'jane@corp.test', user: ghUser() });
    expect(out).toMatchObject({ outcome: 'terms_required', email: 'jane@corp.test', name: 'Jane Doe', termsVersion: 'T1', privacyVersion: 'P1' });
    expect(h.githubAge.isOldEnough).toHaveBeenCalledWith({ providerToken: PROVIDER_TOKEN, identityProviderId: '4242' });
    expect(h.authentication.buildLoginResult).not.toHaveBeenCalled();
    expect(h.store.puts.some((p) => p.kind === 'social_intent')).toBe(true);
    expect(h.repository.insertPending).not.toHaveBeenCalled();
  });

  it('AC-03: unknown google account with a verified non-disposable email gets terms_required', async () => {
    const h = build();
    const { out } = await socialExchange(h, { email: 'jane@corp.test', user: gotrueUser('google', 'jane@corp.test') });
    expect(out.outcome).toBe('terms_required');
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
  });

  it('AC-02: new github account on a disposable domain is queued with one pending social entry and one mail', async () => {
    const h = build({ age: false });
    const { out } = await socialExchange(h, { email: 'jane@mailinator.com', user: ghUser('jane@mailinator.com') });
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    expect(h.repository.insertPending).toHaveBeenCalledWith(expect.objectContaining({ source: 'social', identityKey: 'jane@mailinator.com' }));
    await h.flush();
    expect(h.mail.send).toHaveBeenCalledTimes(1);
  });

  it('AC-02: a full wave queues', async () => {
    const h = build({ room: 0 });
    const { out } = await socialExchange(h, { email: 'jane@corp.test', user: gotrueUser('google', 'jane@corp.test') });
    expect(out.outcome).toBe('queued');
    expect(h.repository.insertPending).toHaveBeenCalledTimes(1);
  });

  it('AC-04: an unverified provider email is queued, stores nothing, sends nothing', async () => {
    const h = build();
    const user = gotrueUser('google', 'jane@corp.test', {
      identities: [{ provider: 'google', id: '1', identity_data: { email: 'jane@corp.test', email_verified: false } }],
    });
    const { out } = await socialExchange(h, { email: 'jane@corp.test', user });
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    expect(h.repository.insertPending).not.toHaveBeenCalled();
    expect(h.store.puts.some((p) => p.kind === 'social_intent')).toBe(false);
    await h.flush();
    expect(h.mail.send).not.toHaveBeenCalled();
  });

  it('a provider that is not google or github is queued', async () => {
    const h = build();
    const user = gotrueUser('google', 'jane@corp.test', { app_metadata: { provider: 'facebook' } });
    const { out } = await socialExchange(h, { email: 'jane@corp.test', user });
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
  });

  it('BR-07: queued outcomes have an identical shape whatever the reason', async () => {
    const reasons: Array<[BuildOpts, string, any]> = [
      [{ room: 0 }, 'jane@corp.test', gotrueUser('google', 'jane@corp.test')],
      [{}, 'jane@mailinator.com', gotrueUser('google', 'jane@mailinator.com')],
      [{}, 'jane@corp.test', gotrueUser('google', 'jane@corp.test', { identities: [{ provider: 'google', id: '1', identity_data: { email: 'jane@corp.test', email_verified: false } }] })],
      [{ entries: { 'jane@corp.test': { id: 'e', email: 'jane@corp.test', status: 'rejected', access_not_expired: false } } }, 'jane@corp.test', gotrueUser('google', 'jane@corp.test')],
    ];
    const outs: any[] = [];
    for (const [opts, email, user] of reasons) outs.push((await socialExchange(build(opts), { email, user })).out);
    for (const o of outs) expect(o).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
  });

  it('ALY-247.5 AC-11: a queued first attempt deletes the callback session GoTrue user (its own id), body unchanged', async () => {
    const h = build({ room: 0 });
    const { out } = await socialExchange(h, { email: 'jane@corp.test', userId: 'gt-session-1', user: gotrueUser('google', 'jane@corp.test', { id: 'gt-session-1' }) });
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    await h.flush();
    expect(h.supabase.deleted).toEqual(['gt-session-1']);
  });

  it('ALY-247.5: an admitted exchange keeps its GoTrue user', async () => {
    const h = build();
    const { out } = await socialExchange(h, { email: 'jane@corp.test', userId: 'gt-session-2', user: gotrueUser('google', 'jane@corp.test', { id: 'gt-session-2' }) });
    expect(out.outcome).toBe('terms_required');
    await h.flush();
    expect(h.supabase.deleted).toEqual([]);
  });

  it('AC-09: an existing active user gets the same session response, no age lookup, no intent', async () => {
    const h = build();
    h.addUser('u1');
    const { out } = await socialExchange(h, { email: 'u1@x.test', userId: 'u1', user: gotrueUser('github', 'u1@x.test', { id: 'u1' }) });
    expect(out).toEqual({ loggedIn: 'u1', session: { access_token: 'at-u1', refresh_token: 'rt-u1' } });
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
    expect(h.store.puts.some((p) => p.kind === 'social_intent')).toBe(false);
  });

  it('AC-21: an approved unexpired entry is admitted without a cap check; a rejected one is queued and unchanged', async () => {
    const approved = build({ room: 0, entries: { 'jane@mailinator.com': { id: 'e1', email: 'jane@mailinator.com', status: 'approved', access_not_expired: true } } });
    const a = await socialExchange(approved, { email: 'jane@mailinator.com', user: gotrueUser('google', 'jane@mailinator.com') });
    expect(a.out.outcome).toBe('terms_required');
    expect(approved.capacity.room).not.toHaveBeenCalled();
    const rejected = build({ entries: { 'jane@corp.test': { id: 'e2', email: 'jane@corp.test', status: 'rejected', access_not_expired: false } } });
    const r = await socialExchange(rejected, { email: 'jane@corp.test', user: gotrueUser('google', 'jane@corp.test') });
    expect(r.out.outcome).toBe('queued');
    expect(rejected.repository.insertPending).not.toHaveBeenCalled();
    expect(rejected.repository.claimMail).not.toHaveBeenCalled();
  });

  it('AC-25 / BR-14: a GoTrue user this callback did not create is deleted by its looked-up id and never adopted', async () => {
    const h = build();
    h.supabase.gotrueUsers.set('jane@corp.test', 'gt-looked-up');
    const user = gotrueUser('google', 'jane@corp.test', {
      id: 'gt-from-session',
      created_at: '2020-01-01T00:00:00.000Z',
      identities: [
        { provider: 'google', id: '1', identity_data: { email: 'jane@corp.test', email_verified: true } },
        { provider: 'email', id: '2', identity_data: { email: 'jane@corp.test' } },
      ],
    });
    const { out } = await socialExchange(h, { email: 'jane@corp.test', user });
    expect(out).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    expect(h.supabase.deleted).toEqual(['gt-looked-up']);
    expect(h.store.puts.some((p) => p.kind === 'social_intent')).toBe(false);
    expect(h.repository.insertPending).toHaveBeenCalledTimes(1); // the retry still owes the pending entry
  });

  it('AC-18 / BR-04: no stored record holds a provider token, and only the flags are stored besides the existing fields', async () => {
    const h = build({ age: true });
    await socialExchange(h, { email: 'jane@corp.test', user: ghUser() });
    const all = JSON.stringify(h.store.puts);
    expect(all).not.toContain(PROVIDER_TOKEN);
    expect(all).not.toContain(PROVIDER_REFRESH);
    expect(all).not.toContain('provider_token');
    expect(all).not.toContain('provider_refresh_token');
    const code = h.store.puts.find((p) => p.kind === 'oauth_code')!.payload;
    expect(Object.keys(code).sort()).toEqual(['authenticatedAt', 'challenge', 'email', 'flags', 'name', 'session']);
    expect(code.flags).toEqual({ emailVerified: true, provider: 'github', githubOldEnough: true, createdHere: true });
    expect(code.session).toEqual({ access_token: 'at-gt-new', refresh_token: 'rt-gt-new' });
    // the exchange result does not echo a provider token either
  });

  it('AC-18: the exchange result and the logs carry no provider token', async () => {
    const h = build({ age: true });
    const warn = LoggerService.logWarn as jest.Mock;
    warn.mockClear();
    const { out } = await socialExchange(h, { email: 'jane@corp.test', user: ghUser() });
    expect(JSON.stringify(out)).not.toContain(PROVIDER_TOKEN);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PROVIDER_TOKEN);
  });

  it('a callback with an existing account does not call GitHub (AC-19) but still hands out the code', async () => {
    const h = build();
    h.addUser('u1');
    const f = await startFlow(h);
    h.supabase.grant('pc', { email: 'u1@x.test', userId: 'u1', user: gotrueUser('github', 'u1@x.test'), providerToken: PROVIDER_TOKEN }, f.supabaseVerifier);
    await h.service.callback(f.stateId, 'pc');
    expect(h.githubAge.isOldEnough).not.toHaveBeenCalled();
  });
});

describe('start-with-link (AC-08, BR-06)', () => {
  const link = { id: 'e1', email: 'invited@corp.test' };

  it('stores only the hash of the link in the state record, never the token', async () => {
    const h = build({ linkEntry: link });
    const f = await startFlow(h, { linkToken: 'LINK' });
    const record = h.store.puts.find((p) => p.kind === 'oauth_state')!.payload;
    expect(record.linkHash).toBe(sha('LINK'));
    expect(JSON.stringify(h.store.puts)).not.toContain('"LINK"');
    expect(f.providerUrl).not.toContain('LINK');
  });

  it('an invalid link token fails with the link error and stores nothing', async () => {
    const h = build({ linkEntry: link });
    expect(await errCode(startFlow(h, { linkToken: 'BAD' }))).toMatchObject({ code: 'LINK_EXPIRED' });
    expect(h.store.puts).toHaveLength(0);
    await expect(startFlow(h, { linkToken: 42 })).rejects.toMatchObject({ status: 400 });
  });

  it('a different provider email is 403 ACCESS_EMAIL_MISMATCH and creates nothing', async () => {
    const h = build({ linkEntry: link });
    await expect(socialExchange(h, { email: 'other@corp.test', user: gotrueUser('google', 'other@corp.test') }, { linkToken: 'LINK' })).rejects.toMatchObject({
      status: 403,
      response: {
        statusCode: 403,
        code: 'ACCESS_EMAIL_MISMATCH',
        message: 'This Google or GitHub account uses a different email than your invitation. Use the invited email, or open the link from your invitation again.',
      },
    });
    expect(h.store.puts.some((p) => p.kind === 'social_intent')).toBe(false);
    expect(h.repository.insertPending).not.toHaveBeenCalled();
  });

  it('the matching email is admitted without a cap check', async () => {
    const h = build({ linkEntry: link, room: 0 });
    const { out } = await socialExchange(h, { email: 'invited@corp.test', user: gotrueUser('google', 'invited@corp.test') }, { linkToken: 'LINK' });
    expect(out.outcome).toBe('terms_required');
    expect(h.capacity.room).not.toHaveBeenCalled();
  });

  it('the controller route POST :provider/start-with-link sets the ob_state cookie and answers {authorizationUrl}', async () => {
    const h = build({ linkEntry: link });
    const controller = new OAuthBridgeController(h.service);
    const r: any = { cookie: jest.fn(), redirect: jest.fn() };
    const out = await (controller as any).startWithLink('google', challengeOf(newVerifier()), 'web', undefined, { linkToken: 'LINK' }, r);
    expect(out.authorizationUrl).toContain('https://sb.test/authorize');
    expect(r.cookie.mock.calls[0][0]).toBe('__Host-ob_state');
    expect(r.redirect).not.toHaveBeenCalled();
    const proto = OAuthBridgeController.prototype as any;
    expect(Reflect.getMetadata('path', proto.startWithLink)).toBe(':provider/start-with-link');
    expect(Reflect.getMetadata('method', proto.startWithLink)).toBe(1); // RequestMethod.POST
    expect(Reflect.getMetadata(THROTTLER_LIMIT + 'default', proto.startWithLink)).toBe(20);
  });
});
