import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { inspect } from 'node:util';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import { PasswordService } from '../../../../access/auth/password.service.js';
import { SignupService } from '../../../../access/auth/signup.service.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { MfaTicketService } from '../../../../access/auth-bridge/mfa-ticket.service.js';
import { MfaLockService } from '../../../../access/auth-bridge/mfa-lock.service.js';
import { MfaBridgeService } from '../../../../access/auth-bridge/mfa-bridge.service.js';
import { OAuthBridgeService } from '../../../../access/auth/oauth-bridge/oauth-bridge.service.js';
import { createMockUserWithTenant } from '../../../factories.js';
import { PasskeyTable } from '../../../support/passkey-table.js';

/**
 * Test support for the ALY-225.10 contract specs (no production code, no real network):
 * - FakeGoTrue: an HTTP server bound to 127.0.0.1 on an ephemeral port that speaks enough of the GoTrue API for a
 *   real SupabaseService / auth-js client to be pointed at it;
 * - captureLogs(): every logger channel (console, Nest Logger, LoggerService) in one string;
 * - findLeaks(): the scanner both contract specs use, with negative controls in the specs themselves;
 * - MemoryBridgeStore: an in-memory AuthBridgeStore double.
 */

/** An obviously-test Supabase project host used wherever a configured Supabase host is needed. */
export const FAKE_SUPABASE_HOST = 'proj-test.supabase.co';
export const FAKE_SUPABASE_URL = `https://${FAKE_SUPABASE_HOST}`;
export const APP_URL = 'https://app.test.com';
export const APP_HOST = new URL(APP_URL).host;

/** Unmistakable canaries: if one shows up in a log, a body or a mail, it leaked. */
export const CANARY = {
  email: 'canary-email-7f3a@example.test',
  email2: 'canary-email-2b9c@example.test',
  email3: 'canary-email-5d1e@example.test',
  linkToken: 'canary-link-token-9c1d2e4b',
  mfaTicket: 'canary-mfa-ticket-5b8e0a17',
  oauthCode: 'canary-oauth-code-3d6f9a20',
  oauthState: 'canary-oauth-state-8a41c7e5',
  verifier: 'canary-verifier-1e7b3f9d',
  password: 'Canary-Password-4q8Z1',
  actionLink: 'https://canary-action-link.invalid/verify?token=canary-action-link-token-0f2a',
  hashedToken: 'canary-hashed-token-6d3c8b91',
  supabaseAccess: 'canary-supabase-access-token-a7e2',
  supabaseRefresh: 'canary-supabase-refresh-token-b9f4',
} as const;

export const ALL_CANARY_VALUES: string[] = Object.values(CANARY);

// ---------------------------------------------------------------------------------------------------------------------
// leak scanner

export type LeakNeedle = string | RegExp;

/** Generic Supabase hosts: the configured project host is added per spec. */
export const SUPABASE_HOST_PATTERNS: RegExp[] = [/supabase\.co/i, /supabase\.in/i];

/** Returns every needle that appears in `haystack` (case-insensitive for strings). Empty means clean. */
export function findLeaks(haystack: string, needles: LeakNeedle[]): string[] {
  const lowered = haystack.toLowerCase();
  const hits: string[] = [];
  for (const needle of needles) {
    const found = typeof needle === 'string' ? lowered.includes(needle.toLowerCase()) : needle.test(haystack);
    if (found) hits.push(String(needle));
  }
  return hits;
}

/** Every http(s) URL in a mail body (html attributes and plain text). */
export function urlsIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s"'<>]+/gi)].map((m) => m[0].replace(/&amp;/g, '&'));
}

export function serialize(value: unknown): string {
  return typeof value === 'string' ? value : inspect(value, { depth: 12, breakLength: Infinity, maxArrayLength: 200 });
}

// ---------------------------------------------------------------------------------------------------------------------
// log capture

export interface LogCapture {
  /** Everything every logger channel received, serialized (arguments, structured contexts, error stacks). */
  text(): string;
  /** Number of calls seen per channel, for "exactly one event" assertions. */
  calls(): Array<{ channel: string; args: unknown[] }>;
  restore(): void;
}

/**
 * Captures console.*, Nest Logger (static and instance) and LoggerService.* without printing them.
 * Install it before the flow and call restore() in afterEach.
 */
