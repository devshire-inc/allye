import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
const { BOOTSTRAP_SQL } = require('../../../../scripts/db/lib/ledger.cjs');

/**
 * ALY-218 (AC-01 to AC-04, D-04): db/migrations/202610241200_drop_backup_and_archived_tables and
 * 202610241210_revoke_api_role_grants_rls_skill_slug_aliases on a real PostgreSQL (CI only). Every case
 * runs inside withMigrationSpecTransaction (always rolled back, serialised by the shared advisory lock) on
 * throwaway objects; anon/authenticated are created NOLOGIN only when missing (the CI Postgres has none).
 * public.skill_slug_aliases is not in prisma/schema.prisma, so the cases create it (rolled back).
 */
const DROP_ID = '202610241200_drop_backup_and_archived_tables';
const REVOKE_ID = '202610241210_revoke_api_role_grants_rls_skill_slug_aliases';
const DROP_FILE = '00_drop.post.sql';
const REVOKE_FILE = '00_revoke_and_rls.post.sql';
const folder = (id: string) => join(__dirname, '../../../../db/migrations', id);
const sqlOf = (id: string, file: string) => readFileSync(join(folder(id), file), 'utf8');

const BACKUPS = [
  'public.backup_memories_pre_memory_v2_20260702',
  'public.backup_memory_relations_pre_memory_v2_20260702',
  'public.memories_backfill_backup_20260702',
];
const ARCHIVED = [
  'board_column_statuses',
  'board_columns',
  'core_documents',
  'documentation_items',
  'documentation_related_work_items',
  'sprints',
  'team_statuses',
  'team_workflow_configs',
  'user_board_favorites',
  'user_core_documents',
  'work_boards',
  'work_item_activity_events',
  'work_item_attachments',
  'work_item_comments',
  'work_items',
  'workflow_preset_statuses',
  'workflow_presets',
  'workflow_statuses',
].map((name) => `allye_ops.archived_${name}`);
const KEEP = 'allye_ops.aly218_keep';
const ROLES = ['anon', 'authenticated'] as const;

jest.setTimeout(60_000);

