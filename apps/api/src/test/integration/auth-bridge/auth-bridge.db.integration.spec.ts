import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../../common/security/encryption.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { AuthBridgeStore } from '../../../access/auth-bridge/auth-bridge.store.js';
import { LinkService } from '../../../access/auth-bridge/link.service.js';
import { MfaLockService } from '../../../access/auth-bridge/mfa-lock.service.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-225.2: the auth bridge store on real PostgreSQL (AC-17, AC-21, BR-14, NFR-03). Needs the disposable
 * loopback *_oauth_test database (DATABASE_URL = OAUTH_DATABASE_URL, `prisma db push` schema plus the objects
 * auth-bridge-apply.cjs re-applies from the migration's own 00_schema.sql); `describeDb` skips locally without
 * it. Run alone with `--runInBand`. Secrets are generated throwaway values; no wall-clock upper bound is asserted
 * (expiry is driven by rows written with an explicit past timestamp).
 */
interface AuthBridgeApplyModule {
  applyAuthBridge(): Promise<{ present: boolean; changed: number; steps: string[]; error?: string }>;
  verifyAuthBridge(): Promise<string | null>;
  migrationFiles(): { schema: string; verify: string; down: string; readme: string };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const helper = require('./auth-bridge-apply.cjs') as AuthBridgeApplyModule;

describe('auth bridge real-database suite wiring (no database)', () => {
  it('lives under integration/auth-bridge and exports the apply helper', () => {
    expect(path.basename(__dirname)).toBe('auth-bridge');
    expect(typeof helper.applyAuthBridge).toBe('function');
    expect(typeof helper.verifyAuthBridge).toBe('function');
    expect(fs.existsSync(helper.migrationFiles().schema)).toBe(true);
  });
});

describeDb('AuthBridgeStore on PostgreSQL (ALY-225.2)', () => {
  let prisma: PrismaService;
  let store: AuthBridgeStore;
  let tag: string;
  const ids = new Set<string>();

  const idOf = (name: string) => {
    const id = `it-${tag}-${name}`;
    ids.add(id);
    return id;
  };

  beforeAll(async () => {
    const applied = await helper.applyAuthBridge();
    if (!applied.present) throw new Error(`auth bridge objects could not be applied: ${applied.error ?? 'unknown error'}`);
    const key64 = randomBytes(32).toString('hex');
    const config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? key64 : undefined) } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    prisma = new PrismaService();
    await prisma.$connect();
    store = new AuthBridgeStore(prisma, encryption, config);
  }, 120_000);

  beforeEach(() => {
    tag = randomBytes(6).toString('hex');
  });

  afterEach(async () => {
    for (const id of ids) await prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE id = ${id} OR id LIKE ${`%${id}%`}`;
    ids.clear();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('apply is idempotent and verify.sql passes', async () => {
    const again = await helper.applyAuthBridge();
    expect(again).toMatchObject({ present: true, changed: 0 });
    expect(await helper.verifyAuthBridge()).toBeNull();
  });

  it('seals the payload at rest and reads it back', async () => {
    const id = idOf('seal');
    await store.put({ kind: 'mfa_ticket', id, userId: randomUUID(), payload: { refresh: 'plain-refresh-value' }, ttlMs: 60_000 });
    const raw = await prisma.$queryRaw<Array<{ payload: Buffer }>>`SELECT payload FROM public.auth_bridge_entry WHERE id = ${id}`;
    expect(Buffer.from(raw[0].payload).toString('utf8')).not.toContain('plain-refresh-value');
    expect((await store.peek('mfa_ticket', id))?.payload).toEqual({ refresh: 'plain-refresh-value' });
  });

  it('parallel consume yields exactly one winner', async () => {
    const id = idOf('race');
    await store.put({ kind: 'oauth_code', id, userId: randomUUID(), payload: { v: 1 }, ttlMs: 60_000 });
    const results = await Promise.all(Array.from({ length: 12 }, () => store.consume('oauth_code', id)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(await store.peek('oauth_code', id)).toBeNull();
  });

  it('a type mismatch is not consumed: consume under another kind returns null and the row survives', async () => {
    const id = idOf('kind');
    await store.put({ kind: 'link_invite', id, userId: randomUUID(), ttlMs: 60_000 });
    expect(await store.consume('link_recovery', id)).toBeNull();
    expect(await store.peek('link_invite', id)).not.toBeNull();
  });

  it('incrementAttempts is committed independently of a surrounding transaction that fails', async () => {
    const id = idOf('attempts');
    await store.put({ kind: 'mfa_ticket', id, userId: randomUUID(), ttlMs: 60_000 });
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        expect(await store.incrementAttempts('mfa_ticket', id)).toBe(1);
        throw new Error('the surrounding transaction fails');
      }),
    ).rejects.toThrow('the surrounding transaction fails');
    expect((await store.peek('mfa_ticket', id))?.attempts).toBe(1);
    expect(await store.incrementAttempts('mfa_ticket', id)).toBe(2);
    expect(await store.incrementAttempts('mfa_ticket', idOf('missing'))).toBeNull();
  });

  it('parallel increments never lose a count', async () => {
    const id = idOf('parallel');
    await store.put({ kind: 'mfa_ticket', id, userId: randomUUID(), ttlMs: 60_000 });
    const counts = await Promise.all(Array.from({ length: 10 }, () => store.incrementAttempts('mfa_ticket', id)));
    expect([...counts].sort((a, b) => (a as number) - (b as number))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('expired rows read as absent and are swept lazily on insert (bounded)', async () => {
    const expired = idOf('expired');
    await prisma.$executeRaw`
      INSERT INTO public.auth_bridge_entry (id, kind, attempts, expires_at, created_at)
      VALUES (${expired}, 'oauth_state', 0, (now() AT TIME ZONE 'utc') - interval '1 hour', (now() AT TIME ZONE 'utc') - interval '2 hour')`;
    expect(await store.peek('oauth_state', expired)).toBeNull();
    expect(await store.consume('oauth_state', expired)).toBeNull();
    expect(await store.incrementAttempts('oauth_state', expired)).toBeNull();
    await store.put({ kind: 'oauth_state', id: idOf('fresh'), ttlMs: 60_000 });
    const left = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.auth_bridge_entry WHERE id = ${expired}`;
    expect(left[0].n).toBe(0);
  });

  it('hit counts inside the window and restarts after it; parallel hits are all counted', async () => {
    const key = idOf('hit');
    const counts = await Promise.all(Array.from({ length: 8 }, () => store.hit('mail_cap', key, 60_000, 5)));
    expect(counts.map((c) => c.count).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(counts.filter((c) => c.allowed)).toHaveLength(5);
    await prisma.$executeRaw`UPDATE public.auth_bridge_entry SET expires_at = (now() AT TIME ZONE 'utc') - interval '1 second' WHERE id = ${key}`;
    expect(await store.hit('mail_cap', key, 60_000, 5)).toEqual({ count: 1, allowed: true });
  });

  it('deleteByUser removes the user rows of the kinds except the given id', async () => {
    const user = randomUUID();
    const a = idOf('a');
    const b = idOf('b');
    const other = idOf('other');
    await store.put({ kind: 'link_recovery', id: a, userId: user, ttlMs: 60_000 });
    await store.put({ kind: 'link_recovery', id: b, userId: user, ttlMs: 60_000 });
    await store.put({ kind: 'link_recovery', id: other, userId: randomUUID(), ttlMs: 60_000 });
    expect(await store.deleteByUser('link_recovery', user, b)).toBe(1);
    expect(await store.peek('link_recovery', a)).toBeNull();
    expect(await store.peek('link_recovery', b)).not.toBeNull();
    expect(await store.peek('link_recovery', other)).not.toBeNull();
  });

  it('LinkService end to end: replay is LINK_USED, supersede and mail caps hold', async () => {
    const links = new LinkService(store);
    const user = randomUUID();
    const first = await links.issue('recovery', user);
    const second = await links.issue('recovery', user);
    try {
      await links.peek('recovery', first.linkToken);
      throw new Error('expected LINK_EXPIRED');
    } catch (error) {
      expect((error as { getResponse(): { code: string } }).getResponse().code).toBe('LINK_EXPIRED');
    }
    expect(await links.consume('recovery', second.linkToken)).toEqual({ userId: user });
    await expect(links.consume('recovery', second.linkToken)).rejects.toMatchObject({ status: 409 });
    const email = `${tag}@example.invalid`;
    expect(await links.checkMailCap('recovery', email, undefined, 'neutral')).toBe(true);
    expect(await links.checkMailCap('recovery', email, undefined, 'neutral')).toBe(false);
    await prisma.$executeRaw`DELETE FROM public.auth_bridge_entry WHERE kind IN ('link_recovery', 'mail_cap') AND (user_id = ${user}::uuid OR id LIKE 'used:%' OR id LIKE 'cd:recovery:%' OR id LIKE 'h:recovery:%')`;
  });

  it('MfaLockService: wrong codes at once give one lock, one history entry and one mail; reset clears, the history stays (ALY-337)', async () => {
    const send = jest.fn().mockResolvedValue({ ok: true });
    const people = { user: { findUnique: async () => ({ email: `${tag}@example.invalid`, status: 'active' }) } };
    const lock = new MfaLockService(store, people as never, { send } as never, { get: () => undefined } as never);
    const user = randomUUID();
    idOf(store.hmac('mfa-lock', user)); // removed afterwards with every row of this person
    const wrong = async () => {
      await lock.recordFailure(user);
      await lock.recordRejection(user);
    };
    const atOnce = await Promise.allSettled(Array.from({ length: 12 }, wrong));
    expect(atOnce.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    expect(atOnce.flatMap((r) => (r.status === 'rejected' ? [r.reason.getStatus()] : []))).toEqual([429, 429]);
    await expect(lock.assertNotLocked(user)).rejects.toMatchObject({ status: 429, response: { message: 'Too many wrong codes. Try again in 15 minutes.' } });
    expect(send).toHaveBeenCalledTimes(1);
    await lock.reset(user);
    await expect(lock.assertNotLocked(user)).resolves.toBeUndefined();
    for (let i = 0; i < 10; i += 1) await wrong();
    await expect(lock.assertNotLocked(user)).rejects.toMatchObject({ response: { message: 'Too many wrong codes. Try again in 1 hour.' } });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('fails closed with 503 when the database is unreachable', async () => {
    const broken = new AuthBridgeStore(
      { $queryRaw: () => Promise.reject(new Error('down')), $executeRaw: () => Promise.reject(new Error('down')) } as never,
      { encrypt: () => 'x', decrypt: () => 'x' } as never,
      { get: () => 'k'.repeat(64) } as unknown as ConfigService,
    );
    await expect(broken.consume('oauth_code', 'x')).rejects.toMatchObject({ status: 503 });
  });
});
