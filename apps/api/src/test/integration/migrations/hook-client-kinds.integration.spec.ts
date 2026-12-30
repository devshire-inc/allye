import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-351 AC-04, AC-05, BR-01, D-10, D-11, NFR-01. The database cases install the narrow rules of
 * 202610222341_hook_credentials themselves, inside one transaction that is always rolled back: a db push database has
 * no rule, and the test helper already leaves the wide ones.
 */
const FOLDER = join(__dirname, '../../../../db/migrations/202612291800_hook_client_kinds');
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');
/** The file without its comment lines, on one line. */
const statementsOf = (file: string) => sqlOf(file).replace(/^\s*--.*$/gm, '').replace(/\s+/g, ' ').trim();

const TABLES = ['hook_pairings', 'hook_credentials'] as const;
type Table = (typeof TABLES)[number];
const OLD_RULE = `CHECK (((client_kind)::text = 'claude-code'::text))`;
const NEW_RULE = `CHECK (((client_kind)::text = ANY ((ARRAY['claude-code'::character varying, 'codex'::character varying, 'opencode'::character varying])::text[])))`;

jest.setTimeout(30_000);

describe('db/migrations 202612291800_hook_client_kinds (no database)', () => {
  const LOCK = 'LOCK TABLE public."hook_pairings", public."hook_credentials" IN ACCESS EXCLUSIVE MODE;';

  it('waits at most 5 seconds for a lock (NFR-01)', () => {
    expect(sqlOf('00_schema.sql')).toMatch(/^-- allye:lock-timeout=5s$/m);
  });

  it.each(['00_schema.sql', 'down.sql'])('%s locks both tables before it looks at them, and writes no row', (file) => {
    const statements = statementsOf(file);
    expect(statements.startsWith(LOCK)).toBe(true);
    expect(statements).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|COMMIT|ROLLBACK)\b/i);
  });

  it('inventory.sql only reads', () => {
    expect(statementsOf('inventory.sql')).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|LOCK)\b/i);
  });
});

