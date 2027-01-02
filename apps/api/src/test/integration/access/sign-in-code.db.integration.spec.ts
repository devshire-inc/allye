import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { AuthBridgeStore } from '../../../access/auth-bridge/auth-bridge.store.js';
import { BRIDGE_KINDS as ALL_KINDS } from '../../../access/auth-bridge/auth-bridge.types.js';
import { ChallengeService } from '../../../access/challenge/challenge.service.js';
import { KnownDeviceService } from '../../../access/sign-in-code/known-device.service.js';
import { SignInCodeService } from '../../../access/sign-in-code/sign-in-code.service.js';
import { EncryptionService } from '../../../common/security/encryption.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-373 on real PostgreSQL: the migration, and codes and limits with two instances of the API on one database. Needs the
 * disposable loopback *_oauth_test database (`node scripts/oauth-v2/database.cjs prepare`); a skipped run is never evidence.
 * Run alone: bunx jest --runInBand --forceExit --testPathPatterns "access/sign-in-code.db"
 */
const MIGRATIONS = path.resolve(__dirname, '../../../../db/migrations');
const sql = (folder: string, file: string) => fs.readFileSync(path.join(MIGRATIONS, folder, file), 'utf8');
const OWN = '202701040900_sign_in_code';
// the rule of this migration is older than the passkey requests
const BRIDGE_KINDS = ALL_KINDS.filter((kind) => kind !== 'passkey_challenge');
const INVALID = { status: 401, response: { code: 'CODE_INVALID' } };

