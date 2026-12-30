import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { ConfigService } from '@nestjs/config';
import { hasTestDatabase } from '../../../closed-database.js';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import {
  REENCRYPT_LOCK_NAME,
  REENCRYPT_SESSION_SQL,
  ReencryptDeps,
  ReencryptPgClient,
  runReencryptTask,
} from '../../../../common/security/reencryption.service.js';

/* eslint-disable @typescript-eslint/no-var-requires */
const { testDatabaseUrl } = require('../../../../../scripts/oauth-v2/fixtures.cjs');
const connection = require('../../../../../scripts/db/lib/connection.cjs');
/* eslint-enable @typescript-eslint/no-var-requires */

/**
 * ALY-199 AC-04, AC-05, AC-06, AC-20 against a real PostgreSQL. CI-ONLY: it needs the disposable loopback
 * `*_oauth_test` database (DATABASE_URL = OAUTH_DATABASE_URL, schema prepared by
 * `node scripts/oauth-v2/database.cjs prepare`); skipped locally without it, failing in CI without it.
 *
 * Generated keys and fake plaintexts only (D-20). Other suites may own rows in the same tables: they are
 * encrypted under other keys (unreadable here), so every assertion is about this suite's rows, and the
 * write runs use a high baseline_unreadable so foreign unreadable rows never refuse them.
 */
const describeDb: jest.Describe = hasTestDatabase(process.env.OAUTH_DATABASE_URL)
  ? describe
  : process.env.CI
    ? (((name: string) =>
        describe(name, () => {
          it('requires OAUTH_DATABASE_URL in CI', () => {
            throw new Error('OAUTH_DATABASE_URL is required for the re-encryption DB integration test in CI');
          });
        })) as unknown as jest.Describe)
    : describe.skip;

const OLD = randomBytes(32).toString('hex');
const NEW = randomBytes(32).toString('hex');

function service(current: string, previous?: string): EncryptionService {
  const values: Record<string, string | undefined> = { ENCRYPTION_KEY: current, ENCRYPTION_KEY_PREVIOUS: previous };
  const s = new EncryptionService({ get: (n: string) => values[n] } as unknown as ConfigService, {
    log: () => undefined,
    warn: () => undefined,
  });
  s.onModuleInit();
  return s;
}

const oldSvc = service(OLD);
const newSvc = service(NEW);
const MODEL = `ReencTest${randomUUID().slice(0, 8)}`;
const PROVIDERS = ['openai', 'anthropic', 'google', 'deepseek'] as const;

