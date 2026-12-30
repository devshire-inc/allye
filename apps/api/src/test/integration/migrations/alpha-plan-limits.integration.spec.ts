import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl, ids } = require('../../../../scripts/oauth-v2/fixtures.cjs');
const { splitStatements } = require('../../../../scripts/db/lib/directives.cjs');

/**
 * ALY-238.1 (AC-01, AC-02, AC-03, AC-19, AC-20, BR-01, BR-03, BR-04, D-05, D-71): the alpha plan limits seed on a
 * real PostgreSQL (CI only: skipped locally without OAUTH_DATABASE_URL). Every case runs inside
 * withMigrationSpecTransaction (always rolled back), so the plans it renames/creates and the throwaway storage
 * schema never leak. Existing plans named Free/Owner of a shared test database are renamed inside the transaction.
 */
const FOLDER = join(__dirname, '../../../../db/migrations/202610260350_alpha_plan_limits');
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');
const PRE = sqlOf('00_seed_free_plan_when_absent.sql');
const POST = sqlOf('00_alpha_plan_limits.post.sql');
const VERIFY = sqlOf('verify.sql');
const DOWN = sqlOf('down.sql');
/** The tenant the applied migration names. */
const OWNER_TENANT = /'([0-9a-f]{8}-[0-9a-f-]{27})'/.exec(POST)![1];
const FEATURES = ['max_teams', 'max_members', 'max_projects', 'max_pats', 'storage_mb'];
const BR01: Record<string, number> = { max_teams: 1, max_members: 1, max_projects: 5, max_pats: 5, storage_mb: 500 };

jest.setTimeout(60_000);

