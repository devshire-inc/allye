import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-97.3 (AC-02, AC-05, D-04): what the Supabase API roles (anon, authenticated) can do on a table with
 * RLS enabled and no policy, on a real PostgreSQL (skipped without
 * OAUTH_DATABASE_URL). Everything runs inside withMigrationSpecTransaction (always
 * rolled back, serialised by the shared advisory lock) on throwaway objects named aly97_* only; it does not
 * walk the public tables (the CI schema comes from `prisma db push`, without RLS). The database must be a
 * loopback `*_test` one; anon/authenticated are created NOLOGIN only when missing (the CI Postgres has none).
 */
jest.setTimeout(60_000);

const PROBE = 'aly97_rls_probe';
const ROLES = ['anon', 'authenticated'] as const;

type Outcome = { rows?: number; code?: string };

describeDb('exposure model: anon/authenticated on RLS tables', () => {
  let pool: Pool;

  /** Refuses anything but a loopback database whose name ends in _test (before any statement of the spec). */
  const assertDisposable = async (client: PoolClient) => {
    const url = new URL(testDatabaseUrl());
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) throw new Error('Refusing non-loopback database');
    const { rows } = await client.query<{ db: string }>('SELECT current_database() AS db');
    if (!rows[0].db.endsWith('_test')) throw new Error('Refusing a database whose name does not end in _test');
  };

  /** Creates anon/authenticated NOLOGIN only when missing (rolled back with the transaction), no BYPASSRLS. */
  const ensureApiRoles = async (client: PoolClient) => {
    for (const role of ROLES) {
      await client.query(
        `DO $do$ BEGIN
           IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') THEN
             CREATE ROLE ${role} NOLOGIN;
           END IF;
         END $do$`,
      );
    }
    const { rows } = await client.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = ANY($1::name[])`,
      [[...ROLES]],
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect({ role: row.rolname, rolsuper: row.rolsuper, rolbypassrls: row.rolbypassrls }).toEqual({
        role: row.rolname,
        rolsuper: false,
        rolbypassrls: false,
      });
    }
    await client.query('GRANT USAGE ON SCHEMA public TO anon, authenticated');
  };

  /** Throwaway table with two rows, owner-seeded, and ALL granted like Supabase default privileges. */
  const createProbe = async (client: PoolClient, rls: boolean) => {
    await client.query(`CREATE TABLE public.${PROBE} (id int PRIMARY KEY, label text NOT NULL)`);
    await client.query(`INSERT INTO public.${PROBE} VALUES (1, 'a'), (2, 'b')`);
    await client.query(`GRANT ALL ON public.${PROBE} TO anon, authenticated`);
    if (rls) await client.query(`ALTER TABLE public.${PROBE} ENABLE ROW LEVEL SECURITY`);
  };

  /** Runs one statement as `role` in a savepoint; ROLE is always reset in the finally block. */
  const asRole = async (client: PoolClient, role: string, sql: string): Promise<Outcome> => {
    await client.query('SAVEPOINT api_role_probe');
    try {
      await client.query(`SET LOCAL ROLE ${role}`);
      const result = await client.query(sql);
      return { rows: sql.trimStart().toUpperCase().startsWith('SELECT') ? result.rows.length : (result.rowCount ?? 0) };
    } catch (error) {
      return { code: (error as { code?: string }).code };
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT api_role_probe');
      await client.query('RELEASE SAVEPOINT api_role_probe');
      await client.query('RESET ROLE');
    }
  };

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
  });

  afterAll(async () => {
    await pool?.end();
  }, 60_000);

  it.each(ROLES)('AC-02: %s sees no rows and cannot write a table with RLS enabled and no policy', async (role) => {
    await withMigrationSpecTransaction(pool, async (client) => {
      await assertDisposable(client);
      await ensureApiRoles(client);
      await createProbe(client, true);

      expect(await asRole(client, role, `SELECT id FROM public.${PROBE}`)).toEqual({ rows: 0 });
      expect(await asRole(client, role, `INSERT INTO public.${PROBE} VALUES (3, 'c')`)).toEqual({ code: '42501' });
      expect(await asRole(client, role, `UPDATE public.${PROBE} SET label = 'x'`)).toEqual({ rows: 0 });
      expect(await asRole(client, role, `DELETE FROM public.${PROBE}`)).toEqual({ rows: 0 });

      // The owner still sees both rows: nothing above changed them, and the role was reset.
      expect((await client.query(`SELECT id FROM public.${PROBE} ORDER BY id`)).rows).toEqual([{ id: 1 }, { id: 2 }]);
      expect((await client.query<{ who: string }>('SELECT current_user AS who')).rows[0].who).not.toBe(role);
    });
  });

  it.each(ROLES)('AC-02 negative control: %s sees the rows with RLS off', async (role) => {
    await withMigrationSpecTransaction(pool, async (client) => {
      await assertDisposable(client);
      await ensureApiRoles(client);
      await createProbe(client, false);

      expect(await asRole(client, role, `SELECT id FROM public.${PROBE}`)).toEqual({ rows: 2 });
    });
  });
});