describeDb('encryption-reencrypt (real DB)', () => {
  jest.setTimeout(120_000);

  let db: Client;
  let url: string;
  const users: string[] = [];
  const hashes: string[] = [];

  const writeEnv = () => ({
    DATABASE_URL: url,
    ENCRYPTION_KEY: NEW,
    ENCRYPTION_KEY_PREVIOUS: OLD,
    DRY_RUN: 'false',
    CONFIRM: 'hml',
    TARGET_ENV: 'hml',
    GITHUB_REF: 'refs/heads/develop',
    BASELINE_UNREADABLE: '999999999,999999999',
  });

  const deps = (extra: Partial<ReencryptDeps> = {}) => {
    const lines: string[] = [];
    const d: ReencryptDeps = {
      connection,
      log: (l) => lines.push(l),
      connect: async (u: URL): Promise<ReencryptPgClient> => {
        const c = new Client({ connectionString: u.href, connectionTimeoutMillis: 5000 });
        c.on('error', () => undefined);
        await c.connect();
        return c as unknown as ReencryptPgClient;
      },
      ...extra,
    };
    return { d, lines };
  };

  const field = (lines: string[], column: string, mode: string, key: string): number => {
    const line = lines.find((l) => l.startsWith(`reencrypt_column column=${column} `) && l.endsWith(` mode=${mode}`));
    expect(line).toBeDefined();
    return Number(new RegExp(` ${key}=(\\d+)`).exec(line!)![1]);
  };

  const ownLlm = async () =>
    (
      await db.query(
        'SELECT id, provider::text AS provider, api_key_encrypted AS c FROM user_llm_providers WHERE user_id = ANY($1::text[]) ORDER BY id',
        [users],
      )
    ).rows as { id: string; provider: string; c: string }[];
  const ownOauth = async () =>
    (
      await db.query('SELECT id_hash, payload_ciphertext AS c FROM oauth_provider_artifacts WHERE model = $1 ORDER BY id_hash', [
        MODEL,
      ])
    ).rows as { id_hash: string; c: string }[];

  async function seed() {
    await db.query('DELETE FROM user_llm_providers WHERE user_id = ANY($1::text[])', [users]);
    await db.query('DELETE FROM oauth_provider_artifacts WHERE model = $1', [MODEL]);
    hashes.length = 0;
    for (const [u, user] of users.entries()) {
      for (const provider of PROVIDERS) {
        const text = `sk-test-${u}-${provider}`;
        const c =
          provider === 'google' ? newSvc.encrypt(text) : provider === 'deepseek' ? 'bm90LWEtY2lwaGVydGV4dA==' : oldSvc.encrypt(text);
        await db.query(
          'INSERT INTO user_llm_providers (id, user_id, provider, api_key_encrypted) VALUES ($1, $2, $3::"LlmProvider", $4)',
          [randomUUID(), user, provider, c],
        );
        const h = randomBytes(32).toString('hex');
        hashes.push(h);
        await db.query(
          'INSERT INTO oauth_provider_artifacts (model, id_hash, payload_ciphertext) VALUES ($1, $2, $3)',
          [MODEL, h, c],
        );
      }
    }
  }

  beforeAll(async () => {
    url = testDatabaseUrl();
    db = new Client({ connectionString: url });
    await db.connect();
    for (let i = 0; i < 3; i++) {
      const id = randomUUID();
      users.push(id);
      await db.query("INSERT INTO users (id, email, name, type) VALUES ($1, $2, 'reencrypt test', 'enterprise')", [
        id,
        `reencrypt-${id}@example.invalid`,
      ]);
    }
  });

  beforeEach(seed);

  afterAll(async () => {
    if (!db) return;
    await db.query('DELETE FROM oauth_provider_artifacts WHERE model = $1', [MODEL]);
    await db.query('DELETE FROM users WHERE id = ANY($1::text[])', [users]);
    await db.end();
  });

  it('dry run counts this suite previous-key rows per column and writes nothing (AC-04)', async () => {
    const before = [await ownLlm(), await ownOauth()];
    const { d, lines } = deps();
    const r = await runReencryptTask({ DATABASE_URL: url, ENCRYPTION_KEY: NEW, ENCRYPTION_KEY_PREVIOUS: OLD }, d);
    expect(r.exitCode).toBe(0);
    expect(field(lines, 'user_llm_providers.api_key_encrypted', 'dry_run', 'previous')).toBe(6);
    expect(field(lines, 'oauth_provider_artifacts.payload_ciphertext', 'dry_run', 'previous')).toBe(6);
    expect([await ownLlm(), await ownOauth()]).toEqual(before);
  });

  it('write run re-encrypts previous rows, leaves the others untouched, and a second run changes nothing (AC-05)', async () => {
    const beforeLlm = await ownLlm();
    const { d, lines } = deps();
    const r = await runReencryptTask(writeEnv(), d);
    expect(r).toMatchObject({ outcome: 'complete', exitCode: 0 });
    expect(field(lines, 'user_llm_providers.api_key_encrypted', 'write', 'reencrypted')).toBe(6);
    expect(field(lines, 'oauth_provider_artifacts.payload_ciphertext', 'write', 'reencrypted')).toBe(6);
    const currentOnly = service(NEW);
    for (const row of await ownLlm()) {
      const prior = beforeLlm.find((b) => b.id === row.id)!;
      if (row.provider === 'deepseek' || row.provider === 'google') expect(row.c).toBe(prior.c);
      else expect(currentOnly.decrypt(row.c)).toBe(oldSvc.decrypt(prior.c));
    }
    for (const row of await ownOauth()) {
      if (row.c !== 'bm90LWEtY2lwaGVydGV4dA==') expect(currentOnly.classify(row.c)).toBe('current');
    }
    const snapshot = [await ownLlm(), await ownOauth()];
    const second = deps();
    expect((await runReencryptTask(writeEnv(), second.d)).exitCode).toBe(0);
    expect(field(second.lines, 'user_llm_providers.api_key_encrypted', 'write', 'previous')).toBe(0);
    expect([await ownLlm(), await ownOauth()]).toEqual(snapshot);
  });

  it('compare-and-swap: rows changed or deleted between classify and UPDATE are skipped and counted (AC-05, AC-20)', async () => {
    const targets = (await ownLlm()).filter((r) => r.provider === 'openai').map((r) => r.id);
    let n = 0;
    const beforeUpdate = async (column: string) => {
      if (column !== 'user_llm_providers.api_key_encrypted') return;
      n++;
      if (n === 1) {
        await db.query('UPDATE user_llm_providers SET api_key_encrypted = $1 WHERE id = ANY($2::text[])', [
          newSvc.encrypt('changed-by-the-api'),
          targets,
        ]);
      }
    };
    const { d, lines } = deps({ beforeUpdate });
    const r = await runReencryptTask(writeEnv(), d);
    expect(r.exitCode).toBe(0);
    const col = 'user_llm_providers.api_key_encrypted';
    const sum = ['reencrypted', 'skipped_changed', 'skipped_deleted', 'failed'].reduce((a, k) => a + field(lines, col, 'write', k), 0);
    expect(sum).toBe(field(lines, col, 'write', 'previous'));
    expect(field(lines, col, 'write', 'skipped_changed')).toBeGreaterThanOrEqual(1);
    for (const row of (await ownLlm()).filter((x) => targets.includes(x.id))) {
      expect(newSvc.decrypt(row.c)).toBe('changed-by-the-api');
    }

    await seed();
    let m = 0;
    const del = deps({
      beforeUpdate: async (column: string) => {
        if (column === 'oauth_provider_artifacts.payload_ciphertext' && ++m === 1) {
          await db.query('DELETE FROM oauth_provider_artifacts WHERE model = $1', [MODEL]);
        }
      },
    });
    await runReencryptTask(writeEnv(), del.d);
    expect(field(del.lines, 'oauth_provider_artifacts.payload_ciphertext', 'write', 'skipped_deleted')).toBeGreaterThanOrEqual(1);
  });

  it('max_rows stops the run with every row readable; the next run continues; a third changes nothing (AC-20)', async () => {
    const first = deps();
    expect((await runReencryptTask({ ...writeEnv(), MAX_ROWS: '4' }, first.d)).outcome).toBe('partial');
    const ring = service(NEW, OLD);
    for (const row of await ownLlm()) if (row.provider !== 'deepseek') expect(ring.classify(row.c)).not.toBe('unreadable');
    const second = deps();
    expect((await runReencryptTask(writeEnv(), second.d)).outcome).toBe('complete');
    const snapshot = [await ownLlm(), await ownOauth()];
    await runReencryptTask(writeEnv(), deps().d);
    expect([await ownLlm(), await ownOauth()]).toEqual(snapshot);
  });

  it('a run while another session holds the lock prints already_running, exits 0 and writes nothing (AC-06)', async () => {
    const holder = new Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query(REENCRYPT_SESSION_SQL.lock, [REENCRYPT_LOCK_NAME]);
      const before = await ownLlm();
      const { d, lines } = deps();
      const r = await runReencryptTask(writeEnv(), d);
      expect(r).toMatchObject({ outcome: 'already_running', exitCode: 0 });
      expect(lines).toContain('already_running');
      expect(await ownLlm()).toEqual(before);
    } finally {
      await holder.end();
    }
  });

  it('a wrong previous key is refused (previous = 0, unreadable above the baseline) with zero writes (AC-06)', async () => {
    const before = [await ownLlm(), await ownOauth()];
    const { d, lines } = deps();
    const r = await runReencryptTask(
      { ...writeEnv(), ENCRYPTION_KEY_PREVIOUS: randomBytes(32).toString('hex'), BASELINE_UNREADABLE: '0,0' },
      d,
    );
    expect(r).toMatchObject({ outcome: 'refused', exitCode: 1, reason: 'unreadable_above_baseline' });
    expect(lines.some((l) => l.startsWith('refused: unreadable_above_baseline'))).toBe(true);
    expect([await ownLlm(), await ownOauth()]).toEqual(before);
  });
});