describeDb('db/migrations 202610260350_alpha_plan_limits', () => {
  let pool: Pool;
  const run = (fn: (client: PoolClient) => Promise<void>) => withMigrationSpecTransaction(pool, fn);
  const q = <T = Record<string, unknown>>(client: PoolClient, text: string, params: unknown[] = []) => client.query(text, params).then((r) => r.rows as T[]);

  /** An expected SQL error goes in a savepoint so the transaction stays usable. */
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

  /** Hides shared plans named Free/Owner (renamed, rolled back) and the owner tenant, so a case starts clean. */
  const clean = async (client: PoolClient) => {
    await q(client, `UPDATE bko_plans SET name = name || ' [hidden ' || id || ']' WHERE name IN ('Free', 'Owner')`);
  };
  const seedFree = async (client: PoolClient, over: { name?: string; type?: string; active?: boolean } = {}) => {
    const id = `free-${randomUUID()}`;
    await q(client, `INSERT INTO bko_plans(id, name, type, is_active) VALUES ($1, $2, $3::"PlanType", $4)`, [id, over.name ?? 'Free', over.type ?? 'free', over.active ?? true]);
    return id;
  };
  const seedTenant = async (client: PoolClient, planId: string) => {
    await q(client, `INSERT INTO tenants(id, user_id, name, type, plan_id) VALUES ($1, $2, 'alpha plan limits owner', 'enterprise', $3)`, [OWNER_TENANT, ids.user, planId]);
  };
  const features = (client: PoolClient, planId: string) =>
    q<{ feature_name: string; limit_value: number | null; is_enabled: boolean }>(client, `SELECT feature_name, limit_value, is_enabled FROM bko_plan_features WHERE plan_id = $1 ORDER BY feature_name`, [planId]);
  const planByName = async (client: PoolClient, name: string) => (await q<{ id: string; type: string; is_active: boolean }>(client, `SELECT id, type, is_active FROM bko_plans WHERE name = $1`, [name]))[0];
  const state = async (client: PoolClient) => ({
    plans: await q(client, `SELECT id, name, type, is_active FROM bko_plans ORDER BY id`),
    features: await q(client, `SELECT plan_id, feature_name, limit_value, is_enabled FROM bko_plan_features ORDER BY plan_id, feature_name`),
    tenants: await q(client, `SELECT id, plan_id FROM tenants ORDER BY id`),
    backup: (await q<{ t: string | null }>(client, `SELECT to_regclass('allye_ops.alpha_plan_limits_backup')::text AS t`))[0].t,
  });

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
  });
  afterAll(async () => {
    await pool?.end();
  });

  it('AC-01: run twice with a Free plan of another id leaves one Free plan, five BR-01 rows and no duplicates', () =>
    run(async (client) => {
      await clean(client);
      const freeId = await seedFree(client);
      // a stale, wrong row that the upsert must correct, plus one extra feature the migration does not own
      await q(client, `INSERT INTO bko_plan_features(id, plan_id, feature_name, limit_value, is_enabled) VALUES ($1, $2, 'max_teams', 99, false), ($3, $2, 'other_feature', 7, true)`, [randomUUID(), freeId, randomUUID()]);
      await client.query(POST);
      await client.query(POST);
      const free = await q<{ id: string }>(client, `SELECT id FROM bko_plans WHERE name = 'Free'`);
      expect(free).toEqual([{ id: freeId }]);
      const rows = await features(client, freeId);
      expect(rows.filter((r) => FEATURES.includes(r.feature_name))).toEqual(FEATURES.slice().sort().map((name) => ({ feature_name: name, limit_value: BR01[name], is_enabled: true })));
      expect(rows.find((r) => r.feature_name === 'other_feature')).toEqual({ feature_name: 'other_feature', limit_value: 7, is_enabled: true });
      expect(rows).toHaveLength(6);
      const dupes = await q(client, `SELECT plan_id, feature_name FROM bko_plan_features GROUP BY 1, 2 HAVING count(*) > 1`);
      expect(dupes).toEqual([]);
      expect(await q(client, `SELECT 1 FROM bko_plans WHERE name = 'Owner' HAVING count(*) = 1`)).toHaveLength(1);
      await client.query(VERIFY);
    }));

  it('BR-04/D-71: the Owner plan is enterprise, active, with the five rows at NULL limit and enabled', () =>
    run(async (client) => {
      await clean(client);
      await seedFree(client);
      await client.query(POST);
      const owner = await planByName(client, 'Owner');
      expect(owner).toMatchObject({ type: 'enterprise', is_active: true });
      expect(await features(client, owner.id)).toEqual(FEATURES.slice().sort().map((name) => ({ feature_name: name, limit_value: null, is_enabled: true })));
    }));

  it('AC-03: the Owner tenant moves to the Owner plan, and an absent tenant is a no-op without error', () =>
    run(async (client) => {
      await clean(client);
      const freeId = await seedFree(client);
      await q(client, `DELETE FROM tenants WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM projects WHERE tenant_id = $1)`, [OWNER_TENANT]);
      const absent = (await q(client, `SELECT 1 FROM tenants WHERE id = $1`, [OWNER_TENANT])).length === 0;
      if (absent) {
        await client.query(POST); // no tenant: no error
        expect(await q(client, `SELECT 1 FROM tenants WHERE id = $1`, [OWNER_TENANT])).toEqual([]);
        await seedTenant(client, freeId);
      }
      await client.query(POST);
      await client.query(POST);
      const owner = await planByName(client, 'Owner');
      expect(await q(client, `SELECT plan_id FROM tenants WHERE id = $1`, [OWNER_TENANT])).toEqual([{ plan_id: owner.id }]);
    }));

  describe('AC-20: the exact-name guard', () => {
    const cases: Array<[string, (c: PoolClient) => Promise<void>, RegExp]> = [
      ['zero Free plans', async () => undefined, /found 0/],
      ["name mismatch 'free' lowercase", async (c) => void (await seedFree(c, { name: 'free' })), /'free' \(type free, active true\)/],
      ['inactive Free', async (c) => void (await seedFree(c, { active: false })), /'Free' \(type free, active false\)/],
      ['Free of the wrong type', async (c) => void (await seedFree(c, { type: 'paid' })), /'Free' \(type paid, active true\)/],
    ];
    it.each(cases)('%s: raises listing the plan names found, first statement, changes nothing', (_name, arrange, message) =>
      run(async (client) => {
        await clean(client);
        await arrange(client);
        const before = await state(client);
        const statements = splitStatements(POST) as string[];
        let failedAt = -1;
        let error = '';
        for (const [index, statement] of statements.entries()) {
          await client.query('SAVEPOINT step');
          try {
            await client.query(statement);
          } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT step');
            failedAt = index;
            error = (e as Error).message;
            break;
          }
          await client.query('RELEASE SAVEPOINT step');
        }
        expect(failedAt).toBe(0); // the guard is the first statement: nothing ran before it
        expect(error).toMatch(/alpha_plan_limits: expected exactly one active plan of type free named exactly 'Free'/);
        expect(error).toMatch(message);
        expect(await state(client)).toEqual(before);
        expect(await failure(client, POST)).toMatch(/alpha_plan_limits/);
        expect(await state(client)).toEqual(before);
      }),
    );
  });

  describe('pre file: seed a Free plan only on a database without any free candidate', () => {
    const hideAllFree = (client: PoolClient) =>
      q(client, `UPDATE bko_plans SET type = 'paid', name = name || ' [hidden ' || id || ']' WHERE type = 'free' OR lower(name) = 'free'`);
    const freeish = (client: PoolClient) => q(client, `SELECT name, type, is_active FROM bko_plans WHERE type = 'free' OR lower(name) = 'free'`);

    it('creates an active free plan named Free when none exists, once, and the post file then passes', () =>
      run(async (client) => {
        await hideAllFree(client);
        await client.query(PRE);
        await client.query(PRE);
        expect(await freeish(client)).toEqual([{ name: 'Free', type: 'free', is_active: true }]);
        await client.query(VERIFY); // before the post file: plan checks skipped
        await client.query(POST);
        await client.query(VERIFY);
      }));

    it.each([
      ['an existing Free', 'Free', 'free', true],
      ['a lowercase free', 'free', 'free', true],
      ['an inactive Free', 'Free', 'free', false],
      ['a Free of another type', 'Free', 'paid', true],
    ])('does nothing with %s (the post guard judges it)', (_label, name, type, active) =>
      run(async (client) => {
        await hideAllFree(client);
        await seedFree(client, { name, type, active });
        const before = await q(client, `SELECT id, name, type, is_active FROM bko_plans ORDER BY id`);
        await client.query(PRE);
        expect(await q(client, `SELECT id, name, type, is_active FROM bko_plans ORDER BY id`)).toEqual(before);
      }),
    );

    it('down.sql removes a Free plan the pre file created', () =>
      run(async (client) => {
        await hideAllFree(client);
        const before = await state(client);
        await client.query(PRE);
        await client.query(POST);
        await client.query(DOWN);
        expect({ ...(await state(client)), backup: null }).toEqual({ ...before, backup: null });
      }));
  });

  describe('AC-02: verify.sql', () => {
    const migrated = async (client: PoolClient) => {
      await clean(client);
      const freeId = await seedFree(client);
      await client.query(POST);
      return { freeId, ownerId: (await planByName(client, 'Owner')).id };
    };

    it('passes after the migration', () => run(async (client) => { await migrated(client); await client.query(VERIFY); }));

    it.each(FEATURES)('fails naming the missing Free feature row %s', (feature) =>
      run(async (client) => {
        const { freeId } = await migrated(client);
        await q(client, `DELETE FROM bko_plan_features WHERE plan_id = $1 AND feature_name = $2`, [freeId, feature]);
        expect(await failure(client, VERIFY)).toContain(`missing Free plan feature row ${feature}`);
      }),
    );

    it('fails on a wrong Free value', () =>
      run(async (client) => {
        const { freeId } = await migrated(client);
        await q(client, `UPDATE bko_plan_features SET limit_value = 6 WHERE plan_id = $1 AND feature_name = 'max_projects'`, [freeId]);
        expect(await failure(client, VERIFY)).toContain('Free plan feature max_projects');
      }),
    );

    it('fails naming the missing Owner plan', () =>
      run(async (client) => {
        const { ownerId } = await migrated(client);
        await q(client, `DELETE FROM bko_plan_features WHERE plan_id = $1`, [ownerId]);
        await q(client, `DELETE FROM bko_plans WHERE id = $1`, [ownerId]);
        expect(await failure(client, VERIFY)).toContain("missing active enterprise plan 'Owner'");
      }),
    );

    it('fails naming a missing Owner feature row and an Owner limit that is not NULL', () =>
      run(async (client) => {
        const { ownerId } = await migrated(client);
        await q(client, `UPDATE bko_plan_features SET limit_value = 3 WHERE plan_id = $1 AND feature_name = 'max_pats'`, [ownerId]);
        expect(await failure(client, VERIFY)).toContain('Owner plan feature max_pats');
        await q(client, `DELETE FROM bko_plan_features WHERE plan_id = $1 AND feature_name = 'storage_mb'`, [ownerId]);
        await q(client, `UPDATE bko_plan_features SET limit_value = NULL WHERE plan_id = $1`, [ownerId]);
        expect(await failure(client, VERIFY)).toContain('missing Owner plan feature row storage_mb');
      }),
    );
  });

  describe('AC-19: verify.sql and the uploads bucket', () => {
    /** Minimal storage fixture inside the transaction (rolled back); the Supabase one is used when it exists. */
    const storage = async (client: PoolClient, opts: { public?: boolean; bucket?: boolean } = {}) => {
      const real = (await q<{ t: string | null }>(client, `SELECT to_regclass('storage.buckets')::text AS t`))[0].t;
      if (real) {
        await q(client, `DELETE FROM storage.buckets WHERE id = 'uploads' AND NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'uploads')`);
        await q(client, `DROP POLICY IF EXISTS aly238_probe ON storage.objects`);
      } else {
        await client.query(`CREATE SCHEMA storage`);
        await client.query(`CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean DEFAULT false)`);
        await client.query(`CREATE TABLE storage.objects (id uuid DEFAULT gen_random_uuid(), bucket_id text, name text)`);
        await client.query(`ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY`);
      }
      for (const role of ['anon', 'authenticated']) {
        await client.query(`DO $d$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $d$`);
      }
      if (opts.bucket !== false) await q(client, `INSERT INTO storage.buckets(id, name, public) VALUES ('uploads', 'uploads', $1)`, [opts.public ?? false]);
    };
    const migrated = async (client: PoolClient) => {
      await clean(client);
      await seedFree(client);
      await client.query(POST);
    };

    it('passes with a private bucket and no write policy', () =>
      run(async (client) => {
        await migrated(client);
        await storage(client);
        await client.query(VERIFY);
      }));

    it('passes with a SELECT policy and a write policy on another bucket only', () =>
      run(async (client) => {
        await migrated(client);
        await storage(client);
        await client.query(`CREATE POLICY aly238_probe ON storage.objects FOR SELECT TO anon USING (bucket_id = 'uploads')`);
        await client.query(`CREATE POLICY aly238_probe_other ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = 'avatars')`);
        await client.query(VERIFY);
      }));

    it('passes with a NOTICE when the uploads bucket does not exist', () =>
      run(async (client) => {
        await migrated(client);
        await storage(client, { bucket: false });
        await client.query(VERIFY);
      }));

    it('fails when the uploads bucket is public', () =>
      run(async (client) => {
        await migrated(client);
        await storage(client, { public: true });
        expect(await failure(client, VERIFY)).toContain('storage bucket uploads is public');
      }));

    it.each([
      ['INSERT', 'authenticated', 'WITH CHECK (bucket_id = \'uploads\')'],
      ['UPDATE', 'anon', 'USING (bucket_id = \'uploads\')'],
      ['DELETE', 'authenticated', 'USING (bucket_id = \'uploads\')'],
      ['ALL', 'authenticated', 'USING (bucket_id = \'uploads\') WITH CHECK (bucket_id = \'uploads\')'],
      ['INSERT', 'public', 'WITH CHECK (true)'],
    ])('fails on a %s policy for %s (%s)', (cmd, role, expr) =>
      run(async (client) => {
        await migrated(client);
        await storage(client);
        await client.query(`CREATE POLICY aly238_probe ON storage.objects FOR ${cmd} TO ${role} ${expr}`);
        expect(await failure(client, VERIFY)).toContain('write policy reachable by anon/authenticated on uploads: aly238_probe (');
      }),
    );
  });

  describe('down.sql', () => {
    it('restores the previous tenant plan and removes only what the migration created', () =>
      run(async (client) => {
        await clean(client);
        const freeId = await seedFree(client);
        await q(client, `DELETE FROM tenants WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM projects WHERE tenant_id = $1)`, [OWNER_TENANT]);
        if ((await q(client, `SELECT 1 FROM tenants WHERE id = $1`, [OWNER_TENANT])).length) return; // shared DB tenant with data: skip
        await seedTenant(client, freeId);
        await q(client, `INSERT INTO bko_plan_features(id, plan_id, feature_name, limit_value, is_enabled) VALUES ($1, $2, 'max_pats', 2, true)`, [randomUUID(), freeId]);
        const before = await state(client);
        await client.query(POST);
        await client.query(POST);
        await client.query(DOWN);
        const after = await state(client);
        expect({ ...after, backup: null }).toEqual({ ...before, backup: null });
        expect(after.backup).toBeNull();
        expect((await features(client, freeId)).map((r) => [r.feature_name, r.limit_value])).toEqual([['max_pats', 2]]);
      }));
  });
});