export function captureLogs(): LogCapture {
  const seen: Array<{ channel: string; args: unknown[] }> = [];
  const restorers: Array<() => void> = [];
  const wrap = (target: object, key: string, channel: string, passThrough: boolean) => {
    const original = (target as Record<string, unknown>)[key];
    const spy = jest.spyOn(target as Record<string, (...a: unknown[]) => unknown>, key);
    spy.mockImplementation(function (this: unknown, ...args: unknown[]) {
      seen.push({ channel, args });
      return passThrough ? (original as (...a: unknown[]) => unknown).apply(this, args) : undefined;
    });
    restorers.push(() => spy.mockRestore());
  };
  // LoggerService calls console.log itself: capture both layers, print neither.
  for (const key of ['log', 'info', 'warn', 'error', 'debug', 'trace']) {
    wrap(console, key, `console.${key}`, false);
  }
  for (const key of ['log', 'error', 'warn', 'debug', 'verbose', 'fatal']) {
    wrap(Logger.prototype, key, `Logger#${key}`, false);
    wrap(Logger, key, `Logger.${key}`, false);
  }
  for (const key of ['logInfo', 'logError', 'logWarn', 'logDebug', 'logOperationStart', 'logOperationEnd', 'logOperationFailed', 'logPerformance']) {
    if (typeof (LoggerService as unknown as Record<string, unknown>)[key] === 'function') wrap(LoggerService, key, `LoggerService.${key}`, true);
  }
  return {
    text: () => seen.map((entry) => `${entry.channel} ${entry.args.map(serialize).join(' ')}`).join('\n'),
    calls: () => seen.slice(),
    restore: () => {
      while (restorers.length) (restorers.pop() as () => void)();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// fake GoTrue

export interface FakeRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, any>;
}
export interface FakeReply {
  status: number;
  body?: unknown;
}
/** Async for the attacks that run a second request inside a provider call (ALY-94.4). */
export type FakeHandler = (request: FakeRequest) => FakeReply | Promise<FakeReply>;

/** A syntactically valid, unsigned JWT: the API only decodes the payload after the (fake) server validated the token. */
export function fakeJwt(payload: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(payload)}.fake-signature`;
}

export function fakeSession(userId: string, email = 'user@example.test', claims: Record<string, unknown> = {}) {
  return {
    access_token: fakeJwt({ sub: userId, email, aal: 'aal1', ...claims }),
    refresh_token: `fake-refresh-${userId}`,
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    token_type: 'bearer',
    user: { id: userId, email, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
  };
}

/** GoTrue error envelope as auth-js reads it (`msg`, `error_code`, `code`). */
export function gotrueError(status: number, errorCode: string, msg: string): FakeReply {
  return { status, body: { code: status, error_code: errorCode, msg } };
}

/** Loopback-only fake GoTrue. start() in beforeAll, close() in afterAll (closes keep-alive sockets too). */
export class FakeGoTrue {
  readonly requests: FakeRequest[] = [];
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  private readonly routes: Array<{ method: string; path: string; handler: FakeHandler }> = [];
  private port = 0;

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }
  get host(): string {
    return `127.0.0.1:${this.port}`;
  }

  /** Later registrations win, so a test can override a route set in a previous test. */
  on(method: string, path: string, handler: FakeHandler | FakeReply): this {
    this.routes.unshift({ method, path, handler: typeof handler === 'function' ? handler : () => handler });
    return this;
  }

  reset(): void {
    this.routes.length = 0;
    this.requests.length = 0;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      // loopback only, ephemeral port
      this.server?.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      for (const socket of this.sockets) socket.destroy();
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let body: Record<string, any> = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = {};
    }
    const request: FakeRequest = {
      method: (req.method ?? 'GET').toUpperCase(),
      // supabase-js appends /auth/v1 to the project url; routes are written without it
      path: url.pathname.replace(/^\/auth\/v1/, '') || '/',
      query: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      body,
    };
    this.requests.push(request);
    // a route path ending in `*` is a prefix match (`/factors/*`)
    const route = this.routes.find(
      (r) => r.method === request.method && (r.path === request.path || (r.path.endsWith('*') && request.path.startsWith(r.path.slice(0, -1)))),
    );
    const reply: FakeReply = route ? await route.handler(request) : gotrueError(404, 'not_found', 'no fake route');
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(reply.body === undefined ? '' : JSON.stringify(reply.body));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// in-memory AuthBridgeStore double

interface Row {
  kind: string;
  id: string;
  userId: string | null;
  payload: unknown;
  attempts: number;
  expiresAt: number;
}

/** Same surface the bridge services use; real wall-clock TTLs are far longer than any test, no sleeps. */
export class MemoryBridgeStore {
  rows = new Map<string, Row>();

  hmac(label: string, value: string): string {
    return `h(${label}):${Buffer.from(value).toString('hex')}`;
  }
  private live(kind: string, id: string): Row | undefined {
    const row = this.rows.get(`${kind}|${id}`);
    return row && row.expiresAt > Date.now() ? row : undefined;
  }
  private entry(row: Row) {
    return { id: row.id, kind: row.kind, userId: row.userId, payload: row.payload, attempts: row.attempts, expiresAt: new Date(row.expiresAt) };
  }
  async put(e: { kind: string; id: string; userId?: string; payload?: unknown; ttlMs: number }): Promise<void> {
    this.rows.set(`${e.kind}|${e.id}`, { kind: e.kind, id: e.id, userId: e.userId ?? null, payload: e.payload ?? null, attempts: 0, expiresAt: Date.now() + e.ttlMs });
  }
  async peek(kind: string, id: string) {
    const row = this.live(kind, id);
    return row ? this.entry(row) : null;
  }
  async consume(kind: string, id: string) {
    const row = this.live(kind, id);
    if (!row) return null;
    this.rows.delete(`${kind}|${id}`);
    return this.entry(row);
  }
  async update(kind: string, id: string, patch: { payload?: unknown }): Promise<boolean> {
    const row = this.live(kind, id);
    if (!row) return false;
    if (patch.payload !== undefined) row.payload = patch.payload;
    return true;
  }
  async delete(kind: string, id: string): Promise<boolean> {
    return this.rows.delete(`${kind}|${id}`);
  }
  /** A Map keeps the order in which the rows were stored. */
  async listOlder(kind: string, userId: string, id: string) {
    const keys = [...this.rows.keys()];
    const older = this.rows.has(`${kind}|${id}`) ? keys.slice(0, keys.indexOf(`${kind}|${id}`)) : [];
    return older.map((key) => this.rows.get(key)!).filter((row) => row.userId === userId && this.live(kind, row.id)).map((row) => this.entry(row));
  }
  async deleteByUser(kind: string | string[], userId: string, exceptId?: string): Promise<number> {
    const kinds = Array.isArray(kind) ? kind : [kind];
    let n = 0;
    for (const [key, row] of [...this.rows]) {
      if (kinds.includes(row.kind) && row.userId === userId && row.id !== exceptId) {
        this.rows.delete(key);
        n += 1;
      }
    }
    return n;
  }
  async incrementAttempts(kind: string, id: string): Promise<number | null> {
    const row = this.live(kind, id);
    if (!row) return null;
    row.attempts += 1;
    return row.attempts;
  }
  async count(kind: string, key: string): Promise<number> {
    return this.live(kind, key)?.attempts ?? 0;
  }
  /** `tx.undo`: what a failed transaction of the test takes back. */
  async hit(kind: string, key: string, windowMs: number, limit: number, tx?: { undo?: Array<() => void> }) {
    const live = this.live(kind, key);
    tx?.undo?.push(() => void (live ? (live.attempts -= 1) : this.rows.delete(`${kind}|${key}`)));
    if (!live) {
      this.rows.set(`${kind}|${key}`, { kind, id: key, userId: null, payload: null, attempts: 1, expiresAt: Date.now() + windowMs });
      return { count: 1, allowed: 1 <= limit };
    }
    live.attempts += 1;
    return { count: live.attempts, allowed: live.attempts <= limit };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// flow harness: the covered mail / link flows built with fakes and a REAL MailService on a fake fetch

export const USER_ID = '11111111-1111-4111-8111-111111111111';

export interface FlowHarness {
  password: PasswordService;
  signup: SignupService;
  invite: InviteService;
  users: UsersService;
  links: LinkService;
  store: MemoryBridgeStore;
  /** Every request the mailer made (the fake fetch), parsed. */
  mailRequests: Array<{ url: string; headers: unknown; body: { from: string; to: string[]; subject: string; html: string; text: string } }>;
  supabase: Record<string, jest.Mock>;
  restore(): void;
}

/** Both flags are passed explicitly: the specs never depend on a default (coordinator note: defaults will change). */
export function buildFlowHarness(flags: { ownMail: boolean; legacy: boolean }): FlowHarness {
  const store = new MemoryBridgeStore();
  const links = new LinkService(store as never);
  const values: Record<string, string> = {
    AUTH_OWN_MAIL_ENABLED: String(flags.ownMail),
    AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: String(flags.legacy),
    RESEND_API_KEY: 're_test_fake_key',
    MAIL_FROM: 'Allye <no-reply@app.test.com>',
    SUPABASE_URL: FAKE_SUPABASE_URL,
  };
  const config = { get: (key: string) => values[key] } as unknown as ConfigService;
  const mailRequests: FlowHarness['mailRequests'] = [];
  const realFetch = globalThis.fetch;
  const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    // only the mail provider is faked; the loopback fake GoTrue keeps its real HTTP path
    if (!String(url).startsWith('https://api.resend.com/')) return realFetch(url, init);
    mailRequests.push({ url: String(url), headers: init?.headers, body: JSON.parse(String(init?.body)) });
    return new Response('{}', { status: 200 });
  });
  const mail = new MailService(config);

  const supabase: Record<string, jest.Mock> = {
    createLinkTarget: jest.fn().mockResolvedValue({ userId: USER_ID }),
    createPendingUser: jest.fn().mockResolvedValue({ id: USER_ID }),
    findAuthUser: jest.fn().mockResolvedValue({ createdAt: new Date(0) }),
    createUser: jest.fn(),
    deleteUser: jest.fn().mockResolvedValue(undefined),
    isEmailConfirmed: jest.fn().mockResolvedValue(false),
    updateUserPassword: jest.fn().mockResolvedValue(true),
    confirmUserEmail: jest.fn().mockResolvedValue(true),
    revokeAllSessions: jest.fn().mockResolvedValue(undefined),
    resetPasswordForEmail: jest.fn(),
  };
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }: { where: { email: string } }) => ({ id: USER_ID, status: 'active', email: where.email })),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue({ id: USER_ID }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    plan: { findFirst: jest.fn().mockResolvedValue({ id: 'plan-1', trial_days: 14 }) },
    subscription: { create: jest.fn().mockResolvedValue({ id: 'sub-1' }) },
    accessGroup: { create: jest.fn().mockResolvedValue({ id: 'group-1' }) },
    accessGroupPermission: { create: jest.fn().mockResolvedValue({}) },
    tenantUser: { findFirst: jest.fn().mockResolvedValue({ id: 'tu-1' }) },
    tenantUserAccessGroup: { create: jest.fn().mockResolvedValue({}) },
  };
  const i18n = { translate: jest.fn(async (k: string) => k) };
  const usersRepo = {
    findInvitee: jest.fn().mockResolvedValue(null),
    findTenantName: jest.fn().mockResolvedValue('Acme'),
    writePendingMembership: jest.fn().mockResolvedValue(undefined),
    findLiveById: jest.fn().mockResolvedValue({ id: USER_ID, status: 'invited' }),
    findTeamInTenant: jest.fn().mockResolvedValue({ id: 'team-1' }),
    getByTenant: jest.fn().mockResolvedValue({ id: USER_ID, status: 'invited', email: CANARY.email2, name: 'Invited' }),
  };
  const usersForSignup = {
    findDeletedByEmail: jest.fn().mockResolvedValue(null),
    validateEmail: jest.fn().mockResolvedValue(undefined),
    findByEmail: jest.fn().mockResolvedValue(null),
    createLocalUser: jest.fn().mockResolvedValue({ id: USER_ID }),
    anonymizeDeletedUser: jest.fn(),
  };
  const password = new PasswordService(i18n as never, supabase as never, prisma as never, links, mail, config, { endAll: (userId: string) => supabase.revokeAllSessions(userId) } as never);
  const signup = new SignupService(
    i18n as never,
    { create: jest.fn().mockResolvedValue({ id: 'tenant-1' }) } as never,
    usersForSignup as never,
    { create: jest.fn().mockResolvedValue({ id: 'team-1' }) } as never,
    supabase as never,
    {} as never,
    prisma as never,
    links,
    mail,
    config,
  );
  const invite = new InviteService(i18n as never, supabase as never, prisma as never, links, new TermsService({ insertMany: jest.fn().mockResolvedValue(undefined) } as never));
  const users = new UsersService(
    usersRepo as never,
    i18n as never,
    { addUserToGroups: jest.fn() } as never,
    supabase as never,
    { listActiveGrantIdsForUser: jest.fn().mockResolvedValue([]), revoke: jest.fn() } as never,
    links,
    store as never,
    mail,
    config,
    { assertRoomEarly: jest.fn(), assertNotOver: jest.fn() } as never,
  );
  return { password, signup, invite, users, links, store, mailRequests, supabase, restore: () => fetchSpy.mockRestore() };
}

