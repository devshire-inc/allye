import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Client } from 'pg';
import { AuthBridgeStore } from '../../../access/auth-bridge/auth-bridge.store.js';
import { BRIDGE_KINDS } from '../../../access/auth-bridge/auth-bridge.types.js';
import { AuthenticationService, type ConfirmingCaller } from '../../../access/auth/authentication.service.js';
import { PasskeyProofService } from '../../../access/passkeys/passkey-proof.service.js';
import { PasskeyRequestsService } from '../../../access/passkeys/passkey-requests.service.js';
import { PasskeysRepository } from '../../../access/passkeys/passkeys.repository.js';
import { PasskeysService } from '../../../access/passkeys/passkeys.service.js';
import { EncryptionService } from '../../../common/security/encryption.service.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { SoftPasskey } from '../../support/soft-passkey.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { cleanupHookSeeds, createHookSeedTracker, seedUserTenantMembership } from './hook-credentials-db.harness.js';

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

  describe('changes at the same moment', () => {
    const tracker = createHookSeedTracker();
    const told: string[] = [];
    let caller: ConfirmingCaller;
    let service: PasskeysService;
    let requests: PasskeyRequestsService;

    beforeEach(async () => {
      for (const level of ['logInfo', 'logWarn'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
      const { userId, tenantId, email } = await seedUserTenantMembership(prisma, tracker);
      const now = Math.floor(Date.now() / 1000);
      caller = { principal: 'jwt', userId, tenantId, email, name: 'Person', authTime: now, sessionStart: now - 100, mfaVerifiedAt: new Date().toISOString() };
      const provider = { listMfaFactors: async () => ({ factors: [] }), isEmailConfirmed: async () => true };
      const none = {} as never;
      const authentication = new AuthenticationService(none, none, provider as never, prisma, none, none, none, none);
      const made = instance();
      requests = made.requests;
      told.length = 0;
      service = new PasskeysService(requests, made.proofs, new PasskeysRepository(prisma), authentication, provider as never, { tell: (_user: string, change: string) => void told.push(change) } as never);
    });
    afterEach(async () => {
      await prisma.auditLog.deleteMany({ where: { entity_id: caller.userId } });
      await cleanupHookSeeds(prisma, tracker);
    });

    const names = async (userId = caller.userId) => (await prisma.passkey.findMany({ where: { user_id: userId }, orderBy: { name: 'asc' } })).map(({ name }) => name);
    const audits = async () => (await prisma.auditLog.findMany({ where: { entity_id: caller.userId } })).map(({ action, user_id }) => [action, user_id]);
    /** The answer of a device for a new request, ready to send. */
    async function answerOf(device: SoftPasskey, name: string) {
      const { requestId, options } = await service.openRegistration(caller);
      return { requestId, name, response: device.register(options as never) };
    }
    /** Holds the row of the person until `release`; what `meanwhile` writes is there when the next one gets the row. */
    async function holdPerson(meanwhile: (tx: Parameters<typeof UsersRepository.lockUserRow>[0]) => Promise<unknown> = async () => undefined) {
      let release!: () => void;
      let held!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const isHeld = new Promise<void>((resolve) => (held = resolve));
      const done = prisma.$transaction(async (tx) => {
        await UsersRepository.lockUserRow(tx, caller.userId);
        held();
        await gate;
        await meanwhile(tx);
      }, { timeout: 30_000 });
      await isHeld;
      return async () => (release(), await done);
    }
    async function waiting(count: number) {
      for (let i = 0; i < 2000; i += 1) {
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM users WHERE id%FOR UPDATE%'`);
        if (rows[0].n >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      throw new Error('nobody waits for the row of the person');
    }

    it('stores a passkey with its audit row, and removes it with another', async () => {
      const { id } = await service.register(caller, await answerOf(new SoftPasskey(ORIGIN), 'Phone'));
      expect(await names()).toEqual(['Phone']);
      await service.remove(caller, id);
      expect(await names()).toEqual([]);
      expect((await audits()).sort()).toEqual([['PASSKEY_ADDED', caller.userId], ['PASSKEY_REMOVED', caller.userId]]);
      expect(told).toEqual(['added', 'removed']);
    });

    it.each<[string, string, (tx: Parameters<typeof UsersRepository.lockUserRow>[0]) => Promise<unknown>]>([
      ['the sign-in ends', 'SESSION_ENDED', (tx) => tx.endedSession.create({ data: { user_id: caller.userId, auth_time: BigInt(caller.sessionStart) } })],
      ['every sign-in ends', 'SESSION_ENDED', (tx) => tx.user.update({ where: { id: caller.userId }, data: { sessions_valid_from: new Date() } })],
      ['the person is removed', 'USER_INACTIVE', (tx) => tx.user.update({ where: { id: caller.userId }, data: { status: 'deleted' } })],
    ])('%s between the guard and the insert: nothing is stored and no mail is sent', async (_what, code, meanwhile) => {
      const answer = await answerOf(new SoftPasskey(ORIGIN), 'Phone');
      const release = await holdPerson(meanwhile);
      const registration = service.register(caller, answer).then(() => 'stored', (error: { response?: unknown }) => error.response);
      await waiting(1);
      await release();
      expect(await registration).toMatchObject({ code });
      expect([await names(), await audits(), told]).toEqual([[], [], []]);
    });

    it('of three registrations with nine passkeys one is stored', async () => {
      for (let i = 0; i < 9; i += 1) await stored(caller.userId, `old-${i}`);
      const answers = [];
      for (let i = 0; i < 3; i += 1) answers.push(await answerOf(new SoftPasskey(ORIGIN), `Phone ${i}`));
      const results = await Promise.allSettled(answers.map((answer) => service.register(caller, answer)));
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 409, response: { code: 'PASSKEY_LIMIT' } });
      expect(await names()).toHaveLength(10);
      expect(told).toEqual(['added']);
    });

    it('the same device twice at once is stored once, and the other one is told so', async () => {
      const device = new SoftPasskey(ORIGIN);
      const answers = [await answerOf(device, 'One'), await answerOf(device, 'Two')];
      const release = await holdPerson();
      const registrations = Promise.allSettled(answers.map((answer) => service.register(caller, answer)));
      await waiting(2);
      await release();
      const results = await registrations;
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 409, response: { code: 'PASSKEY_ALREADY_REGISTERED' } } });
      expect(await names()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
    });

    it('a device whose passkey somebody else stores meanwhile gets the one refusal', async () => {
      const device = new SoftPasskey(ORIGIN);
      const answer = await answerOf(device, 'Phone');
      const release = await holdPerson(() => stored(owner.id, device.credentialId));
      const registration = service.register(caller, answer).then(() => 'stored', (error: unknown) => error);
      await waiting(1);
      await release();
      expect(await registration).toMatchObject(INVALID);
      expect([await names(), await audits(), told]).toEqual([[], [], []]);
    });

    it("an administrator's reset removes those of every host, with one audit row each in the organization, also when the provider then fails (AC-16)", async () => {
      await stored(caller.userId, 'here');
      await stored(caller.userId, 'there', 'beta.example.test');
      await stored(owner.id, 'of somebody else');
      const none = {} as never;
      const provider = { listMfaFactors: async () => Promise.reject(new Error('down')) };
      const admin = new AuthenticationService(none, none, provider as never, prisma, none, none, none, none, undefined, undefined, { tell: (_user: string, change: string) => void told.push(change) } as never);

      await expect(admin.adminResetMfa(caller.userId, caller.tenantId, other.id)).rejects.toMatchObject({ status: 503 });
      expect([await names(), await names(owner.id)]).toEqual([[], ['Laptop']]);
      expect(await prisma.auditLog.findMany({ where: { entity_id: caller.userId } })).toEqual(
        [1, 2].map(() => expect.objectContaining({ action: 'PASSKEY_REMOVED', user_id: other.id, tenant_id: caller.tenantId, resource: 'passkeys' })),
      );
      expect(told).toEqual(['reset_by_admin_with_passkeys']);
    });

    it('two removals of the last two, where an organization requires two steps: one works, the other is the last proof (AC-13)', async () => {
      await prisma.tenant.update({ where: { id: caller.tenantId }, data: { mfa_required: true } });
      const own = [await stored(caller.userId, 'one'), await stored(caller.userId, 'two')];
      const release = await holdPerson();
      const removals = Promise.allSettled(own.map(({ id }) => service.remove(caller, id)));
      await waiting(2);
      await release();
      const results = await removals;
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 409, response: { code: 'PASSKEY_LAST_FACTOR' } } });
      expect(await names()).toHaveLength(1);
      expect(told).toEqual(['removed']);
    });
  });
});
