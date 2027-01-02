import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

/** ALY-380 AC-16. The table of the prepared database is dropped first, inside a transaction that is always rolled back. */
const sqlOf = (file: string) => readFileSync(join(__dirname, '../../../../db/migrations/202701100900_organization_entitlements', file), 'utf8');

const STATEMENT = {
  revision: 1, generation: 1, issued_at: '2027-01-10 12:00', checked_at: '2027-01-10 12:00', plan: 'team', live: true, interval: 'month', seats: 3,
  past_due: false, statement: 'signed', received_at: '2027-01-10 12:00',
};

describeDb('db/migrations 202701100900_organization_entitlements', () => {
  let pool: Pool;
  beforeAll(() => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
  });
  afterAll(async () => {
    await pool?.end();
  });

  /** Two organizations, one of them paying by hand, and no table yet. */
  const before = (body: (client: PoolClient, org: string) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await client.query('DROP TABLE IF EXISTS public.organization_entitlements');
      const [user, free, paid, org, other] = Array.from({ length: 5 }, () => randomUUID());
      await client.query(`INSERT INTO users(id, email, name, type) VALUES ($1, $2, 'P', 'individual')`, [user, `${user}@example.invalid`]);
      await client.query(`INSERT INTO bko_plans(id, name, type) VALUES ($1, $1, 'free'), ($2, $2, 'paid')`, [free, paid]);
      await client.query(`INSERT INTO tenants(id, user_id, name, type, plan_id) VALUES ($1, $3, 'O', 'enterprise', $4), ($2, $3, 'P', 'enterprise', $5)`, [org, other, user, free, paid]);
      await body(client, org);
    });
  const organizations = async (client: PoolClient) =>
    (await client.query(`SELECT t.ctid::text AS place, t.*, p.type AS plan_type, (SELECT json_agg(f ORDER BY f.id) FROM bko_plan_features f WHERE f.plan_id = p.id) AS limits
                           FROM tenants t JOIN bko_plans p ON p.id = t.plan_id ORDER BY t.id`)).rows;
  const insert = (client: PoolClient, tenant_id: string, columns: Record<string, unknown>) => {
    const row: Record<string, unknown> = { tenant_id, ...columns };
    const names = Object.keys(row);
    return client.query(`INSERT INTO organization_entitlements(${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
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

  it('AC-16: changes no organization, adds an empty table, and can go back and run again', () =>
    before(async (client) => {
      const found = await organizations(client);
      for (let round = 0; round < 2; round += 1) {
        await client.query(sqlOf('00_schema.sql'));
        await client.query(sqlOf('verify.sql'));
        expect((await client.query('SELECT count(*)::int AS n FROM organization_entitlements')).rows).toEqual([{ n: 0 }]);
        expect(await organizations(client)).toEqual(found);
        await client.query(sqlOf('down.sql'));
        expect((await client.query(`SELECT to_regclass('public.organization_entitlements') AS name`)).rows).toEqual([{ name: null }]);
      }
    }));

  it('stores a whole statement, or none with only the time a payment page was asked for, once per organization', () =>
    before(async (client, org) => {
      await client.query(sqlOf('00_schema.sql'));
      await insert(client, org, { checkout_asked_at: '2027-01-10 12:00' });
      expect(await failure(client, () => insert(client, org, STATEMENT))).toContain('organization_entitlements_pkey');
      await client.query('DELETE FROM organization_entitlements');
      const wrong: Array<[object, string]> = [
        [{ statement: null }, 'statement_check'], [{ revision: null }, 'statement_check'], [{ plan: 'pro' }, 'plan_check'], [{ seats: 0 }, 'plan_check'],
        [{ seats: null }, 'plan_check'], [{ interval: null }, 'plan_check'], [{ interval: 'week' }, 'interval_check'], [{ reason: 'other' }, 'reason_check'],
        [{ pending_seats: 2 }, 'pending_check'], [{ pending_seats: 0, pending_seats_at: '2027-01-10 12:00' }, 'pending_check'],
      ];
      for (const [changes, rule] of wrong) expect(await failure(client, () => insert(client, org, { ...STATEMENT, ...changes }))).toContain(rule);
      expect(await failure(client, () => insert(client, org, { seats: 3 }))).toContain('statement_check');
      expect(await failure(client, () => insert(client, randomUUID(), STATEMENT))).toContain('tenant_id_fkey');
      await insert(client, org, { ...STATEMENT, pending_seats: 2, pending_seats_at: '2027-01-10 12:00' });
    }));

  it('down.sql stops while the table has a row, and changes nothing', () =>
    before(async (client, org) => {
      await client.query(sqlOf('00_schema.sql'));
      await insert(client, org, STATEMENT);
      expect(await failure(client, () => client.query(sqlOf('down.sql')))).toContain('the table still has 1 rows');
      expect((await client.query('SELECT seats FROM organization_entitlements')).rows).toEqual([{ seats: 3 }]);
    }));

  it('verify.sql fails without row level security, with an open table or without a rule', () =>
    before(async (client) => {
      await client.query(sqlOf('00_schema.sql'));
      await client.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END $$`);
      const breaks: Array<[string, string]> = [
        ['DISABLE ROW LEVEL SECURITY', 'row level security'], ['DROP CONSTRAINT organization_entitlements_plan_check', 'other rules'], ['DROP COLUMN seats', 'another shape'],
      ];
      for (const [change, message] of breaks) {
        expect(await failure(client, async () => {
          await client.query(`ALTER TABLE organization_entitlements ${change}`);
          await client.query(sqlOf('verify.sql'));
        })).toContain(message);
      }
      expect(await failure(client, async () => {
        await client.query('GRANT SELECT ON organization_entitlements TO anon');
        await client.query(sqlOf('verify.sql'));
      })).toContain('reachable by a PostgREST role');
      await client.query(sqlOf('verify.sql'));
    }));
});
