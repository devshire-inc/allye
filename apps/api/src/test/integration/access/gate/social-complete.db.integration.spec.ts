import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import { RedeemService } from '../../../../access/gate/redeem.service.js';
import { SocialCompleteService } from '../../../../access/gate/social-complete.service.js';
import { OrphanGotrueCleanup } from '../../../../access/gate/orphan-gotrue.cleanup.js';
import { QUEUED_MESSAGE } from '../../../../access/gate/social-gate.service.js';
import { WaveCapacityService } from '../../../../access/gate/wave-capacity.service.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { TermsRepository } from '../../../../modules/terms/infrastructure/terms.repository.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { describeDb } from '../../modules/projects/projects-db.harness.js';

/**
 * ALY-247.4 AC-06, AC-07, AC-20, AC-21 on real PostgreSQL (ciOnly: skipped locally without OAUTH_DATABASE_URL).
 * Real SocialCompleteService, RedeemService.createAccountTx, repositories, AuthBridgeStore and advisory lock; GoTrue
 * and mail are fakes. Run alone:
 * OAUTH_DATABASE_URL=<url> DATABASE_URL=<url> NODE_ENV=test bunx jest --runInBand --forceExit --testPathPatterns "test/integration/access/gate/social-complete"
 */
// ciOnly
describeDb('social complete on PostgreSQL (ALY-247.4 AC-06, AC-07, AC-20, AC-21)', () => {
  let prisma: PrismaService;
  let store: AuthBridgeStore;
  let tag: string;
  let freePlanId: string;
  let createdPlan = false;
  let reactivatedPlan = false;
  let savedCap: number | null = null;
  const userIds = new Set<string>();
  const sha = AuthBridgeStore.sha256;
  const email = () => `social-${tag}@example.com`;
  const deleted: string[] = [];
  let gotrueId: string;

  class FailingTerms extends TermsService {
    override async record(): Promise<void> {
      throw new Error('injected failure after account rows');
    }
  }

  const build = (failTerms = false) => {
    const terms = failTerms ? new FailingTerms(new TermsRepository(prisma)) : new TermsService(new TermsRepository(prisma));
    const waitlist = new WaitlistRepository(prisma);
    const redeem = new RedeemService(prisma, waitlist, {} as never, {} as never, terms, {} as never, new UsersRepository(prisma), {} as never);
    const supabase = {
      validateSupabaseTokenAndGetAal: async () => ({ userId: gotrueId, email: email(), aal: 'aal1' }),
      deleteUser: async (id: string) => void deleted.push(id),
    };
    const tasks: Array<() => Promise<void>> = [];
    const service = new SocialCompleteService(
      prisma,
      waitlist,
      new WaveCapacityService(prisma),
      store,
      terms,
      supabase as never,
      { send: async () => undefined } as never,
      redeem,
      new OrphanGotrueCleanup(waitlist, supabase as never),
      (t) => void tasks.push(t),
    );
    return { service, tasks };
  };

  const putIntent = async (intent: string) => {
    const record = { email: email(), provider: 'google', name: `Social ${tag}`, challenge: 'c'.repeat(43), session: { access_token: 'at', refresh_token: 'rt' } };
    await store.put({ kind: 'social_intent', id: sha(intent), payload: record, ttlMs: 60_000 });
    await store.put({ kind: 'social_intent', id: `ie:${store.hmac('social-intent-email', email())}`, payload: { intent: sha(intent) }, ttlMs: 60_000 });
  };
  const body = (intent: string) => ({ intent, acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
  const setRoom = async (room: number) => {
    const used = await prisma.user.count({ where: { status: 'active' } });
    await prisma.$executeRaw`INSERT INTO public.alpha_settings (singleton, wave_cap) VALUES (true, ${used + room}) ON CONFLICT (singleton) DO UPDATE SET wave_cap = ${used + room}`;
  };
  const rows = async () => ({
    users: await prisma.user.count({ where: { id: gotrueId } }),
    tenants: await prisma.tenant.count({ where: { user_id: gotrueId } }),
    terms: await prisma.termsAcceptance.count({ where: { user_id: gotrueId } }),
  });
  const entry = async () =>
    (await prisma.$queryRaw<Array<{ status: string; source: string | null }>>`SELECT status, source FROM public.waitlist_entries WHERE identity_key = ${email()}`)[0];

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
    const saved = await prisma.$queryRaw<Array<{ wave_cap: number }>>`SELECT wave_cap FROM public.alpha_settings WHERE singleton`;
    savedCap = saved.length ? saved[0].wave_cap : null;
    const key64 = randomBytes(32).toString('hex');
    const config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? key64 : undefined) } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    store = new AuthBridgeStore(prisma, encryption, config);
  }, 120_000);

  beforeEach(() => {
    tag = randomBytes(6).toString('hex');
    gotrueId = randomUUID();
    userIds.add(gotrueId);
    deleted.length = 0;
  });

  afterEach(async () => {
    const ids = [...userIds];
    const tenantIds = (await prisma.tenant.findMany({ where: { user_id: { in: ids } }, select: { id: true } })).map((t) => t.id);
    await prisma.$executeRaw`DELETE FROM public.waitlist_entries WHERE identity_key = ${email()}`;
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
  });

  afterAll(async () => {
    if (savedCap === null) await prisma.$executeRaw`DELETE FROM public.alpha_settings WHERE singleton`;
    else await prisma.$executeRaw`UPDATE public.alpha_settings SET wave_cap = ${savedCap} WHERE singleton`;
    if (createdPlan) await prisma.plan.delete({ where: { id: freePlanId } }).catch(() => undefined);
    else if (reactivatedPlan) await prisma.plan.update({ where: { id: freePlanId }, data: { is_active: false } });
    await prisma?.$disconnect();
  });

  it('AC-06: room available creates tenant, team, user, subscription and 2 terms rows, and mints an oauth_code', async () => {
    await setRoom(3);
    const { service } = build();
    await putIntent('i-ok');
    const out: any = await service.complete(body('i-ok'), { userAgent: 'jest/1' });
    expect(out.outcome).toBe('created');
    expect(await rows()).toEqual({ users: 1, tenants: 1, terms: 2 });
    const code = await store.peek('oauth_code', sha(out.code));
    expect(code?.userId).toBe(gotrueId);
    expect(await store.peek('social_intent', sha('i-ok'))).toBeNull();
  });

  it('AC-07: a failure after the account rows were written rolls everything back; the intent is spent', async () => {
    await setRoom(3);
    const { service } = build(true);
    await putIntent('i-fail');
    await expect(service.complete(body('i-fail'), {})).rejects.toBeDefined();
    expect(await rows()).toEqual({ users: 0, tenants: 0, terms: 0 });
    expect(await prisma.tenant.count({ where: { name: `Social ${tag}` } })).toBe(0);
    expect(await store.peek('social_intent', sha('i-fail'))).toBeNull();
  });

  it('AC-20: full wave answers queued, stores a pending social entry and creates no account', async () => {
    await setRoom(0);
    const { service, tasks } = build();
    await putIntent('i-full');
    expect(await service.complete(body('i-full'), {})).toEqual({ outcome: 'queued', message: QUEUED_MESSAGE });
    expect(await rows()).toEqual({ users: 0, tenants: 0, terms: 0 });
    expect(await entry()).toEqual({ status: 'pending', source: 'social' });
    for (const t of tasks) await t().catch(() => undefined);
    expect(deleted).toEqual([gotrueId]);
  });

  it('AC-21: an approved entry is created with no room and ends redeemed', async () => {
    await setRoom(0);
    await prisma.$executeRaw`
      INSERT INTO public.waitlist_entries (email, identity_key, status, approval_mode, approved_at, access_expires_at)
      VALUES (${email()}, ${email()}, 'approved', 'manual', ${new Date(Date.now() - 60_000)}, ${new Date(Date.now() + 3_600_000)})`;
    const { service } = build();
    await putIntent('i-appr');
    const out: any = await service.complete(body('i-appr'), {});
    expect(out.outcome).toBe('created');
    expect(await rows()).toEqual({ users: 1, tenants: 1, terms: 2 });
    expect((await entry()).status).toBe('redeemed');
  });
});
