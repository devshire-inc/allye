import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { AuthBridgeStore } from '../../../access/auth-bridge/auth-bridge.store.js';
import { BRIDGE_KINDS } from '../../../access/auth-bridge/auth-bridge.types.js';
import { PasskeyProofService } from '../../../access/passkeys/passkey-proof.service.js';
import { PasskeyRequestsService } from '../../../access/passkeys/passkey-requests.service.js';
import { PasskeysRepository } from '../../../access/passkeys/passkeys.repository.js';
import { EncryptionService } from '../../../common/security/encryption.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { SoftPasskey } from '../../support/soft-passkey.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-404 on real PostgreSQL. Needs the disposable loopback *_oauth_test database (`node scripts/oauth-v2/database.cjs prepare`);
 * a skipped run is never evidence. Run alone: bunx jest --runInBand --forceExit --testPathPatterns "access/passkeys.db"
 */
const MIGRATIONS = path.resolve(__dirname, '../../../../db/migrations');
const sql = (folder: string, file: string) => fs.readFileSync(path.join(MIGRATIONS, folder, file), 'utf8');
const OWN = '202701100910_passkeys';
const ORIGIN = 'https://app.example.test';
const INVALID = { status: 401, response: { code: 'PASSKEY_INVALID' } };

describeDb('passkeys on PostgreSQL (ALY-404)', () => {
  const client = new Client({ connectionString: process.env.OAUTH_DATABASE_URL });
  const prisma = new PrismaService();
  const owner = { id: randomUUID(), email: `owner-${randomUUID()}@example.test` };
  const other = { id: randomUUID(), email: `other-${randomUUID()}@example.test` };

  /** What one running copy of the API has. */
  function instance() {
    const config = { get: (name: string) => (name === 'ENCRYPTION_KEY' ? key : undefined) } as unknown as ConfigService;
    const encryption = new EncryptionService(config, { log: () => undefined, warn: () => undefined });
    encryption.onModuleInit();
    const requests = new PasskeyRequestsService(new AuthBridgeStore(prisma, encryption, config));
    return { requests, proofs: new PasskeyProofService(requests, new PasskeysRepository(prisma)) };
  }
  const key = randomBytes(32).toString('hex');
  const stored = (user_id: string, credential_id: string, rp_id = 'app.example.test') =>
    prisma.passkey.create({
      data: { user_id, credential_id, rp_id, public_key: Buffer.from('key'), counter: 0n, transports: ['internal'], device_type: 'singleDevice', backed_up: false, name: 'Laptop' },
    });

  beforeAll(async () => {
    await client.connect();
    // `prepare` makes the tables without the named rules: start from the last rule before this migration, and without its table
    await client.query('DROP TABLE public.passkeys');
    const codes = sql('202701040900_sign_in_code', '00_schema.sql');
    await client.query(codes.slice(codes.indexOf('ALTER TABLE public."auth_bridge_entry" DROP CONSTRAINT')));
    await client.query(sql(OWN, '00_schema.sql'));
    await prisma.$connect();
    for (const person of [owner, other]) await prisma.user.create({ data: { ...person, name: 'Person', type: 'enterprise', status: 'active' } });
  }, 60_000);

  beforeEach(async () => {
    jest.replaceProperty(process, 'env', { ...process.env, PASSKEY_RP_ID: 'app.example.test', FRONTEND_URL: `${ORIGIN}/hq`, AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: '' });
    await client.query('DELETE FROM public.auth_bridge_entry');
    await client.query('DELETE FROM public.passkeys');
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await prisma.$disconnect();
    await client.end();
  }, 60_000);

  it('the migration passes its check, allows exactly the kinds of the code, goes back and comes again', async () => {
    await client.query(sql(OWN, 'verify.sql'));
    for (const kind of BRIDGE_KINDS) {
      await client.query(`INSERT INTO public.auth_bridge_entry (id, kind, expires_at, created_at) VALUES ($1, $2, now(), now())`, [`k-${kind}`, kind]);
    }
    await expect(client.query(`INSERT INTO public.auth_bridge_entry (id, kind, expires_at, created_at) VALUES ('x', 'other', now(), now())`)).rejects.toThrow('auth_bridge_entry_kind_check');
    await expect(client.query(sql(OWN, '00_schema.sql'))).rejects.toThrow('precondition failed');

    await client.query(sql(OWN, 'down.sql'));
    const left = (await client.query('SELECT kind FROM public.auth_bridge_entry')).rows.map((row) => row.kind);
    expect(left.sort()).toEqual(BRIDGE_KINDS.filter((kind) => kind !== 'passkey_challenge').sort());
    expect((await client.query(`SELECT to_regclass('public.passkeys') AS name`)).rows).toEqual([{ name: null }]);
    await expect(client.query(sql(OWN, 'verify.sql'))).rejects.toThrow('14 kinds');
    await client.query(sql(OWN, '00_schema.sql'));
    await client.query(sql(OWN, 'verify.sql'));
  });

  it('one identifier belongs to one person, whatever the host, and a passkey goes with its person', async () => {
    await stored(owner.id, 'one');
    await expect(stored(other.id, 'one', 'beta.example.test')).rejects.toMatchObject({ code: 'P2002' });
    await expect(stored(randomUUID(), 'two')).rejects.toMatchObject({ code: 'P2003' });

    const leaving = await prisma.user.create({ data: { id: randomUUID(), email: `leaving-${randomUUID()}@example.test`, name: 'L', type: 'enterprise', status: 'active' } });
    await stored(leaving.id, 'three');
    await prisma.user.delete({ where: { id: leaving.id } });
    expect((await prisma.passkey.findMany({ select: { credential_id: true } })).map((row) => row.credential_id)).toEqual(['one']);
  });

  it('registers and signs in with two instances; a request is stored unreadable and is good for one of many equal calls', async () => {
    const [one, two] = [instance(), instance()];
    const device = new SoftPasskey(ORIGIN);
    const opened = await one.requests.openRegistration({ ...owner, name: 'Owner' }, []);
    const proved = await two.proofs.proveRegistration(owner.id, { requestId: opened.requestId, response: device.register(opened.options as never) });
    const { id } = await prisma.passkey.create({ data: { ...proved, user_id: owner.id, name: 'Laptop' } });

    device.counter = 3;
    const { requestId, options } = await one.requests.openSignIn();
    const { rows } = await client.query(`SELECT id, user_id, convert_from(payload, 'utf8') AS payload, round(extract(epoch FROM expires_at - created_at))::int AS seconds FROM public.auth_bridge_entry`);
    expect(rows).toEqual([expect.objectContaining({ user_id: null, seconds: 300 })]);
    for (const secret of [requestId, options.challenge]) expect(JSON.stringify(rows)).not.toContain(secret);

    const answer = { requestId, response: device.use(options) };
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => [one, two][i % 2].proofs.proveSignIn(answer)));
    expect(results.filter((result) => result.status === 'fulfilled')).toEqual([{ status: 'fulfilled', value: { passkeyId: id, userId: owner.id } }]);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject(INVALID);
    expect(await prisma.passkey.findUnique({ where: { id } })).toMatchObject({ counter: 3n, last_used_at: expect.any(Date) });
  });

  it('a request ends by the clock of the database', async () => {
    const { requests } = instance();
    const { requestId } = await requests.openSignIn();
    await client.query(`UPDATE public.auth_bridge_entry SET expires_at = (now() AT TIME ZONE 'utc')`);
    await expect(requests.take('sign_in', requestId)).rejects.toMatchObject(INVALID);
  });

  it('of many uses that read the same counter one is written, and none after the passkey is gone', async () => {
    const passkeys = new PasskeysRepository(prisma);
    await stored(owner.id, 'one');
    const read = (await passkeys.find('one'))!;
    const written = await Promise.all(Array.from({ length: 5 }, () => passkeys.recordUse(read, 7)));
    expect(written.filter(Boolean)).toHaveLength(1);

    const again = (await passkeys.find('one'))!;
    await prisma.passkey.delete({ where: { id: again.id } });
    expect(await passkeys.recordUse(again, 8)).toBe(false);
  });

  it('a passkey of another host is not found here, but its identifier stays taken', async () => {
    const passkeys = new PasskeysRepository(prisma);
    await stored(owner.id, 'elsewhere', 'beta.example.test');
    expect(await passkeys.find('elsewhere')).toBeNull();
    expect(await passkeys.listOf(owner.id)).toEqual([]);
    expect(await passkeys.ownerOf('elsewhere')).toBe(owner.id);
  });
});