/** Lets the fire-and-forget mail dispatches (after the neutral answer) finish. */
export async function flushAsync(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

/** The link token a mail carries (`?t=`), read from the mail body, so a REAL generated token can be scanned for. */
export function linkTokenOf(mail: { text: string }): string {
  const token = new URL(/https?:\/\/\S+/.exec(mail.text)?.[0] ?? '').searchParams.get('t');
  if (!token) throw new Error('no link token in mail');
  return token;
}

// ---------------------------------------------------------------------------------------------------------------------
// session harness: login, MFA tickets and API-owned OAuth on a REAL SupabaseService pointed at the loopback fake

export interface SessionHarness {
  supabase: SupabaseService;
  authentication: AuthenticationService;
  mfaBridge: MfaBridgeService;
  tickets: MfaTicketService;
  oauth: OAuthBridgeService;
  store: MemoryBridgeStore;
  prisma: { user: { findUnique: jest.Mock; findFirst: jest.Mock; update: jest.Mock }; passkey: PasskeyTable };
}

/** Routes a login/MFA/OAuth flow needs; `enrolled` makes the user's TOTP factor verified. */
export function wireSessionRoutes(gotrue: FakeGoTrue, opts: { enrolled: boolean; userId?: string; email?: string }): void {
  const userId = opts.userId ?? USER_ID;
  const email = opts.email ?? 'user@example.test';
  const oauthAccess = fakeJwt({
    sub: userId,
    email,
    aal: 'aal1',
    exp: Math.floor(Date.now() / 1000) + 3600,
    amr: [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) }],
  });
  gotrue.on('POST', '/token', (req) =>
    req.query.grant_type === 'pkce'
      ? { status: 200, body: { ...fakeSession(userId, email), access_token: oauthAccess } }
      : { status: 200, body: fakeSession(userId, email, { exp: Math.floor(Date.now() / 1000) + 3600 }) },
  );
  gotrue.on('GET', '/user', { status: 200, body: fakeSession(userId, email).user });
  gotrue.on('GET', '/admin/users/*', (req) =>
    req.path.endsWith('/factors')
      ? { status: 200, body: opts.enrolled ? [{ id: 'factor-1', factor_type: 'totp', status: 'verified', friendly_name: 'Phone' }] : [] }
      : { status: 200, body: { ...fakeSession(userId, email).user, email_confirmed_at: '2026-01-01T00:00:00Z' } },
  );
}