describeDb('sign-in codes on PostgreSQL (ALY-373)', () => {
  const client = new Client({ connectionString: process.env.OAUTH_DATABASE_URL });
  const key = randomBytes(32).toString('hex');
  const instances: Array<{ prisma: PrismaService; codes: SignInCodeService; devices: KnownDeviceService }> = [];
  const owner = { id: randomUUID(), email: `Owner-${randomUUID()}@example.test` };

  async function instance(unknownPerHour?: string) {
    const settings: Record<string, string | undefined> = { ENCRYPTION_KEY: key, AUTH_CODE_UNKNOWN_PER_HOUR: unknownPerHour };
    const config = { get: (name: string) => settings[name] } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    const prisma = new PrismaService();
    await prisma.$connect();
    const store = new AuthBridgeStore(prisma, encryption, config);
    const devices = new KnownDeviceService(store, prisma);
    instances.push({ prisma, devices, codes: new SignInCodeService(store, prisma, config, devices, new ChallengeService(null)) });
  }

  beforeAll(async () => {
    await client.connect();
    // `prepare` makes the tables without the named rules: start from the last rule before this migration
    const gated = sql('202610260416_gated_access', '00_schema.sql');
    await client.query(gated.slice(gated.indexOf('ALTER TABLE public."auth_bridge_entry" DROP CONSTRAINT')));
    await client.query(sql(OWN, '00_schema.sql'));
    await instance('5');
    await instance('5');
    await instances[0].prisma.user.create({ data: { ...owner, name: 'Owner', type: 'enterprise', status: 'active' } });
  }, 60_000);

  beforeEach(() => client.query('DELETE FROM public.auth_bridge_entry'));

  afterAll(async () => {
    await instances[0]?.prisma.user.deleteMany({ where: { id: owner.id } });
    for (const { prisma } of instances) await prisma.$disconnect();
    await client.end();
  }, 60_000);

  const make = async (email = owner.email, at = 0, knownUserId: string | null = null) => {
    const { codes } = instances[at];
    const { requestId } = codes.newRequest();
    const made = await codes.makeSignInCode({ requestId, email, knownUserId });
    return made && { requestId, ...made };
  };
  const expire = (kind: string) => client.query(`UPDATE public.auth_bridge_entry SET expires_at = (now() AT TIME ZONE 'utc') WHERE kind = $1`, [kind]);
  const wrongFor = (code: string) => (code === '00000000' ? '00000001' : '00000000');

  it('the migration passes its check, allows exactly the kinds of the code, goes back and comes again', async () => {
    await client.query(sql(OWN, 'verify.sql'));
    for (const kind of BRIDGE_KINDS) {
      await client.query(`INSERT INTO public.auth_bridge_entry (id, kind, expires_at, created_at) VALUES ($1, $2, now(), now())`, [`k-${kind}`, kind]);
    }
    await expect(client.query(`INSERT INTO public.auth_bridge_entry (id, kind, expires_at, created_at) VALUES ('x', 'other', now(), now())`)).rejects.toThrow('auth_bridge_entry_kind_check');
    await expect(client.query(sql(OWN, '00_schema.sql'))).rejects.toThrow('precondition failed');

    await client.query(sql(OWN, 'down.sql'));
    expect((await client.query('SELECT count(*)::int AS n FROM public.auth_bridge_entry')).rows[0].n).toBe(BRIDGE_KINDS.length - 3);
    await expect(client.query(sql(OWN, 'verify.sql'))).rejects.toThrow('13 kinds');
    await client.query(sql(OWN, '00_schema.sql'));
    await client.query(sql(OWN, 'verify.sql'));
  });

  it('stores nothing readable: no code, address, request id or network address', async () => {
    await instances[0].codes.open({ email: owner.email, ip: '203.0.113.7' });
    const made = await make();
    const rows = (await client.query(`SELECT id, kind, user_id, convert_from(payload, 'utf8') AS payload FROM public.auth_bridge_entry`)).rows;
    expect(rows.filter((row) => row.kind === 'sign_in_code')).toEqual([expect.objectContaining({ user_id: owner.id })]);
    const text = JSON.stringify(rows).toLowerCase();
    for (const secret of [made!.code, made!.requestId.toLowerCase(), owner.email.toLowerCase(), '203.0.113.7']) expect(text).not.toContain(secret);
  });

  it('many right uses at the same time on two instances give one proof', async () => {
    const made = (await make())!;
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => instances[i % 2].codes.useSignInCode(made)));
    expect(results.filter((r) => r.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: { address: owner.email, userId: owner.id } }]);
  });

  it('a burst of guesses gets five tries: after it the right code is refused', async () => {
    const made = (await make())!;
    const guesses = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => instances[i % 2].codes.useSignInCode({ ...made, code: wrongFor(made.code) })));
    expect(guesses.every((r) => r.status === 'rejected' && r.reason.status === 401)).toBe(true);
    await expect(instances[0].codes.useSignInCode(made)).rejects.toMatchObject(INVALID);
  });

  it('a code ends by the clock of the database', async () => {
    const made = (await make())!;
    const { rows } = await client.query(`SELECT round(extract(epoch FROM expires_at - created_at))::int AS seconds FROM public.auth_bridge_entry WHERE kind = 'sign_in_code'`);
    expect(rows).toEqual([{ seconds: 600 }]);
    await expire('sign_in_code');
    await expect(instances[1].codes.useSignInCode(made)).rejects.toMatchObject(INVALID);
  });

  it('two instances share the limits of an address, and a known device keeps its own', async () => {
    const burst = await Promise.all(Array.from({ length: 6 }, (_, i) => make(i % 2 ? owner.email.toUpperCase() : owner.email, i % 2)));
    expect(burst.filter(Boolean)).toHaveLength(1);

    const mark = instances[0].devices.issue(owner.id);
    const { knownUserId } = await instances[1].codes.open({ email: owner.email, ip: '203.0.113.7', deviceMark: mark });
    expect(knownUserId).toBe(owner.id);
    expect(await make(owner.email, 1, knownUserId)).not.toBeNull();

    await instances[0].prisma.user.update({ where: { id: owner.id }, data: { sessions_valid_from: new Date(Date.now() + 1000) } });
    expect((await instances[1].codes.open({ email: owner.email, ip: '203.0.113.7', deviceMark: mark })).knownUserId).toBeNull();
  });

  it('two instances share the limit of a network address and of all addresses without an account', async () => {
    const asked = await Promise.allSettled(Array.from({ length: 34 }, (_, i) => instances[i % 2].codes.open({ email: owner.email, ip: `2001:db8:0:1::${i}` })));
    expect(asked.filter((r) => r.status === 'fulfilled')).toHaveLength(30);
    expect(asked.flatMap((r) => (r.status === 'rejected' ? [r.reason.status] : []))).toEqual([429, 429, 429, 429]);

    const made = await Promise.all(Array.from({ length: 8 }, (_, i) => make(`nobody-${i}@example.test`, i % 2)));
    expect(made.filter(Boolean)).toHaveLength(5);
  });
});
