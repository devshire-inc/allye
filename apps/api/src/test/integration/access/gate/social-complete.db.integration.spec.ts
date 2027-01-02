import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import { DisposableDomains } from '../../../../access/gate/disposable-domains.js';
import type { SignupLimits } from '../../../../access/gate/gate.config.js';
import { OrphanGotrueCleanup } from '../../../../access/gate/orphan-gotrue.cleanup.js';
import { RedeemService } from '../../../../access/gate/redeem.service.js';
import { SignupGateService } from '../../../../access/gate/signup-gate.service.js';
import { SocialCompleteService } from '../../../../access/gate/social-complete.service.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { TermsRepository } from '../../../../modules/terms/infrastructure/terms.repository.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { cleanupHookSeeds, createHookSeedTracker, seedUserTenantMembership } from '../hook-credentials-db.harness.js';
import { describeDb } from '../../modules/projects/projects-db.harness.js';

/**
 * ALY-377 AC-01, AC-08, AC-16, AC-17 on real PostgreSQL (ciOnly: skipped locally without OAUTH_DATABASE_URL).
 * Real sign-up gate, account transaction, repositories, AuthBridgeStore and lock; only the sign-in provider is a fake. Run alone:
 * OAUTH_DATABASE_URL=<url> DATABASE_URL=<url> NODE_ENV=test bunx jest --runInBand --forceExit --testPathPatterns "test/integration/access/gate/social-complete"
 */
const NO_LIMIT: SignupLimits = { address: 1000, network: 1000, domain: 1000, total: 1000 };
const IP = '203.0.113.7';
const CHALLENGE = 'c'.repeat(43);
const TERMS = { acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION };

