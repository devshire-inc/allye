import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { runNoTransactionFile } from './helpers/no-transaction-file.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-342 AC-01, AC-14, AC-20, AC-23 on a real PostgreSQL. The test database already has the new column and index
 * (db push), so every case first takes the column away, all inside one transaction that is always rolled back.
 */
const FOLDER = join(__dirname, '../../../../db/migrations/202612291200_plans_and_usage_limits');
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

/** [limit, per person]; the table of the spec, in the order of D-01. */
type Limits = Record<string, [number | null, boolean]>;
const FEATURES = ['max_teams', 'max_members', 'max_projects', 'max_pats', 'storage_mb', 'max_memories', 'max_skills', 'max_kb_pages'];
const table = (...values: Array<number | null | [number, 'per person']>): Limits =>
  Object.fromEntries(FEATURES.map((name, i) => [name, Array.isArray(values[i]) ? [(values[i] as [number, string])[0], true] : [values[i] as number | null, false]]));
const TABLE: Record<string, Limits> = {
  Free: table(1, 1, 3, 5, 500, 500, 10, 50),
  'Free (alpha)': table(1, 1, 5, 5, 500, 500, 10, 50),
  'Self-hosted': table(1, 1, null, null, null, null, null, null),
  Paid: table(null, null, null, null, [10240, 'per person'], [10000, 'per person'], null, null),
  Owner: table(null, null, null, null, null, null, null, null),
};

jest.setTimeout(60_000);

