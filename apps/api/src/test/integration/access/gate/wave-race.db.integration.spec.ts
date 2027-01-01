import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { WaitlistRepository } from '../../../../access/waitlist/waitlist.repository.js';
import { DisposableDomains } from '../../../../access/gate/disposable-domains.js';
import { WaitlistGateService } from '../../../../access/gate/waitlist-gate.service.js';
import { WaveCapacityService } from '../../../../access/gate/wave-capacity.service.js';
import { describeDb } from '../../modules/projects/projects-db.harness.js';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Client } = require('pg') as { Client: new (opts: { connectionString: string }) => { connect(): Promise<void>; query(sql: string): Promise<unknown>; end(): Promise<void> } };

/**
 * ALY-243.2 AC-19, AC-03, AC-04, AC-11, BR-03 on real PostgreSQL (ciOnly: skipped locally without OAUTH_DATABASE_URL,
 * failed in CI without it; a skipped run is never evidence).
 *
 * Needs the disposable loopback *_oauth_test database (DATABASE_URL = OAUTH_DATABASE_URL, schema pushed by
 * `node scripts/oauth-v2/database.cjs prepare`, which already has the gated_access columns and alpha_settings from
 * prisma/schema.prisma). beforeAll also applies db/migrations/202610260416_gated_access/01_operator.sql (idempotent:
 * CREATE OR REPLACE FUNCTION, role guarded) so the lockstep test can call the real waitlist_counts() function.
 * Run alone: NODE_ENV=test OAUTH_DATABASE_URL=<url> DATABASE_URL=<same url> ENCRYPTION_KEY unset is fine (the spec
 * builds its own key) bunx jest --runInBand --forceExit --testPathPatterns test/integration/access/gate/wave-race.
 * The race uses 20 separate PrismaService instances (20 pools, no shared connection) and the real advisory lock.
 */