// ciOnly
describeDb('sign-up on PostgreSQL (ALY-377 AC-01, AC-08, AC-16, AC-17)', () => {
  /** Two API instances on one database. */
  let first: PrismaService;
  let second: PrismaService;
  let createdPlanId: string | undefined;
  let reactivatedPlanId: string | undefined;
  let domain: string;
  let secret: string;
  /** Provider users: id -> address. */
  let provider: Map<string, string>;
  const userIds = new Set<string>();

  class FailingTerms extends TermsService {
    override async record(): Promise<void> {
      throw new Error('injected failure after account rows');
    }
  }

  const build = (limits: SignupLimits | null = NO_LIMIT, options: { prisma?: PrismaService; failTerms?: boolean } = {}) => {
    const prisma = options.prisma ?? first;
    const config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? secret : undefined) } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    const store = new AuthBridgeStore(prisma, encryption, config);
    const terms = new (options.failTerms ? FailingTerms : TermsService)(new TermsRepository(prisma));
    const repository = new WaitlistRepository(prisma);
    const users = new UsersRepository(prisma);
    const supabase = {
      validateSupabaseTokenAndGetAal: async (id: string) => ({ userId: id, email: provider.get(id), aal: 'aal1' }),
      findUserIdByEmail: async (email: string) => [...provider].find(([, address]) => address === email)?.[0] ?? null,
      createConfirmedUser: async ({ id, email }: { id: string; email: string }) => {
        provider.set(id, email);
        userIds.add(id);
        return { id };
      },
      createSessionFor: async (id: string) => ({ access_token: id, refresh_token: 'rt' }),
      deleteAuthUser: async (id: string) => (provider.delete(id) ? 'deleted' : 'not_found'),
    } as never;
    const authentication = { getUserWithTenant: async (id: string) => ({ id }), buildLoginResult: async (user: { id: string }) => user } as never;
    const none = {} as never;
    const gate = new SignupGateService({ open: true, limits }, repository, DisposableDomains.fromList([]), store, terms);
    const redeem = new RedeemService(prisma, repository, none, none, terms, none, users, none);
    const service = new SocialCompleteService(prisma, gate, store, terms, supabase, users, redeem, new OrphanGotrueCleanup(users, supabase), authentication);
    const finish = async (email: string, ip = IP) => {
      const { intent } = await gate.openIntent({ email });
      return (await service.complete({ intent, ...TERMS }, { ip, userAgent: 'jest/1' })) as unknown as { id: string };
    };
    const count = (name: string, value: string) => store.count('code_limit', `signup:${name}:${store.hmac(`signup-${name}`, value)}`);
    return { prisma, store, gate, service, finish, count };
  };

  const rows = async (email: string) => {
    const user = await first.user.findFirst({ where: { email }, select: { id: true, status: true } });
    if (!user) return null;
    const mine = { user_id: user.id };
    return {
      status: user.status,
      tenants: await first.tenant.count({ where: mine }),
      members: await first.tenantUser.count({ where: mine }),
      teams: await first.teamMember.count({ where: mine }),
      terms: await first.termsAcceptance.count({ where: mine }),
      subscriptions: await first.subscription.count({ where: { tenant_id: { in: (await first.tenant.findMany({ where: mine })).map((t) => t.id) } } }),
    };
  };
  const ACCOUNT = { status: 'active', tenants: 1, members: 1, teams: 1, terms: 2, subscriptions: 1 };
  const codeOf = (error: unknown) => (error as { getResponse: () => { code: string } }).getResponse().code;

  beforeAll(async () => {
    first = new PrismaService();
    second = new PrismaService();
    await Promise.all([first.$connect(), second.$connect()]);
    const plan = await first.plan.findFirst({ where: { name: 'Free' } });
    if (!plan) createdPlanId = (await first.plan.create({ data: { name: 'Free', type: 'free', trial_days: 0, is_active: true } })).id;
    else if (!plan.is_active) reactivatedPlanId = (await first.plan.update({ where: { id: plan.id }, data: { is_active: true } })).id;
  }, 120_000);

  beforeEach(() => {
    domain = `c${randomBytes(6).toString('hex')}.example`;
    // The counter keys depend on it, so every test starts with empty counters
    secret = randomBytes(32).toString('hex');
    provider = new Map();
  });

  afterEach(async () => {
    const ids = [...userIds];
    const tenantIds = (await first.tenant.findMany({ where: { user_id: { in: ids } }, select: { id: true } })).map((t) => t.id);
    const here = { tenant_id: { in: tenantIds } };
    await first.termsAcceptance.deleteMany({ where: { user_id: { in: ids } } });
    await first.tenantUserAccessGroup.deleteMany({ where: { user: here } });
    await first.accessGroupPermission.deleteMany({ where: { group: here } });
    await first.accessGroup.deleteMany({ where: here });
    await first.teamMember.deleteMany({ where: { user_id: { in: ids } } });
    await first.subscription.deleteMany({ where: here });
    await first.team.deleteMany({ where: here });
    await first.tenantUser.deleteMany({ where: here });
    await first.user.deleteMany({ where: { id: { in: ids } } });
    await first.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await first.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE id LIKE 'signup:%' OR kind IN ('social_intent', 'oauth_code')`;
    userIds.clear();
  }, 60_000);

  afterAll(async () => {
    if (createdPlanId) await first.plan.delete({ where: { id: createdPlanId } }).catch(() => undefined);
    if (reactivatedPlanId) await first.plan.update({ where: { id: reactivatedPlanId }, data: { is_active: false } });
    await Promise.all([first?.$disconnect(), second?.$disconnect()]);
  });

  it('after a mailed code: the account with its organization, team, plan and terms (AC-01)', async () => {
    const h = build();
    const { id } = await h.finish(`ana@${domain}`);
    expect(await rows(`ana@${domain}`)).toEqual(ACCOUNT);
    expect([...provider]).toEqual([[id, `ana@${domain}`]]);
    expect([await h.count('address', IP), await h.count('domain', domain), await h.count('total', 'all')]).toEqual([1, 1, 1]);
  });

  it('after Google: the provider user gets the account, and the answer is a one-time code', async () => {
    const h = build();
    const id = randomUUID();
    userIds.add(id);
    provider.set(id, `ana@${domain}`);
    const session = { access_token: id, refresh_token: 'rt' };
    const { intent } = await h.gate.openIntent({ email: `ana@${domain}`, challenge: CHALLENGE, social: { provider: 'google', name: 'Ana', session } });
    const { code } = (await h.service.complete({ intent, ...TERMS }, { ip: IP })) as { code: string };
    expect(await rows(`ana@${domain}`)).toEqual(ACCOUNT);
    expect((await h.store.peek('oauth_code', AuthBridgeStore.sha256(code)))?.userId).toBe(id);
    await expect(h.service.complete({ intent, ...TERMS }, { ip: IP })).rejects.toMatchObject({ status: 400 });
  });

  it('a failure after the account rows were written takes everything back: rows, places and the provider user', async () => {
    const h = build(NO_LIMIT, { failTerms: true });
    await expect(h.finish(`ana@${domain}`)).rejects.toMatchObject({ status: 500 });
    expect(await rows(`ana@${domain}`)).toBeNull();
    expect(await first.tenant.count({ where: { user_id: { in: [...userIds] } } })).toBe(0);
    expect(provider.size).toBe(0);
    expect([await h.count('address', IP), await h.count('domain', domain), await h.count('total', 'all')]).toEqual([0, 0, 0]);
    await build().finish(`ana@${domain}`);
    expect(await rows(`ana@${domain}`)).toEqual(ACCOUNT);
  });

  it('the last place of the day goes to one of eight people who finish together on two servers (AC-08)', async () => {
    const limits = { ...NO_LIMIT, total: 3 };
    const servers = [build(limits), build(limits, { prisma: second })];
    for (const name of ['one', 'two']) await servers[0].finish(`${name}@${domain}`);
    const late = Array.from({ length: 8 }, (_, i) => `late${i}@${domain}`);
    const results = await Promise.allSettled(late.map((email, i) => servers[i % 2].finish(email, `203.0.113.${i + 1}`)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.flatMap((r) => (r.status === 'rejected' ? [codeOf(r.reason)] : []))).toEqual(Array(7).fill('SIGNUP_LIMITED'));
    expect(await first.user.count({ where: { email: { endsWith: `@${domain}` } } })).toBe(3);
    expect(provider.size).toBe(3);
    expect(await servers[1].count('total', 'all')).toBe(3);
  }, 60_000);

  it('two spellings of one mailbox that finish together make one account (AC-17)', async () => {
    const servers = [build(), build(NO_LIMIT, { prisma: second })];
    const name = `ana${randomBytes(5).toString('hex')}`;
    const results = await Promise.allSettled([servers[0].finish(`${name}@gmail.com`), servers[1].finish(`a.na${name.slice(3)}+x@googlemail.com`)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(provider.size).toBe(1);
    expect(await first.user.count({ where: { id: { in: [...userIds] } } })).toBe(1);
  });

  it('the account transactions of one mailbox run one after the other, also without limits and without the lock of the finish (AC-17)', async () => {
    const servers = [build(null), build(null, { prisma: second })];
    const join = (server: (typeof servers)[number], email: string) =>
      server.prisma.$transaction(async (tx) => {
        await server.gate.claim(tx, email, IP, 'code');
        // Time for the other transaction to look for the mailbox too
        await new Promise((resolve) => setTimeout(resolve, 300));
        const id = randomUUID();
        userIds.add(id);
        await tx.user.create({ data: { id, email, name: 'Ana', type: 'enterprise' } });
      });
    const results = await Promise.allSettled([join(servers[0], `ana@${domain}`), join(servers[1], `ana+x@${domain}`)]);
    expect(results.flatMap((r) => (r.status === 'rejected' ? [codeOf(r.reason)] : []))).toEqual(['SIGNUP_MAILBOX_IN_USE']);
  });

  it('another spelling of a mailbox with an account is refused, also for Googlemail and an international domain (AC-17)', async () => {
    const h = build();
    const name = `ana${randomBytes(5).toString('hex')}`;
    await h.finish(`${name}@gmail.com`);
    await h.finish(`ana@${domain}`);
    await h.finish(`ana@bücher-${domain}`);
    for (const email of [`${name}@googlemail.com`, `A.${name.slice(1)}+news@gmail.com`, `ana+news@${domain}`, `ana+news@bücher-${domain}`]) {
      await expect(h.gate.check(email, IP).catch((error) => Promise.reject(codeOf(error)))).rejects.toBe('SIGNUP_MAILBOX_IN_USE');
    }
    await expect(h.gate.check(`ANA@${domain}`, IP).catch((error) => Promise.reject(codeOf(error)))).rejects.toBe('ACCESS_ALREADY_REDEEMED');
    await expect(h.gate.check(`an.a@${domain}`, IP)).resolves.toMatchObject({ email: `an.a@${domain}` });
    await expect(h.gate.check(`ana@other-${domain}`, IP)).resolves.toBeDefined();
  });

  it('thirty people of one company at one address sign up together; the next one is over the limit (AC-16)', async () => {
    const h = build({ ...NO_LIMIT, address: 30 });
    const people = Array.from({ length: 30 }, (_, i) => `person${i}@${domain}`);
    await Promise.all(people.map((email) => h.finish(email)));
    expect(await first.user.count({ where: { email: { in: people }, status: 'active' } })).toBe(30);
    await expect(h.finish(`late@${domain}`).catch((error) => Promise.reject(codeOf(error)))).rejects.toBe('SIGNUP_LIMITED');
  }, 120_000);

  it('thirty invited people of one company join when every limit is reached, and take no place (AC-16)', async () => {
    const h = build({ address: 0, network: 0, domain: 0, total: 0 });
    await expect(h.finish(`ana@${domain}`).catch((error) => Promise.reject(codeOf(error)))).rejects.toBe('SIGNUP_LIMITED');
    const seeds = createHookSeedTracker();
    try {
      const { tenantId } = await seedUserTenantMembership(first, seeds);
      const invited = [];
      for (let i = 0; i < 30; i += 1) {
        const person = await seedUserTenantMembership(first, seeds, { userStatus: 'invited', membershipStatus: 'invited' });
        await first.tenantUser.updateMany({ where: { user_id: person.userId }, data: { tenant_id: tenantId } });
        invited.push(person.userId);
      }
      const links = { peek: async (_kind: string, token: string) => ({ userId: token, payload: { tenantId } }), consume: async () => undefined, revokeOthers: async () => undefined };
      const invites = new InviteService({ translate: async (key: string) => key } as never, {} as never, first, links as never, new TermsService(new TermsRepository(first)));
      await Promise.all(invited.map((linkToken) => invites.acceptInvite({ linkToken, ...TERMS })));
      expect(await first.user.count({ where: { id: { in: invited }, status: 'active' } })).toBe(30);
      expect(await first.tenantUser.count({ where: { user_id: { in: invited }, tenant_id: tenantId, status: 'active' } })).toBe(30);
      expect(await h.count('total', 'all')).toBe(0);
    } finally {
      await first.termsAcceptance.deleteMany({ where: { user_id: { in: [...seeds.userIds] } } });
      await first.tenantUser.deleteMany({ where: { user_id: { in: [...seeds.userIds] } } });
      await cleanupHookSeeds(first, seeds);
    }
  }, 120_000);
});