describeDb('db/migrations 202612291200_plans_and_usage_limits', () => {
  let pool: Pool;

  const rows = async <T = Record<string, unknown>>(client: PoolClient, sql: string, params: unknown[] = []) =>
    (await client.query(sql, params)).rows as T[];
  const plan = async (client: PoolClient, name: string, features: Record<string, number | null>) => {
    const id = randomUUID();
    await client.query(`INSERT INTO bko_plans(id, name, type) VALUES ($1, $2, $3::"PlanType")`, [id, name, name === 'Owner' ? 'enterprise' : 'free']);
    for (const [feature, limit] of Object.entries(features)) {
      await client.query(`INSERT INTO bko_plan_features(id, plan_id, feature_name, limit_value) VALUES ($1, $2, $3, $4)`, [randomUUID(), id, feature, limit]);
    }
    return id;
  };
  const planId = async (client: PoolClient, name: string) => (await rows<{ id: string }>(client, `SELECT id FROM bko_plans WHERE name = $1`, [name]))[0]?.id;
  /** An organization on the plan, with a subscription row. */
  const org = async (client: PoolClient, planName: string) => {
    const id = randomUUID();
    const on = await planId(client, planName);
    await client.query(`INSERT INTO tenants(id, user_id, name, type, plan_id) VALUES ($1, 'nobody', $1, 'enterprise', $2)`, [id, on]);
    await client.query(
      `INSERT INTO bko_subscriptions(id, tenant_id, tenant_type, plan_id, current_period_start, current_period_end) VALUES ($1, $1, 'enterprise', $2, now(), now())`,
      [id, on],
    );
    return id;
  };
  /** Plan name of the organization and of its subscription. */
  const plansOf = async (client: PoolClient, id: string) =>
    (
      await rows<{ org: string; sub: string }>(
        client,
        `SELECT p.name AS org, sp.name AS sub FROM tenants t JOIN bko_plans p ON p.id = t.plan_id
           JOIN bko_subscriptions s ON s.tenant_id = t.id JOIN bko_plans sp ON sp.id = s.plan_id WHERE t.id = $1`,
        [id],
      )
    ).map((r) => [r.org, r.sub])[0];
  const move = async (client: PoolClient, id: string, name: string) =>
    client.query(`UPDATE tenants SET plan_id = $2 WHERE id = $1`, [id, await planId(client, name)]);
  const limitsOf = async (client: PoolClient, name: string): Promise<Limits> =>
    Object.fromEntries(
      (
        await rows<{ feature_name: string; limit_value: number | null; is_per_member: boolean }>(
          client,
          `SELECT f.feature_name, f.limit_value, f.is_per_member FROM bko_plan_features f JOIN bko_plans p ON p.id = f.plan_id WHERE p.name = $1 AND f.is_enabled`,
          [name],
        )
      ).map((r) => [r.feature_name, [r.limit_value, r.is_per_member]]),
    );
  const state = async (client: PoolClient) => ({
    plans: await rows(client, `SELECT * FROM bko_plans ORDER BY id`),
    features: await rows(client, `SELECT plan_id, feature_name, limit_value, is_enabled FROM bko_plan_features ORDER BY 1, 2`),
    orgs: await rows(client, `SELECT * FROM tenants ORDER BY id`),
    subscriptions: await rows(client, `SELECT * FROM bko_subscriptions ORDER BY id`),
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

  /** The database as it is before the release: Free and Owner with the five earlier limits. */
  const before = (fn: (client: PoolClient) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await client.query(`ALTER TABLE bko_plan_features DROP COLUMN is_per_member`);
      await client.query(`DROP TABLE IF EXISTS allye_ops.plans_and_usage_limits_backup`);
      // rows other suites left behind: their plans get other names, their organizations a plan of the guard's exception
      await client.query(`UPDATE bko_plans SET name = name || ' [hidden ' || id || ']' WHERE name = ANY($1)`, [Object.keys(TABLE)]);
      const early = { max_teams: 1, max_members: 1, max_projects: 5, max_pats: 5, storage_mb: 500 };
      await plan(client, 'Free', early);
      const owner = await plan(client, 'Owner', Object.fromEntries(Object.keys(early).map((name) => [name, null])));
      await client.query(`UPDATE tenants SET plan_id = $1`, [owner]);
      await fn(client);
    });
  const pre = async (client: PoolClient) => {
    await client.query(sqlOf('00_expand.sql'));
    await client.query(sqlOf('verify.sql'));
  };
  const post = async (client: PoolClient) => {
    await client.query(sqlOf('10_plans.post.sql'));
    await client.query(sqlOf('verify.sql'));
  };

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
  });
  afterAll(async () => {
    await pool?.end();
  });

  it('NFR-01: the index file builds the index of the schema, and a wrong one does not pass the check', async () => {
    const INDEX = 'memories_current_per_tenant_idx';
    const definition = () =>
      withMigrationSpecTransaction(pool, async (client) => (await rows<{ indexdef: string }>(client, `SELECT indexdef FROM pg_indexes WHERE indexname = $1`, [INDEX]))[0]?.indexdef);
    const pushed = await definition(); // the test database gets it from prisma/schema.prisma
    expect(pushed).toContain('(tenant_id, archived_at, invalidated_at, scope, team_id, user_id)');

    await runNoTransactionFile(pool, `DROP INDEX ${INDEX};`, 'plans');
    await runNoTransactionFile(pool, sqlOf('05_memories_index.sql'), 'plans');
    expect(await definition()).toBe(pushed);

    await before(async (client) => {
      await pre(client);
      await client.query(`DROP INDEX ${INDEX}`);
      await client.query(`CREATE INDEX ${INDEX} ON memories(tenant_id, invalidated_at, archived_at)`);
      expect(await failure(client, sqlOf('verify.sql'))).toMatch(/on other columns/);
    });
  });

  it('AC-01, AC-14: every plan has the limits of the table; accounts of before keep 5 projects, a second run moves nobody', () =>
    before(async (client) => {
      const old = await org(client, 'Free');
      const internal = await org(client, 'Owner');
      await pre(client);
      // the new code may run from here on: the three new limits exist, Free still has 5 projects
      expect(await limitsOf(client, 'Free')).toEqual(TABLE['Free (alpha)']);
      expect(await limitsOf(client, 'Owner')).toEqual(TABLE.Owner);

      await post(client);
      for (const [name, limits] of Object.entries(TABLE)) expect([name, await limitsOf(client, name)]).toEqual([name, limits]);
      expect(
        await rows(client, `SELECT name, type::text, price_monthly::int AS monthly, price_yearly::int AS yearly FROM bko_plans WHERE name IN ('Self-hosted', 'Paid', 'Free (alpha)') ORDER BY name`),
      ).toEqual([
        { name: 'Free (alpha)', type: 'free', monthly: null, yearly: null },
        { name: 'Paid', type: 'paid', monthly: 10, yearly: 96 },
        { name: 'Self-hosted', type: 'free', monthly: null, yearly: null },
      ]);
      expect(await plansOf(client, old)).toEqual(['Free (alpha)', 'Free (alpha)']);
      expect(await plansOf(client, internal)).toEqual(['Owner', 'Owner']);

      const fresh = await org(client, 'Free');
      const once = await state(client);
      await post(client);
      expect(await state(client)).toEqual(once);
      expect(await plansOf(client, fresh)).toEqual(['Free', 'Free']);
      // read-only, and it works with and without the new column
      await client.query(sqlOf('inventory.sql'));
    }));

  it('works on an empty database, where Owner is created between the two phases', () =>
    before(async (client) => {
      await client.query(`UPDATE bko_plans SET name = 'Owner later' WHERE name = 'Owner'`);
      await client.query(`UPDATE tenants SET plan_id = (SELECT id FROM bko_plans WHERE name = 'Free')`);
      await pre(client);
      await client.query(`UPDATE bko_plans SET name = 'Owner' WHERE name = 'Owner later'`);
      await post(client);
      expect(await limitsOf(client, 'Owner')).toEqual(TABLE.Owner);
    }));

  it('AC-23: both phases stop before writing when a plan in use lacks a limit, and name the plan and the limits', () =>
    before(async (client) => {
      await plan(client, 'Partner', { max_memories: 1, max_teams: 1, max_members: 1, max_projects: 1 });
      const idle = await plan(client, 'Idle', {}); // nobody uses it: it stops nothing
      const partner = await org(client, 'Partner');
      let untouched = await state(client);
      expect(await failure(client, sqlOf('00_expand.sql'))).toContain('Partner: max_kb_pages, max_pats, max_skills, storage_mb');
      expect(await state(client)).toEqual(untouched);

      await move(client, partner, 'Owner');
      await pre(client);
      await move(client, partner, 'Partner');
      untouched = await state(client);
      const message = await failure(client, sqlOf('10_plans.post.sql'));
      expect(message).toContain('Partner: max_kb_pages, max_pats, max_skills, storage_mb');
      expect(message).not.toContain('Idle');
      expect(await state(client)).toEqual(untouched);
      expect(idle).toBeTruthy();
    }));

  it('both phases stop before writing when a plan made by hand already has a new name', () =>
    before(async (client) => {
      const paid = await plan(client, 'Paid', {});
      let untouched = await state(client);
      expect(await failure(client, sqlOf('00_expand.sql'))).toContain('rename them first: Paid');
      expect(await state(client)).toEqual(untouched);

      await client.query(`UPDATE bko_plans SET name = 'By hand' WHERE id = $1`, [paid]);
      await pre(client);
      await client.query(`UPDATE bko_plans SET name = 'Paid' WHERE id = $1`, [paid]);
      untouched = await state(client);
      expect(await failure(client, sqlOf('10_plans.post.sql'))).toContain('rename them first: Paid');
      expect(await state(client)).toEqual(untouched);
    }));

  it('AC-20: the rollback puts Free and its accounts back and keeps an account that moved to another plan', () =>
    before(async (client) => {
      const stays = await org(client, 'Free');
      const moved = await org(client, 'Free');
      const untouched = await state(client);
      await client.query(sqlOf('inventory.sql'));
      await pre(client);
      await post(client);
      await move(client, moved, 'Owner');

      await client.query(sqlOf('down.sql'));

      expect(await plansOf(client, stays)).toEqual(['Free', 'Free']);
      expect((await plansOf(client, moved))[0]).toBe('Owner');
      await move(client, moved, 'Free');
      expect(await state(client)).toEqual(untouched);
      expect(await rows(client, `SELECT to_regclass('allye_ops.plans_and_usage_limits_backup') AS t`)).toEqual([{ t: null }]);
      // and the release can run again
      await client.query(sqlOf('00_expand.sql'));
      await client.query(sqlOf('10_plans.post.sql'));
      expect(await plansOf(client, stays)).toEqual(['Free (alpha)', 'Free (alpha)']);
    }));

  it('AC-20: with an organization on Paid or Self-hosted the rollback changes nothing and lists them', () =>
    before(async (client) => {
      const paid = await org(client, 'Free');
      const own = await org(client, 'Free');
      await pre(client);
      await post(client);
      await move(client, paid, 'Paid');
      await move(client, own, 'Self-hosted');
      const untouched = await state(client);

      const message = await failure(client, sqlOf('down.sql'));

      expect(message).toContain(`${paid} (Paid)`);
      expect(message).toContain(`${own} (Self-hosted)`);
      expect(await state(client)).toEqual(untouched);
      expect(await limitsOf(client, 'Free')).toEqual(TABLE.Free);
    }));
});