describeDb('db/migrations 202612291800_hook_client_kinds', () => {
  let pool: Pool;

  const setRule = async (client: PoolClient, table: Table, check: string | null) => {
    await client.query(`ALTER TABLE public.${table} DROP CONSTRAINT IF EXISTS ${table}_client_kind_check`);
    if (check) await client.query(`ALTER TABLE public.${table} ADD CONSTRAINT ${table}_client_kind_check ${check}`);
  };

  /** A database as it is before the migration: both narrow rules, one person and no pairing. */
  const before = (fn: (client: PoolClient, owner: Owner) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await client.query('TRUNCATE hook_pairings, hook_credentials CASCADE');
      for (const table of TABLES) await setRule(client, table, `CHECK ("client_kind" IN ('claude-code'))`);
      const owner = { user: randomUUID(), tenant: randomUUID() };
      const plan = randomUUID();
      await client.query(`INSERT INTO users(id, email, name, type) VALUES ($1, $2, 'P', 'individual')`, [owner.user, `${owner.user}@example.invalid`]);
      await client.query(`INSERT INTO bko_plans(id, name, type) VALUES ($1, $1, 'free')`, [plan]);
      await client.query(`INSERT INTO tenants(id, user_id, name, type, plan_id) VALUES ($1, $2, 'O', 'enterprise', $3)`, [owner.tenant, owner.user, plan]);
      await fn(client, owner);
    });
  interface Owner {
    user: string;
    tenant: string;
  }

  const hex64 = () => (randomUUID() + randomUUID()).replace(/-/g, '');
  const pairing = async (client: PoolClient, owner: Owner, kind: string, state: { consumed?: boolean } = {}) => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO hook_pairings(id, code_hash, challenge, user_id, tenant_id, mcp_grant_id, oauth_client_id, oauth_client_name,
         device_name, client_kind, created_at, expires_at, consumed_at)
       VALUES ($1, $2, $3, $4, $5, 'grant', 'client', 'Client', 'laptop', $6, '2026-10-01 00:00', '2026-10-01 00:05', $7)`,
      [id, hex64(), hex64(), owner.user, owner.tenant, kind, state.consumed ? '2026-10-01 00:01' : null],
    );
    return id;
  };
  const credential = async (client: PoolClient, owner: Owner, kind: string, state: { revoked?: boolean } = {}) => {
    const pairingId = await pairing(client, owner, 'claude-code', { consumed: true });
    await client.query(
      `INSERT INTO hook_credentials(id, user_id, tenant_id, mcp_grant_id, pairing_id, oauth_client_id, oauth_client_name, device_name,
         client_kind, scopes, token_hash, created_at, expires_at, absolute_expires_at, revoked_at, revoke_reason)
       VALUES ($1, $2, $3, 'grant', $4, 'client', 'Client', 'laptop', $5, '{agent_runs:write}', $6, '2026-10-01', '2026-10-31', '2026-12-30', $7, $8)`,
      [randomUUID(), owner.user, owner.tenant, pairingId, kind, hex64(), state.revoked ? '2026-10-02' : null, state.revoked ? 'user' : null],
    );
  };
  const insertInto = { hook_pairings: pairing, hook_credentials: credential };

  const rules = async (client: PoolClient): Promise<Record<string, string>> =>
    Object.fromEntries(
      (
        await client.query(
          `SELECT conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint
            WHERE conname IN ('hook_pairings_client_kind_check', 'hook_credentials_client_kind_check')`,
        )
      ).rows.map((row) => [row.tbl, `${row.convalidated ? '' : 'not validated: '}${row.def}`]),
    );
  const both = (rule: string) => ({ hook_pairings: rule, hook_credentials: rule });

  /** Every row with its physical place and the table's file: a rewrite moves them. */
  const state = async (client: PoolClient) => {
    const out: Record<string, unknown> = {};
    for (const table of TABLES) {
      out[table] = {
        file: (await client.query(`SELECT pg_relation_filenode('public.${table}') AS file`)).rows[0].file,
        rows: (await client.query(`SELECT ctid::text AS place, * FROM ${table} ORDER BY id`)).rows,
      };
    }
    return out;
  };
  const failure = async (client: PoolClient, run: () => Promise<unknown>): Promise<string> => {
    await client.query('SAVEPOINT expected_failure');
    try {
      await run();
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT expected_failure');
      return (error as Error).message;
    }
    throw new Error('expected the SQL to fail');
  };

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
  });
  afterAll(async () => {
    await pool?.end();
  });

  it('keeps every row, accepts the two new kinds in both tables and refuses any other (AC-04, BR-01, NFR-01)', () =>
    before(async (client, owner) => {
      await pairing(client, owner, 'claude-code');
      await credential(client, owner, 'claude-code');
      await credential(client, owner, 'claude-code', { revoked: true });
      const rows = await state(client);

      await client.query(sqlOf('00_schema.sql'));
      await client.query(sqlOf('verify.sql'));

      expect(await state(client)).toEqual(rows);
      expect(await rules(client)).toEqual(both(NEW_RULE));
      expect((await client.query(`UPDATE hook_credentials SET last_used_at = '2026-10-03' WHERE revoked_at IS NULL`)).rowCount).toBe(1);
      for (const table of TABLES) {
        for (const kind of ['claude-code', 'codex', 'opencode']) await insertInto[table](client, owner, kind);
        for (const kind of ['pi', 'omp', 'cursor', 'Codex', '']) {
          expect(await failure(client, () => insertInto[table](client, owner, kind))).toContain(`${table}_client_kind_check`);
        }
      }
    }));

  it('a second run stops and changes nothing (D-10)', () =>
    before(async (client, owner) => {
      await client.query(sqlOf('00_schema.sql'));
      await credential(client, owner, 'codex');
      const rows = await state(client);
      expect(await failure(client, () => client.query(sqlOf('00_schema.sql')))).toContain('hook_client_kinds precondition failed');
      expect(await rules(client)).toEqual(both(NEW_RULE));
      expect(await state(client)).toEqual(rows);
    }));

  describe.each(TABLES)('a rule of %s that is not the expected one', (table) => {
    const other = TABLES.find((name) => name !== table) as Table;

    it.each([
      ['missing', null],
      ['not validated', `CHECK ("client_kind" IN ('claude-code')) NOT VALID`],
      ['of another text', `CHECK ("client_kind" IN ('claude-code', 'pi'))`],
    ])('00_schema.sql stops when it is %s and leaves the other rule alone (D-10)', (_label, check) =>
      before(async (client) => {
        await setRule(client, table, check);
        const found = await rules(client);
        const message = await failure(client, () => client.query(sqlOf('00_schema.sql')));
        expect(message).toContain('hook_client_kinds precondition failed');
        expect(message).toContain(`${table}_client_kind_check`);
        expect(message).not.toContain(`${other}_client_kind_check`);
        expect(await rules(client)).toEqual(found);
      }));

    it.each([
      ['missing', null],
      ['not validated', `CHECK ("client_kind" IN ('claude-code', 'codex', 'opencode')) NOT VALID`],
      ['the old one', `CHECK ("client_kind" IN ('claude-code'))`],
      ['one with a fourth kind', `CHECK ("client_kind" IN ('claude-code', 'codex', 'opencode', 'pi'))`],
    ])('verify.sql fails when it is %s', (_label, check) =>
      before(async (client) => {
        await client.query(sqlOf('00_schema.sql'));
        await setRule(client, table, check);
        const message = await failure(client, () => client.query(sqlOf('verify.sql')));
        expect(message).toContain('hook_client_kinds verify');
        expect(message).toContain(`${table}_client_kind_check`);
        expect(message).not.toContain(`${other}_client_kind_check`);
      }));
  });

  it('verify.sql does not accept the rule name on the other table', () =>
    before(async (client) => {
      await client.query(sqlOf('00_schema.sql'));
      await setRule(client, 'hook_pairings', null);
      await client.query(`ALTER TABLE hook_credentials ADD CONSTRAINT hook_pairings_client_kind_check CHECK ("client_kind" IN ('claude-code', 'codex', 'opencode'))`);
      expect(await failure(client, () => client.query(sqlOf('verify.sql')))).toContain('hook_pairings_client_kind_check');
    }));

  it('down.sql stops with the number of rows of a new kind per table, also used and revoked ones, and changes nothing (AC-05)', () =>
    before(async (client, owner) => {
      await client.query(sqlOf('00_schema.sql'));
      await credential(client, owner, 'claude-code');
      await credential(client, owner, 'opencode', { revoked: true });
      const rows = await state(client);
      expect(await failure(client, () => client.query(sqlOf('down.sql')))).toContain('hook_pairings: 0, hook_credentials: 1');
      expect(await state(client)).toEqual(rows);

      await pairing(client, owner, 'codex');
      await pairing(client, owner, 'opencode', { consumed: true });
      const more = await state(client);
      expect(await failure(client, () => client.query(sqlOf('down.sql')))).toContain('hook_pairings: 2, hook_credentials: 1');
      expect(await state(client)).toEqual(more);
      expect(await rules(client)).toEqual(both(NEW_RULE));

      await client.query('DELETE FROM hook_credentials');
      expect(await failure(client, () => client.query(sqlOf('down.sql')))).toContain('hook_pairings: 2, hook_credentials: 0');
    }));

  it('down.sql puts the old rules back, and the migration can run again (D-11)', () =>
    before(async (client, owner) => {
      expect(await rules(client)).toEqual(both(OLD_RULE));
      await credential(client, owner, 'claude-code');
      const rows = await state(client);
      await client.query(sqlOf('00_schema.sql'));
      await client.query(sqlOf('down.sql'));
      expect(await rules(client)).toEqual(both(OLD_RULE));
      expect(await state(client)).toEqual(rows);
      await client.query(sqlOf('00_schema.sql'));
      await client.query(sqlOf('verify.sql'));
      expect(await rules(client)).toEqual(both(NEW_RULE));
    }));

  it('inventory.sql counts the rows per table and kind', () =>
    before(async (client, owner) => {
      await client.query(sqlOf('00_schema.sql'));
      await credential(client, owner, 'claude-code', { revoked: true });
      await credential(client, owner, 'codex');
      const { rows } = await client.query(sqlOf('inventory.sql'));
      expect(rows).toEqual([
        { table_name: 'hook_credentials', client_kind: 'claude-code', total: '1' },
        { table_name: 'hook_credentials', client_kind: 'codex', total: '1' },
        { table_name: 'hook_pairings', client_kind: 'claude-code', total: '2' },
      ]);
    }));
});
