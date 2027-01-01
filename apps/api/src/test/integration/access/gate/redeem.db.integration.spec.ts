import { randomBytes, randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import { RedeemService } from '../../../../access/gate/redeem.service.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { TermsRepository } from '../../../../modules/terms/infrastructure/terms.repository.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { describeDb } from '../../modules/projects/projects-db.harness.js';

/**
 * ALY-243.4 AC-06, AC-08, AC-09, AC-21, AC-22 on real PostgreSQL (ciOnly: skipped locally without OAUTH_DATABASE_URL,
 * failed in CI without it; a skipped run is never evidence).
 *
 * Needs the disposable loopback *_oauth_test database (DATABASE_URL = OAUTH_DATABASE_URL, schema pushed by
 * `node scripts/oauth-v2/database.cjs prepare`, which already has the gated_access columns). GoTrue is a fake
 * directory (SupabaseService is never constructed); everything else is the real RedeemService, repositories and
 * Postgres. Rows are tagged by a random per-test tag in the email and cleaned up by tracked ids.
 * Run alone: OAUTH_DATABASE_URL=<url> DATABASE_URL=<url> NODE_ENV=test bunx jest --runInBand --forceExit --testPathPatterns "test/integration/access/gate/redeem"
 */
// ciOnly
describeDb('redeem on PostgreSQL (ALY-243.4 AC-06, AC-08, AC-09, AC-21, AC-22)', () => {
  let prisma: PrismaService;
  const extra: PrismaService[] = [];
  let tag: string;
  let freePlanId: string;
  let createdPlan = false;
  let reactivatedPlan = false;
  const userIds = new Set<string>();

  /** In-memory GoTrue. `failCreate` / `delayMs` inject faults. */
  class FakeGoTrue {
    directory = new Map<string, { email: string; confirmed: boolean }>();
    lookups = 0;
    created: string[] = [];
    deleted: string[] = [];
    delayMs = 0;
    async findUserIdByEmail(email: string) {
      this.lookups += 1;
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      for (const [id, u] of this.directory) if (u.email.toLowerCase() === email.toLowerCase()) return id;
      return null;
    }
    async isEmailConfirmed(id: string) {
      return this.directory.get(id)?.confirmed ?? false;
    }
    async deleteUser(id: string) {
      this.deleted.push(id);
      return this.directory.delete(id);
    }
    async createConfirmedUser(p: { email: string; id?: string }) {
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      const id = p.id ?? randomUUID();
      if (this.directory.has(id)) throw new Error('auth.user_create_failed');
      this.directory.set(id, { email: p.email, confirmed: true });
      this.created.push(id);
      userIds.add(id);
      return { id };
    }
  }

  let gotrue: FakeGoTrue;
  const consume = jest.fn(async (_t: string, _k: string) => ({ userId: 'x' }));
  const sendWelcome = jest.fn(async (_e: string) => true);
  const email = () => `redeem-${tag}@example.com`;
  const TOKEN = 'link-token-for-tests';

  let realLinks: LinkService;
  const serviceFor = (client: PrismaService): RedeemService => {
    const waitlist = new WaitlistRepository(client);
    const accessLinks = { peekEntryId: jest.fn(async () => currentEntry), registerAttempt: jest.fn(async () => undefined) };
    const terms = new TermsService(new TermsRepository(client));
    return new RedeemService(
      client,
      waitlist,
      accessLinks as never,
      { consume, revokeOthers: (id: string) => realLinks.revokeOthers(id) } as never,
      terms,
      gotrue as never,
      new UsersRepository(client),
      { sendWelcome } as never,
    );
  };
  let currentEntry = '';

  const dto = (over: Record<string, unknown> = {}) => ({
    linkToken: TOKEN,
    name: `Jane Redeem ${tag}`,
    password: 'Passw0rd!x',
    acceptedTerms: true,
    termsVersion: TERMS_VERSION,
    privacyVersion: PRIVACY_VERSION,
    ...over,
  });

  const insertEntry = async (over: { status?: string } = {}): Promise<string> => {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO public.waitlist_entries (email, identity_key, status, approval_mode, approved_at, access_expires_at)
      VALUES (${email()}, ${`redeem-${tag}@example.com`}, ${over.status ?? 'approved'}, 'auto',
              ${new Date(Date.now() - 60_000)}, ${new Date(Date.now() + 3_600_000)})
      RETURNING id::text AS id`;
    currentEntry = rows[0].id;
    return currentEntry;
  };
  const entryRow = async (id: string) =>
    (
      await prisma.$queryRaw<Array<{ status: string; claimed_at: Date | null; redeemed_at: Date | null; user_id: string | null }>>`
        SELECT status, claimed_at, redeemed_at, user_id FROM public.waitlist_entries WHERE id = ${id}::uuid`
    )[0];

  const countFor = async (ids: string[]) => {
    const tenants = await prisma.tenant.findMany({ where: { user_id: { in: ids } }, select: { id: true } });
    const tenantIds = tenants.map((t) => t.id);
    return {
      tenants: tenants.length,
      teams: await prisma.team.count({ where: { tenant_id: { in: tenantIds } } }),
      users: await prisma.user.count({ where: { id: { in: ids }, status: 'active' } }),
      subscriptions: await prisma.subscription.count({ where: { tenant_id: { in: tenantIds }, plan_id: freePlanId } }),
      terms: await prisma.termsAcceptance.count({ where: { user_id: { in: ids } } }),
      tenantUsers: await prisma.tenantUser.count({ where: { tenant_id: { in: tenantIds } } }),
      adminGroups: await prisma.accessGroup.count({ where: { tenant_id: { in: tenantIds }, name: 'Admin' } }),
      groupLinks: await prisma.tenantUserAccessGroup.count({ where: { user: { tenant_id: { in: tenantIds } } } }),
    };
  };
  const rowsForEmail = async () => prisma.user.count({ where: { email: { equals: email(), mode: 'insensitive' } } });
  const tenantsLike = async () => prisma.tenant.count({ where: { name: { contains: `Redeem ${tag}` } } });

  const codeOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof HttpException) return String((e.getResponse() as { code?: string }).code ?? e.getStatus());
      throw e;
    }
    throw new Error('expected rejection');
  };

  // Signup wrote the membership as `active` from the start; only users.status waited for the email.
  const seedLegacy = async (status: 'inactive' | 'deleted', id: string) => {
    userIds.add(id);
    const tenant = await prisma.tenant.create({ data: { user_id: id, name: `Legacy Redeem ${tag}`, type: 'individual', status: 'active', plan_id: freePlanId } });
    const team = await prisma.team.create({ data: { tenant_id: tenant.id, name: 'Legacy', prefix: 'LEGA' } });
    await prisma.user.create({ data: { id, email: email(), name: 'Legacy', type: 'enterprise', status } });
    await prisma.tenantUser.create({ data: { tenant_id: tenant.id, user_id: id, email: email(), name: 'Legacy', status: 'active' } });
    await prisma.teamMember.create({ data: { user_id: id, team_id: team.id, role: 'member' } });
    return tenant.id;
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    const existing = await prisma.plan.findFirst({ where: { name: 'Free' } });
    if (!existing) {
      freePlanId = (await prisma.plan.create({ data: { name: 'Free', type: 'free', trial_days: 0, is_active: true } })).id;
      createdPlan = true;
    } else {
      freePlanId = existing.id;
      if (!existing.is_active) {
        await prisma.plan.update({ where: { id: existing.id }, data: { is_active: true } });
        reactivatedPlan = true;
      }
    }
    const key64 = randomBytes(32).toString('hex');
    const config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? key64 : undefined) } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    realLinks = new LinkService(new AuthBridgeStore(prisma, encryption, config));
  }, 120_000);

  beforeEach(() => {
    tag = randomBytes(6).toString('hex');
    gotrue = new FakeGoTrue();
    consume.mockClear();
    sendWelcome.mockClear();
  });

  afterEach(async () => {
    const ids = [...userIds];
    const tenantIds = (await prisma.tenant.findMany({ where: { user_id: { in: ids } }, select: { id: true } })).map((t) => t.id);
    await prisma.$executeRaw`DELETE FROM public.waitlist_entries WHERE identity_key = ${`redeem-${tag}@example.com`}`;
    await prisma.termsAcceptance.deleteMany({ where: { user_id: { in: ids } } });
    await prisma.tenantUserAccessGroup.deleteMany({ where: { user: { tenant_id: { in: tenantIds } } } });
    await prisma.accessGroupPermission.deleteMany({ where: { group: { tenant_id: { in: tenantIds } } } });
    await prisma.accessGroup.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.teamMember.deleteMany({ where: { user_id: { in: ids } } });
    await prisma.subscription.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.team.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    for (const id of ids) await prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE user_id::text = ${id}`.catch(() => undefined);
    userIds.clear();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (createdPlan) await prisma.plan.delete({ where: { id: freePlanId } }).catch(() => undefined);
    else if (reactivatedPlan) await prisma.plan.update({ where: { id: freePlanId }, data: { is_active: false } });
    await Promise.all(extra.map((c) => c.$disconnect()));
    await prisma?.$disconnect();
  });

  it('AC-06: one tenant, team, active user, Free subscription, Admin group + link, terms and privacy rows; entry redeemed; link consumed; welcome sent; no session', async () => {
    const entryId = await insertEntry();
    const out = await serviceFor(prisma).redeem(dto(), { userAgent: 'jest/1' });
    expect(out).toEqual({ created: true, email: email() });
    expect(JSON.stringify(out)).not.toMatch(/session|token/i);

    const gtId = gotrue.created[0];
    expect(gotrue.created).toHaveLength(1);
    expect(await countFor([gtId])).toEqual({ tenants: 1, teams: 1, users: 1, subscriptions: 1, terms: 2, tenantUsers: 1, adminGroups: 1, groupLinks: 1 });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: gtId } });
    expect(user).toMatchObject({ email: email(), status: 'active' });
    const perms = await prisma.accessGroupPermission.count({ where: { group: { tenant: { user_id: gtId } }, is_granted: true } });
    expect(perms).toBeGreaterThan(10);
    const acceptances = await prisma.termsAcceptance.findMany({ where: { user_id: gtId }, orderBy: { document_type: 'asc' } });
    expect(acceptances.map((a) => [a.document_type, a.terms_version])).toEqual([
      ['privacy', PRIVACY_VERSION],
      ['terms', TERMS_VERSION],
    ]);
    expect(acceptances[0].user_agent).toBe('jest/1');
    const entry = await entryRow(entryId);
    expect(entry.status).toBe('redeemed');
    expect(entry.redeemed_at).not.toBeNull();
    expect(entry.user_id).toBe(gtId);
    expect(consume).toHaveBeenCalledWith('access', TOKEN);
    expect(sendWelcome).toHaveBeenCalledWith(email());
  }, 60_000);

  it('AC-07: stale terms create nothing (no rows, no GoTrue user, entry untouched)', async () => {
    const entryId = await insertEntry();
    expect(await codeOf(serviceFor(prisma).redeem(dto({ acceptedTerms: false }), {}))).toBe('TERMS_NOT_ACCEPTED');
    expect(await codeOf(serviceFor(prisma).redeem(dto({ termsVersion: '1999-01-01' }), {}))).toBe('TERMS_VERSION_STALE');
    expect(gotrue.created).toHaveLength(0);
    expect(gotrue.lookups).toBe(0);
    expect(await rowsForEmail()).toBe(0);
    expect((await entryRow(entryId)).status).toBe('approved');
  });

  it('AC-08: a failure INSIDE the transaction rolls everything back, deletes only the own GoTrue user, reverts the claim and keeps the link usable', async () => {
    const entryId = await insertEntry();
    const orphan = randomUUID();
    userIds.add(orphan);
    gotrue.directory.set(orphan, { email: email(), confirmed: false }); // cleaned by lookup, must not be touched again
    const service = serviceFor(prisma);
    jest.spyOn(TermsService.prototype, 'record').mockRejectedValueOnce(new Error('injected failure inside the tx'));

    await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(HttpException);

    expect(gotrue.created).toHaveLength(1);
    expect(gotrue.deleted).toEqual([orphan, gotrue.created[0]]);
    expect(gotrue.directory.size).toBe(0);
    expect(await rowsForEmail()).toBe(0);
    expect(await tenantsLike()).toBe(0);
    expect(await countFor([gotrue.created[0]])).toEqual({ tenants: 0, teams: 0, users: 0, subscriptions: 0, terms: 0, tenantUsers: 0, adminGroups: 0, groupLinks: 0 });
    const entry = await entryRow(entryId);
    expect(entry).toMatchObject({ status: 'approved', claimed_at: null, user_id: null });
    expect(consume).not.toHaveBeenCalled();
    expect(sendWelcome).not.toHaveBeenCalled();

    // the link is still usable: the retry succeeds
    jest.restoreAllMocks();
    await expect(service.redeem(dto(), {})).resolves.toEqual({ created: true, email: email() });
    expect((await entryRow(entryId)).status).toBe('redeemed');
  }, 60_000);

  it('AC-08: a failure right after the GoTrue user is created (transaction cannot run) is compensated', async () => {
    const entryId = await insertEntry();
    const service = serviceFor(prisma);
    jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('connection lost'));
    await expect(service.redeem(dto(), {})).rejects.toBeInstanceOf(HttpException);
    expect(gotrue.directory.size).toBe(0);
    expect(gotrue.deleted).toEqual(gotrue.created);
    expect(await rowsForEmail()).toBe(0);
    expect(await entryRow(entryId)).toMatchObject({ status: 'approved', claimed_at: null });
  }, 60_000);

  it('AC-09: two parallel redeems of one link create one account; the loser answers a link error before touching GoTrue', async () => {
    const entryId = await insertEntry();
    const second = new PrismaService();
    await second.$connect();
    extra.push(second);
    gotrue.delayMs = 150;
    const results = await Promise.allSettled([serviceFor(prisma).redeem(dto(), {}), serviceFor(second).redeem(dto(), {})]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(['LINK_USED', 'ACCESS_ALREADY_REDEEMED']).toContain(String((failed[0].reason.getResponse() as { code: string }).code));
    expect(gotrue.lookups).toBe(1); // the loser never touched GoTrue
    expect(gotrue.created).toHaveLength(1);
    expect(await countFor([gotrue.created[0]])).toMatchObject({ tenants: 1, teams: 1, users: 1, subscriptions: 1, terms: 2 });
    expect(await rowsForEmail()).toBe(1);
    expect((await entryRow(entryId)).status).toBe('redeemed');
  }, 60_000);

  it('AC-21: a GoTrue user with no local row is deleted by the looked-up id and replaced by a fresh confirmed user', async () => {
    await insertEntry();
    const orphan = randomUUID();
    userIds.add(orphan);
    gotrue.directory.set(orphan, { email: email().toUpperCase(), confirmed: true });
    await serviceFor(prisma).redeem(dto(), {});
    expect(gotrue.deleted).toEqual([orphan]);
    expect(gotrue.created).toHaveLength(1);
    expect(gotrue.created[0]).not.toBe(orphan);
    expect(await countFor([gotrue.created[0]])).toMatchObject({ tenants: 1, users: 1, terms: 2 });
  }, 60_000);

  it('AC-21: a GoTrue user WITH a local active row answers ACCESS_ALREADY_REDEEMED and changes nothing', async () => {
    const entryId = await insertEntry();
    const existing = randomUUID();
    userIds.add(existing);
    const tenant = await prisma.tenant.create({ data: { user_id: existing, name: `Existing Redeem ${tag}`, type: 'individual', status: 'active', plan_id: freePlanId } });
    await prisma.user.create({ data: { id: existing, email: email(), name: 'Existing', type: 'enterprise', status: 'active' } });
    await prisma.tenantUser.create({ data: { tenant_id: tenant.id, user_id: existing, email: email(), name: 'Existing', status: 'active' } });
    gotrue.directory.set(existing, { email: email(), confirmed: true });

    expect(await codeOf(serviceFor(prisma).redeem(dto(), {}))).toBe('ACCESS_ALREADY_REDEEMED');
    expect(gotrue.deleted).toEqual([]);
    expect(gotrue.created).toEqual([]);
    expect([...gotrue.directory.keys()]).toEqual([existing]);
    expect(await prisma.tenant.count({ where: { user_id: existing } })).toBe(1);
    expect(await entryRow(entryId)).toMatchObject({ status: 'approved', claimed_at: null, user_id: null });
  }, 60_000);

  it('AC-22: a soft-deleted user with the same email is anonymized inside the transaction and a new account is created', async () => {
    const entryId = await insertEntry();
    const oldId = randomUUID();
    await seedLegacy('deleted', oldId);
    await serviceFor(prisma).redeem(dto(), {});

    const old = await prisma.user.findUniqueOrThrow({ where: { id: oldId } });
    expect(old.email).toBe(`deleted-${oldId}@deleted.invalid`);
    expect(old.name).toBe('Deleted user');
    expect(old.status).toBe('deleted');
    const gtId = gotrue.created[0];
    expect(gtId).not.toBe(oldId);
    expect(await countFor([gtId])).toMatchObject({ tenants: 1, users: 1, terms: 2 });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: gtId } })).email).toBe(email());
    expect((await entryRow(entryId)).status).toBe('redeemed');
  }, 60_000);

  it('AC-22: a legacy inactive user is adopted (activated, same tenant, no second tenant) and its GoTrue user is recreated with the same id, credentials not reused', async () => {
    const entryId = await insertEntry();
    const legacyId = randomUUID();
    const tenantId = await seedLegacy('inactive', legacyId);
    gotrue.directory.set(legacyId, { email: email(), confirmed: false });
    // Open signup (with a sealed attacker password) and recovery links of the legacy id
    await realLinks.issue('signup', legacyId, { payload: { password: 'attacker-chosen' } });
    await realLinks.issue('recovery', legacyId);
    const openLinks = () =>
      prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.auth_bridge_entry WHERE user_id::text = ${legacyId} AND kind IN ('link_signup', 'link_recovery', 'link_invite')`;
    expect((await openLinks())[0].n).toBe(2);

    await serviceFor(prisma).redeem(dto({ name: 'Adopted Name' }), {});
    expect((await openLinks())[0].n).toBe(0);

    expect(gotrue.deleted).toEqual([legacyId]);
    expect(gotrue.created).toEqual([legacyId]); // same id, fresh confirmed user
    expect(gotrue.directory.get(legacyId)).toMatchObject({ confirmed: true });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: legacyId } });
    expect(user).toMatchObject({ status: 'active', name: 'Adopted Name' });
    expect(await prisma.tenant.count({ where: { user_id: legacyId } })).toBe(1); // no second tenant
    expect(await tenantsLike()).toBe(1);
    const terms = await prisma.termsAcceptance.findMany({ where: { user_id: legacyId } });
    expect(terms).toHaveLength(2);
    expect(terms.every((t) => t.tenant_id === tenantId)).toBe(true);
    expect((await prisma.tenantUser.findFirstOrThrow({ where: { user_id: legacyId } })).status).toBe('active');
    expect(await entryRow(entryId)).toMatchObject({ status: 'redeemed', user_id: legacyId });
  }, 60_000);

  it.each([
    ['a founder invited again to their own organization', 'invited', false],
    ['a person with a membership in an organization somebody else owns', 'active', true],
  ] as const)('ALY-301 AC-09: %s, deactivated before confirming the email, is refused and keeps everything', async (_label, ownMembership, alsoElsewhere) => {
    const entryId = await insertEntry();
    const personId = randomUUID();
    const tenantId = await seedLegacy('inactive', personId);
    await prisma.tenantUser.updateMany({ where: { tenant_id: tenantId, user_id: personId }, data: { status: ownMembership } });
    if (alsoElsewhere) {
      const ownerId = randomUUID();
      userIds.add(ownerId);
      const other = await prisma.tenant.create({ data: { user_id: ownerId, name: `Elsewhere Redeem ${tag}`, type: 'individual', status: 'active', plan_id: freePlanId } });
      await prisma.tenantUser.create({ data: { tenant_id: other.id, user_id: personId, email: email(), name: 'Legacy', status: 'active' } });
    }
    gotrue.directory.set(personId, { email: email(), confirmed: false });
    await realLinks.issue('recovery', personId);
    const memberships = () => prisma.tenantUser.findMany({ where: { user_id: personId }, orderBy: { id: 'asc' } });
    const before = await memberships();

    expect(await codeOf(serviceFor(prisma).redeem(dto(), {}))).toBe('ACCESS_ALREADY_REDEEMED');

    expect(gotrue.deleted).toEqual([]);
    expect(gotrue.created).toEqual([]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: personId } })).status).toBe('inactive');
    expect(await memberships()).toEqual(before);
    const links = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.auth_bridge_entry WHERE user_id::text = ${personId} AND kind = 'link_recovery'`;
    expect(links[0].n).toBe(1);
    expect(await entryRow(entryId)).toMatchObject({ status: 'approved', claimed_at: null, user_id: null });
  }, 60_000);

  it('an inactive local row WITHOUT a GoTrue user is not adopted: 409, nothing changed, claim reverted', async () => {
    const entryId = await insertEntry();
    const legacyId = randomUUID();
    await seedLegacy('inactive', legacyId);
    expect(await codeOf(serviceFor(prisma).redeem(dto(), {}))).toBe('ACCESS_ALREADY_REDEEMED');
    expect(gotrue.created).toEqual([]);
    expect(gotrue.deleted).toEqual([]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: legacyId } })).status).toBe('inactive');
    expect(await entryRow(entryId)).toMatchObject({ status: 'approved', claimed_at: null, user_id: null });
  }, 60_000);

  it('a GoTrue user whose id belongs to a local account (other email on file) is never deleted', async () => {
    const entryId = await insertEntry();
    const otherId = randomUUID();
    userIds.add(otherId);
    const tenant = await prisma.tenant.create({ data: { user_id: otherId, name: `Other Redeem ${tag}`, type: 'individual', status: 'active', plan_id: freePlanId } });
    await prisma.user.create({ data: { id: otherId, email: `other-${tag}@example.com`, name: 'Other', type: 'enterprise', status: 'suspended' } });
    await prisma.tenantUser.create({ data: { tenant_id: tenant.id, user_id: otherId, email: `other-${tag}@example.com`, name: 'Other', status: 'active' } });
    gotrue.directory.set(otherId, { email: email(), confirmed: false });
    expect(await codeOf(serviceFor(prisma).redeem(dto(), {}))).toBe('ACCESS_ALREADY_REDEEMED');
    expect(gotrue.deleted).toEqual([]);
    expect(gotrue.directory.has(otherId)).toBe(true);
    expect(await entryRow(entryId)).toMatchObject({ status: 'approved', claimed_at: null });
  }, 60_000);

  it('AC-23: finalize failing after the commit still answers 201, and the same link redeemed again answers ACCESS_ALREADY_REDEEMED', async () => {
    const entryId = await insertEntry();
    consume.mockRejectedValueOnce(new Error('store down'));
    sendWelcome.mockRejectedValueOnce(new Error('mail down'));
    jest.spyOn(WaitlistRepository.prototype, 'markRedeemed').mockRejectedValueOnce(new Error('db hiccup'));
    const service = serviceFor(prisma);
    await expect(service.redeem(dto(), {})).resolves.toEqual({ created: true, email: email() });
    expect(await entryRow(entryId)).toMatchObject({ status: 'redeeming' }); // finalize failed

    const before = gotrue.created.length;
    expect(await codeOf(service.redeem(dto(), {}))).toBe('ACCESS_ALREADY_REDEEMED');
    expect(gotrue.created.length).toBe(before);
    expect(await rowsForEmail()).toBe(1);
    expect((await entryRow(entryId)).status).toBe('redeemed'); // the retry finalized it
  }, 60_000);

  it('Free plan missing: 500 before any side effect (no claim, no GoTrue call)', async () => {
    const entryId = await insertEntry();
    await prisma.plan.update({ where: { id: freePlanId }, data: { is_active: false } });
    try {
      const err = await serviceFor(prisma).redeem(dto(), {}).catch((e) => e);
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(500);
      expect((err as HttpException).message).toBe('Free plan not found');
    } finally {
      await prisma.plan.update({ where: { id: freePlanId }, data: { is_active: true } });
    }
    expect(gotrue.lookups).toBe(0);
    expect(await entryRow(entryId)).toMatchObject({ status: 'approved', claimed_at: null });
  }, 60_000);

  it('a stale redeeming claim (older than 2 minutes) can be taken over; a fresh one cannot', async () => {
    const entryId = await insertEntry({ status: 'redeeming' });
    await prisma.$executeRaw`UPDATE public.waitlist_entries SET claimed_at = (now() AT TIME ZONE 'utc') WHERE id = ${entryId}::uuid`;
    expect(await codeOf(serviceFor(prisma).redeem(dto(), {}))).toBe('LINK_USED');
    await prisma.$executeRaw`UPDATE public.waitlist_entries SET claimed_at = (now() AT TIME ZONE 'utc') - interval '3 minutes' WHERE id = ${entryId}::uuid`;
    await expect(serviceFor(prisma).redeem(dto(), {})).resolves.toEqual({ created: true, email: email() });
  }, 60_000);
});