describeDb('db/migrations 202610241200 and 202610241210 (ALY-218)', () => {
  let pool: Pool;

  const exists = async (client: PoolClient, name: string) =>
    (await client.query<{ present: boolean }>('SELECT to_regclass($1) IS NOT NULL AS present', [name])).rows[0].present;

  const run = (client: PoolClient, id: string, file: string) => client.query(sqlOf(id, file));

  const errorOf = async (client: PoolClient, body: () => Promise<unknown>): Promise<string> => {
    await client.query('SAVEPOINT probe');
    try {
      await body();
      return '';
    } catch (error) {
      return (error as Error).message;
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT probe');
    }
  };

  /** Records the folder's file in the ledger inside the caller's rolled-back transaction, so verify.sql checks. */
  const setLedger = async (client: PoolClient, id: string, file: string) => {
    await client.query(BOOTSTRAP_SQL);
    await client.query('DELETE FROM allye_ops.schema_migrations WHERE migration_id = $1', [id]);
    await client.query(
      `INSERT INTO allye_ops.schema_migrations (migration_id, file_name, phase, checksum, applied_by, duration_ms)
       VALUES ($1, $2, 'post', repeat('0', 64), 'exposure-cleanup test', 0)`,
      [id, file],
    );
  };

  const ensureRoles = async (client: PoolClient) => {
    for (const role of ROLES) {
      await client.query(
        `DO $do$ BEGIN
           IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF;
         END $do$`,
      );
    }
  };

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
  });

  afterAll(async () => {
    await pool?.end();
  }, 60_000);

  it('AC-01 / AC-02: drops the 3 backups and the 18 archived tables, keeps other allye_ops tables, rerun is a no-op, verify passes', async () => {
    await withMigrationSpecTransaction(pool, async (client) => {
      await client.query(BOOTSTRAP_SQL);
      for (const table of [...BACKUPS, ...ARCHIVED, KEEP]) await client.query(`CREATE TABLE IF NOT EXISTS ${table} (id int)`);

      await run(client, DROP_ID, DROP_FILE);
      for (const table of [...BACKUPS, ...ARCHIVED]) expect(await exists(client, table)).toBe(false);
      expect(await exists(client, KEEP)).toBe(true);
      expect(await exists(client, 'allye_ops.schema_migrations')).toBe(true);

      await run(client, DROP_ID, DROP_FILE);
      await setLedger(client, DROP_ID, DROP_FILE);
      await run(client, DROP_ID, 'verify.sql');
    });
  });

  it('AC-01: a database without any of the tables is a no-op', async () => {
    await withMigrationSpecTransaction(pool, async (client) => {
      await client.query(BOOTSTRAP_SQL);
      await run(client, DROP_ID, DROP_FILE);
      await setLedger(client, DROP_ID, DROP_FILE);
      await run(client, DROP_ID, 'verify.sql');
    });
  });

  it('D-04: verify.sql refuses while an archived table is left', async () => {
    await withMigrationSpecTransaction(pool, async (client) => {
      await client.query(BOOTSTRAP_SQL);
      await client.query('CREATE TABLE allye_ops.archived_aly218_leftover (id int)');
      await run(client, DROP_ID, DROP_FILE);
      await setLedger(client, DROP_ID, DROP_FILE);
      expect(await errorOf(client, () => run(client, DROP_ID, 'verify.sql'))).toMatch(/archived tables still exist: archived_aly218_leftover/);
    });
  });

  it('AC-03 / AC-04: revokes table, sequence and routine grants and default privileges, enables RLS, rerun changes nothing, verify passes', async () => {
    await withMigrationSpecTransaction(pool, async (client) => {
      await ensureRoles(client);
      await client.query('GRANT USAGE ON SCHEMA public TO anon, authenticated');
      await client.query('CREATE TABLE public.aly218_probe (id int PRIMARY KEY, label text)');
      await client.query('CREATE SEQUENCE public.aly218_seq');
      await client.query('CREATE FUNCTION public.aly218_fn() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$');
      await client.query('CREATE TABLE public.skill_slug_aliases (slug text)');
      // A SECURITY DEFINER function with the default ACL (PUBLIC execute) is closed to the API roles too.
      await client.query('CREATE FUNCTION public.aly218_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS $f$ SELECT 1 $f$');
      await client.query('CREATE FUNCTION public.aly218_plain() RETURNS int LANGUAGE sql AS $f$ SELECT 1 $f$');
      await client.query('REVOKE ALL ON FUNCTION public.aly218_fn() FROM PUBLIC');
      await client.query('GRANT ALL ON public.aly218_probe, public.skill_slug_aliases TO anon, authenticated');
      await client.query('GRANT ALL ON SEQUENCE public.aly218_seq TO anon, authenticated');
      await client.query('GRANT EXECUTE ON FUNCTION public.aly218_fn() TO anon, authenticated');
      await client.query('GRANT SELECT (label) ON public.aly218_probe TO anon');
      await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated');

      const privileges = async () => {
        const out: Record<string, boolean> = {};
        for (const role of ROLES) {
          const { rows } = await client.query<Record<string, boolean>>(
            `SELECT has_table_privilege($1, 'public.aly218_probe', 'SELECT') AS t,
                    has_column_privilege($1, 'public.aly218_probe', 'label', 'SELECT') AS c,
                    has_sequence_privilege($1, 'public.aly218_seq', 'USAGE') AS s,
                    has_function_privilege($1, 'public.aly218_fn()', 'EXECUTE') AS f,
                    has_table_privilege($1, 'public.skill_slug_aliases', 'SELECT') AS a`,
            [role],
          );
          out[`${role}.table`] = rows[0].t;
          out[`${role}.column`] = rows[0].c;
          out[`${role}.sequence`] = rows[0].s;
          out[`${role}.routine`] = rows[0].f;
          out[`${role}.aliases`] = rows[0].a;
        }
        return out;
      };
      expect(Object.values(await privileges()).every(Boolean)).toBe(true);
      const callable = async (fn: string, role: string) =>
        (await client.query<{ ok: boolean }>('SELECT has_function_privilege($1, $2, \'EXECUTE\') AS ok', [role, fn])).rows[0].ok;
      expect(await callable('public.aly218_definer()', 'anon')).toBe(true);

      await run(client, REVOKE_ID, REVOKE_FILE);
      expect(Object.values(await privileges()).some(Boolean)).toBe(false);
      for (const role of ROLES) {
        expect(await callable('public.aly218_definer()', role)).toBe(false);
        expect(await callable('public.aly218_plain()', role)).toBe(true); // out of scope: database default
      }
      const rls = await client.query<{ on: boolean }>(`SELECT relrowsecurity AS on FROM pg_class WHERE oid = 'public.skill_slug_aliases'::regclass`);
      expect(rls.rows[0].on).toBe(true);

      // Tables created afterwards do not regain the grants.
      await client.query('CREATE TABLE public.aly218_later (id int)');
      const later = await client.query<{ t: boolean }>(`SELECT has_table_privilege('anon', 'public.aly218_later', 'SELECT') AS t`);
      expect(later.rows[0].t).toBe(false);

      await run(client, REVOKE_ID, REVOKE_FILE);
      expect(Object.values(await privileges()).some(Boolean)).toBe(false);

      await setLedger(client, REVOKE_ID, REVOKE_FILE);
      await run(client, REVOKE_ID, 'verify.sql');
    });
  });

  it('D-04: verify.sql refuses while a grant, or RLS-off, is left', async () => {
    await withMigrationSpecTransaction(pool, async (client) => {
      await ensureRoles(client);
      await client.query('CREATE TABLE public.aly218_probe (id int)');
      await run(client, REVOKE_ID, REVOKE_FILE);
      await setLedger(client, REVOKE_ID, REVOKE_FILE);
      await run(client, REVOKE_ID, 'verify.sql');

      await client.query('GRANT SELECT ON public.aly218_probe TO anon');
      expect(await errorOf(client, () => run(client, REVOKE_ID, 'verify.sql'))).toMatch(/still hold privileges on: aly218_probe/);
      await client.query('REVOKE ALL ON public.aly218_probe FROM anon');

      await client.query('CREATE TABLE public.skill_slug_aliases (slug text)');
      expect(await errorOf(client, () => run(client, REVOKE_ID, 'verify.sql'))).toMatch(/row level security is off on public.skill_slug_aliases/);
    });
  });

  it('AC-04: a database without skill_slug_aliases runs the revoke migration without error', async () => {
    await withMigrationSpecTransaction(pool, async (client) => {
      await ensureRoles(client);
      await client.query('DROP TABLE IF EXISTS public.skill_slug_aliases');
      await run(client, REVOKE_ID, REVOKE_FILE);
      expect(await exists(client, 'public.skill_slug_aliases')).toBe(false);
    });
  });
});
