import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import {
  dropLegacyCoreDocumentTables,
  ensureLegacyCoreDocumentTables,
} from './helpers/legacy-core-documents-fixture.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
const { BOOTSTRAP_SQL } = require('../../../../scripts/db/lib/ledger.cjs');

/**
 * ALY-173 (AC-01, AC-02, AC-05, AC-06, AC-07, AC-08, BR-02): db/migrations/202610211200_archive_drop_core_documents
 * on a real PostgreSQL (CI only). The legacy tables are not in prisma/schema.prisma any more, so every
 * case creates them from the test fixture (helpers/legacy-core-documents-fixture.ts) inside a transaction
 * that is always rolled back, under the shared migration-spec lock (ALY-54 AC-16). Each migration file
 * runs in its own savepoint, like the runner's per-file transaction. The only committed case is AC-08
 * (a second connection must see the tables to hold a competing lock); it cleans up in a finally block.
 */
const MIGRATION_ID = '202610211200_archive_drop_core_documents';
const FOLDER = join(__dirname, '../../../../db/migrations', MIGRATION_ID);
const ARCHIVE = '00_archive.post.sql';
const DROP = '10_drop.post.sql';
const VERIFY = 'verify.sql';
const DOWN = 'down.sql';
const SRC = ['public.core_documents', 'public.user_core_documents'] as const;
const ARCH = ['allye_ops.archived_core_documents', 'allye_ops.archived_user_core_documents'] as const;
const READER = 'core_docs_drop_test_reader';
const POSTGREST_ROLES = ['anon', 'authenticated', 'service_role'];
const NOTICE_PREFIX = 'archive_drop_core_documents';
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

jest.setTimeout(60_000);

interface Seeded {
  userIds: string[];
  coreIds: string[];
  userDocIds: string[];
}

