import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { ActivityEntityType, PrismaClient } from '@prisma/client';
import {
  ProjectsDbSeed,
  cleanupProjectsTenant,
  describeDb,
  seedProjectsTenant,
} from '../modules/projects/projects-db.harness.js';
import {
  dropLegacyCoreDocumentTables,
  ensureLegacyCoreDocumentTables,
} from './helpers/legacy-core-documents-fixture.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
const { BOOTSTRAP_SQL } = require('../../../../scripts/db/lib/ledger.cjs');

/**
 * ALY-15 AC-18 / C6 / C7: db/migrations/202610041200_team_follows_project on a real PostgreSQL.
 * The schema comes from `prisma db push` (CI), so no pre DDL file is run here; only the post data
 * files and verify.sql, read from disk, on an isolated tenant. ALY-15.6 adds its cases to this file.
 */
const MIGRATION_ID = '202610041200_team_follows_project';
const FOLDER = join(__dirname, '../../../../db/migrations', MIGRATION_ID);
const POST_50 = '50_comments_activity_team.post.sql';
const FN_10 = '10_default_team_backfill_fn.sql';
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

// ALY-54 AC-16: the transactions wait on the shared migration-spec lock, so the tests get the same
// 60 s budget as the sibling migration specs instead of Jest's 5 s default.
jest.setTimeout(60_000);