describeDb('wave gate on PostgreSQL (ALY-243.2 AC-19, AC-03, AC-04, AC-11)', () => {
  const CLIENTS = 20;
  let prisma: PrismaService;
  const pool: PrismaService[] = [];
  let config: ConfigService;
  let tag: string;
  let savedCap: number | null;
  const userIds: string[] = [];
  const port = { sendAccessMail: jest.fn(async (_id: string) => undefined) };

  const gateFor = (client: PrismaService): WaitlistGateService => {
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    const store = new AuthBridgeStore(client, encryption, config);
    return new WaitlistGateService(new WaitlistRepository(client), new WaveCapacityService(client), DisposableDomains.fromList([]), store, port);
  };

  const insertEntry = async (
    key: string,
    o: { status?: string; mode?: string | null; expiresInSec?: number | null; claimedAgoSec?: number | null; email?: string } = {},
  ): Promise<string> => {
    const email = o.email ?? `${key}@example.com`;
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO public.waitlist_entries (email, identity_key, status, approval_mode, approved_at, access_expires_at, claimed_at)
      VALUES (${email}, ${`${key}-${tag}@example.com`}, ${o.status ?? 'pending'}, ${o.mode ?? null},
              ${o.status === 'approved' ? new Date(Date.now() - 3_600_000) : null},
              ${o.expiresInSec == null ? null : new Date(Date.now() + o.expiresInSec * 1000)},
              ${o.claimedAgoSec == null ? null : new Date(Date.now() - o.claimedAgoSec * 1000)})
      RETURNING id::text AS id`;
    return rows[0].id;
  };
  const identity = (key: string) => `${key}-${tag}@example.com`;
  const statusOf = async (id: string) => (await prisma.$queryRaw<Array<{ status: string }>>`SELECT status FROM public.waitlist_entries WHERE id = ${id}::uuid`)[0].status;

  /** cap so that exactly `slots` remain, with at least 4 reserved filler approvals so that floor(cap/2) leaves auto room. */
  const setRoom = async (slots: number): Promise<void> => {
    for (let i = 0; i < 4; i += 1) await insertEntry(`filler-${i}`, { status: 'approved', mode: 'manual', expiresInSec: 3600 });
    const snap = await new WaveCapacityService(prisma).snapshot();
    const cap = snap.used + snap.reserved + slots;
    await prisma.$executeRaw`INSERT INTO public.alpha_settings (singleton, wave_cap) VALUES (true, ${cap}) ON CONFLICT (singleton) DO UPDATE SET wave_cap = ${cap}`;
  };

  beforeAll(async () => {
    const key64 = randomBytes(32).toString('hex');
    config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? key64 : undefined) } as unknown as ConfigService;
    prisma = new PrismaService();
    await prisma.$connect();
    for (let i = 0; i < CLIENTS; i += 1) {
      const client = new PrismaService();
      await client.$connect();
      pool.push(client);
    }
    const sql = readFileSync(join(__dirname, '../../../../../db/migrations/202610260416_gated_access/01_operator.sql'), 'utf8');
    const pg = new Client({ connectionString: process.env.OAUTH_DATABASE_URL as string });
    await pg.connect();
    try {
      await pg.query(sql);
    } finally {
      await pg.end();
    }
    const saved = await prisma.$queryRaw<Array<{ wave_cap: number }>>`SELECT wave_cap FROM public.alpha_settings WHERE singleton`;
    savedCap = saved.length ? saved[0].wave_cap : null;
  }, 180_000);

  beforeEach(() => {
    tag = randomBytes(6).toString('hex');
    port.sendAccessMail.mockClear();
  });

  afterEach(async () => {
    await prisma.$executeRaw`DELETE FROM public.waitlist_entries WHERE identity_key LIKE ${`%-${tag}@%`}`;
    if (userIds.length) await prisma.$executeRaw`DELETE FROM public.users WHERE id = ANY (${userIds}::text[])`;
    userIds.length = 0;
    if (savedCap === null) await prisma.$executeRaw`DELETE FROM public.alpha_settings WHERE singleton`;
    else await prisma.$executeRaw`UPDATE public.alpha_settings SET wave_cap = ${savedCap} WHERE singleton`;
  });

  afterAll(async () => {
    await Promise.all(pool.map((c) => c.$disconnect()));
    await prisma?.$disconnect();
  });

  it('20 concurrent evaluations on 20 connections with one slot left approve exactly one (AC-19, AC-03)', async () => {
    await setRoom(1);
    const ids: string[] = [];
    for (let i = 0; i < CLIENTS; i += 1) ids.push(await insertEntry(`race-${i}`, { email: `race${i}@race-${i}-${tag}.example.org` }));

    const outcomes = await Promise.all(pool.map((client, i) => gateFor(client).evaluate({ identityKey: identity(`race-${i}`), clientIp: `198.51.100.${i + 1}` })));

    expect(outcomes.filter((o) => o.outcome === 'approved')).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === 'pending')).toHaveLength(CLIENTS - 1);
    const rows = await prisma.$queryRaw<Array<{ status: string }>>`SELECT status FROM public.waitlist_entries WHERE identity_key LIKE ${`race-%-${tag}@%`}`;
    expect(rows.filter((r) => r.status === 'approved')).toHaveLength(1);
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(CLIENTS - 1);
    expect(port.sendAccessMail).toHaveBeenCalledTimes(1);
    const winner = outcomes.find((o) => o.outcome === 'approved') as { entryId: string };
    expect(port.sendAccessMail).toHaveBeenCalledWith(winner.entryId);
    const snap = await new WaveCapacityService(prisma).snapshot();
    expect(snap.room).toBe(0);
    const stored = await prisma.$queryRaw<Array<{ approval_mode: string; ip_hash: string | null; domain_hash: string | null; mail: Date | null; ttl: number }>>`
      SELECT approval_mode, ip_hash, domain_hash, access_mail_sent_at AS mail,
             extract(epoch FROM (access_expires_at - approved_at))::int AS ttl
      FROM public.waitlist_entries WHERE id = ${winner.entryId}::uuid`;
    expect(stored[0].approval_mode).toBe('auto');
    expect(stored[0].ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored[0].domain_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored[0].mail).toBeNull();
    expect(stored[0].ttl).toBe(24 * 3600);
  }, 120_000);

  it('an operator approval through the SQL function and the API gate share the lock and never over-admit', async () => {
    await setRoom(1);
    const apiId = await insertEntry('mix-api');
    const opId = await insertEntry('mix-op');
    const [apiOutcome] = await Promise.all([
      gateFor(pool[0]).evaluate({ identityKey: identity('mix-api'), clientIp: '198.51.100.200' }),
      prisma.$queryRaw`SELECT * FROM public.waitlist_decide(ARRAY[${opId}::uuid], 'approve')`,
    ]);
    const approved = [await statusOf(apiId), await statusOf(opId)].filter((s) => s === 'approved');
    expect(approved).toHaveLength(1);
    expect(apiOutcome.outcome === 'approved' || apiOutcome.outcome === 'pending').toBe(true);
  }, 60_000);

  it('an expired approval stops counting and a new submission is re-approved with a new window (AC-04)', async () => {
    await setRoom(1);
    const id = await insertEntry('expired', { status: 'approved', mode: 'auto', expiresInSec: -60 });
    expect((await new WaveCapacityService(prisma).snapshot()).room).toBe(1);
    const outcome = await gateFor(pool[0]).evaluate({ identityKey: identity('expired'), clientIp: '198.51.100.7' });
    expect(outcome).toEqual({ outcome: 'approved', entryId: id });
    const rows = await prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT access_expires_at > (now() AT TIME ZONE 'utc') AS ok FROM public.waitlist_entries WHERE id = ${id}::uuid`;
    expect(rows[0].ok).toBe(true);
    expect(port.sendAccessMail).toHaveBeenCalledWith(id);
  });

  it('an expired approval with no room goes back to pending (AC-04)', async () => {
    await setRoom(0);
    const id = await insertEntry('expired-full', { status: 'approved', mode: 'auto', expiresInSec: -60 });
    expect(await gateFor(pool[0]).evaluate({ identityKey: identity('expired-full') })).toEqual({ outcome: 'pending', reason: 'full' });
    expect(await statusOf(id)).toBe('pending');
    expect(port.sendAccessMail).not.toHaveBeenCalled();
  });

  it('a still valid approval is left alone: no new link, no mail (BR-15)', async () => {
    await setRoom(5);
    const id = await insertEntry('valid', { status: 'approved', mode: 'auto', expiresInSec: 3600 });
    expect(await gateFor(pool[0]).evaluate({ identityKey: identity('valid') })).toEqual({ outcome: 'none' });
    expect(await statusOf(id)).toBe('approved');
    expect(port.sendAccessMail).not.toHaveBeenCalled();
  });

  it('a rejected entry stays rejected even with room (AC-11)', async () => {
    await setRoom(5);
    const id = await insertEntry('rejected', { status: 'rejected' });
    expect(await gateFor(pool[0]).evaluate({ identityKey: identity('rejected') })).toEqual({ outcome: 'none' });
    expect(await statusOf(id)).toBe('rejected');
    expect(port.sendAccessMail).not.toHaveBeenCalled();
  });

  it('counts per IP hash: the 4th auto approval from one IP stays pending (AC-16)', async () => {
    await setRoom(20);
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      await insertEntry(`ip-${i}`, { email: `ip${i}@ip-${i}-${tag}.example.org` });
      outcomes.push((await gateFor(pool[0]).evaluate({ identityKey: identity(`ip-${i}`), clientIp: '203.0.113.50' })).outcome);
    }
    expect(outcomes).toEqual(['approved', 'approved', 'approved', 'pending']);
  });

  it('lockstep with the SQL function waitlist_counts (BR-03, D-51): used, reserved and cap are identical', async () => {
    await setRoom(3);
    for (const [index, [status, o]] of ([
      ['approved', { mode: 'auto', expiresInSec: 600 }],
      ['approved', { mode: 'manual', expiresInSec: 600 }],
      ['approved', { mode: 'auto', expiresInSec: -600 }],
      ['redeeming', { mode: 'auto', claimedAgoSec: 30 }],
      ['redeeming', { mode: 'manual', claimedAgoSec: 600 }],
      ['rejected', {}],
      ['pending', {}],
    ] as const).entries()) {
      await insertEntry(`lock-${index}`, { status, ...o });
    }
    for (let i = 0; i < 2; i += 1) {
      const id = `gate-${tag}-${i}`;
      userIds.push(id);
      await prisma.user.create({ data: { id, email: `${id}@example.com`, name: 'gate', type: 'individual', status: i === 0 ? 'active' : 'inactive' } });
    }
    const api = await new WaveCapacityService(prisma).snapshot();
    const sql = (await prisma.$queryRaw<Array<{ used: number; reserved: number; cap: number }>>`SELECT used, reserved, cap FROM public.waitlist_counts()`)[0];
    expect({ used: api.used, reserved: api.reserved, cap: api.cap }).toEqual({ used: Number(sql.used), reserved: Number(sql.reserved), cap: Number(sql.cap) });
    expect(api.reserved).toBeGreaterThanOrEqual(7); // 4 fillers + valid auto + valid manual + fresh redeeming
  });

  it('a missing alpha_settings row means cap 0 in both implementations', async () => {
    await prisma.$executeRaw`DELETE FROM public.alpha_settings WHERE singleton`;
    const api = await new WaveCapacityService(prisma).snapshot();
    const sql = (await prisma.$queryRaw<Array<{ cap: number }>>`SELECT cap FROM public.waitlist_counts()`)[0];
    expect(api.cap).toBe(0);
    expect(Number(sql.cap)).toBe(0);
    expect(api.room).toBe(0);
  });

  it('registered-user lookup by identity key (ALY-237 alias gap): +tag and gmail dots', async () => {
    const repo = new WaitlistRepository(prisma);
    const local = `alias${tag}`;
    const gmailId = `alias-${tag}-g`;
    const plainId = `alias-${tag}-p`;
    userIds.push(gmailId, plainId);
    await prisma.user.create({ data: { id: gmailId, email: `${local}@gmail.com`, name: 'a', type: 'individual', status: 'active' } });
    await prisma.user.create({ data: { id: plainId, email: `base${tag}@example.org`, name: 'b', type: 'individual', status: 'active' } });
    const dotted = `${local.slice(0, 3)}.${local.slice(3)}`;
    expect((await repo.findUserByIdentity(`${dotted}+news@gmail.com`, `${local}@gmail.com`))?.id).toBe(gmailId);
    expect((await repo.findUserByIdentity(`base${tag}+x@example.org`, `base${tag}@example.org`))?.id).toBe(plainId);
    // dots are NOT ignored outside gmail
    expect(await repo.findUserByIdentity(`ba.se${tag}@example.org`, `ba.se${tag}@example.org`)).toBeNull();
    expect(await repo.findUserByIdentity(`nobody${tag}@example.org`, `nobody${tag}@example.org`)).toBeNull();
  });
});