export function buildSessionHarness(gotrue: FakeGoTrue, flags: { ownMail: boolean; legacy: boolean }): SessionHarness {
  const values: Record<string, string> = {
    SUPABASE_URL: gotrue.url,
    SUPABASE_SERVICE_ROLE_KEY: 'fake-service-role-key',
    SUPABASE_ANON_KEY: 'fake-anon-key',
    AUTH_OWN_MAIL_ENABLED: String(flags.ownMail),
    AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: String(flags.legacy),
  };
  const config = { get: (key: string) => values[key] } as unknown as ConfigService;
  const store = new MemoryBridgeStore();
  const supabase = new SupabaseService(config);
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(createMockUserWithTenant({ id: USER_ID, email: 'user@example.test' })),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(createMockUserWithTenant({ id: USER_ID, email: 'user@example.test' })),
      update: jest.fn().mockResolvedValue({}),
    },
    passkey: new PasskeyTable(),
  };
  const tickets = new MfaTicketService(store as never, new MfaLockService(store as never, prisma as never, new MailService(config), config));
  const jwt = { sign: jest.fn().mockResolvedValue('api-access-token'), signRefreshToken: jest.fn().mockResolvedValue('api-refresh-token') };
  const limiter = { isBlocked: () => false, recordFailure: jest.fn(), clear: jest.fn(), keyFor: () => 'acct:test' };
  const authentication = new AuthenticationService(
    { translate: jest.fn(async (k: string) => k) } as never,
    jwt as never,
    supabase,
    prisma as never,
    { getPermissionsAsStrings: jest.fn().mockResolvedValue(['projects:select']) } as never,
    limiter as never,
    tickets,
    config,
  );
  // The social gate is not under test here.
  const socialGateStub = {
    computeFlags: jest.fn(() => ({ emailVerified: false, provider: null, createdHere: false })),
    deriveName: jest.fn(() => 'user'),
    resolveUnknown: jest.fn(async () => ({ outcome: 'terms_required' })),
  };
  const mfaBridge = new MfaBridgeService(tickets, supabase, prisma as never);
  const oauth = new OAuthBridgeService(store as never, supabase, prisma as never, authentication, socialGateStub as never);
  return { supabase, authentication, mfaBridge, tickets, oauth, store, prisma };
}
