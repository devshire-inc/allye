import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-331 AC-04, D-01, D-07, D-08 on a real PostgreSQL. The test database already has the new shape (db push), so
 * every case first takes it back with down.sql, all inside one transaction that is always rolled back.
 */
const FOLDER = join(__dirname, '../../../../db/migrations/202612290900_credential_organization');
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

jest.setTimeout(30_000);

describeDb('db/migrations 202612290900_credential_organization', () => {
  let pool: Pool;
  const before = (fn: (client: PoolClient) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await client.query('DELETE FROM auth_pats');
      await client.query(sqlOf('down.sql'));
      await fn(client);
    });

  const LAST_ACTIVE = '2026-12-01 10:00:00';

  /** A person, their memberships as [name, membership status, organization status, day it began] and one token. */
  const person = async (client: PoolClient, memberships: Array<[string, string, string, number]>) => {
    const user = randomUUID();
    const orgs: Record<string, string> = {};
    await client.query(`INSERT INTO users(id, email, name, type, last_active_at) VALUES ($1, $2, 'P', 'individual', $3)`, [user, `${user}@example.invalid`, LAST_ACTIVE]);
    const plan = randomUUID();
    await client.query(`INSERT INTO bko_plans(id, name, type) VALUES ($1, $1, 'free')`, [plan]);
    for (const [name, status, orgStatus, day] of memberships) {
      orgs[name] = randomUUID();
      await client.query(`INSERT INTO tenants(id, user_id, name, type, plan_id, status) VALUES ($1, $2, $3, 'enterprise', $4, $5::"TenantStatus")`, [orgs[name], user, name, plan, orgStatus]);
      await client.query(
        `INSERT INTO tenant_users(id, tenant_id, user_id, email, name, status, created_at) VALUES ($1, $2, $3, $4, 'P', $5::"TenantUserStatus", $6)`,
        [randomUUID(), orgs[name], user, `${user}@example.invalid`, status, `2026-01-0${day}`],
      );
    }
    await token(client, user, 'first');
    return { user, orgs };
  };
  const token = (client: PoolClient, user: string, name: string, tenant?: string) =>
    client.query(
      `INSERT INTO auth_pats(id, user_id, name, prefix, hash, created_at${tenant ? ', tenant_id' : ''}) VALUES ($1, $2, $3, $1, $1, '2026-06-01'${tenant ? ', $4' : ''})`,
      [randomUUID(), user, name, ...(tenant ? [tenant] : [])],
    );
  const tokens = async (client: PoolClient, user: string): Promise<Record<string, string | null>> =>
    Object.fromEntries((await client.query(`SELECT name, tenant_id FROM auth_pats WHERE user_id = $1`, [user])).rows.map((r) => [r.name, r.tenant_id]));
  const activeIn = async (client: PoolClient, user: string): Promise<string[]> =>
    (await client.query(`SELECT tenant_id FROM tenant_users WHERE user_id = $1 AND last_active_at = $2`, [user, LAST_ACTIVE])).rows.map((r) => r.tenant_id);
  const state = async (client: PoolClient) => ({
    tokens: (await client.query('SELECT * FROM auth_pats ORDER BY id')).rows,
    members: (await client.query('SELECT * FROM tenant_users ORDER BY id')).rows,
  });
  const failure = async (client: PoolClient, sql: string): Promise<string> => {
    await client.query('SAVEPOINT expected_failure');
    try {
      await client.query(sql);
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

  it('gives each token the organization it serves, in both phases, and a second run changes nothing', () =>
    before(async (client) => {
      const two = await person(client, [['newer', 'active', 'trial', 5], ['older', 'active', 'active', 3], ['closed', 'active', 'cancelled', 1], ['suspended', 'suspended', 'active', 2]]);
      const dormant = await person(client, [['invited', 'invited', 'active', 1], ['left', 'inactive', 'active', 2], ['suspended', 'suspended', 'active', 3]]);
      const none = await person(client, [['invited', 'invited', 'active', 1], ['left', 'inactive', 'active', 2]]);

      await client.query(sqlOf('00_schema.sql'));
      await client.query(sqlOf('10_backfill.sql'));
      await client.query(sqlOf('verify.sql'));
      expect(await tokens(client, two.user)).toEqual({ first: two.orgs.older });
      expect(await tokens(client, dormant.user)).toEqual({ first: dormant.orgs.suspended });
      expect(await tokens(client, none.user)).toEqual({ first: null });
      expect(await activeIn(client, two.user)).toEqual([two.orgs.older]);
      expect(await activeIn(client, dormant.user)).toEqual([dormant.orgs.suspended]);
      expect(await activeIn(client, none.user)).toEqual([]);

      // the serving membership changes afterwards: a second run moves neither the token nor the date
      await client.query(`UPDATE tenant_users SET status = 'suspended' WHERE tenant_id = $1`, [two.orgs.older]);
      const once = await state(client);
      await client.query(sqlOf('10_backfill.sql'));
      expect(await state(client)).toEqual(once);

      // the build being replaced creates one more token during the deploy
      await token(client, two.user, 'late');
      await client.query(sqlOf('verify.sql'));
      await client.query(sqlOf('20_finish.post.sql'));
      await client.query(sqlOf('verify.sql'));
      expect(await tokens(client, two.user)).toEqual({ first: two.orgs.older, late: two.orgs.newer });
      expect(await tokens(client, none.user)).toEqual({});
      const finished = await state(client);
      await client.query(sqlOf('20_finish.post.sql'));
      expect(await state(client)).toEqual(finished);

      await token(client, two.user, 'left behind');
      expect(await failure(client, sqlOf('verify.sql'))).toContain('1 tokens still name no organization');
    }));

  it('keeps a name unique per person and organization, deletes tokens with the organization, and down.sql stops on a shared name', () =>
    before(async (client) => {
      const { user, orgs } = await person(client, [['a', 'active', 'active', 1], ['b', 'active', 'active', 2]]);
      for (const file of ['00_schema.sql', '10_backfill.sql', '20_finish.post.sql']) await client.query(sqlOf(file));
      await token(client, user, 'first', orgs.b);
      expect(await failure(client, `INSERT INTO auth_pats(id, user_id, name, prefix, hash, tenant_id) VALUES ('x', '${user}', 'first', 'x', 'x', '${orgs.b}')`)).toContain('auth_pats_user_id_tenant_id_name_key');
      expect(await failure(client, sqlOf('down.sql'))).toContain('same token name in two organizations');

      await client.query(`DELETE FROM tenant_users WHERE tenant_id = $1`, [orgs.b]);
      await client.query(`DELETE FROM tenants WHERE id = $1`, [orgs.b]);
      expect(await tokens(client, user)).toEqual({ first: orgs.a });
      await client.query(sqlOf('down.sql'));
      expect((await client.query(`SELECT to_regclass('public.auth_pats_user_id_name_key') IS NOT NULL AS old_key`)).rows[0].old_key).toBe(true);
    }));
});
