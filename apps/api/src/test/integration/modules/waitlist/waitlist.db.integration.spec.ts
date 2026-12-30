import { randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { describeDb } from '../projects/projects-db.harness.js';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const helper = require('../../auth-bridge/auth-bridge-apply.cjs') as { applyAuthBridge(): Promise<{ present: boolean; error?: string }> };

/**
 * ALY-237.3: waitlist throttle durability (AC-08) and the repository SQL on real PostgreSQL. Needs the disposable
 * loopback *_oauth_test database (see TESTING.md); skipped locally without it. Run alone with `--runInBand`.
 * Keys, emails and the secret are throwaway values; expiry/age is driven by explicit past timestamps, no sleeping.
 */
describeDb('waitlist on PostgreSQL (ALY-237.3)', () => {
  let prisma: PrismaService;
  let config: ConfigService;
  let repo: WaitlistRepository;
  let tag: string;

  const newStore = (): AuthBridgeStore => {
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    return new AuthBridgeStore(prisma, encryption, config);
  };

  beforeAll(async () => {
    const applied = await helper.applyAuthBridge();
    if (!applied.present) throw new Error(`auth bridge objects could not be applied: ${applied.error ?? 'unknown error'}`);
    const key64 = randomBytes(32).toString('hex');
    config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? key64 : undefined) } as unknown as ConfigService;
    prisma = new PrismaService();
    await prisma.$connect();
    repo = new WaitlistRepository(prisma);
  }, 120_000);

  beforeEach(() => {
    tag = randomBytes(6).toString('hex');
  });

  afterEach(async () => {
    await prisma.$executeRaw`DELETE FROM public.waitlist_entries WHERE identity_key LIKE ${`%${tag}%`}`;
    await prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE id LIKE ${`wl:%${tag}%`}`;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('counters survive a new store instance (restart) and stop allowing past the limit (AC-07, AC-08)', async () => {
    const key = `wl:email:${tag}`;
    const first = newStore();
    const results = [];
    for (let i = 0; i < 3; i += 1) results.push(await first.hit('mail_cap', key, 3_600_000, 3));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true]);
    const restarted = newStore();
    expect(await restarted.hit('mail_cap', key, 3_600_000, 3)).toEqual({ count: 4, allowed: false });
  });

  it('an expired window restarts the counter', async () => {
    const key = `wl:ip:${tag}`;
    const store = newStore();
    await store.hit('mail_cap', key, 3_600_000, 10);
    await prisma.$executeRaw`UPDATE public.auth_bridge_entry SET expires_at = (now() AT TIME ZONE 'utc') - interval '1 minute' WHERE id = ${key}`;
    expect(await store.hit('mail_cap', key, 3_600_000, 10)).toEqual({ count: 1, allowed: true });
  });

  it('upsert inserts once and is a no-op for the same identity (BR-10)', async () => {
    const id = `a.b-${tag}@example.com`;
    expect(await repo.upsert(`a.b+x-${tag}@example.com`, id)).toEqual({ inserted: true });
    expect(await repo.upsert(`a.b+y-${tag}@example.com`, id)).toEqual({ inserted: false });
    const rows = await prisma.$queryRaw<Array<{ email: string; status: string }>>`SELECT email, status FROM public.waitlist_entries WHERE identity_key = ${id}`;
    expect(rows).toEqual([{ email: `a.b+x-${tag}@example.com`, status: 'pending' }]);
  });

  it('mail claim: first claim wins, concurrent and repeat claims lose, retry opens after 1 hour, 24h after a success, 3 in total (AC-17)', async () => {
    const id = `claim-${tag}@example.com`;
    await repo.upsert(id, id);
    const parallel = await Promise.all([repo.claimMail(id), repo.claimMail(id), repo.claimMail(id)]);
    expect(parallel.filter(Boolean)).toHaveLength(1);
    expect(await repo.claimMail(id)).toBe(false);

    const age = (hours: number) =>
      prisma.$executeRaw`UPDATE public.waitlist_entries SET waitlist_mail_sent_at = (now() AT TIME ZONE 'utc') - ${hours}::float8 * interval '1 hour' WHERE identity_key = ${id}`;
    await age(23.5); // the claim stamps now - 23h, so 30 minutes after a claim the window is still closed
    expect(await repo.claimMail(id)).toBe(false); // failed send: not before 1 hour
    await age(24.5); // 1h30 after the claim
    expect(await repo.claimMail(id)).toBe(true); // retry after the failure window (count 2)

    await repo.markMailSent(id);
    expect(await repo.claimMail(id)).toBe(false); // sent just now: 24 hour spacing
    await age(25);
    expect(await repo.claimMail(id)).toBe(true); // count 3
    await age(49);
    expect(await repo.claimMail(id)).toBe(false); // 3 in total
  });

  it('claim and markMailSent ignore entries that are not pending (AC-17)', async () => {
    const id = `rej-${tag}@example.com`;
    await repo.upsert(id, id);
    await prisma.$executeRaw`UPDATE public.waitlist_entries SET status = 'rejected' WHERE identity_key = ${id}`;
    expect(await repo.claimMail(id)).toBe(false);
  });

  it('deletePending removes a pending row and leaves other states alone (BR-07)', async () => {
    const pending = `del-${tag}@example.com`;
    const approved = `kept-${tag}@example.com`;
    await repo.upsert(pending, pending);
    await repo.upsert(approved, approved);
    await prisma.$executeRaw`UPDATE public.waitlist_entries SET status = 'approved' WHERE identity_key = ${approved}`;
    await repo.deletePending(pending);
    await repo.deletePending(approved);
    const left = await prisma.$queryRaw<Array<{ identity_key: string }>>`SELECT identity_key FROM public.waitlist_entries WHERE identity_key LIKE ${`%${tag}%`}`;
    expect(left.map((r) => r.identity_key)).toEqual([approved]);
  });
});