describeDb('db/migrations 202610211200_archive_drop_core_documents', () => {
  let pool: Pool;

  /** Runs one migration file in its own savepoint (the runner's per-file transaction). */
  const runFile = async (client: PoolClient, file: string) => {
    await client.query('SAVEPOINT migration_file');
    try {
      await client.query(sqlOf(file));
      await client.query('RELEASE SAVEPOINT migration_file');
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT migration_file');
      throw error;
    }
  };

  /** Runs `body` in a savepoint that is always rolled back; resolves with the error message, if any. */
  const errorInSavepoint = async (client: PoolClient, body: () => Promise<void>): Promise<string> => {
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

  /** Collects the NOTICE messages of this folder raised while `body` runs. */
  const notices = async (client: PoolClient, body: () => Promise<void>): Promise<string[]> => {
    const seen: string[] = [];
    const listener = (msg: { message?: string }) => {
      if (msg.message?.startsWith(NOTICE_PREFIX)) seen.push(msg.message);
    };
    client.on('notice', listener);
    try {
      await body();
    } finally {
      client.removeListener('notice', listener);
    }
    return seen;
  };

  const ensureRole = (client: PoolClient, role: string) =>
    client.query(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`,
    );

  /** Empty legacy tables, no archive: the state of a database right before the migration, minus the rows. */
  const resetState = async (client: PoolClient) => {
    await client.query('CREATE SCHEMA IF NOT EXISTS allye_ops');
    await client.query('DROP TABLE IF EXISTS allye_ops.archived_user_core_documents, allye_ops.archived_core_documents');
    await dropLegacyCoreDocumentTables(client);
    await ensureLegacyCoreDocumentTables(client);
  };

  /** Runs `body` in a rolled-back transaction that starts from `resetState`. */
  const fresh = (body: (client: PoolClient) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await resetState(client);
      await body(client);
    });

  /** Two users, two core documents and three user documents (one with credential-like text). */
  const seed = async (client: PoolClient): Promise<Seeded> => {
    const run = randomUUID().slice(0, 8);
    const userIds = [randomUUID(), randomUUID()];
    for (const [index, id] of userIds.entries()) {
      await client.query(
        `INSERT INTO public.users (id, email, name, type) VALUES ($1, $2, $3, 'enterprise')`,
        [id, `aly173-${run}-${index}@example.invalid`, `aly173 ${run} ${index}`],
      );
    }
    const coreIds = [randomUUID(), randomUUID()];
    await client.query(
      `INSERT INTO public.core_documents (id, name, content, version, metadata, created_at, updated_at)
       VALUES ($1, $2, 'global one', '2.2', '- meta one', '2021-06-01T00:00:00Z', '2021-06-02T00:00:00Z'),
              ($3, $4, 'global two', '1.0', '', '2021-07-01T00:00:00Z', '2021-07-01T00:00:00Z')`,
      [coreIds[0], `core_a_${run}`, coreIds[1], `core_b_${run}`],
    );
    const userDocIds = [randomUUID(), randomUUID(), randomUUID()];
    await client.query(
      `INSERT INTO public.user_core_documents (id, user_id, mode_id, name, content, metadata, is_default, version, created_at, updated_at)
       VALUES ($1, $2, NULL, $3, 'plain text', '{"active_team_id":"x"}', true, '1', '2021-06-01T00:00:00Z', '2021-06-01T00:00:00Z'),
              ($4, $2, 'mode-1', $5, 'api_key: FAKE-NOT-A-SECRET-0000', 'with metadata', false, '3', '2021-06-03T00:00:00Z', '2021-06-04T00:00:00Z'),
              ($6, $7, NULL, $3, 'other user same name', '', false, '1', '2021-06-05T00:00:00Z', '2021-06-05T00:00:00Z')`,
      [userDocIds[0], userIds[0], `doc_a_${run}`, userDocIds[1], `doc_b_${run}`, userDocIds[2], userIds[1]],
    );
    return { userIds, coreIds, userDocIds };
  };

  /** id + md5 of the whole row, ordered by id. */
  const hashes = async (client: PoolClient, table: string) =>
    (await client.query<{ id: string; h: string }>(`SELECT id, md5(t::text) AS h FROM ${table} t ORDER BY id`)).rows;

  const exists = async (client: PoolClient, name: string) =>
    (await client.query<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS present`, [name])).rows[0].present;

  /** Records the folder's files in the ledger (inside the caller's rolled-back transaction), or none. */
  const setLedger = async (client: PoolClient, files: string[]) => {
    await client.query(BOOTSTRAP_SQL);
    await client.query('DELETE FROM allye_ops.schema_migrations WHERE migration_id = $1', [MIGRATION_ID]);
    for (const file of files) {
      await client.query(
        `INSERT INTO allye_ops.schema_migrations (migration_id, file_name, phase, checksum, applied_by, duration_ms)
         VALUES ($1, $2, 'post', repeat('0', 64), 'core-documents-drop test', 0)`,
        [MIGRATION_ID, file],
      );
    }
  };

  /** Enables RLS on the fixture tables, like the production tables (verified on PROD 2026-10-20). */
  const enableRls = async (client: PoolClient) => {
    for (const table of SRC) await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
  };

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
  });

  afterAll(async () => {
    await pool?.end();
  }, 60_000);

  it('AC-01 / AC-05 / BR-02: archives every row, all columns equal both ways, restricted to the owner, and a rerun changes nothing', async () => {
    await fresh(async (client) => {
      await ensureRole(client, READER);
      await seed(client);
      const before = { core: await hashes(client, SRC[0]), user: await hashes(client, SRC[1]) };

      // A pre-existing archive with grants on the table, a column and the schema: the sweep must remove them.
      await client.query('CREATE SCHEMA IF NOT EXISTS allye_ops');
      await client.query(`CREATE TABLE ${ARCH[1]} (LIKE ${SRC[1]}, PRIMARY KEY (id))`);
      await client.query(`GRANT SELECT ON ${ARCH[1]} TO ${READER}`);
      await client.query(`GRANT SELECT (content) ON ${ARCH[1]} TO ${READER}`);
      await client.query(`GRANT USAGE ON SCHEMA allye_ops TO ${READER}`);

      const first = await notices(client, () => runFile(client, ARCHIVE));
      expect(first.join('\n')).toMatch(/public\.core_documents rows=2 archived_now=2 archive_rows=2/);
      expect(first.join('\n')).toMatch(/public\.user_core_documents rows=3 archived_now=3 archive_rows=3/);
      // D-05: report-only count of credential-like rows, never the value.
      expect(first.join('\n')).toMatch(/allye_ops\.archived_user_core_documents holds 1 row\(s\) with credential-like text/);
      expect(first.join('\n')).not.toContain('FAKE-NOT-A-SECRET');

      expect(await hashes(client, ARCH[0])).toEqual(before.core);
      expect(await hashes(client, ARCH[1])).toEqual(before.user);
      for (const [source, archive] of [
        [SRC[0], ARCH[0]],
        [SRC[1], ARCH[1]],
      ]) {
        const { rows } = await client.query(
          `SELECT (SELECT count(*) FROM (SELECT t::text FROM ${source} t EXCEPT SELECT t::text FROM ${archive} t) a)::int AS missing,
                  (SELECT count(*) FROM (SELECT t::text FROM ${archive} t EXCEPT SELECT t::text FROM ${source} t) b)::int AS extra`,
        );
        expect(rows[0]).toEqual({ missing: 0, extra: 0 });
      }

      for (const archive of ARCH) {
        const { rows } = await client.query(
          `SELECT c.relrowsecurity,
                  (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::int AS policies,
                  (SELECT count(*) FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p')::int AS pks,
                  (SELECT count(*) FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f')::int AS fks,
                  (SELECT count(*) FROM pg_index i WHERE i.indrelid = c.oid)::int AS indexes
             FROM pg_class c WHERE c.oid = $1::regclass`,
          [archive],
        );
        expect(rows[0]).toEqual({ relrowsecurity: true, policies: 0, pks: 1, fks: 0, indexes: 1 });
        const grants = await client.query(
          `SELECT has_table_privilege($1::name, $2::regclass, 'SELECT') AS table_select,
                  has_any_column_privilege($1::name, $2::regclass, 'SELECT') AS column_select,
                  has_schema_privilege($1::name, 'allye_ops', 'USAGE') AS schema_usage`,
          [READER, archive],
        );
        expect(grants.rows[0]).toEqual({ table_select: false, column_select: false, schema_usage: false });
      }

      // verify.sql (not dropped yet: the source tables, now with RLS like production, must be restricted too).
      await enableRls(client);
      await runFile(client, VERIFY);

      // AC-05: a rerun adds nothing and changes nothing.
      const second = await notices(client, () => runFile(client, ARCHIVE));
      expect(second.join('\n')).toMatch(/public\.user_core_documents rows=3 archived_now=0 archive_rows=3/);
      expect(await hashes(client, ARCH[0])).toEqual(before.core);
      expect(await hashes(client, ARCH[1])).toEqual(before.user);
    });
  });

  it('AC-02 / AC-05 / AC-06: drops both tables after the invariant, prints the observed counts, passes verify.sql and reruns as a no-op', async () => {
    await fresh(async (client) => {
      await seed(client);
      const before = { core: await hashes(client, SRC[0]), user: await hashes(client, SRC[1]) };
      await runFile(client, ARCHIVE);

      const dropNotices = await notices(client, () => runFile(client, DROP));
      expect(dropNotices.join('\n')).toMatch(/drop: public\.user_core_documents rows=3 archive_rows=3 archive_only=0/);
      expect(dropNotices.join('\n')).toMatch(/drop: public\.core_documents rows=2 archive_rows=2 archive_only=0/);
      expect(await exists(client, SRC[0])).toBe(false);
      expect(await exists(client, SRC[1])).toBe(false);
      expect(await hashes(client, ARCH[0])).toEqual(before.core);
      expect(await hashes(client, ARCH[1])).toEqual(before.user);

      await setLedger(client, [ARCHIVE, DROP]);
      await runFile(client, VERIFY);

      // Both files are no-ops on a database without the tables; the archive stays.
      const again = await notices(client, async () => {
        await runFile(client, ARCHIVE);
        await runFile(client, DROP);
      });
      expect(again.join('\n')).toMatch(/does not exist, nothing to archive/);
      expect(again.join('\n')).toMatch(/does not exist, nothing to drop/);
      expect(await hashes(client, ARCH[0])).toEqual(before.core);
      expect(await hashes(client, ARCH[1])).toEqual(before.user);
    });
  });

  it('AC-05: both files and verify.sql finish without error on a database without the source tables, creating no archive', async () => {
    await fresh(async (client) => {
      await dropLegacyCoreDocumentTables(client);
      await runFile(client, ARCHIVE);
      await runFile(client, DROP);
      expect(await exists(client, ARCH[0])).toBe(false);
      expect(await exists(client, ARCH[1])).toBe(false);
      await setLedger(client, [ARCHIVE, DROP]);
      await runFile(client, VERIFY);
    });
  });

  it('verify.sql fails while a table survives the drop, and when an archive grant or the RLS flag is wrong', async () => {
    await fresh(async (client) => {
      await ensureRole(client, READER);
      await seed(client);
      await runFile(client, ARCHIVE);
      await runFile(client, DROP);
      await setLedger(client, [ARCHIVE, DROP]);

      await client.query(`GRANT SELECT ON ${ARCH[0]} TO ${READER}`);
      expect(await errorInSavepoint(client, () => runFile(client, VERIFY))).toMatch(
        /privileges on allye_ops\.archived_core_documents beyond the owner/,
      );
      await client.query(`REVOKE ALL ON ${ARCH[0]} FROM ${READER}`);

      await client.query(`GRANT SELECT (content) ON ${ARCH[1]} TO ${READER}`);
      expect(await errorInSavepoint(client, () => runFile(client, VERIFY))).toMatch(
        /column privileges on allye_ops\.archived_user_core_documents beyond the owner/,
      );
      await client.query(`REVOKE ALL (content) ON ${ARCH[1]} FROM ${READER}`);

      await client.query(`ALTER TABLE ${ARCH[1]} DISABLE ROW LEVEL SECURITY`);
      expect(await errorInSavepoint(client, () => runFile(client, VERIFY))).toMatch(/archived_user_core_documents has row level security disabled/);
      await client.query(`ALTER TABLE ${ARCH[1]} ENABLE ROW LEVEL SECURITY`);

      await client.query(`GRANT USAGE ON SCHEMA allye_ops TO ${READER}`);
      expect(await errorInSavepoint(client, () => runFile(client, VERIFY))).toMatch(/privileges on schema allye_ops beyond the owner/);
      await client.query(`REVOKE ALL ON SCHEMA allye_ops FROM ${READER}`);

      await runFile(client, VERIFY);

      // A source table that survives the drop is a failure once the ledger records the drop file.
      await ensureLegacyCoreDocumentTables(client);
      expect(await errorInSavepoint(client, () => runFile(client, VERIFY))).toMatch(/still exists after 10_drop\.post\.sql/);
    });
  });

  describe('the drop refuses, drops nothing and leaves tables and archive intact', () => {
    const refusals: Array<[string, (client: PoolClient, seeded: Seeded) => Promise<void>, RegExp]> = [
      [
        'a user document written after the archive',
        (client, seeded) =>
          client
            .query(
              `INSERT INTO public.user_core_documents (id, user_id, name, content, updated_at) VALUES ($1, $2, 'late', 'x', now())`,
              [randomUUID(), seeded.userIds[0]],
            )
            .then(() => undefined),
        /1 row\(s\) of public\.user_core_documents are not in allye_ops\.archived_user_core_documents/,
      ],
      [
        'a core document written after the archive',
        (client) =>
          client
            .query(`INSERT INTO public.core_documents (id, name, content, updated_at) VALUES ($1, 'late', 'x', now())`, [randomUUID()])
            .then(() => undefined),
        /1 row\(s\) of public\.core_documents are not in allye_ops\.archived_core_documents/,
      ],
      [
        'a user document changed after the archive (metadata only)',
        (client, seeded) =>
          client
            .query(`UPDATE public.user_core_documents SET metadata = metadata || ' changed' WHERE id = $1`, [seeded.userDocIds[0]])
            .then(() => undefined),
        /1 row\(s\) of public\.user_core_documents differ from allye_ops\.archived_user_core_documents/,
      ],
      [
        'a core document changed after the archive (updated_at only)',
        (client, seeded) =>
          client
            .query(`UPDATE public.core_documents SET updated_at = updated_at + interval '1 second' WHERE id = $1`, [seeded.coreIds[0]])
            .then(() => undefined),
        /1 row\(s\) of public\.core_documents differ from allye_ops\.archived_core_documents/,
      ],
      [
        'an archive row removed after the archive',
        (client, seeded) =>
          client.query(`DELETE FROM ${ARCH[0]} WHERE id = $1`, [seeded.coreIds[0]]).then(() => undefined),
        /1 row\(s\) of public\.core_documents are not in allye_ops\.archived_core_documents/,
      ],
      [
        'a missing archive table',
        (client) => client.query(`DROP TABLE ${ARCH[0]}`).then(() => undefined),
        /allye_ops\.archived_core_documents is missing/,
      ],
    ];

    it.each(refusals)('AC-01: %s', async (_name, mutate, expected) => {
      await fresh(async (client) => {
        const seeded = await seed(client);
        await runFile(client, ARCHIVE);
        await mutate(client, seeded);
        const sourceBefore = { core: await hashes(client, SRC[0]), user: await hashes(client, SRC[1]) };

        expect(await errorInSavepoint(client, () => runFile(client, DROP))).toMatch(expected);

        expect(await exists(client, SRC[0])).toBe(true);
        expect(await exists(client, SRC[1])).toBe(true);
        expect(await hashes(client, SRC[0])).toEqual(sourceBefore.core);
        expect(await hashes(client, SRC[1])).toEqual(sourceBefore.user);
      });
    });

    it('a row deleted from the source after the archive does not block the drop and stays in the archive', async () => {
      await fresh(async (client) => {
        const seeded = await seed(client);
        await runFile(client, ARCHIVE);
        const archived = await hashes(client, ARCH[1]);
        await client.query('DELETE FROM public.user_core_documents WHERE id = $1', [seeded.userDocIds[2]]);

        const dropNotices = await notices(client, () => runFile(client, DROP));

        expect(dropNotices.join('\n')).toMatch(/drop: public\.user_core_documents rows=2 archive_rows=3 archive_only=1/);
        expect(await exists(client, SRC[1])).toBe(false);
        expect(await hashes(client, ARCH[1])).toEqual(archived);
      });
    });
  });

  it('AC-07: archive -> drop -> down restores both tables with identical rows, constraints, RLS and no PostgREST grants; down refuses to run twice', async () => {
    await fresh(async (client) => {
      for (const role of POSTGREST_ROLES) await ensureRole(client, role);
      await seed(client);
      const original = { core: await hashes(client, SRC[0]), user: await hashes(client, SRC[1]) };
      await runFile(client, ARCHIVE);
      await runFile(client, DROP);
      await setLedger(client, [ARCHIVE, DROP]);
      expect(await exists(client, SRC[0])).toBe(false);

      // Supabase-style default grants would hand the restored tables to the PostgREST roles.
      await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${POSTGREST_ROLES.join(', ')}`);

      // The runner's rollback removes the ledger rows before down.sql / verify.sql are used by hand.
      await setLedger(client, []);
      await runFile(client, DOWN);

      expect(await hashes(client, SRC[0])).toEqual(original.core);
      expect(await hashes(client, SRC[1])).toEqual(original.user);

      const constraints = await client.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated FROM pg_constraint
          WHERE contype IN ('p', 'u', 'f')
            AND conrelid IN ('public.core_documents'::regclass, 'public.user_core_documents'::regclass) ORDER BY conname`,
      );
      expect(constraints.rows).toEqual([
        { conname: 'core_documents_pkey', convalidated: true },
        { conname: 'user_core_documents_pkey', convalidated: true },
        { conname: 'user_core_documents_user_id_fkey', convalidated: false },
      ]);
      const indexes = await client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename IN ('core_documents', 'user_core_documents') ORDER BY indexname`,
      );
      expect(indexes.rows.map((row) => row.indexname)).toEqual([
        'core_documents_name_key',
        'core_documents_pkey',
        'user_core_documents_name_user_id_key',
        'user_core_documents_pkey',
        'user_core_documents_user_id_idx',
      ]);
      for (const table of SRC) {
        const { rows } = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid = $1::regclass`, [table]);
        expect(rows[0].relrowsecurity).toBe(true);
        for (const role of POSTGREST_ROLES) {
          const privilege = await client.query(
            `SELECT has_table_privilege($1::name, $2::regclass, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS any_table`,
            [role, table],
          );
          expect({ table, role, ...privilege.rows[0] }).toEqual({ table, role, any_table: false });
        }
      }

      // verify.sql after the rollback: restored tables are restricted, archives still are.
      await runFile(client, VERIFY);

      // down.sql refuses a second time and changes nothing.
      expect(await errorInSavepoint(client, () => runFile(client, DOWN))).toMatch(/already exists/);
      expect(await hashes(client, SRC[0])).toEqual(original.core);
      expect(await hashes(client, SRC[1])).toEqual(original.user);

      // The restore is repeatable: archiving again adds nothing, the drop passes again.
      const rearchive = await notices(client, () => runFile(client, ARCHIVE));
      expect(rearchive.join('\n')).toMatch(/public\.user_core_documents rows=3 archived_now=0 archive_rows=3/);
      await runFile(client, DROP);
      expect(await exists(client, SRC[1])).toBe(false);
    });
  });

  it('AC-07: down.sql refuses when a table exists or when an archive is missing', async () => {
    await fresh(async (client) => {
      expect(await errorInSavepoint(client, () => runFile(client, DOWN))).toMatch(/already exists/);
      await client.query(`DROP TABLE ${SRC[1]}`);
      expect(await errorInSavepoint(client, () => runFile(client, DOWN))).toMatch(/already exists/);
      await dropLegacyCoreDocumentTables(client);
      expect(await errorInSavepoint(client, () => runFile(client, DOWN))).toMatch(/archive.*missing|is missing/);
      expect(await exists(client, SRC[0])).toBe(false);
      expect(await exists(client, SRC[1])).toBe(false);
    });
  });

  it('AC-08: a lock timeout aborts the drop with nothing changed (tables and archive intact) and a rerun succeeds', async () => {
    const lockTimeout = /^-- allye:lock-timeout=(\d+s)$/m.exec(sqlOf(DROP))?.[1];
    expect(lockTimeout).toBe('5s');

    const hadTables = await withMigrationSpecTransaction(pool, async (client) => (await exists(client, SRC[0])) || (await exists(client, SRC[1])));
    if (hadTables) return; // a database that still has the legacy tables is not a state this case may modify or drop

    let seeded: Seeded | undefined;
    try {
      // Committed: a second connection must see the tables to hold a competing lock.
      await withMigrationSpecTransaction(
        pool,
        async (client) => {
          await resetState(client);
          seeded = await seed(client);
          await runFile(client, ARCHIVE);
        },
        { commit: true },
      );
      const archivedBefore = await withMigrationSpecTransaction(pool, async (client) => hashes(client, ARCH[1]));

      // The blocker holds an ACCESS SHARE lock on core_documents for ~15 s, longer than the 5 s lock timeout.
      // In the concurrent job (kb-stability-proofs.yml) another process may hold the shared lock and run a
      // DROP that queues behind the blocker for a while, delaying our own polling past the blocker's life:
      // then the attempt is repeated (up to 3 times) instead of failing or passing without proof.
      let message = '';
      for (let attempt = 0; attempt < 3 && message === ''; attempt += 1) {
        const blocker = await pool.connect();
        const sleeping = blocker.query('SELECT count(*), pg_sleep(15) FROM public.core_documents');
        sleeping.catch(() => undefined);
        try {
          let held = 0;
          for (let poll = 0; poll < 40 && held === 0; poll += 1) {
            held = await withMigrationSpecTransaction(pool, async (client) => {
              const { rows } = await client.query<{ n: number }>(
                `SELECT count(*)::int AS n FROM pg_locks l
                   WHERE l.relation = 'public.core_documents'::regclass AND l.mode = 'AccessShareLock'
                     AND l.granted AND l.pid <> pg_backend_pid()`,
              );
              return rows[0].n;
            });
            if (held === 0) await new Promise((resolve) => setTimeout(resolve, 250));
          }
          if (held > 0) {
            message = await withMigrationSpecTransaction(pool, async (client) => {
              await client.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
              return errorInSavepoint(client, () => runFile(client, DROP));
            });
          }
          await sleeping;
        } finally {
          blocker.release();
        }
      }
      expect(message).toMatch(/lock timeout/i);

      // Nothing changed: both tables and the archive are there, byte for byte.
      const after = await withMigrationSpecTransaction(pool, async (client) => ({
        core: await exists(client, SRC[0]),
        user: await exists(client, SRC[1]),
        archived: await hashes(client, ARCH[1]),
      }));
      expect(after).toEqual({ core: true, user: true, archived: archivedBefore });

      // A rerun, with the lock free, succeeds.
      await withMigrationSpecTransaction(pool, async (client) => {
        await runFile(client, DROP);
        expect(await exists(client, SRC[0])).toBe(false);
        expect(await exists(client, SRC[1])).toBe(false);
      });
    } finally {
      await withMigrationSpecTransaction(
        pool,
        async (client) => {
          await client.query('DROP TABLE IF EXISTS allye_ops.archived_user_core_documents, allye_ops.archived_core_documents');
          await dropLegacyCoreDocumentTables(client);
          if (seeded) await client.query('DELETE FROM public.users WHERE id = ANY($1)', [seeded.userIds]);
        },
        { commit: true },
      );
    }
  });
});