describeDb('db/migrations 202610041200_team_follows_project', () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let seed: ProjectsDbSeed;
  /** Target ids by entity type, all inside one project of team A. */
  let targets: Record<'project' | 'epic' | 'spec' | 'task', string>;
  let documentId: string;

  /**
   * Runs one migration file the way the runner does: its own committed transaction, under the shared
   * migration-spec lock (ALY-54 AC-16).
   */
  const applyFile = (file: string) =>
    withMigrationSpecTransaction(
      pool,
      async (client) => {
        await client.query(sqlOf(file));
      },
      { commit: true },
    );

  /**
   * Runs `setup` then verify.sql inside a transaction that is always rolled back (like the runner),
   * under the shared migration-spec lock (ALY-54 AC-16).
   */
  const verifyWithin = (setup: (client: PoolClient) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await setup(client);
      await client.query(sqlOf('verify.sql'));
    });

  /** Makes one comment of the tenant mismatched (team B on a spec of team A). */
  const mismatch = (client: PoolClient) =>
    client.query(
      `UPDATE public.comments SET team_id = $1 WHERE tenant_id = $2 AND entity_type = 'spec'`,
      [seed.teamB, seed.tenantId],
    );

  /** Records the 50 post file as applied (inside the caller's rolled-back transaction). */
  const recordPost50 = async (client: PoolClient) => {
    await client.query(BOOTSTRAP_SQL);
    await client.query(
      `INSERT INTO allye_ops.schema_migrations (migration_id, file_name, phase, checksum, applied_by, duration_ms)
       VALUES ($1, $2, 'post', repeat('0', 64), 'team-follows-project test', 0)
       ON CONFLICT DO NOTHING`,
      [MIGRATION_ID, POST_50],
    );
  };

  const removeOwnLedgerRows = async (client: PoolClient) => {
    const { rows } = await client.query(`SELECT to_regclass('allye_ops.schema_migrations') IS NOT NULL AS present`);
    if (rows[0].present) {
      await client.query('DELETE FROM allye_ops.schema_migrations WHERE migration_id = $1', [MIGRATION_ID]);
    }
  };

  const tenantRows = async () => {
    const where = { tenant_id: seed.tenantId };
    const select = { id: true, entity_type: true, entity_id: true, team_id: true };
    const orderBy = { id: 'asc' as const };
    return {
      comments: await prisma.comment.findMany({ where, select: { ...select, updated_at: true }, orderBy }),
      events: await prisma.activityEvent.findMany({ where, select, orderBy }),
    };
  };

  beforeAll(async () => {
    const url = testDatabaseUrl();
    prisma = new PrismaClient({ datasources: { db: { url } } });
    pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
    seed = await seedProjectsTenant(prisma);
    // ALY-15.6: the functions are pre DDL (CREATE OR REPLACE); verify.sql asserts they exist.
    await applyFile(FN_10);

    const key = `T${seed.tenantId.replace(/[^A-Za-z0-9]/g, '').slice(0, 6)}`.toUpperCase();
    const project = await prisma.project.create({
      data: { tenant_id: seed.tenantId, team_id: seed.teamA, name: 'Team follows project', key, created_by: seed.owner },
    });
    const epic = await prisma.epic.create({
      data: { tenant_id: seed.tenantId, project_id: project.id, key: `${key}-1`, title: 'Epic', created_by: seed.owner },
    });
    const spec = await prisma.spec.create({
      data: {
        tenant_id: seed.tenantId,
        project_id: project.id,
        epic_id: epic.id,
        key: `${key}-2`,
        title: 'Spec',
        owner_id: seed.owner,
        created_by: seed.owner,
      },
    });
    const task = await prisma.task.create({
      data: {
        tenant_id: seed.tenantId,
        project_id: project.id,
        spec_id: spec.id,
        key: `${key}-2.1`,
        title: 'Task',
        created_by: seed.owner,
      },
    });
    targets = { project: project.id, epic: epic.id, spec: spec.id, task: task.id };
    documentId = '00000000-0000-4000-8000-00000000d0c5';

    // Rows written with the author's active team (B) on targets of team A, plus a document comment in B.
    const base = { tenant_id: seed.tenantId, team_id: seed.teamB };
    for (const [type, id] of Object.entries(targets)) {
      await prisma.comment.create({
        data: { ...base, entity_type: type as ActivityEntityType, entity_id: id, created_by: seed.owner, content: type },
      });
      await prisma.activityEvent.create({
        data: { ...base, entity_type: type as ActivityEntityType, entity_id: id, user_id: seed.owner, event_type: 'created' },
      });
    }
    await prisma.comment.create({
      data: { ...base, entity_type: ActivityEntityType.document, entity_id: documentId, created_by: seed.owner, content: 'doc' },
    });
    await prisma.activityEvent.create({
      data: { ...base, entity_type: ActivityEntityType.document, entity_id: documentId, user_id: seed.owner, event_type: 'created' },
    });
  }, 60_000);

  afterAll(async () => {
    await cleanupProjectsTenant(prisma, seed);
    await pool?.end();
    await prisma?.$disconnect();
  }, 60_000);

  it('AC-18: the 50 post file moves project-target comments and activity to the project team; a re-run changes nothing', async () => {
    const before = await tenantRows();
    expect(before.comments.every((c) => c.team_id === seed.teamB)).toBe(true);

    await applyFile(POST_50);
    const once = await tenantRows();
    for (const rows of [once.comments, once.events]) {
      for (const row of rows) {
        const expected = row.entity_type === ActivityEntityType.document ? seed.teamB : seed.teamA;
        expect({ type: row.entity_type, team: row.team_id }).toEqual({ type: row.entity_type, team: expected });
      }
      expect(rows.filter((r) => r.entity_type !== ActivityEntityType.document)).toHaveLength(4);
    }

    // AC-18 "verify.sql passes": with the ledger recording the post file and no mismatch injected.
    await expect(verifyWithin(recordPost50)).resolves.toBeUndefined();

    await applyFile(POST_50);
    expect(await tenantRows()).toEqual(once);
  });

  it('C6: verify.sql passes a remaining mismatch while the ledger has no row for the post file', async () => {
    await expect(
      verifyWithin(async (client) => {
        await removeOwnLedgerRows(client);
        await mismatch(client);
      }),
    ).resolves.toBeUndefined();
  });

  it('C6: verify.sql raises on the same mismatch once the ledger records the post file', async () => {
    await expect(
      verifyWithin(async (client) => {
        await recordPost50(client);
        await mismatch(client);
      }),
    ).rejects.toThrow(/team_follows_project verify: [1-9]\d* comments and \d+ activity events differ/);
  });

  /**
   * ALY-173 (BR-04, D-04, AC-03, AC-04, AC-05): the backfill function is dropped by its own folder. The
   * former backfill cases (ALY-15.6 AC-19 / AC-25) are removed: they wrote user_core_documents through
   * Prisma, and the function they exercised is gone. The function still reads public.user_core_documents,
   * which is no longer in prisma/schema.prisma, so these cases create it from the legacy fixture.
   */
  describe('202610211210_drop_default_team_backfill_fn', () => {
    const DROP_ID = '202610211210_drop_default_team_backfill_fn';
    const DROP_FILE = '00_drop_fn.post.sql';
    const dropSqlOf = (file: string) => readFileSync(join(__dirname, '../../../../db/migrations', DROP_ID, file), 'utf8');
    const FN = 'public.backfill_default_team_from_core_doc()';

    /** Runs a file of the drop folder in its own savepoint (the runner's per-file transaction). */
    const runDropFile = async (client: PoolClient, file: string) => {
      await client.query('SAVEPOINT drop_file');
      try {
        await client.query(dropSqlOf(file));
        await client.query('RELEASE SAVEPOINT drop_file');
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT drop_file');
        throw error;
      }
    };

    const failure = async (client: PoolClient, file: string): Promise<string> => {
      await client.query('SAVEPOINT probe');
      try {
        await runDropFile(client, file);
        return '';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT probe');
      }
    };

    const fnExists = async (client: PoolClient) =>
      (await client.query<{ present: boolean }>(`SELECT to_regprocedure('${FN}') IS NOT NULL AS present`)).rows[0].present;

    /** Rolled back; the function from the 10 pre file and the legacy tables are in place. */
    const withFunction = (body: (client: PoolClient) => Promise<void>) =>
      withMigrationSpecTransaction(pool, async (client) => {
        await ensureLegacyCoreDocumentTables(client);
        await client.query(sqlOf(FN_10));
        await body(client);
      });

    const setDropLedger = async (client: PoolClient, applied: boolean) => {
      await client.query(BOOTSTRAP_SQL);
      await client.query('DELETE FROM allye_ops.schema_migrations WHERE migration_id = $1', [DROP_ID]);
      if (applied) {
        await client.query(
          `INSERT INTO allye_ops.schema_migrations (migration_id, file_name, phase, checksum, applied_by, duration_ms)
           VALUES ($1, $2, 'post', repeat('0', 64), 'team-follows-project test', 0)`,
          [DROP_ID, DROP_FILE],
        );
      }
    };

    it('AC-04 / AC-05: drops only the backfill function, keeps try_jsonb, passes its verify.sql and reruns as a no-op', async () => {
      await withFunction(async (client) => {
        // Before the drop the function runs against the fixture table (nothing to process).
        const { rows } = await client.query('SELECT public.backfill_default_team_from_core_doc() AS result');
        expect(rows[0].result).toEqual(expect.objectContaining({ processed: expect.any(Number) }));

        await runDropFile(client, DROP_FILE);
        expect(await fnExists(client)).toBe(false);
        expect((await client.query(`SELECT to_regprocedure('public.try_jsonb(text)') IS NOT NULL AS present`)).rows[0].present).toBe(true);

        await setDropLedger(client, true);
        await client.query(dropSqlOf('verify.sql'));

        // Applied twice, or on a database that never had the function: no error.
        await runDropFile(client, DROP_FILE);
        expect(await fnExists(client)).toBe(false);
      });
    });

    it('AC-04: refuses, naming the dependant, while another function or a view depends on the function', async () => {
      await withFunction(async (client) => {
        await client.query('SAVEPOINT caller');
        await client.query(
          `CREATE FUNCTION public.aly173_caller() RETURNS void LANGUAGE sql AS $f$ SELECT 1 /* backfill_default_team_from_core_doc */ $f$`,
        );
        expect(await failure(client, DROP_FILE)).toMatch(/other function\(s\) mention backfill_default_team_from_core_doc\(\): (public\.)?aly173_caller\(\)/);
        await client.query('ROLLBACK TO SAVEPOINT caller');

        await client.query(`CREATE VIEW public.aly173_view AS SELECT ${FN} AS result`);
        expect(await failure(client, DROP_FILE)).toMatch(/objects depend on backfill_default_team_from_core_doc\(\): .*aly173_view/);
        expect(await fnExists(client)).toBe(true);
      });
    });

    it('AC-04: verify.sql fails while the function exists once the drop file is in the ledger', async () => {
      await withFunction(async (client) => {
        await setDropLedger(client, true);
        expect(await failure(client, 'verify.sql')).toMatch(/drop_default_team_backfill_fn verify: function still exists/);
        await setDropLedger(client, false);
        await client.query(dropSqlOf('verify.sql'));
      });
    });

    it('AC-07: down.sql recreates the function even while the tables are missing (the runner rolls back this folder first) and is idempotent', async () => {
      await withFunction(async (client) => {
        await runDropFile(client, DROP_FILE);
        await dropLegacyCoreDocumentTables(client);
        await runDropFile(client, 'down.sql');
        expect(await fnExists(client)).toBe(true);

        await ensureLegacyCoreDocumentTables(client);
        expect(await fnExists(client)).toBe(true);
        await runDropFile(client, 'down.sql');
        expect(await fnExists(client)).toBe(true);
        const { rows } = await client.query('SELECT public.backfill_default_team_from_core_doc() AS result');
        expect(rows[0].result).toEqual(expect.objectContaining({ processed: expect.any(Number) }));
      });
    });
  });
});
