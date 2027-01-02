import { randomBytes, randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, HttpException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { I18nService } from 'nestjs-i18n';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { ConfigService } from '@nestjs/config';
import { JoinPassService } from '../../../../access/auth-bridge/join-pass.service.js';
import { MfaTicketService } from '../../../../access/auth-bridge/mfa-ticket.service.js';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { IdentityRefusedException, loadIdentityContext, signInMembership } from '../../../../access/identity/identity-context.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { PasswordService } from '../../../../access/auth/password.service.js';
import { SessionEndService } from '../../../../access/auth/session-end.service.js';
import { OAuthGrantRepository } from '../../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { OAuthTransactionService } from '../../../../modules/oauth/infrastructure/oauth-transaction.service.js';
import { OAuthBridgeService } from '../../../../access/auth/oauth-bridge/oauth-bridge.service.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import type { MailService } from '../../../../common/mail/mail.service.js';
import { FakeGoTrue, captureLogs, fakeSession, gotrueError, type FakeReply, type FakeRequest } from '../../../unit/access/auth-bridge/fake-gotrue.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { TermsRepository } from '../../../../modules/terms/infrastructure/terms.repository.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import { describeMemoryDb, memoryTestDatabaseUrl } from '../memories-realdb/harness.js';

const helper = require('../../auth-bridge/auth-bridge-apply.cjs') as { applyAuthBridge(): Promise<{ present: boolean; error?: string }> };

/**
 * ALY-52.1 (AC-01, AC-02, AC-03, BR-01, BR-02): accepting an invite touches only the membership
 * of the invite's tenant. Two real tenants in a real Postgres; CI-only (skips without
 * OAUTH_DATABASE_URL, same guard as the memories real-DB specs). The invite links are real (LinkService and
 * AuthBridgeStore); Supabase and i18n are fakes; InviteService and Postgres are real. Fails on the old
 * `updateMany({ where: { user_id } })`.
 */
const ACCEPT = { acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION } as const;

describeMemoryDb('invite acceptance tenant scope (real DB)', () => {
  const PLAN_NAME = 'invite-scope-realdb-test-plan';
  let prisma: PrismaClient;
  let service: InviteService;
  const userIds: string[] = [];
  const tenantIds: string[] = [];
  let passwordWrites = 0;

  let links: LinkService;

  /** The link of an invite, as the mail carries it: the organization is part of the stored record (ALY-94 D-06). */
  const invite = async (userId: string, tenantId?: string) =>
    (await links.issue('invite', userId, tenantId ? { tenantId } : undefined)).linkToken;
  const accept = (linkToken: string) => service.acceptInvite({ linkToken, password: 'Password123!', ...ACCEPT });

  /** Shared global plan row; tolerates a concurrent create (P2002) like the memories harness. */
  async function sharedPlan(): Promise<{ id: string }> {
    try {
      return await prisma.plan.upsert({ where: { name: PLAN_NAME }, update: {}, create: { name: PLAN_NAME, type: 'free' } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return prisma.plan.findUniqueOrThrow({ where: { name: PLAN_NAME } });
      }
      throw error;
    }
  }

  async function seed(memberships: Array<{ tenant: 'A' | 'B'; status: 'active' | 'inactive' | 'suspended' | 'invited' }>) {
    const run = randomUUID().slice(0, 8);
    const plan = await sharedPlan();
    const owner = randomUUID();
    const invitee = randomUUID();
    userIds.push(owner, invitee);
    await prisma.user.create({ data: { id: owner, email: `owner-${run}@example.invalid`, name: 'owner', type: 'enterprise' } });
    await prisma.user.create({
      data: { id: invitee, email: `invitee-${run}@example.invalid`, name: 'invitee', type: 'enterprise', status: 'invited' },
    });
    const tenants: Record<string, string> = {};
    for (const label of ['A', 'B']) {
      const id = randomUUID();
      tenantIds.push(id);
      tenants[label] = id;
      await prisma.tenant.create({ data: { id, user_id: owner, name: `Invite scope ${label} ${run}`, type: 'enterprise', plan_id: plan.id } });
    }
    // Oldest first, so the old `tenant_users[0]` / unscoped update would hit tenant A.
    for (const m of memberships) {
      await prisma.tenantUser.create({
        data: { tenant_id: tenants[m.tenant], user_id: invitee, email: `invitee-${run}@example.invalid`, name: 'invitee', status: m.status },
      });
    }
    return { invitee, tenants };
  }

  const statusOf = async (userId: string, tenantId: string) =>
    (await prisma.tenantUser.findFirstOrThrow({ where: { user_id: userId, tenant_id: tenantId } })).status;

  beforeAll(async () => {
    const applied = await helper.applyAuthBridge();
    if (!applied.present) throw new Error(`auth bridge objects could not be applied: ${applied.error ?? 'unknown error'}`);
    prisma = new PrismaClient({ datasourceUrl: memoryTestDatabaseUrl() });
    const key64 = randomBytes(32).toString('hex');
    const config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? key64 : undefined) } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    links = new LinkService(new AuthBridgeStore(prisma as unknown as PrismaService, encryption, config));
    service = new InviteService(
      { translate: async (key: string) => key } as unknown as I18nService,
      {
        updateUserPassword: async () => {
          passwordWrites += 1;
        },
        confirmUserEmail: async () => undefined,
      } as unknown as SupabaseService,
      prisma as unknown as PrismaService,
      links,
      new TermsService(new TermsRepository(prisma as unknown as PrismaService)),
    );
  }, 120_000);

  afterAll(async () => {
    try {
      for (const id of userIds) await prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE user_id::text = ${id}`;
      await prisma.teamMember.deleteMany({ where: { user_id: { in: userIds } } });
      await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      // The shared plan row is removed only when no tenant (e.g. another run) still references it.
      const plan = await prisma.plan.findUnique({ where: { name: PLAN_NAME } });
      if (plan && (await prisma.tenant.count({ where: { plan_id: plan.id } })) === 0) {
        await prisma.plan.deleteMany({ where: { id: plan.id } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('AC-01/BR-02: activates only the invited tenant B membership; tenant A suspended before ever accepting closes (ALY-332 AC-24)', async () => {
    const { invitee, tenants } = await seed([
      { tenant: 'A', status: 'suspended' },
      { tenant: 'B', status: 'invited' },
    ]);

    await accept(await invite(invitee, tenants.B));

    expect(await statusOf(invitee, tenants.B)).toBe('active');
    expect(await statusOf(invitee, tenants.A)).toBe('inactive');
    // ALY-241 AC-11: the acceptance is recorded with the invite's tenant (terms + privacy)
    const rows = await prisma.termsAcceptance.findMany({ where: { user_id: invitee } });
    expect(rows.map((r) => r.document_type).sort()).toEqual(['privacy', 'terms']);
    expect(rows.every((r) => r.tenant_id === tenants.B)).toBe(true);
  });

  it('AC-01: an inactive tenant A membership is not reactivated either', async () => {
    const { invitee, tenants } = await seed([
      { tenant: 'A', status: 'inactive' },
      { tenant: 'B', status: 'invited' },
    ]);

    await accept(await invite(invitee, tenants.B));

    expect(await statusOf(invitee, tenants.B)).toBe('active');
    expect(await statusOf(invitee, tenants.A)).toBe('inactive');
  });

  it('AC-02: a single same-tenant invited membership activates as before', async () => {
    const { invitee, tenants } = await seed([{ tenant: 'B', status: 'invited' }]);

    await accept(await invite(invitee, tenants.B));

    expect(await statusOf(invitee, tenants.B)).toBe('active');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: invitee } })).status).toBe('active');
  });

  it('AC-02: a single same-tenant active (pending invite, as createInTenant creates it) membership accepts', async () => {
    const { invitee, tenants } = await seed([{ tenant: 'B', status: 'active' }]);

    await accept(await invite(invitee, tenants.B));

    expect(await statusOf(invitee, tenants.B)).toBe('active');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: invitee } })).status).toBe('active');
  });

  it('BR-02: a single suspended membership is never reactivated by an invite accept', async () => {
    const { invitee, tenants } = await seed([{ tenant: 'A', status: 'suspended' }]);

    await expect(accept(await invite(invitee, tenants.A))).rejects.toThrow('auth.invite.membership_not_active');

    expect(await statusOf(invitee, tenants.A)).toBe('suspended');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: invitee } })).status).toBe('invited');
  });

  it('two concurrent accepts: exactly one succeeds', async () => {
    const { invitee, tenants } = await seed([{ tenant: 'B', status: 'invited' }]);

    passwordWrites = 0;
    const link = await invite(invitee, tenants.B);
    const reader = service as unknown as { getUserWithTenantById(id: string): Promise<unknown> };
    const read = reader.getUserWithTenantById.bind(service);
    let readers = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const spy = jest.spyOn(reader, 'getUserWithTenantById').mockImplementation(async (userId) => {
      const found = await read(userId);
      if (++readers === 2) release();
      await both;
      return found;
    });

    const results = await Promise.allSettled([accept(link), accept(link)]);
    spy.mockRestore();

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(BadRequestException);
    expect((rejected[0].reason as BadRequestException).message).toBe('auth.invite.already_used');
    expect(passwordWrites).toBe(1);
    expect(await statusOf(invitee, tenants.B)).toBe('active');
  });

  it('ALY-94 D-06: a link without an organization opens nothing', async () => {
    const { invitee, tenants } = await seed([{ tenant: 'B', status: 'invited' }]);

    await expect(accept(await invite(invitee))).rejects.toThrow('auth.invite.membership_not_active');

    expect(await statusOf(invitee, tenants.B)).toBe('invited');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: invitee } })).status).toBe('invited');
  });

  it('ALY-332 AC-05, AC-13, AC-22: links end per organization, older ones only, and survive a password reset', async () => {
    const { invitee, tenants } = await seed([
      { tenant: 'A', status: 'invited' },
      { tenant: 'B', status: 'invited' },
    ]);
    const next = async (tenantId: string) => {
      await new Promise((resolve) => setTimeout(resolve, 5)); // the stored time has milliseconds
      return invite(invitee, tenantId);
    };
    const [older, elsewhere, broken, sent, crossing] = [await next(tenants.A), await next(tenants.B), await next(tenants.A), await next(tenants.A), await next(tenants.A)];
    await prisma.$executeRaw`UPDATE public.auth_bridge_entry SET payload = '\\x00'::bytea WHERE id = ${AuthBridgeStore.sha256(broken)}`;
    const recovery = (await links.issue('recovery', invitee)).linkToken;
    const works = (kind: 'invite' | 'recovery', token: string) => links.peek(kind, token).then(() => true, () => false);

    await links.endOlderInvites(invitee, tenants.A, sent);
    expect(await Promise.all([older, elsewhere, sent, crossing].map((token) => works('invite', token)))).toEqual([false, true, true, true]);
    expect(await works('recovery', recovery)).toBe(true);

    await links.revokeOthers(invitee);
    expect(await Promise.all([elsewhere, sent, crossing].map((token) => works('invite', token)))).toEqual([true, true, true]);
    expect(await works('recovery', recovery)).toBe(false);
  });

  it('BR-01: with two pending invites, the link of B activates only B', async () => {
    const { invitee, tenants } = await seed([
      { tenant: 'A', status: 'invited' },
      { tenant: 'B', status: 'invited' },
    ]);

    await accept(await invite(invitee, tenants.B));

    expect(await statusOf(invitee, tenants.A)).toBe('invited');
    expect(await statusOf(invitee, tenants.B)).toBe('active');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: invitee } })).status).toBe('active');
  });
});

/**
 * ALY-94.4 (AC-02..AC-10, BR-04): the invite attacks. UsersService, InviteService, PasswordService, the sign-in,
 * LinkService, the stores and SupabaseService are real, on a real Postgres. The identity provider is one small
 * stateful stand-in on the loopback address; mails are collected. Invented people only.
 */
interface Account {
  id: string;
  email: string;
  password?: string;
  confirmed: boolean;
  createdAt: Date;
  factors?: string[];
  linked?: string[];
}

const PASSWORD = 'Password123!';
const TAKEN = [409, 'users.email_already_exists'] as const;
/** The provider holds the address, but nobody here has it (ALY-332). */
const LATER = [503, 'MAIL_UNAVAILABLE'] as const;

describeMemoryDb('invite attacks (real DB, stand-in provider)', () => {
  const PLAN_NAME = 'invite-scope-realdb-test-plan';
  const gotrue = new FakeGoTrue();
  const accounts = new Map<string, Account>();
  const tokenHashes = new Map<string, string>();
  const mails: Array<{ to: string; token: string; type: string; text: string }> = [];
  const userIds = new Set<string>();
  const tenantIds: string[] = [];
  let prisma: PrismaClient;
  let links: LinkService;
  let users: UsersService;
  let invites: InviteService;
  let passwords: PasswordService;
  let grantStore: OAuthTransactionService;
  let signIn: AuthenticationService;
  let tickets: MfaTicketService;
  /** One shot: runs inside the next provider call, or inside the next mail. */
  let duringProviderCall: (() => Promise<void>) | undefined;
  let duringMail: (() => Promise<void>) | undefined;
  /** Requests the stand-in answers with a 500, once. */
  let failOnce: ((request: FakeRequest) => boolean) | undefined;
  let mailFails = false;
  let planFull = false;
  let queries = 0;

  const byEmail = (email: string) => [...accounts.values()].find((a) => a.email === email.toLowerCase());
  const userOf = (a: Account) => ({
    id: a.id,
    aud: 'authenticated',
    email: a.email,
    user_metadata: {},
    app_metadata: {},
    identities: [{ id: a.id }, ...(a.linked ?? []).map((provider) => ({ id: provider, provider }))],
    factors: (a.factors ?? []).map((id) => ({ id, status: 'verified' })),
    created_at: a.createdAt.toISOString(),
    email_confirmed_at: a.confirmed ? a.createdAt.toISOString() : null,
  });
  const add = (email: string, init: Partial<Account> = {}): Account => {
    const account: Account = { id: randomUUID(), email: email.toLowerCase(), confirmed: false, createdAt: new Date(), ...init };
    accounts.set(account.id, account);
    return account;
  };
  const exists = () => gotrueError(422, 'email_exists', 'A user with this email address has already been registered');
  const missing = () => gotrueError(404, 'user_not_found', 'User not found');

  function standIn(request: FakeRequest): FakeReply {
    const { method, path, body, query } = request;
    const id = /^\/admin\/users\/([^/]+)$/.exec(path)?.[1];
    if (method === 'POST' && path === '/admin/users') {
      if (byEmail(body.email)) return exists();
      return { status: 200, body: userOf(add(body.email, { ...(body.id && { id: body.id }), password: body.password, confirmed: !!body.email_confirm })) };
    }
    if (method === 'GET' && path === '/admin/users') return { status: 200, body: { users: [...accounts.values()].map(userOf), aud: 'authenticated' } };
    if (id) {
      const account = accounts.get(id);
      if (!account) return missing();
      if (method === 'PUT') {
        if (body.password) account.password = body.password;
        if (body.email_confirm) account.confirmed = true;
      }
      if (method === 'DELETE') accounts.delete(id);
      return { status: 200, body: userOf(account) };
    }
    const ofFactors = /^\/admin\/users\/([^/]+)\/factors$/.exec(path)?.[1];
    if (method === 'GET' && ofFactors) {
      return { status: 200, body: (accounts.get(ofFactors)?.factors ?? []).map((factor) => ({ id: factor, factor_type: 'totp', status: 'verified' })) };
    }
    if (method === 'POST' && path === '/admin/generate_link') {
      let account = byEmail(body.email);
      if (body.type === 'invite') {
        if (account?.confirmed) return exists();
        account ??= add(body.email); // returns a pending one, as the real one does
      }
      if (!account) return missing();
      const hash = randomUUID();
      tokenHashes.set(hash, account.id);
      return { status: 200, body: { ...userOf(account), action_link: 'https://unused.invalid', hashed_token: hash, verification_type: body.type } };
    }
    if (method === 'POST' && path === '/signup') {
      const account = byEmail(body.email);
      if (account?.confirmed) return { status: 200, body: { ...userOf(account), identities: [] } };
      return { status: 200, body: userOf(account ?? add(body.email, { password: body.password })) };
    }
    if (method === 'POST' && path === '/verify') {
      const account = accounts.get(tokenHashes.get(body.token_hash) ?? '');
      if (!account) return gotrueError(403, 'otp_expired', 'Token has expired or is invalid');
      account.confirmed = true;
      return { status: 200, body: fakeSession(account.id, account.email) };
    }
    if (method === 'POST' && path === '/logout') return { status: 204 };
    if (method === 'POST' && path === '/token' && query.grant_type === 'password') {
      const account = byEmail(body.email);
      if (!account || account.password !== body.password) return gotrueError(400, 'invalid_credentials', 'Invalid login credentials');
      if (!account.confirmed) return gotrueError(400, 'email_not_confirmed', 'Email not confirmed');
      return { status: 200, body: fakeSession(account.id, account.email) };
    }
    return gotrueError(404, 'not_found', 'no route');
  }

  const handler = async (request: FakeRequest): Promise<FakeReply> => {
    const hook = duringProviderCall;
    duringProviderCall = undefined;
    await hook?.();
    if (failOnce?.(request)) {
      failOnce = undefined;
      // a provider may name the person in its error text; no log line may repeat it (AC-05)
      return gotrueError(500, 'unexpected_failure', `boom for ${accounts.get(request.path.split('/').pop() ?? '')?.email}`);
    }
    return standIn(request);
  };

  const mail = {
    send: async (message: { to: string; type: string; text?: string; html?: string }) => {
      const hook = duringMail;
      duringMail = undefined;
      await hook?.();
      if (mailFails) return { ok: false as const, code: 'down' };
      const token = /[?&]t=([A-Za-z0-9_%-]+)/.exec(`${message.text ?? ''} ${message.html ?? ''}`)?.[1] ?? '';
      mails.push({ to: message.to, type: message.type, token: decodeURIComponent(token), text: message.text ?? '' });
      return { ok: true as const };
    },
  } as unknown as MailService;

  /** The per-recipient mail cooldown (60 s) would otherwise answer before the case under attack. */
  const clearMailCaps = () => prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE kind = 'mail_cap'`;

  /** The status and code (or text) of a refusal; 'ok' when the call succeeded. */
  async function answer(call: Promise<unknown>): Promise<unknown> {
    try {
      await call;
      return 'ok';
    } catch (error) {
      if (!(error instanceof HttpException)) return ['not an HTTP error', String(error)];
      const body = error.getResponse() as string | { code?: string; message?: string };
      return [error.getStatus(), typeof body === 'string' ? body : (body.code ?? body.message)];
    }
  }

  async function world() {
    const run = randomUUID().slice(0, 8);
    const plan = await prisma.plan.upsert({ where: { name: PLAN_NAME }, update: {}, create: { name: PLAN_NAME, type: 'free' } });
    const owner = randomUUID();
    userIds.add(owner);
    await prisma.user.create({ data: { id: owner, email: `owner-${run}@attack.invalid`, name: 'owner', type: 'enterprise' } });
    const [A, B] = [randomUUID(), randomUUID()];
    for (const id of [A, B]) {
      tenantIds.push(id);
      await prisma.tenant.create({ data: { id, user_id: owner, name: `Attack ${run} ${id.slice(0, 4)}`, type: 'enterprise', plan_id: plan.id } });
    }
    await clearMailCaps();
    mails.length = 0;
    return { run, A, B, email: `person-${run}@attack.invalid` };
  }

  async function invite(tenantId: string, email: string): Promise<{ id: string; link: string }> {
    const user = await users.createUserInTenant(tenantId, { name: 'Person', email } as Parameters<UsersService['createUserInTenant']>[1]);
    userIds.add(user.id);
    return { id: user.id, link: mails[mails.length - 1]?.token ?? '' };
  }

  const accept = (linkToken: string, password = PASSWORD) => invites.acceptInvite({ linkToken, password, ...ACCEPT });

  /** Every row and account that an attack on this world could change. */
  async function state(w: { run: string; A: string; B: string }) {
    const people = await prisma.user.findMany({
      where: { OR: [{ email: { contains: w.run, mode: 'insensitive' } }, { id: { in: [...userIds] } }] },
      select: { id: true, email: true, name: true, status: true },
      orderBy: { id: 'asc' },
    });
    const ids = people.map((p) => p.id);
    return {
      people,
      memberships: await prisma.tenantUser.findMany({
        where: { tenant_id: { in: [w.A, w.B] } },
        select: { tenant_id: true, user_id: true, email: true, status: true },
        orderBy: [{ tenant_id: 'asc' }, { user_id: 'asc' }],
      }),
      links: await prisma.$queryRaw`SELECT kind, id FROM public.auth_bridge_entry WHERE kind LIKE 'link%' AND user_id::text IN (${Prisma.join(ids.length ? ids : ['none'])}) ORDER BY kind, id`,
      accounts: [...accounts.values()].filter((a) => a.email.includes(w.run)).map((a) => ({ ...a })),
    };
  }

  beforeAll(async () => {
    const applied = await helper.applyAuthBridge();
    if (!applied.present) throw new Error(`auth bridge objects could not be applied: ${applied.error ?? 'unknown error'}`);
    await gotrue.start();
    const client = new PrismaClient({ datasourceUrl: memoryTestDatabaseUrl(), log: [{ emit: 'event', level: 'query' }] });
    client.$on('query', () => void (queries += 1));
    prisma = client;
    const values: Record<string, string> = {
      ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      SUPABASE_URL: gotrue.url,
      SUPABASE_ANON_KEY: 'anon-test-key',
      SUPABASE_SERVICE_ROLE_KEY: 'service-test-key',
    };
    const config = { get: (key: string) => values[key] } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    const db = prisma as unknown as PrismaService;
    const store = new AuthBridgeStore(db, encryption, config);
    links = new LinkService(store);
    const supabase = new SupabaseService(config);
    const i18n = { translate: async (key: string) => key } as unknown as I18nService;
    users = new UsersService(
      new UsersRepository(db),
      i18n,
      { addUserToGroups: async () => undefined } as never,
      supabase,
      { listActiveGrantIdsForUser: async () => [] } as never,
      links,
      store,
      mail,
      config,
      { assertRoomEarly: async () => undefined, assertRoom: async () => { if (planFull) throw new ForbiddenException({ code: 'PLAN_LIMIT_REACHED', message: 'full' }); }, assertNotOver: async () => undefined } as never,
    );
    const passes = new JoinPassService(store, links);
    tickets = new MfaTicketService(store, { assertNotLocked: async () => undefined, reset: async () => undefined } as never);
    invites = new InviteService(i18n, supabase, db, links, new TermsService(new TermsRepository(db)), passes);
    grantStore = new OAuthTransactionService(new ConfigService({ OAUTH_DATABASE_URL: memoryTestDatabaseUrl() }));
    const grants = new OAuthGrantRepository(grantStore);
    passwords = new PasswordService(i18n, supabase, db, links, mail, config, new SessionEndService(db, supabase, grants));
    signIn = new AuthenticationService(
      i18n,
      { sign: async () => 'session', signRefreshToken: async () => 'refresh' } as never,
      supabase,
      db,
      { getPermissionsAsStrings: async () => [] } as never,
      { isBlocked: () => false, clear: () => undefined, recordFailure: () => undefined, keyFor: () => 'k' } as never,
      tickets,
      config,
      undefined,
      passes,
    );
  }, 120_000);

  beforeEach(() => {
    gotrue.reset();
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) gotrue.on(method, '/*', handler);
    duringProviderCall = undefined;
    duringMail = undefined;
    failOnce = undefined;
    mailFails = false;
    planFull = false;
  });

  afterAll(async () => {
    try {
      const ids = [...userIds];
      await prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE user_id::text IN (${Prisma.join(ids)}) OR kind = 'mail_cap'`;
      await prisma.termsAcceptance.deleteMany({ where: { user_id: { in: ids } } });
      await prisma.teamMember.deleteMany({ where: { user_id: { in: ids } } });
      await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
      await prisma.team.deleteMany({ where: { tenant_id: { in: tenantIds } } });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    } finally {
      await gotrue.close();
      await grantStore?.onModuleDestroy();
      await prisma.$disconnect();
    }
  });

  type World = Awaited<ReturnType<typeof world>>;
  type Person = { id: string; link: string };

  describe('AC-04: a link that must open nothing changes nothing', () => {
    const cases: Array<[string, (w: World, p: Person) => Promise<string>, readonly [number, string]]> = [
      [
        'expired',
        async (w, p) => {
          const { linkToken } = await links.issue('invite', p.id, { tenantId: w.A, ttlMs: 1 });
          await new Promise((resolve) => setTimeout(resolve, 50));
          return linkToken;
        },
        [410, 'LINK_EXPIRED'],
      ],
      ['used', async (_w, p) => (await accept(p.link), p.link), [409, 'LINK_USED']],
      [
        'replaced by a newer one',
        async (w, p) => {
          const { linkToken } = await links.issue('invite', p.id, { tenantId: w.A });
          await links.endOlderInvites(p.id, w.A, linkToken);
          return p.link;
        },
        [410, 'LINK_EXPIRED'],
      ],
      ['of another kind', async (_w, p) => (await links.issue('recovery', p.id)).linkToken, [400, 'LINK_INVALID_TYPE']],
      ['without an organization', async (_w, p) => (await links.issue('invite', p.id)).linkToken, [400, 'auth.invite.membership_not_active']],
      [
        'of an account that is already active',
        async (w, p) => (await accept(p.link), (await links.issue('invite', p.id, { tenantId: w.A })).linkToken),
        [400, 'auth.invite.already_used'],
      ],
      ['of a person removed there', async (w, p) => (await users.deleteInTenant(w.A, p.id), p.link), [400, 'auth.invite.membership_not_active']],
      [
        'of a person deactivated there',
        async (w, p) => {
          await prisma.tenantUser.updateMany({ where: { tenant_id: w.A, user_id: p.id }, data: { status: 'suspended' } });
          return p.link;
        },
        [400, 'auth.invite.membership_not_active'],
      ],
      [
        'of a closed organization',
        async (w, p) => (await prisma.tenant.update({ where: { id: w.A }, data: { status: 'cancelled' } }), p.link),
        [410, 'INVITE_TENANT_GONE'],
      ],
    ];

    it.each(cases)('%s', async (_name, prepare, expected) => {
      const w = await world();
      const person = await invite(w.A, w.email);
      const link = await prepare(w, person);
      const before = await state(w);

      expect(await answer(accept(link, 'Another-Passw0rd'))).toEqual(expected);

      expect(await state(w)).toEqual(before);
    });

    it('removed from A and then invited by B: the link of A opens nothing, the link of B works', async () => {
      const w = await world();
      const inA = await invite(w.A, w.email);
      await users.deleteInTenant(w.A, inA.id);
      await clearMailCaps();
      const inB = await invite(w.B, w.email);
      const before = await state(w);

      expect(await answer(accept(inA.link))).not.toBe('ok');

      expect(await state(w)).toEqual(before);
      expect(await answer(accept(inB.link))).toBe('ok');
    });

    it('an administrator of B resends the invite of a person of A: 404 and no provider call', async () => {
      const w = await world();
      const inA = await invite(w.A, w.email);
      const before = await state(w);
      gotrue.requests.length = 0;

      expect(await answer(users.resendInvite(w.B, inA.id))).toEqual([404, 'users.not_found_in_tenant']);

      expect(gotrue.requests).toEqual([]);
      expect(await state(w)).toEqual(before);
    });
  });

  describe('AC-05: the provider fails during the acceptance', () => {
    it.each([
      ['the password write', (r: FakeRequest) => r.method === 'PUT' && !!r.body.password],
      ['the confirmation', (r: FakeRequest) => r.method === 'PUT' && !!r.body.email_confirm],
    ])('in %s: nothing changes, no log line has the address, the same link then works', async (_name, fails) => {
      const w = await world();
      const person = await invite(w.A, w.email);
      const before = await state(w);
      failOnce = fails;
      const logs = captureLogs();

      let refused: unknown;
      let written: string;
      try {
        refused = await answer(accept(person.link));
        written = logs.text();
      } finally {
        logs.restore();
      }

      expect(refused).not.toBe('ok');
      expect(written.toLowerCase()).not.toContain(w.email);
      const after = await state(w);
      expect({ ...after, accounts: [] }).toEqual({ ...before, accounts: [] });
      expect(await answer(accept(person.link))).toBe('ok');
    });
  });

  describe('AC-06: an address that is taken elsewhere', () => {
    const capitals = (email: string) => email.replace('person', 'PerSon').replace('attack', 'Attack');
    it('inside the mail cooldown of another organization: 429 for any address, before the provider, and the first invite works', async () => {
      const w = await world();
      const first = await invite(w.A, w.email);
      const before = await state(w);
      gotrue.requests.length = 0;

      expect(await answer(invite(w.B, capitals(w.email)))).toEqual([429, 'MAIL_RATE_LIMITED']);

      expect(gotrue.requests).toEqual([]);
      expect(await state(w)).toEqual(before);
      expect(await answer(accept(first.link))).toBe('ok');
    });

    const old = () => new Date(Date.now() - 21 * 60_000);

    const takeover = (confirmed: boolean) => ({ confirmed, createdAt: old(), password: 'Left-Over-Passw0rd', factors: ['factor-of-the-leftover'], linked: ['github'] });
    const signInWith = (email: string, password: string) => answer(signIn.login({ email, password }));
    /** What the provider itself says to the address and password; the application is not asked. */
    const providerAccepts = (email: string, password: string) => {
      const reply = standIn({ method: 'POST', path: '/token', query: { grant_type: 'password' }, body: { email, password }, headers: {} } as unknown as FakeRequest);
      return reply.status === 200;
    };

    it.each([
      ['unconfirmed', false],
      ['confirmed', true],
    ])('a leftover %s provider account of nobody is replaced: nothing of it survives', async (_name, confirmed) => {
      const w = await world();
      const leftover = add(w.email, takeover(confirmed));

      const person = await invite(w.A, w.email);

      expect(person.id).not.toBe(leftover.id);
      expect(accounts.has(leftover.id)).toBe(false); // its sessions, factor, linked identity and password went with it
      let between: boolean | undefined;
      duringProviderCall = async () => {
        between = providerAccepts(w.email, 'Left-Over-Passw0rd');
      };
      expect(await answer(accept(person.link))).toBe('ok');
      expect(between).toBe(false);
      expect(providerAccepts(w.email, 'Left-Over-Passw0rd')).toBe(false);
      expect(accounts.get(person.id)).toMatchObject({ password: PASSWORD });
      expect(accounts.get(person.id)?.factors).toBeUndefined();
      expect(accounts.get(person.id)?.linked).toBeUndefined();
    });

    it('two invites on the same leftover at the same time: one invite, its link works, the other can try again later', async () => {
      const w = await world();
      add(w.email, takeover(true));
      const cap = jest.spyOn(links, 'checkMailCap').mockResolvedValue(true);
      // both learn that the address is taken and read the leftover before either removes it
      const service = users as unknown as { repo: UsersRepository };
      const read = service.repo.personExists.bind(service.repo);
      let readers = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => (release = resolve));
      const spy = jest.spyOn(service.repo, 'personExists').mockImplementation(async (id, email) => {
        const found = await read(id, email);
        if (++readers === 2) release();
        await both;
        return found;
      });

      const results = await Promise.all([answer(invite(w.A, w.email)), answer(invite(w.B, w.email))]);
      spy.mockRestore();
      cap.mockRestore();

      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(results.filter((r) => r !== 'ok')).toEqual([LATER]);
      expect(await prisma.tenantUser.count({ where: { tenant_id: { in: [w.A, w.B] } } })).toBe(1);
      const left = [...accounts.values()].filter((a) => a.email === w.email);
      expect(left).toHaveLength(1);
      expect(mails).toHaveLength(1);
      expect(await answer(accept(mails[0].token))).toBe('ok');
    });

    it('a leftover that cannot be removed is an error: nothing is created or mailed', async () => {
      const w = await world();
      const leftover = add(w.email, takeover(true));
      failOnce = (r) => r.method === 'DELETE';
      gotrue.requests.length = 0;

      expect(await answer(invite(w.A, w.email))).toEqual([500, expect.stringContaining('deleteUser failed')]);

      expect(accounts.get(leftover.id)).toMatchObject({ password: 'Left-Over-Passw0rd' });
      expect([...accounts.values()].filter((a) => a.email === w.email)).toHaveLength(1);
      expect(await prisma.tenantUser.count({ where: { tenant_id: w.A } })).toBe(0);
      expect(mails).toHaveLength(0);
    });

    /** A removed person (the row stays as "deleted") whose provider account was left behind. */
    const removedWithAccount = async (w: World) => {
      const account = add(w.email, takeover(true));
      userIds.add(account.id);
      await prisma.user.create({ data: { id: account.id, email: w.email, name: 'gone', type: 'enterprise', status: 'deleted' } });
      await prisma.tenantUser.create({ data: { tenant_id: w.A, user_id: account.id, email: w.email, name: 'gone', status: 'inactive' } });
      return account;
    };

    it('a removed person with a provider account left behind can be invited by another company', async () => {
      const w = await world();
      const leftover = await removedWithAccount(w);

      const person = await invite(w.B, w.email);

      expect(person.id).not.toBe(leftover.id);
      expect(accounts.has(leftover.id)).toBe(false);
      expect(await answer(accept(person.link))).toBe('ok');
    });

    it('a removed person with a provider account left behind can be invited again by the same company', async () => {
      const w = await world();
      const leftover = await removedWithAccount(w);

      const person = await invite(w.A, w.email);

      expect(person.id).toBe(leftover.id); // the person keeps the id, the provider account is a new one
      expect(accounts.get(person.id)?.factors).toBeUndefined();
      expect(accounts.get(person.id)?.password).toBeUndefined();
      expect(await answer(accept(person.link))).toBe('ok');
    });

    it('the account of a live person is never deleted, also when the provider has it under another address', async () => {
      const w = await world();
      const person = await invite(w.A, `first-${w.email}`);
      const account = accounts.get(person.id)!;
      account.email = w.email;
      account.createdAt = old();
      await clearMailCaps();
      gotrue.requests.length = 0;

      expect(await answer(invite(w.B, w.email))).toEqual(LATER);

      expect(accounts.has(person.id)).toBe(true);
      expect(gotrue.requests.filter((r) => r.method === 'DELETE')).toEqual([]);
    });

    it('an account of nineteen minutes is still left alone: a social sign-up may be using it', async () => {
      const w = await world();
      add(w.email, { createdAt: new Date(Date.now() - 19 * 60_000) });
      const before = await state(w);

      expect(await answer(invite(w.A, w.email))).toEqual(LATER);

      expect(await state(w)).toEqual(before);
    });

    it('a sign-up takes the account of this invite, then the mail fails: the account of that person stays', async () => {
      const w = await world();
      let id: string | undefined;
      duringMail = async () => {
        id = byEmail(w.email)!.id;
        userIds.add(id);
        await prisma.user.create({ data: { id, email: w.email, name: 'Signed up', type: 'enterprise', status: 'active' } });
        mailFails = true;
      };

      expect(await answer(invite(w.A, w.email))).toEqual(LATER);

      expect(accounts.get(id!)).toBeDefined();
    });

    it('a young provider account without a person is left alone: 503', async () => {
      const w = await world();
      add(w.email);
      const before = await state(w);

      expect(await answer(invite(w.A, w.email))).toEqual(LATER);

      expect(await state(w)).toEqual(before);
    });

    it('a failed mail removes the account this invite created', async () => {
      const w = await world();
      mailFails = true;

      expect(await answer(invite(w.A, w.email))).toEqual([503, 'MAIL_UNAVAILABLE']);

      expect(byEmail(w.email)).toBeUndefined();
    });

    it('the address is stored trimmed and in lower case', async () => {
      const w = await world();

      const person = await invite(w.A, `  ${capitals(w.email)} `);

      expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).email).toBe(w.email);
    });

    it('a "_" in an address is a letter, not a wildcard', async () => {
      const w = await world();
      await invite(w.A, `axc-${w.email}`);
      await clearMailCaps();

      expect(await answer(invite(w.B, `a_c-${w.email}`))).toBe('ok');
    });
  });

  it('AC-07: two acceptances of one link at the same time: one succeeds, one password is written', async () => {
    const w = await world();
    const person = await invite(w.A, w.email);
    gotrue.requests.length = 0;
    // made exact: both have read the person as invited before either claims
    const service = invites as unknown as { getUserWithTenantById(id: string): Promise<unknown> };
    const read = service.getUserWithTenantById.bind(invites);
    let readers = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const spy = jest.spyOn(service, 'getUserWithTenantById').mockImplementation(async (id) => {
      const user = await read(id);
      if (++readers === 2) release();
      await both;
      return user;
    });

    const results = await Promise.all([answer(accept(person.link)), answer(accept(person.link, 'Second-Passw0rd'))]);
    spy.mockRestore();

    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(gotrue.requests.filter((r) => r.method === 'PUT' && r.body.password)).toHaveLength(1);
  });

  describe('AC-08: a resend crosses the acceptance', () => {
    it('keeps the account and the password, sends no mail, and no link opens it again', async () => {
      const w = await world();
      const person = await invite(w.A, w.email);
      await clearMailCaps();
      let accepted: unknown;
      duringProviderCall = async () => {
        accepted = await answer(accept(person.link));
      };

      await answer(users.resendInvite(w.A, person.id));

      expect(accepted).toBe('ok');
      expect(accounts.get(person.id)).toMatchObject({ password: PASSWORD, confirmed: true });
      expect(mails).toHaveLength(1);
      for (const sent of mails) expect(await answer(accept(sent.token, 'Stranger-Passw0rd'))).not.toBe('ok');
      expect(accounts.get(person.id)?.password).toBe(PASSWORD);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).status).toBe('active');
    });

    it('a resend still repairs a person whose provider account is missing', async () => {
      const w = await world();
      const person = await invite(w.A, w.email);
      accounts.delete(person.id);
      await clearMailCaps();

      expect(await answer(users.resendInvite(w.A, person.id))).toBe('ok');

      expect(accounts.has(person.id)).toBe(true);
      expect(await answer(accept(mails[1].token))).toBe('ok');
    });

    it('a provider that does not answer is not "missing": nothing is created, deleted or mailed', async () => {
      const w = await world();
      const person = await invite(w.A, w.email);
      await clearMailCaps();
      gotrue.requests.length = 0;
      failOnce = (r) => r.method === 'GET';

      expect(await answer(users.resendInvite(w.A, person.id))).not.toBe('ok');

      expect(gotrue.requests.filter((r) => r.method !== 'GET')).toEqual([]);
      expect(mails).toHaveLength(1);
    });
  });

  describe('ALY-94 AC-09, ALY-332 AC-05: two organizations invite the same new address at the same time', () => {
    it.each([
      ['inside the mail cooldown', async () => undefined, [429, 'MAIL_RATE_LIMITED']],
      ['when the mail limit would let it pass', async () => void (await clearMailCaps()), LATER],
    ])('%s: one invite, its link works, the other can try again and removes nothing', async (_name, prepare, refused) => {
      const w = await world();
      let second: unknown;
      duringMail = async () => {
        await prepare();
        second = await answer(invite(w.B, w.email));
      };

      const first = await invite(w.A, w.email);

      expect(second).toEqual(refused);
      expect(mails).toHaveLength(1);
      expect(accounts.has(first.id)).toBe(true);
      expect(await prisma.tenantUser.count({ where: { tenant_id: w.B } })).toBe(0);
      await clearMailCaps();
      const again = await invite(w.B, w.email);
      expect(again.id).toBe(first.id);
      expect(await answer(accept(first.link))).toBe('ok');
    });
  });

  /** ALY-332: one table of people, the same checks for everybody. A is the inviting organization. */
  describe('ALY-332: any address is invited the same way', () => {
    const LONG_AGO = new Date('2020-01-02T03:04:05Z');
    type Status = 'active' | 'invited' | 'inactive' | 'suspended' | 'deleted';
    /** A person with a row in `here` and `elsewhere` (null: none). The account has values that an invite never shows. */
    async function person(w: World, status: Status, rows: { here?: 'inactive'; elsewhere?: 'active' | 'invited' }, email = w.email) {
      const id = randomUUID();
      userIds.add(id);
      const data = { id, email, name: 'Own Name', type: 'enterprise', language: 'pt-BR', metadata: '{"own":1}', created_at: LONG_AGO } as const;
      await prisma.user.create({ data: { ...data, status } });
      if (status !== 'deleted') add(email, { id, confirmed: status === 'active', password: 'Own-Passw0rd', createdAt: LONG_AGO });
      const row = { user_id: id, email, name: 'Own Name', created_at: LONG_AGO, last_active_at: LONG_AGO };
      if (rows.here) await prisma.tenantUser.create({ data: { ...row, tenant_id: w.A, status: rows.here } });
      if (rows.elsewhere) await prisma.tenantUser.create({ data: { ...row, tenant_id: w.B, status: rows.elsewhere } });
      return id;
    }
    const PEOPLE: Array<[string, (w: World) => Promise<string | null>]> = [
      ['unknown', async () => null],
      ['working account elsewhere', (w) => person(w, 'active', { elsewhere: 'active' })],
      ['working account without any organization', (w) => person(w, 'active', {})],
      ['invited elsewhere', (w) => person(w, 'invited', { elsewhere: 'invited' })],
      ['invited elsewhere before this release', (w) => person(w, 'invited', { elsewhere: 'active' })],
      ['account inactive', (w) => person(w, 'inactive', {})],
      ['account suspended', (w) => person(w, 'suspended', { elsewhere: 'active' })],
      ['removed here, account lives', (w) => person(w, 'active', { here: 'inactive', elsewhere: 'active' })],
      ['removed here, account deleted', (w) => person(w, 'deleted', { here: 'inactive' })],
      [
        'deleted here, later a new account',
        async (w) => {
          const gone = await person(w, 'deleted', { here: 'inactive' });
          await prisma.user.update({ where: { id: gone }, data: { email: `deleted-${gone}@deleted.invalid` } });
          return person(w, 'active', { elsewhere: 'active' });
        },
      ],
    ];
    const typed = (w: World) => ` ${w.email.replace('person', 'PerSon')}`;
    const team = async (tenantId: string) => (await prisma.team.create({ data: { tenant_id: tenantId, name: `T ${randomUUID().slice(0, 4)}`, prefix: `T${randomUUID().slice(0, 3)}` } })).id;
    const inviteTo = async (w: World, teamId: string) => {
      const user = await users.createUserInTenant(w.A, { name: 'Typed Name', email: typed(w), teamId, type: 'enterprise', language: 'es-ES', metadata: 'typed' } as never);
      userIds.add(user.id);
      return user;
    };
    /** Everything of the person that is not the membership in A. */
    const rest = async (id: string) => ({
      user: await prisma.user.findUnique({ where: { id } }),
      elsewhere: await prisma.tenantUser.findMany({ where: { user_id: id }, orderBy: { id: 'asc' } }),
      account: accounts.get(id) && { ...accounts.get(id) },
    });

    it.each(PEOPLE)('%s: a pending membership, the normal mail, the same answer', async (_name, prepare) => {
      const w = await world();
      const known = await prepare(w);
      const teamId = await team(w.A);
      const before = known ? await rest(known) : null;
      const start = Date.now();
      gotrue.requests.length = 0;
      const logs = captureLogs();

      let user: Awaited<ReturnType<typeof inviteTo>>;
      let written: string;
      try {
        user = await inviteTo(w, teamId);
        written = logs.text();
      } finally {
        logs.restore();
      }

      if (known) expect(user.id).toBe(known);
      // AC-01, AC-10: the same fields and values for every row; nothing of the account
      const teamRow = await prisma.team.findUniqueOrThrow({ where: { id: teamId }, select: { id: true, name: true, prefix: true } });
      expect(user).toEqual({
        id: user.id,
        name: 'Typed Name',
        email: w.email,
        type: 'individual',
        status: 'invited',
        created_at: expect.any(Date),
        last_active_at: null,
        tenant_users: [{ access_groups: [] }],
        team_members: [{ team_id: teamId, role: 'member', team: teamRow }],
      });
      expect((await users.listByTenant(w.A)).filter((p) => p.id === user.id)).toEqual([user]);
      // the date is always the one of this invite (S-01), and there is one row
      const here = await prisma.tenantUser.findMany({ where: { tenant_id: w.A, user_id: user.id } });
      expect(here).toMatchObject([{ status: 'invited', name: 'Typed Name', email: w.email, last_active_at: null }]);
      expect(here[0].created_at.getTime()).toBeGreaterThanOrEqual(start - 1000);
      // the mail names the organization
      expect(mails).toHaveLength(1);
      expect(mails[0]).toMatchObject({ to: w.email, type: 'invite' });
      expect(mails[0].text).toContain((await prisma.tenant.findUniqueOrThrow({ where: { id: w.A } })).name);
      // no log line tells the address, the token or that an account existed
      expect(written.toLowerCase()).not.toContain(w.email);
      expect(written).not.toContain(mails[0].token);
      expect(written).toContain('invite_created');
      expect(await answer(links.peek('invite', mails[0].token))).toBe('ok');

      if (before?.user && before.user.status !== 'deleted') {
        // BR-03, NFR-01: the account is as it was, and the provider was not asked
        const after = await rest(user.id);
        expect(after.user).toEqual(before.user);
        expect(after.account).toEqual(before.account);
        expect(after.elsewhere.filter((r) => r.tenant_id !== w.A)).toEqual(before.elsewhere.filter((r) => r.tenant_id !== w.A));
        expect(gotrue.requests).toEqual([]);
      } else {
        expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('invited');
        expect(accounts.get(user.id)).toMatchObject({ email: w.email, confirmed: false });
      }
      // invited here now: the usual refusal, the same for everybody
      await clearMailCaps();
      expect(await answer(inviteTo(w, teamId))).toEqual(TAKEN);
      expect(mails).toHaveLength(1);
    });

    it.each(PEOPLE.flatMap(([name, prepare]) => (['mail', 'last seat'] as const).map((failure) => [name, failure, prepare] as const)))(
      '%s, then the %s fails: no membership, no link, and everything of the person stays (AC-12)',
      async (_name, failure, prepare) => {
        const w = await world();
        const known = await prepare(w);
        const teamId = await team(w.A);
        const other = known ? (await links.issue('invite', known, { tenantId: w.B })).linkToken : undefined;
        const before = await state(w);
        const accountsBefore = accounts.size;
        if (failure === 'mail') mailFails = true;
        else planFull = true;

        expect(await answer(inviteTo(w, teamId))).toEqual(failure === 'mail' ? LATER : [403, 'PLAN_LIMIT_REACHED']);

        expect(await state(w)).toEqual(before);
        expect(accounts.size).toBe(accountsBefore);
        if (other) expect(await answer(links.peek('invite', other))).toBe('ok');
        if (mails[0]) expect(await answer(links.peek('invite', mails[0].token))).toEqual([410, 'LINK_EXPIRED']);
      },
    );

    it('NFR-01: a known address needs at most three more queries than an unknown one', async () => {
      const count = async (prepare: (w: World) => Promise<string | null>) => {
        const w = await world();
        await prepare(w);
        const teamId = await team(w.A);
        queries = 0;
        await inviteTo(w, teamId);
        return queries;
      };
      const unknown = await count(async () => null);

      expect(unknown).toBeGreaterThan(10);
      for (const [, prepare] of PEOPLE) expect(await count(prepare)).toBeLessThanOrEqual(unknown + 3);
    });

    it('AC-02: while pending, the identity of every credential refuses this organization and does not list it', async () => {
      const w = await world();
      const id = await person(w, 'active', { elsewhere: 'active' });
      await inviteTo(w, await team(w.A));

      await expect(loadIdentityContext(prisma as never, id, { tenantId: w.A, sessionStart: undefined })).rejects.toBeInstanceOf(IdentityRefusedException);
      const elsewhere = await loadIdentityContext(prisma as never, id, { tenantId: w.B, sessionStart: undefined });
      expect(elsewhere.allowedTenants.map((t) => t.tenantId)).toEqual([w.B]);
    });

    it('AC-06: nothing of the earlier membership comes back: team, group and tokens', async () => {
      const w = await world();
      const id = await person(w, 'active', { here: 'inactive' });
      const [oldTeam, newTeam] = [await team(w.A), await team(w.A)];
      await prisma.teamMember.create({ data: { user_id: id, team_id: oldTeam, role: 'member' } });

      const user = await inviteTo(w, newTeam);

      expect(user.team_members.map((m) => m.team_id)).toEqual([newTeam]);
      expect(await prisma.teamMember.count({ where: { user_id: id } })).toBe(1);
    });

    it('a new address gets a person during the invite: it goes on once as for that person, and only the last link works', async () => {
      const w = await world();
      const teamId = await team(w.A);
      let id: string | undefined;
      duringMail = async () => {
        accounts.delete(byEmail(w.email)!.id);
        id = await person(w, 'active', { elsewhere: 'active' });
      };

      const user = await inviteTo(w, teamId);

      expect(user.id).toBe(id);
      expect(accounts.get(user.id)).toMatchObject({ password: 'Own-Passw0rd' });
      expect(mails).toHaveLength(2);
      expect(await answer(links.peek('invite', mails[0].token))).toEqual([410, 'LINK_EXPIRED']);
      expect(await answer(links.peek('invite', mails[1].token))).toBe('ok');
    });

    it('AC-13: a resend ends the older link only after its own mail, and leaves a working account alone', async () => {
      const w = await world();
      const id = await person(w, 'active', { elsewhere: 'active' });
      await inviteTo(w, await team(w.A));
      const elsewhere = (await links.issue('invite', id, { tenantId: w.B })).linkToken;
      const account = { ...accounts.get(id) };
      await clearMailCaps();
      gotrue.requests.length = 0;

      mailFails = true;
      expect(await answer(users.resendInvite(w.A, id))).toEqual(LATER);
      expect(await answer(links.peek('invite', mails[0].token))).toBe('ok');

      mailFails = false;
      expect(await answer(users.resendInvite(w.A, id))).toBe('ok');
      expect(await answer(links.peek('invite', mails[0].token))).toEqual([410, 'LINK_EXPIRED']);
      expect(await answer(links.peek('invite', mails[1].token))).toBe('ok');
      expect(await answer(links.peek('invite', elsewhere))).toBe('ok');
      expect(gotrue.requests).toEqual([]);
      expect(accounts.get(id)).toEqual(account);
    });

    const session = (userId: string) => ({ principal: 'jwt', userId });
    const memberships = async (id: string) =>
      Object.fromEntries((await prisma.tenantUser.findMany({ where: { user_id: id } })).map((m) => [m.tenant_id, m.status]));
    /** The status, name and account of everybody but the dates of change, which an undo may move. */
    const people = async (id: string) => ({
      user: await prisma.user.findUniqueOrThrow({ where: { id }, select: { status: true, name: true, email: true } }),
      rows: await prisma.tenantUser.findMany({ where: { user_id: id }, select: { tenant_id: true, status: true, name: true }, orderBy: { id: 'asc' } }),
    });

    it.each(PEOPLE)('%s: the link shows the step, and only that step joins', async (_name, prepare) => {
      const w = await world();
      const known = await prepare(w);
      const before = known ? await rest(known) : null;
      const { id } = await inviteTo(w, await team(w.A));
      const link = mails[0].token;
      const organizationName = (await prisma.tenant.findUniqueOrThrow({ where: { id: w.A } })).name;
      const accountStatus = (await prisma.user.findUniqueOrThrow({ where: { id } })).status;
      const pending = await state(w);

      if (accountStatus === 'inactive' || accountStatus === 'suspended') {
        const refused = [400, 'auth.invite.membership_not_active'];
        expect(await answer(invites.previewInvite(link))).toEqual(refused);
        expect(await answer(accept(link))).toEqual(refused);
        expect(await answer(invites.joinInvite(session(id), link))).toEqual(refused);
        expect(await state(w)).toEqual(pending);
        return;
      }

      const step = accountStatus === 'active' ? 'sign_in' : 'password';
      await expect(invites.previewInvite(link)).resolves.toEqual({ organizationName, step });
      // the other step, a token or another person: refused, and nothing changes (AC-16)
      expect(await answer(step === 'sign_in' ? accept(link) : invites.joinInvite(session(id), link))).toEqual([409, 'INVITE_STEP_CHANGED']);
      expect(await answer(invites.joinInvite(session(randomUUID()), link))).toEqual([403, 'INVITE_OTHER_PERSON']);
      for (const principal of ['pat', 'mcp_delegation']) {
        expect(await answer(invites.joinInvite({ userId: id, principal }, link))).toEqual([403, 'INTERACTIVE_SESSION_REQUIRED']);
      }
      expect(await state(w)).toEqual(pending);

      gotrue.requests.length = 0;
      expect(await answer(step === 'sign_in' ? invites.joinInvite(session(id), link) : accept(link))).toBe('ok');

      const here = await prisma.tenantUser.findFirstOrThrow({ where: { tenant_id: w.A, user_id: id } });
      const account = await prisma.user.findUniqueOrThrow({ where: { id } });
      expect([here.status, here.name, account.status]).toEqual(['active', account.name, 'active']); // BR-07
      if (step === 'sign_in') {
        // AC-03: the account, the provider and every other membership are as before the invite
        const after = await rest(id);
        expect(after.user).toEqual(before!.user);
        expect(after.account).toEqual(before!.account);
        expect(after.elsewhere.filter((r) => r.tenant_id !== w.A)).toEqual(before!.elsewhere.filter((r) => r.tenant_id !== w.A));
        expect(gotrue.requests).toEqual([]);
      } else {
        expect(account.name).toBe('Typed Name');
        expect(accounts.get(id)).toMatchObject({ password: PASSWORD, confirmed: true });
        expect((await memberships(id))[w.B]).toBe(before?.elsewhere.some((r) => r.tenant_id === w.B) ? 'invited' : undefined); // AC-04
      }
      expect(await answer(invites.previewInvite(link))).toEqual([409, 'LINK_USED']);
    });

    it.each(['A first', 'B first'])('AC-05: two organizations invited the same new address, both links work (%s)', async (order) => {
      const w = await world();
      const { id, link: linkA } = await invite(w.A, w.email);
      await clearMailCaps();
      const { link: linkB } = await invite(w.B, w.email);
      const [first, second] = order === 'A first' ? [linkA, linkB] : [linkB, linkA];

      expect(await answer(accept(first))).toBe('ok');
      expect(Object.values(await memberships(id)).sort()).toEqual(['active', 'invited']);
      await expect(invites.previewInvite(second)).resolves.toMatchObject({ step: 'sign_in' });
      expect(await answer(invites.joinInvite(session(id), second))).toBe('ok');
      expect(Object.values(await memberships(id))).toEqual(['active', 'active']);
    });

    it('AC-04, AC-24, AC-26: rows of before this release do not become members with an acceptance elsewhere; a failing provider restores all', async () => {
      const w = await world();
      const [old, own] = [await world(), await world()];
      const id = await person(w, 'invited', { elsewhere: 'active' });
      const row = { user_id: id, email: w.email, name: 'Own Name' };
      await prisma.tenantUser.create({ data: { ...row, tenant_id: old.A, status: 'suspended' } });
      await prisma.tenant.update({ where: { id: own.A }, data: { user_id: id } });
      await prisma.tenantUser.create({ data: { ...row, tenant_id: own.A, status: 'active' } });
      await inviteTo(w, await team(w.A));
      const link = mails[0].token;
      const before = await people(id);

      for (const fails of [(r: FakeRequest) => r.method === 'PUT' && !!r.body.password, (r: FakeRequest) => r.method === 'PUT' && !!r.body.email_confirm]) {
        failOnce = fails;
        expect(await answer(accept(link))).toEqual([500, expect.any(String)]);
        expect(await people(id)).toEqual(before);
      }

      // another request writes a changed row while the provider fails: the undo leaves that one alone
      duringProviderCall = async () => void (await prisma.tenantUser.updateMany({ where: { user_id: id, tenant_id: old.A }, data: { status: 'invited', updated_at: new Date(1) } }));
      failOnce = (r) => r.method === 'PUT';
      expect(await answer(accept(link))).toEqual([500, expect.any(String)]);
      expect(await memberships(id)).toEqual({ [w.A]: 'invited', [w.B]: 'active', [old.A]: 'invited', [own.A]: 'active' });
      await prisma.tenantUser.updateMany({ where: { user_id: id, tenant_id: old.A }, data: { status: 'suspended' } });

      expect(await answer(accept(link))).toBe('ok');
      expect(await memberships(id)).toEqual({ [w.A]: 'active', [w.B]: 'invited', [old.A]: 'inactive', [own.A]: 'active' });
      expect(await answer(users.updateStatusInTenant(old.A, id, 'active', 'operator'))).not.toBe('ok');
    });

    it('AC-17: one link joined twice at the same time: exactly one succeeds', async () => {
      const w = await world();
      const id = await person(w, 'active', { elsewhere: 'active' });
      await inviteTo(w, await team(w.A));
      const service = invites as unknown as { getUserWithTenantById(id: string): Promise<unknown> };
      const read = service.getUserWithTenantById.bind(invites);
      let readers = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => (release = resolve));
      const spy = jest.spyOn(service, 'getUserWithTenantById').mockImplementation(async (person_) => {
        const found = await read(person_);
        if (++readers === 2) release();
        await both;
        return found;
      });

      const results = await Promise.all([1, 2].map(() => answer(invites.joinInvite(session(id), mails[0].token))));
      spy.mockRestore();

      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(results.filter((r) => r !== 'ok')).toEqual([[400, 'auth.invite.already_used']]);
    });

    it.each([
      ['no organization', {}, false],
      ['an active membership in an organization that is not available', { elsewhere: 'active' as const }, true],
    ])('AC-18: working account with %s: the sign-in with the link gives a pass, which joins once', async (_name, rows, closed) => {
      const w = await world();
      const id = await person(w, 'active', rows);
      if (closed) await prisma.tenant.update({ where: { id: w.B }, data: { status: 'suspended' } });
      await inviteTo(w, await team(w.A));
      const link = mails[0].token;
      const login = (inviteLinkToken?: string) => signIn.login({ email: w.email, password: 'Own-Passw0rd', inviteLinkToken });

      const { joinPass, ...nothingElse } = (await login(link)) as { joinPass: string };
      expect(nothingElse).toEqual({});
      expect(joinPass).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // without a live link of this person it answers as today
      const stranger = (await links.issue('invite', randomUUID(), { tenantId: w.A })).linkToken;
      for (const other of [undefined, stranger, 'unknown']) {
        const answered = await login(other).then((value) => Object.keys(value), (e) => [e.getStatus()]);
        expect(answered).toEqual(closed ? expect.arrayContaining(['accessToken']) : [401]);
      }

      // a two-step ticket is no pass (the code is still missing), and another link needs another pass
      const ticket = await tickets.issue({ userId: id, purpose: 'login_mfa', session: { accessToken: 'a', refreshToken: 'r' } });
      const refused = [401, 'JOIN_PASS_INVALID'];
      expect(await answer(invites.acceptInvite({ linkToken: link, joinPass: ticket }))).toEqual(refused);
      expect(await answer(invites.acceptInvite({ linkToken: stranger, joinPass }))).toEqual(refused);
      expect((await memberships(id))[w.A]).toBe('invited');

      const twice = await Promise.all([1, 2].map(() => answer(invites.acceptInvite({ linkToken: link, joinPass }))));
      expect(twice.filter((r) => r === 'ok')).toHaveLength(1);
      expect((await memberships(id))[w.A]).toBe('active');
      expect(accounts.get(id)).toMatchObject({ password: 'Own-Passw0rd' });
      // now an organization is open: the normal session
      await expect(login()).resolves.toMatchObject({ accessToken: 'session' });
    });

    it('AC-18: with two-step verification the code comes first: the sign-in gives only the ticket', async () => {
      const w = await world();
      const id = await person(w, 'active', {});
      accounts.get(id)!.factors = ['factor-1'];
      await inviteTo(w, await team(w.A));

      const answered = await signIn.login({ email: w.email, password: 'Own-Passw0rd', inviteLinkToken: mails[0].token });

      expect(answered).toEqual({ mfaRequired: true, mfaEnrolled: true, mfaTicket: expect.any(String) });
      expect(await answer(invites.acceptInvite({ linkToken: mails[0].token, joinPass: (answered as { mfaTicket: string }).mfaTicket }))).toEqual([401, 'JOIN_PASS_INVALID']);
      expect((await memberships(id))[w.A]).toBe('invited');
    });

    it('AC-19: after joining, a sign-in opens the oldest organization and lists the new one', async () => {
      const w = await world();
      const id = await person(w, 'active', { elsewhere: 'active' });
      await inviteTo(w, await team(w.A));
      await invites.joinInvite(session(id), mails[0].token);

      const found = await (signIn as unknown as { getUserWithTenant(id: string): Promise<{ tenant_users: Array<{ tenant_id: string; status: string }> }> }).getUserWithTenant(id);

      expect(signInMembership(found.tenant_users)?.tenant_id).toBe(w.B);
      expect(found.tenant_users.map((m) => [m.tenant_id, m.status])).toEqual([[w.B, 'active'], [w.A, 'active']]);
    });

    it('a signup link that is still open ends before the password of the invite is written', async () => {
      const w = await world();
      const { id, link } = await invite(w.A, w.email);
      const signup = (await links.issue('signup', id)).linkToken;
      let seen: unknown;
      duringProviderCall = async () => void (seen = await answer(links.peek('signup', signup)));

      expect(await answer(accept(link))).toBe('ok');

      expect(seen).toEqual([410, 'LINK_EXPIRED']);
    });

    it('AC-01: the invite of a working account is cancelled, and the next one is a new invite', async () => {
      const w = await world();
      const id = await person(w, 'active', { elsewhere: 'active' });
      const teamId = await team(w.A);
      await inviteTo(w, teamId);
      await users.deleteInTenant(w.A, id);
      await clearMailCaps();

      expect((await inviteTo(w, teamId)).status).toBe('invited');
      expect(accounts.has(id)).toBe(true);
    });
  });

  describe('an address typed with other capitals', () => {
    const capitals = (email: string) => email.replace('person', 'PerSon').replace('attack', 'Attack');
    const person = async (email: string) => {
      const id = randomUUID();
      userIds.add(id);
      await prisma.user.create({ data: { id, email, name: 'Person', type: 'enterprise', status: 'active' } });
      add(email, { id, confirmed: true, password: PASSWORD });
      return id;
    };
    const recoveries = async (email: string) => {
      await clearMailCaps();
      mails.length = 0;
      const neutral = await passwords.forgotPassword({ email });
      for (let i = 0; i < 50 && mails.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      return { neutral, to: mails.map((m) => m.to) };
    };
    /** The lookups of the password sign-in and of the social sign-in. */
    const lookups = async (email: string) => [
      (await (signIn as unknown as { getUserByEmail(e: string): Promise<{ id: string } | null> }).getUserByEmail(email))?.id,
      (await (OAuthBridgeService.prototype as unknown as { loadUser(e: string): Promise<{ id: string } | null> }).loadUser.call({ prisma }, email))?.id,
    ];

    it.each([
      ['stored in lower case', (e: string) => e, capitals],
      ['an older row stored with capitals', capitals, (e: string) => e],
    ])('%s: the recovery mail goes to the stored address, and both sign-ins find the row', async (_name, stored, typed) => {
      const w = await world();
      const id = await person(stored(w.email));

      const sent = await recoveries(typed(w.email));

      expect(sent.to).toEqual([stored(w.email)]);
      expect(sent.neutral).toEqual(await passwords.forgotPassword({ email: `nobody-${w.email}` }));
      expect(await lookups(typed(w.email))).toEqual([id, id]);
    });

    it('two rows that differ only in capitals: the exact one, otherwise nobody', async () => {
      const w = await world();
      const lower = await person(w.email);
      const upper = await person(capitals(w.email));

      expect((await recoveries(capitals(w.email))).to).toEqual([capitals(w.email)]);
      expect(await lookups(w.email)).toEqual([lower, lower]);
      expect(await lookups(capitals(w.email))).toEqual([upper, upper]);
      expect((await recoveries(w.email.toUpperCase())).to).toEqual([]);
      expect(await lookups(w.email.toUpperCase())).toEqual([undefined, undefined]);
    });
  });

  it('AC-10: a password set with "forgot password" leaves the person invited and unable to sign in', async () => {
    const w = await world();
    const person = await invite(w.A, w.email);
    await passwords.forgotPassword({ email: w.email });
    for (let i = 0; i < 200 && mails.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    const recovery = mails.find((m) => m.type === 'recovery')!;

    await passwords.resetPassword({ linkToken: recovery.token, newPassword: 'Recovered-Passw0rd' });

    expect((await prisma.user.findUniqueOrThrow({ where: { id: person.id } })).status).toBe('invited');
    expect(accounts.get(person.id)).toMatchObject({ password: 'Recovered-Passw0rd', confirmed: true });
    expect(await answer(signIn.login({ email: w.email, password: 'Recovered-Passw0rd' }))).toEqual([401, 'User not found or inactive']);
  });
});
