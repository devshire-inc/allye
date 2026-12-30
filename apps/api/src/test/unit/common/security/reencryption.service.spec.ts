import { randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import {
  EncryptionService,
  encryptionKeyFingerprint,
} from '../../../../common/security/encryption.service.js';
import {
  REENCRYPT_COLUMNS,
  REENCRYPT_SESSION_SQL,
  ReencryptDeps,
  ReencryptPgClient,
  runReencryptTask,
} from '../../../../common/security/reencryption.service.js';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const connection = require('../../../../../scripts/db/lib/connection.cjs');

/**
 * ALY-199 AC-04, AC-05, AC-06, AC-20, NFR-03, BR-01: the encryption-reencrypt task over an in-memory
 * PostgreSQL double that understands exactly the task's SQL (anything else throws). Generated keys and
 * fake plaintexts only (D-20).
 */

const genKey = () => randomBytes(32).toString('hex');
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

function serviceFor(current: string, previous?: string): EncryptionService {
  const config = { get: (n: string) => ({ ENCRYPTION_KEY: current, ENCRYPTION_KEY_PREVIOUS: previous })[n] };
  const s = new EncryptionService(config as unknown as ConfigService, { log: () => undefined, warn: () => undefined });
  s.onModuleInit();
  return s;
}

interface LlmRow {
  id: string;
  ciphertext: string;
  after: boolean;
}
interface OauthRow {
  model: string;
  id_hash: string;
  ciphertext: string;
  after: boolean;
}

const [LLM, OAUTH] = REENCRYPT_COLUMNS;

class FakeDb {
  llm: LlmRow[] = [];
  oauth: OauthRow[] = [];
  lockHolder: object | null = null;
  log: { client: number; sql: string; values: unknown[] }[] = [];
  failNextUpdate = 0;
  failSelect: string | null = null;
  private clients = 0;

  client(): ReencryptPgClient & { ended: boolean } {
    const id = ++this.clients;
    const token = {};
    const db = this;
    return {
      ended: false,
      async query(sql: string, values: unknown[] = []) {
        db.log.push({ client: id, sql, values });
        return db.run(token, sql, values);
      },
      async end() {
        this.ended = true;
        if (db.lockHolder === token) db.lockHolder = null;
      },
    };
  }

  updates(): number {
    return this.log.filter((q) => q.sql.startsWith('UPDATE')).length;
  }

  private page<T>(rows: T[], key: (r: T) => string, after: string | null, limit: number): T[] {
    return [...rows]
      .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
      .filter((r) => after === null || key(r) > after)
      .slice(0, limit);
  }

  private async run(token: object, sql: string, v: unknown[]) {
    if (this.failSelect && sql === this.failSelect) throw Object.assign(new Error('boom host=db.example'), { code: '57014' });
    switch (sql) {
      case REENCRYPT_SESSION_SQL.lock: {
        const ok = this.lockHolder === null || this.lockHolder === token;
        if (ok) this.lockHolder = token;
        return { rows: [{ locked: ok }] };
      }
      case REENCRYPT_SESSION_SQL.unlock:
        if (this.lockHolder === token) this.lockHolder = null;
        return { rows: [{ unlocked: true }] };
      case REENCRYPT_SESSION_SQL.statementTimeout:
        return { rows: [] };
      case LLM.sql.selectFirst:
      case LLM.sql.selectNext: {
        const first = sql === LLM.sql.selectFirst;
        const [cursor, limit, since] = first ? [null, v[0], v[1]] : [v[0], v[1], v[2]];
        return {
          rows: this.page(this.llm, (r) => r.id, cursor as string | null, limit as number).map((r) => ({
            id: r.id,
            ciphertext: r.ciphertext,
            after_rotation: since !== null && r.after,
          })),
        };
      }
      case OAUTH.sql.selectFirst:
      case OAUTH.sql.selectNext: {
        const first = sql === OAUTH.sql.selectFirst;
        const cursor = first ? null : `${v[0]}\u0000${v[1]}`;
        const limit = (first ? v[0] : v[2]) as number;
        const since = first ? v[1] : v[3];
        return {
          rows: this.page(this.oauth, (r) => `${r.model}\u0000${r.id_hash}`, cursor, limit).map((r) => ({
            model: r.model,
            id_hash: r.id_hash,
            ciphertext: r.ciphertext,
            after_rotation: since !== null && r.after,
          })),
        };
      }
      case LLM.sql.update: {
        if (this.failNextUpdate > 0) {
          this.failNextUpdate--;
          throw Object.assign(new Error(`duplicate value ${String(v[1])}`), { code: '40001' });
        }
        const row = this.llm.find((r) => r.id === v[1] && r.ciphertext === v[2]);
        if (row) row.ciphertext = v[0] as string;
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      case OAUTH.sql.update: {
        const row = this.oauth.find((r) => r.model === v[1] && r.id_hash === v[2] && r.ciphertext === v[3]);
        if (row) row.ciphertext = v[0] as string;
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      case LLM.sql.exists:
        return { rows: this.llm.filter((r) => r.id === v[0]).map(() => ({ present: 1 })) };
      case OAUTH.sql.exists:
        return { rows: this.oauth.filter((r) => r.model === v[0] && r.id_hash === v[1]).map(() => ({ present: 1 })) };
      default:
        throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
    }
  }
}

const OLD = genKey(); // key A (the leaked key in the runbook)
const NEW = genKey(); // key B
const OTHER = genKey();
const URL_OK = 'postgresql://u:pw@db.example.invalid:5432/app';

const oldSvc = serviceFor(OLD);
const newSvc = serviceFor(NEW);

const plain = (i: number) => `sk-test-${i}-${'x'.repeat(8)}`;
const hash = (i: number) => i.toString(16).padStart(64, '0');

/** Seeds `previous` rows under OLD, `current` rows under NEW and `bad` unreadable rows per table. */
function seed(db: FakeDb, counts: { previous: number; current: number; bad: number; badAfter?: number }) {
  let i = 0;
  const add = (ciphertext: string, after = false) => {
    i++;
    db.llm.push({ id: `llm-${String(i).padStart(4, '0')}`, ciphertext, after });
    db.oauth.push({ model: i % 2 ? 'Grant' : 'AccessToken', id_hash: hash(i), ciphertext: ciphertext + '', after });
  };
  for (let k = 0; k < counts.previous; k++) add(oldSvc.encrypt(plain(i + 1)));
  for (let k = 0; k < counts.current; k++) add(newSvc.encrypt(plain(i + 1)));
  for (let k = 0; k < counts.bad; k++) add(k % 2 ? '' : 'bm90LWEtY2lwaGVydGV4dA==', k < (counts.badAfter ?? 0));
}

function makeDeps(db: FakeDb, extra: Partial<ReencryptDeps> = {}) {
  const lines: string[] = [];
  const connect = jest.fn(async () => db.client());
  const deps: ReencryptDeps = { connect, connection, log: (l) => lines.push(l), ...extra };
  return { deps, lines, connect };
}

// K1b: current = NEW, previous = OLD.
const baseEnv = { DATABASE_URL: URL_OK, ENCRYPTION_KEY: NEW, ENCRYPTION_KEY_PREVIOUS: OLD };
const writeEnv = {
  ...baseEnv,
  DRY_RUN: 'false',
  CONFIRM: 'hml',
  TARGET_ENV: 'hml',
  GITHUB_REF: 'refs/heads/develop',
  BASELINE_UNREADABLE: '0,0',
};

const columnLine = (lines: string[], column: string, mode: string) => {
  const line = lines.find((l) => l.startsWith(`reencrypt_column column=${column} `) && l.endsWith(` mode=${mode}`));
  expect(line).toBeDefined();
  return Object.fromEntries(
    line!
      .split(' ')
      .slice(1)
      .map((kv) => kv.split('=') as [string, string]),
  );
};

describe('reencryption task SQL (pinned, NFR-03)', () => {
  it('pins the keyset SELECTs (100 rows by primary key, no lock), the CAS UPDATEs and the re-reads', () => {
    expect(REENCRYPT_COLUMNS.map((c) => c.name)).toEqual([
      'user_llm_providers.api_key_encrypted',
      'oauth_provider_artifacts.payload_ciphertext',
    ]);
    expect(norm(LLM.sql.selectFirst)).toBe(
      "SELECT id, api_key_encrypted AS ciphertext, COALESCE(updated_at > ($2::timestamptz AT TIME ZONE 'UTC'), false) AS after_rotation FROM user_llm_providers ORDER BY id LIMIT $1",
    );
    expect(norm(LLM.sql.selectNext)).toBe(
      "SELECT id, api_key_encrypted AS ciphertext, COALESCE(updated_at > ($3::timestamptz AT TIME ZONE 'UTC'), false) AS after_rotation FROM user_llm_providers WHERE id > $1 ORDER BY id LIMIT $2",
    );
    expect(norm(LLM.sql.update)).toBe(
      'UPDATE user_llm_providers SET api_key_encrypted = $1 WHERE id = $2 AND api_key_encrypted = $3',
    );
    expect(norm(LLM.sql.exists)).toBe('SELECT 1 AS present FROM user_llm_providers WHERE id = $1');
    expect(norm(OAUTH.sql.selectFirst)).toBe(
      "SELECT model, id_hash, payload_ciphertext AS ciphertext, COALESCE(created_at > ($2::timestamptz AT TIME ZONE 'UTC'), false) AS after_rotation FROM oauth_provider_artifacts ORDER BY model, id_hash LIMIT $1",
    );
    expect(norm(OAUTH.sql.selectNext)).toBe(
      "SELECT model, id_hash, payload_ciphertext AS ciphertext, COALESCE(created_at > ($4::timestamptz AT TIME ZONE 'UTC'), false) AS after_rotation FROM oauth_provider_artifacts WHERE (model, id_hash) > ($1, $2) ORDER BY model, id_hash LIMIT $3",
    );
    expect(norm(OAUTH.sql.update)).toBe(
      'UPDATE oauth_provider_artifacts SET payload_ciphertext = $1 WHERE model = $2 AND id_hash = $3 AND payload_ciphertext = $4',
    );
    expect(norm(OAUTH.sql.exists)).toBe(
      'SELECT 1 AS present FROM oauth_provider_artifacts WHERE model = $1 AND id_hash = $2',
    );
    expect(REENCRYPT_SESSION_SQL).toEqual({
      lock: 'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      unlock: 'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
      statementTimeout: "SET statement_timeout = '15s'",
    });
    const all = REENCRYPT_COLUMNS.flatMap((c) => Object.values(c.sql)).join('\n');
    expect(all).not.toMatch(/FOR UPDATE|FOR SHARE|LOCK TABLE|DELETE|INSERT/i);
  });

  it('reads in batches of 100 by primary key and sets statement_timeout before the first read', async () => {
    const db = new FakeDb();
    seed(db, { previous: 0, current: 250, bad: 0 });
    const { deps } = makeDeps(db);
    const r = await runReencryptTask(baseEnv, deps);
    expect(r.exitCode).toBe(0);
    const sqls = db.log.map((q) => q.sql);
    expect(sqls.filter((q) => q === REENCRYPT_SESSION_SQL.statementTimeout)).toHaveLength(1);
    expect(sqls.indexOf(REENCRYPT_SESSION_SQL.statementTimeout)).toBeLessThan(sqls.indexOf(LLM.sql.selectFirst));
    const llmReads = db.log.filter((q) => q.sql === LLM.sql.selectFirst || q.sql === LLM.sql.selectNext);
    expect(llmReads.map((q) => q.values)).toEqual([
      [100, null],
      ['llm-0100', 100, null],
      ['llm-0200', 100, null],
    ]);
    const oauthNext = db.log.filter((q) => q.sql === OAUTH.sql.selectNext);
    expect(oauthNext).toHaveLength(2);
    expect(oauthNext[0].values.slice(2)).toEqual([100, null]);
    expect(r.columns[0].total).toBe(250);
    expect(r.columns[1].total).toBe(250);
  });
});

describe('dry run (AC-04)', () => {
  it('prints both fingerprints and per-column counts, writes nothing, exits 0', async () => {
    const db = new FakeDb();
    seed(db, { previous: 3, current: 2, bad: 2, badAfter: 1 });
    const { deps, lines } = makeDeps(db);
    const r = await runReencryptTask({ ...baseEnv, ROTATION_STARTED_AT: '2026-10-01T10:00:00Z' }, deps);
    expect(r).toMatchObject({ outcome: 'dry_run', exitCode: 0 });
    expect(lines).toContain(
      `reencrypt_fingerprints current=${encryptionKeyFingerprint(NEW)} previous=${encryptionKeyFingerprint(OLD)}`,
    );
    for (const column of [LLM.name, OAUTH.name]) {
      expect(columnLine(lines, column, 'dry_run')).toEqual({
        column,
        total: '7',
        current: '2',
        previous: '3',
        unreadable: '2',
        unreadable_since: '1',
        reencrypted: '0',
        skipped_changed: '0',
        skipped_deleted: '0',
        failed: '0',
        mode: 'dry_run',
      });
    }
    expect(db.updates()).toBe(0);
    expect(lines).toContain('RESULT: dry run, nothing written');
    expect(db.log.find((q) => q.sql === LLM.sql.selectFirst)?.values).toEqual([100, '2026-10-01T10:00:00.000Z']);
  });

  it('prints unreadable_since=n/a without rotation_started_at and previous=none without a previous key', async () => {
    const db = new FakeDb();
    seed(db, { previous: 0, current: 1, bad: 1 });
    const { deps, lines } = makeDeps(db);
    await runReencryptTask({ DATABASE_URL: URL_OK, ENCRYPTION_KEY: NEW, ENCRYPTION_KEY_PREVIOUS: '  ' }, deps);
    expect(lines).toContain(`reencrypt_fingerprints current=${encryptionKeyFingerprint(NEW)} previous=none`);
    expect(columnLine(lines, LLM.name, 'dry_run').unreadable_since).toBe('n/a');
  });

  it('any DRY_RUN other than "false" is a dry run, even with every write input present', async () => {
    for (const v of [undefined, 'true', 'False', '0', '']) {
      const db = new FakeDb();
      seed(db, { previous: 2, current: 0, bad: 0 });
      const { deps } = makeDeps(db);
      const r = await runReencryptTask({ ...writeEnv, DRY_RUN: v }, deps);
      expect(r.outcome).toBe('dry_run');
      expect(db.updates()).toBe(0);
    }
  });

  it('a failed read makes the dry run INCOMPLETE with exit 1 and a closed token only', async () => {
    const db = new FakeDb();
    seed(db, { previous: 1, current: 1, bad: 0 });
    db.failSelect = OAUTH.sql.selectFirst;
    const { deps, lines } = makeDeps(db);
    const r = await runReencryptTask(baseEnv, deps);
    expect(r).toMatchObject({ outcome: 'incomplete', exitCode: 1 });
    expect(lines).toContain(`reencrypt_column_error column=${OAUTH.name} error=Error:57014`);
    expect(lines.join('\n')).not.toContain('db.example');
  });

  it.each([
    ['transaction pooler port', 'postgresql://u:pw@db.example.invalid:6543/app'],
    ['pgbouncer=true', 'postgresql://u:pw@db.example.invalid:5432/app?pgbouncer=true'],
    ['non-Supabase pooler host on 6543', 'postgresql://u:pw@pooler.example.invalid:6543/app?pgbouncer=true'],
  ])('refuses a %s URL before connecting (dry and write)', async (_label, url) => {
    for (const env of [baseEnv, writeEnv]) {
      const db = new FakeDb();
      const { deps, lines, connect } = makeDeps(db);
      const r = await runReencryptTask({ ...env, DATABASE_URL: url }, deps);
      expect(r).toMatchObject({ outcome: 'refused', exitCode: 1, reason: 'transaction_pooler' });
      expect(connect).not.toHaveBeenCalled();
      expect(lines.join('\n')).not.toMatch(/pooler\.supabase|db\.example|pw/);
    }
  });

  it('switches a Supabase transaction-pooler URL to the session pooler on the same host, without naming it', async () => {
    for (const env of [baseEnv, writeEnv]) {
      const db = new FakeDb();
      seed(db, { previous: 1, current: 0, bad: 0 });
      const { deps, lines, connect } = makeDeps(db);
      const supabase = 'postgresql://u:pw@aws-0-x.pooler.supabase.com:6543/postgres?pgbouncer=true';
      const r = await runReencryptTask({ ...env, DATABASE_URL: supabase }, deps);
      expect(r.exitCode).toBe(0);
      expect(connect).toHaveBeenCalledTimes(1);
      const used = (connect.mock.calls[0] as unknown as [URL])[0];
      expect(used.hostname).toBe('aws-0-x.pooler.supabase.com');
      expect(used.port).toBe('5432');
      expect(used.searchParams.get('pgbouncer')).toBeNull();
      expect(lines).toContain('notice: using the Supabase session pooler instead of the transaction pooler');
      expect(lines.join('\n')).not.toMatch(/pooler\.supabase|aws-0-x|pw@|6543|5432/);
    }
  });

  it('a direct URL prints no pooler notice', async () => {
    const db = new FakeDb();
    const { deps, lines } = makeDeps(db);
    await runReencryptTask(baseEnv, deps);
    expect(lines.some((l) => l.startsWith('notice:'))).toBe(false);
  });

  it.each([
    ['malformed', 'zz'.repeat(32), 'encryption_key_previous_invalid'],
    ['equal to ENCRYPTION_KEY (case-insensitive)', NEW.toUpperCase(), 'encryption_key_previous_invalid'],
  ])('refuses dry and write runs when ENCRYPTION_KEY_PREVIOUS is %s (AC-02), naming the variable only', async (_l, prev, token) => {
    for (const env of [baseEnv, writeEnv]) {
      const db = new FakeDb();
      const { deps, lines, connect } = makeDeps(db);
      const r = await runReencryptTask({ ...env, ENCRYPTION_KEY_PREVIOUS: prev }, deps);
      expect(r).toMatchObject({ outcome: 'refused', exitCode: 1, reason: token });
      expect(connect).not.toHaveBeenCalled();
      expect(lines.join('\n')).not.toContain(prev);
      expect(lines.join('\n').toLowerCase()).not.toContain(NEW);
    }
  });

  it('builds exactly one EncryptionService per run (one key load log)', async () => {
    const db = new FakeDb();
    seed(db, { previous: 2, current: 1, bad: 0 });
    const init = jest.spyOn(EncryptionService.prototype, 'onModuleInit');
    const { deps, lines } = makeDeps(db);
    await runReencryptTask(writeEnv, deps);
    expect(init).toHaveBeenCalledTimes(1);
    expect(lines.filter((l) => l.startsWith('encryption_keys_loaded'))).toHaveLength(1);
    expect(lines.filter((l) => l === 'encryption_previous_key_used')).toHaveLength(1);
    init.mockRestore();
  });
});

describe('write run (AC-05, AC-20)', () => {
  it('re-encrypts previous-key rows only, verifies with the current key alone, and a second run changes nothing', async () => {
    const db = new FakeDb();
    seed(db, { previous: 4, current: 3, bad: 2 });
    const before = new Map([...db.llm.map((r) => [r.id, r.ciphertext] as const)]);
    const env = { ...writeEnv, BASELINE_UNREADABLE: '2,2' };
    const { deps, lines } = makeDeps(db);
    const r = await runReencryptTask(env, deps);
    expect(r).toMatchObject({ outcome: 'complete', exitCode: 0 });
    for (const column of [LLM.name, OAUTH.name]) {
      expect(columnLine(lines, column, 'write')).toMatchObject({
        total: '9',
        current: '3',
        previous: '4',
        unreadable: '2',
        reencrypted: '4',
        skipped_changed: '0',
        skipped_deleted: '0',
        failed: '0',
      });
      expect(columnLine(lines, column, 'preflight')).toMatchObject({ previous: '4', reencrypted: '0' });
    }
    expect(db.updates()).toBe(8);
    // A service holding only ENCRYPTION_KEY reads every readable row, with the original plaintext.
    const currentOnly = serviceFor(NEW);
    db.llm.forEach((row, i) => {
      if (i < 7) expect(currentOnly.decrypt(row.ciphertext)).toBe(plain(i + 1));
    });
    db.oauth.forEach((row, i) => {
      if (i < 7) expect(currentOnly.decrypt(row.ciphertext)).toBe(plain(i + 1));
    });
    // Current-key and unreadable rows are byte-for-byte unchanged.
    for (const row of db.llm.slice(4)) expect(row.ciphertext).toBe(before.get(row.id));

    const second = makeDeps(db);
    const updatesBefore = db.updates();
    const r2 = await runReencryptTask(env, second.deps);
    expect(r2).toMatchObject({ outcome: 'complete', exitCode: 0 });
    expect(db.updates()).toBe(updatesBefore);
    expect(columnLine(second.lines, LLM.name, 'write')).toMatchObject({ previous: '0', reencrypted: '0', current: '7' });
  });

  it('writes nothing when the round-trip check with the current key alone fails', async () => {
    const db = new FakeDb();
    seed(db, { previous: 2, current: 0, bad: 0 });
    const spy = jest.spyOn(EncryptionService.prototype, 'decryptWithCurrentKey').mockReturnValue('not-the-plaintext');
    const { deps, lines } = makeDeps(db);
    const r = await runReencryptTask(writeEnv, deps);
    spy.mockRestore();
    expect(r).toMatchObject({ outcome: 'failed', exitCode: 1 });
    expect(db.updates()).toBe(0);
    expect(columnLine(lines, LLM.name, 'write')).toMatchObject({ previous: '2', failed: '2', reencrypted: '0' });
    expect(lines).toContain(`reencrypt_failed column=${LLM.name} class=roundtrip_mismatch count=2`);
  });

  it('compare-and-swap: a row changed or deleted between classify and UPDATE is skipped and counted', async () => {
    const db = new FakeDb();
    seed(db, { previous: 4, current: 0, bad: 0 });
    let call = 0;
    const beforeUpdate = (column: string) => {
      if (column !== LLM.name) return;
      call++;
      if (call === 1) db.llm[0].ciphertext = newSvc.encrypt('changed-by-the-api-0');
      if (call === 2) db.llm[1].ciphertext = newSvc.encrypt('changed-by-the-api-1');
      if (call === 3) db.llm.splice(2, 1);
    };
    const { deps, lines } = makeDeps(db, { beforeUpdate });
    const r = await runReencryptTask(writeEnv, deps);
    expect(r).toMatchObject({ outcome: 'complete', exitCode: 0 });
    const line = columnLine(lines, LLM.name, 'write');
    expect(line).toMatchObject({ previous: '4', reencrypted: '1', skipped_changed: '2', skipped_deleted: '1', failed: '0' });
    expect(newSvc.decrypt(db.llm[0].ciphertext)).toBe('changed-by-the-api-0');
    expect(newSvc.decrypt(db.llm[1].ciphertext)).toBe('changed-by-the-api-1');
    expect(db.llm).toHaveLength(3);
    expect(serviceFor(NEW).decrypt(db.llm[2].ciphertext)).toBe(plain(4));
  });

  it('one UPDATE error: failed=1 counted by class, invariant holds, exit non-zero, the row stays readable', async () => {
    const db = new FakeDb();
    seed(db, { previous: 3, current: 1, bad: 1 });
    db.failNextUpdate = 1;
    const { deps, lines } = makeDeps(db);
    const r = await runReencryptTask({ ...writeEnv, BASELINE_UNREADABLE: '1,1' }, deps);
    expect(r).toMatchObject({ outcome: 'failed', exitCode: 1 });
    const line = columnLine(lines, LLM.name, 'write');
    expect(line).toMatchObject({ previous: '3', reencrypted: '2', failed: '1' });
    expect(lines).toContain(`reencrypt_failed column=${LLM.name} class=Error:40001 count=1`);
    expect(serviceFor(NEW, OLD).decrypt(db.llm[0].ciphertext)).toBe(plain(1));
    expect(lines.join('\n')).not.toContain('llm-0001');
  });

  it('per column, reencrypted + skipped_changed + skipped_deleted + failed equals previous (AC-20)', async () => {
    const db = new FakeDb();
    seed(db, { previous: 6, current: 2, bad: 1 });
    db.failNextUpdate = 1;
    let n = 0;
    const beforeUpdate = (column: string) => {
      n++;
      if (column === OAUTH.name && n === 9) db.oauth.splice(0, 1);
    };
    const { deps, lines } = makeDeps(db, { beforeUpdate });
    await runReencryptTask({ ...writeEnv, BASELINE_UNREADABLE: '1,1' }, deps);
    for (const column of [LLM.name, OAUTH.name]) {
      const l = columnLine(lines, column, 'write');
      expect(Number(l.reencrypted) + Number(l.skipped_changed) + Number(l.skipped_deleted) + Number(l.failed)).toBe(
        Number(l.previous),
      );
      expect(l.previous).toBe('6');
    }
    expect(lines.some((l) => l.startsWith('reencrypt_invariant_broken'))).toBe(false);
  });

  it('max_rows stops the run; the next run continues and a third run changes nothing (AC-20)', async () => {
    const db = new FakeDb();
    seed(db, { previous: 5, current: 1, bad: 0 });
    const env = { ...writeEnv, MAX_ROWS: '3' };
    const first = makeDeps(db);
    const r1 = await runReencryptTask(env, first.deps);
    expect(r1).toMatchObject({ outcome: 'partial', exitCode: 0 });
    expect(first.lines).toContain('max_rows_reached: true');
    expect(db.updates()).toBe(3);
    expect(columnLine(first.lines, LLM.name, 'write')).toMatchObject({ previous: '3', reencrypted: '3' });
    const ring = serviceFor(NEW, OLD);
    for (const row of [...db.llm, ...db.oauth]) expect(ring.classify(row.ciphertext)).not.toBe('unreadable');

    const second = makeDeps(db);
    const r2 = await runReencryptTask({ ...writeEnv, MAX_ROWS: '100' }, second.deps);
    expect(r2).toMatchObject({ outcome: 'complete', exitCode: 0 });
    expect(columnLine(second.lines, LLM.name, 'write')).toMatchObject({ previous: '2', reencrypted: '2' });
    expect(columnLine(second.lines, OAUTH.name, 'write')).toMatchObject({ previous: '5', reencrypted: '5' });

    const updates = db.updates();
    const third = makeDeps(db);
    expect((await runReencryptTask(writeEnv, third.deps)).outcome).toBe('complete');
    expect(db.updates()).toBe(updates);
    const currentOnly = serviceFor(NEW);
    for (const row of [...db.llm, ...db.oauth]) expect(currentOnly.classify(row.ciphertext)).toBe('current');
  });

  it('a stop signal mid-run leaves every row readable; the next run finishes the work', async () => {
    const db = new FakeDb();
    seed(db, { previous: 4, current: 0, bad: 0 });
    const signal = { aborted: false };
    const { deps, lines } = makeDeps(db, { signal, beforeUpdate: () => void (signal.aborted = true) });
    const r = await runReencryptTask(writeEnv, deps);
    expect(r).toMatchObject({ outcome: 'partial', exitCode: 1 });
    expect(lines).toContain('aborted: true');
    expect(db.updates()).toBe(1);
    const next = makeDeps(db);
    await runReencryptTask(writeEnv, next.deps);
    for (const row of [...db.llm, ...db.oauth]) expect(serviceFor(NEW).classify(row.ciphertext)).toBe('current');
  });
});

describe('write refusals (AC-06)', () => {
  it.each([
    ['confirm missing', { CONFIRM: undefined }, 'confirm_mismatch'],
    ['confirm for another environment', { CONFIRM: 'prod' }, 'confirm_mismatch'],
    ['target outside hml|prod', { CONFIRM: 'dev', TARGET_ENV: 'dev' }, 'confirm_mismatch'],
    ['feature ref', { GITHUB_REF: 'refs/heads/feature/x' }, 'ref_not_allowed'],
    ['tag ref', { GITHUB_REF: 'refs/tags/v1' }, 'ref_not_allowed'],
    ['no ref', { GITHUB_REF: undefined }, 'ref_not_allowed'],
    ['ENCRYPTION_KEY_PREVIOUS missing', { ENCRYPTION_KEY_PREVIOUS: undefined }, 'previous_key_missing'],
    ['ENCRYPTION_KEY_PREVIOUS blank', { ENCRYPTION_KEY_PREVIOUS: ' ' }, 'previous_key_missing'],
    ['baseline_unreadable missing', { BASELINE_UNREADABLE: undefined }, 'baseline_unreadable_missing'],
    ['baseline_unreadable malformed', { BASELINE_UNREADABLE: '1;2' }, 'baseline_unreadable_invalid'],
    ['baseline_unreadable one value', { BASELINE_UNREADABLE: '3' }, 'baseline_unreadable_invalid'],
    ['rotation_started_at malformed', { ROTATION_STARTED_AT: 'yesterday' }, 'rotation_started_at_invalid'],
    ['rotation_started_at without zone', { ROTATION_STARTED_AT: '2026-10-01T10:00:00' }, 'rotation_started_at_invalid'],
    ['max_rows not digits', { MAX_ROWS: '1e3' }, 'max_rows_invalid'],
    ['max_rows zero', { MAX_ROWS: '0' }, 'max_rows_invalid'],
    ['DATABASE_URL missing', { DATABASE_URL: undefined }, 'database_url_invalid'],
  ])('%s → refused before connecting, nothing written', async (_l, patch, token) => {
    const db = new FakeDb();
    seed(db, { previous: 2, current: 0, bad: 0 });
    const { deps, lines, connect } = makeDeps(db);
    const r = await runReencryptTask({ ...writeEnv, ...patch }, deps);
    expect(r).toMatchObject({ outcome: 'refused', exitCode: 1, reason: token });
    expect(lines).toEqual([`refused: ${token}`]);
    expect(connect).not.toHaveBeenCalled();
    expect(db.updates()).toBe(0);
  });

  it('a wrong previous key (previous = 0, unreadable above the baseline) is refused with zero writes', async () => {
    const db = new FakeDb();
    seed(db, { previous: 3, current: 1, bad: 1 });
    const { deps, lines } = makeDeps(db);
    const r = await runReencryptTask({ ...writeEnv, ENCRYPTION_KEY_PREVIOUS: OTHER, BASELINE_UNREADABLE: '1,1' }, deps);
    expect(r).toMatchObject({ outcome: 'refused', exitCode: 1, reason: 'unreadable_above_baseline' });
    expect(lines).toContain(`refused: unreadable_above_baseline column=${LLM.name}`);
    expect(db.updates()).toBe(0);
    expect(db.lockHolder).toBeNull();
  });

  it('unreadable above the baseline refuses even when previous > 0 (runner key differs from the app key)', async () => {
    const db = new FakeDb();
    seed(db, { previous: 3, current: 1, bad: 2 });
    const { deps, lines } = makeDeps(db);
    const r = await runReencryptTask({ ...writeEnv, BASELINE_UNREADABLE: '2,1' }, deps);
    expect(r).toMatchObject({ outcome: 'refused', exitCode: 1, reason: 'unreadable_above_baseline' });
    expect(columnLine(lines, OAUTH.name, 'preflight')).toMatchObject({ previous: '3', unreadable: '2' });
    expect(lines).toContain(`refused: unreadable_above_baseline column=${OAUTH.name}`);
    expect(db.updates()).toBe(0);
    expect(db.lockHolder).toBeNull();
  });

  it('the baseline is per column ("<llm>,<oauth>")', async () => {
    const db = new FakeDb();
    seed(db, { previous: 0, current: 1, bad: 2 });
    db.oauth.push({ model: 'Grant', id_hash: hash(999), ciphertext: '', after: false });
    const ok = makeDeps(db);
    expect((await runReencryptTask({ ...writeEnv, BASELINE_UNREADABLE: '2,3' }, ok.deps)).outcome).toBe('complete');
    const refused = makeDeps(db);
    const r = await runReencryptTask({ ...writeEnv, BASELINE_UNREADABLE: '2,2' }, refused.deps);
    expect(r.reason).toBe('unreadable_above_baseline');
    expect(refused.lines).toContain(`refused: unreadable_above_baseline column=${OAUTH.name}`);
    expect(db.updates()).toBe(0);
  });

  it('a second run while another holds the lock prints already_running, exits 0 and reads nothing', async () => {
    const db = new FakeDb();
    seed(db, { previous: 2, current: 0, bad: 0 });
    const holder = db.client();
    await holder.query(REENCRYPT_SESSION_SQL.lock, ['allye:encryption-reencrypt']);
    const { deps, lines } = makeDeps(db);
    const r = await runReencryptTask(writeEnv, deps);
    expect(r).toMatchObject({ outcome: 'already_running', exitCode: 0 });
    expect(lines).toContain('already_running');
    expect(db.log.filter((q) => q.client !== 1).map((q) => q.sql)).toEqual([REENCRYPT_SESSION_SQL.lock]);
    expect(db.updates()).toBe(0);
  });

  it('releases the lock and closes the connection at the end', async () => {
    const db = new FakeDb();
    seed(db, { previous: 1, current: 0, bad: 0 });
    let client: ReturnType<FakeDb['client']> | undefined;
    const { deps } = makeDeps(db, {
      connect: async () => {
        client = db.client();
        return client;
      },
    });
    await runReencryptTask(writeEnv, deps);
    expect(db.log.at(-1)?.sql).toBe(REENCRYPT_SESSION_SQL.unlock);
    expect(client?.ended).toBe(true);
    expect(db.lockHolder).toBeNull();
  });
});

describe('output (BR-01)', () => {
  it('never prints keys, plaintexts, ciphertexts, ids, hashes or the host', async () => {
    const db = new FakeDb();
    seed(db, { previous: 3, current: 2, bad: 1 });
    db.failNextUpdate = 1;
    const ciphertexts = [...db.llm, ...db.oauth].map((r) => r.ciphertext).filter((c) => c.length > 0);
    const { deps, lines } = makeDeps(db, {
      beforeUpdate: (c) => {
        if (c === OAUTH.name) db.oauth[0].ciphertext = newSvc.encrypt('x');
      },
    });
    await runReencryptTask({ ...writeEnv, BASELINE_UNREADABLE: '1,1', ROTATION_STARTED_AT: '2026-10-01T10:00:00Z' }, deps);
    const out = lines.join('\n');
    for (const secret of [NEW, OLD, NEW.toUpperCase(), OLD.toUpperCase(), 'db.example.invalid', 'pw@', 'sk-test-', 'llm-0', hash(1)]) {
      expect(out).not.toContain(secret);
    }
    for (const c of ciphertexts) expect(out).not.toContain(c);
    for (const line of lines) {
      expect(line).toMatch(/^[a-z_A-Z:.\- ,=0-9()/;]+$/);
    }
  });
});
