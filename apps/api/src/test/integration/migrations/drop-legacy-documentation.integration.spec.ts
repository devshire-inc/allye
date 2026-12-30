import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
const { BOOTSTRAP_SQL } = require('../../../../scripts/db/lib/ledger.cjs');
const { splitStatements } = require('../../../../scripts/db/lib/directives.cjs');

/**
 * ALY-62.4 (AC-08, AC-09, AC-10, BR-03, BR-04, D-13, D-18, D-23):
 * db/migrations/202610141300_drop_legacy_documentation on a real PostgreSQL (CI only).
 *
 * The CI schema comes from `prisma db push` of the current datamodel, which no longer has
 * documentation_items: that database IS the empty-schema case. The legacy structures are recreated
 * from this folder's down.sql, minus its FOREIGN KEY statements (they play no part in archive/drop
 * and would lock users / teams / tenants against the parallel suites), inside a transaction that is
 * always rolled back, so nothing leaks to the other suites. Each migration file runs in its own
 * savepoint, like the runner's per-file transaction: a refusal rolls back only that file.
 *
 * The D-23 predicate P and the joiner pattern are read from 00_archive.post.sql and 10_drop.post.sql
 * (never copied; both files must hold identical literals) and run over the shared fixture table also
 * used by the TS locator spec (AC-10). Since ALY-54.13 (AC-12, D-05) the guard also rejects shapes the
 * immutable P does not match: those rows are marked `sqlMisses`. Fixture values are synthetic.
 */
const MIGRATION_ID = '202610141300_drop_legacy_documentation';
const FOLDER = join(__dirname, '../../../../db/migrations', MIGRATION_ID);
const ARCHIVE = '00_archive.post.sql';
const DROP = '10_drop.post.sql';
const EXTRA_ROLE = 'drop_legacy_doc_test_reader';
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

interface FixtureCase {
  id: string;
  text: string;
  credentialed: boolean;
  sqlConservative?: boolean;
  /** AC-12 (D-05): the guard rejects it and P, written before AC-12, does not match it. */
  sqlMisses?: boolean;
}
const FIXTURE = join(__dirname, '../../fixtures/secrets/credentialed-url-cases.json');
const CASES: FixtureCase[] = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const fixture = (id: string) => {
  const found = CASES.find((c) => c.id === id);
  if (!found) throw new Error(`fixture case ${id} is missing`);
  return found.text;
};

/** P exactly as written in a migration file: its single $re$...$re$ literal. */
function predicateFromMigration(file: string): string {
  const matches = [...sqlOf(file).matchAll(/\$re\$([\s\S]*?)\$re\$/g)];
  if (matches.length !== 1) throw new Error(`expected one $re$ literal in ${file}, found ${matches.length}`);
  return matches[0][1];
}

/** The joiner pattern literal of a migration file (E'...'), inlined as SQL. */
function joinersFromMigration(file: string): string {
  const matches = [...sqlOf(file).matchAll(/joiners constant text := (E'[^']*');/g)];
  if (matches.length !== 1) throw new Error(`expected one joiner pattern in ${file}, found ${matches.length}`);
  return matches[0][1];
}

/** down.sql without its foreign keys (see the header). */
const legacyStatements = (): string[] =>
  (splitStatements(sqlOf('down.sql')) as string[]).filter((stmt) => !/ADD CONSTRAINT "[a-z_]+" FOREIGN KEY/.test(stmt));

describeDb('db/migrations 202610141300_drop_legacy_documentation', () => {
  let pool: Pool;
  // No foreign keys are created, so the legacy rows need no real tenant / team / user.
  const seed = { tenantId: randomUUID(), teamA: randomUUID(), owner: randomUUID() };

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

  /**
   * Runs `body` in a transaction that is always rolled back, optionally with the legacy structures,
   * under the shared migration-spec lock (ALY-54 AC-16).
   */
  const withinRolledBack = (legacy: boolean, body: (client: PoolClient) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      if (legacy) for (const stmt of legacyStatements()) await client.query(stmt);
      await body(client);
    });

  const insertDoc = async (
    client: PoolClient,
    fields: { content?: string; tags?: string[]; title?: string } = {},
  ): Promise<string> => {
    const id = randomUUID();
    await client.query(
      `INSERT INTO public.documentation_items
         (id, tenant_id, team_id, path, title, content, tags, keywords, doc_type, status, author_user_id,
          embedding, embedding_v2)
       VALUES ($1, $2, $3, $4, $5, $6, $7, ARRAY['k1'], 'guide', 'published', $8,
               array_fill(0.1::real, ARRAY[768])::vector, array_fill(0.2::real, ARRAY[768])::vector)`,
      [id, seed.tenantId, seed.teamA, `/legacy/${id}`, fields.title ?? 'Legacy doc', fields.content ?? 'plain text',
        fields.tags ?? ['t1'], seed.owner],
    );
    return id;
  };

  const regclass = async (client: PoolClient, name: string): Promise<string | null> =>
    (await client.query('SELECT to_regclass($1)::text AS name', [name])).rows[0].name;

  const archivedIds = async (client: PoolClient): Promise<string[]> =>
    (await client.query('SELECT id FROM allye_ops.archived_documentation_items ORDER BY id')).rows.map((r) => r.id);

  /** Grantees other than the owner on the archive table and on each of its columns (PUBLIC is grantee 0). */
  const nonOwnerGrants = async (client: PoolClient) => {
    const grantee = `CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee)::text END`;
    const { rows: table } = await client.query(
      `SELECT ${grantee} AS grantee, x.privilege_type FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
        WHERE c.oid = 'allye_ops.archived_documentation_items'::regclass AND x.grantee <> c.relowner
        ORDER BY 1, 2`,
    );
    const { rows: columns } = await client.query(
      `SELECT a.attname::text AS attname, ${grantee} AS grantee, x.privilege_type
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE a.attrelid = 'allye_ops.archived_documentation_items'::regclass AND a.attnum > 0 AND x.grantee <> c.relowner
        ORDER BY 1, 2, 3`,
    );
    return { table, columns };
  };

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
  });

  afterAll(async () => {
    await pool?.end();
  }, 60_000);

  it('AC-09: on a database without documentation_items every step is skipped and verify.sql passes', async () => {
    await withinRolledBack(false, async (client) => {
      expect(await regclass(client, 'public.documentation_items')).toBeNull();
      const archiveBefore = await regclass(client, 'allye_ops.archived_documentation_items');
      await runFile(client, ARCHIVE);
      await runFile(client, DROP);
      await runFile(client, 'verify.sql');
      expect(await regclass(client, 'allye_ops.archived_documentation_items')).toBe(archiveBefore);
      expect(await regclass(client, 'public.kb_migration_items')).not.toBeNull();
    });
  }, 60_000);

  it('AC-08 / BR-03: refuses before copying while a row matches the detector, naming counts and columns only; a rerun after the fix succeeds', async () => {
    await withinRolledBack(true, async (client) => {
      const clean = await insertDoc(client);
      const inContent = await insertDoc(client, { content: `before ${fixture('basic-postgres')} after` });
      const inTags = await insertDoc(client, { tags: ['ok', fixture('zwnj-splits-separator')] });

      let message = '';
      await runFile(client, ARCHIVE).catch((error: Error) => {
        message = error.message;
      });
      expect(message).toMatch(/drop_legacy_documentation refused: 2 documentation_items row\(s\) match the credentialed-URL detector/);
      expect(message).toMatch(/content \(1 row\(s\)\)/);
      expect(message).toMatch(/tags \(1 row\(s\)\)/);
      expect(message).toContain(inContent);
      expect(message).toContain(inTags);
      expect(message).not.toContain(clean);
      // BR-02: never a value.
      for (const id of ['basic-postgres', 'zwnj-splits-separator']) expect(message).not.toContain(fixture(id));
      expect(message).not.toMatch(/:pw@/);
      // Nothing archived, nothing dropped.
      expect(await regclass(client, 'allye_ops.archived_documentation_items')).toBeNull();
      await expect(runFile(client, DROP)).rejects.toThrow(/archived_documentation_items is missing/);
      expect(await regclass(client, 'public.documentation_items')).not.toBeNull();

      // Fix (redaction), then rerun.
      await client.query(`UPDATE public.documentation_items SET content = 'redacted', tags = ARRAY['ok'] WHERE id = ANY($1)`, [
        [inContent, inTags],
      ]);
      await runFile(client, ARCHIVE);
      await runFile(client, DROP);
      await runFile(client, 'verify.sql');
      expect(await archivedIds(client)).toEqual([clean, inContent, inTags].sort());
    });
  }, 60_000);

  it('AC-08 / BR-03: refuses to drop while a row is missing from the archive; a rerun of the archive then the drop succeeds', async () => {
    await withinRolledBack(true, async (client) => {
      const first = await insertDoc(client);
      await runFile(client, ARCHIVE);
      const late = await insertDoc(client, { title: 'written after the archive' });

      await expect(runFile(client, DROP)).rejects.toThrow(
        /drop_legacy_documentation refused: 1 row\(s\) of public\.documentation_items are not in allye_ops\.archived_documentation_items/,
      );
      expect(await regclass(client, 'public.documentation_items')).not.toBeNull();
      expect(await archivedIds(client)).toEqual([first]);

      await runFile(client, ARCHIVE);
      await runFile(client, DROP);
      await runFile(client, 'verify.sql');
      expect(await archivedIds(client)).toEqual([first, late].sort());
    });
  }, 60_000);

  it('AC-08 / AC-09 / D-18 / ALY-54 AC-16: archives every row without vectors and with enums as text, revokes every grant (column grants to PUBLIC and a role included), drops table, enums and HNSW indexes; a rerun is a no-op', async () => {
    await withinRolledBack(true, async (client) => {
      // Supabase-like grants: the PostgREST roles and PUBLIC get every new allye_ops table by default.
      for (const role of ['anon', 'authenticated', 'service_role']) {
        await client.query(
          `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`,
        );
      }
      await client.query('CREATE SCHEMA IF NOT EXISTS allye_ops');
      await client.query(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA allye_ops GRANT ALL ON TABLES TO PUBLIC, anon, authenticated, service_role',
      );
      // Plus a global default ACL (like Supabase's) for a role outside the fixed REVOKE list.
      await client.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${EXTRA_ROLE}') THEN CREATE ROLE ${EXTRA_ROLE} NOLOGIN; END IF; END $$`,
      );
      await client.query(`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO ${EXTRA_ROLE}`);

      expect(await regclass(client, 'public.idx_documentation_items_embedding_hnsw')).not.toBeNull();
      expect(await regclass(client, 'public.idx_documentation_items_embedding_v2_hnsw')).not.toBeNull();
      const ids = [await insertDoc(client), await insertDoc(client, { tags: [] })].sort();

      await runFile(client, ARCHIVE);

      // ALY-54 AC-16: the column-ACL revoke loop of 00_archive. Column-level grants to PUBLIC and to a
      // role that holds no table-level grant any more (the first ARCHIVE revoked EXTRA_ROLE's), then a
      // rerun of ARCHIVE while documentation_items still exists (after the DROP it returns before any
      // revoke) leaves no grantee besides the owner on any column.
      // Limitation: the table-level REVOKE ALL ... FROM PUBLIC that precedes the loop also revokes
      // PUBLIC's column privileges (PostgreSQL semantics), so for PUBLIC this asserts the outcome only;
      // EXTRA_ROLE's column grant is the one only the loop's named-role branch (quote_ident) can remove.
      await client.query('GRANT SELECT (content) ON allye_ops.archived_documentation_items TO PUBLIC');
      await client.query(`GRANT SELECT (title) ON allye_ops.archived_documentation_items TO ${EXTRA_ROLE}`);
      expect(await nonOwnerGrants(client)).toEqual({
        table: [],
        columns: [
          { attname: 'content', grantee: 'PUBLIC', privilege_type: 'SELECT' },
          { attname: 'title', grantee: EXTRA_ROLE, privilege_type: 'SELECT' },
        ],
      });
      await runFile(client, ARCHIVE);
      expect(await nonOwnerGrants(client)).toEqual({ table: [], columns: [] });

      await runFile(client, DROP);
      await runFile(client, 'verify.sql');

      // Archive shape: no vectors, enums as text, arrays kept.
      const { rows: columns } = await client.query(
        `SELECT column_name, data_type, udt_name FROM information_schema.columns
          WHERE table_schema = 'allye_ops' AND table_name = 'archived_documentation_items' ORDER BY ordinal_position`,
      );
      const byName = Object.fromEntries(columns.map((c) => [c.column_name, c]));
      expect(columns[0].column_name).toBe('id');
      expect(byName.embedding).toBeUndefined();
      expect(byName.embedding_v2).toBeUndefined();
      expect(byName.doc_type.data_type).toBe('text');
      expect(byName.status.data_type).toBe('text');
      expect(byName.tags.udt_name).toBe('_text');
      expect(byName.embedding_model_v2).toBeDefined();
      expect(columns).toHaveLength(42); // 44 legacy columns minus the two vectors

      const { rows } = await client.query(
        'SELECT id, doc_type, status, tags, keywords, content FROM allye_ops.archived_documentation_items ORDER BY id',
      );
      expect(rows.map((r) => r.id)).toEqual(ids);
      expect(rows.every((r) => r.doc_type === 'guide' && r.status === 'published' && r.content === 'plain text')).toBe(true);

      // D-18: no grantee besides the owner.
      const { rows: grants } = await client.query(
        `SELECT x.grantee, x.privilege_type FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
          WHERE c.oid = 'allye_ops.archived_documentation_items'::regclass AND x.grantee <> c.relowner`,
      );
      expect(grants).toEqual([]);
      for (const role of ['anon', 'authenticated', 'service_role', EXTRA_ROLE]) {
        const { rows: privs } = await client.query(
          `SELECT has_table_privilege($1, 'allye_ops.archived_documentation_items', 'SELECT') AS can,
                  has_any_column_privilege($1, 'allye_ops.archived_documentation_items', 'SELECT') AS col`,
          [role],
        );
        expect(privs[0]).toEqual({ can: false, col: false });
      }

      // AC-09: table, enums and both HNSW indexes gone; ledger tables kept.
      expect(await regclass(client, 'public.documentation_items')).toBeNull();
      expect(await regclass(client, 'public.idx_documentation_items_embedding_hnsw')).toBeNull();
      expect(await regclass(client, 'public.idx_documentation_items_embedding_v2_hnsw')).toBeNull();
      const { rows: types } = await client.query(
        `SELECT to_regtype('public."DocumentationType"') AS t, to_regtype('public."DocumentationStatus"') AS s`,
      );
      expect(types[0]).toEqual({ t: null, s: null });
      expect(await regclass(client, 'public.kb_migration_items')).not.toBeNull();
      expect(await regclass(client, 'public.kb_migration_folders')).not.toBeNull();

      // Rerun: no-op.
      await runFile(client, ARCHIVE);
      await runFile(client, DROP);
      await runFile(client, 'verify.sql');
      expect(await archivedIds(client)).toEqual(ids);

      // verify.sql catches a grant made after the fact.
      await client.query('SAVEPOINT stray_grant');
      await client.query('GRANT SELECT ON allye_ops.archived_documentation_items TO authenticated');
      await expect(client.query(sqlOf('verify.sql'))).rejects.toThrow(/privileges on allye_ops\.archived_documentation_items beyond the owner/);
      await client.query('ROLLBACK TO SAVEPOINT stray_grant');

      // A column-level grant is caught too.
      await client.query('SAVEPOINT stray_column_grant');
      await client.query('GRANT SELECT (id) ON allye_ops.archived_documentation_items TO authenticated');
      await expect(client.query(sqlOf('verify.sql'))).rejects.toThrow(
        /column privileges on allye_ops\.archived_documentation_items beyond the owner/,
      );
      await client.query('ROLLBACK TO SAVEPOINT stray_column_grant');
    });
  }, 60_000);

  it('down.sql refuses while the legacy table exists', async () => {
    await withinRolledBack(true, async (client) => {
      // In its savepoint (runFile), so the transaction stays usable for the helper's closing check.
      await expect(runFile(client, 'down.sql')).rejects.toThrow(/down refused: public\.documentation_items already exists/);
    });
  }, 60_000);

  it('D-23: 00_archive and 10_drop hold byte-identical P and joiner literals', () => {
    expect(predicateFromMigration(DROP)).toBe(predicateFromMigration(ARCHIVE));
    expect(joinersFromMigration(DROP)).toBe(joinersFromMigration(ARCHIVE));
  });

  it('BR-03: 10_drop refuses while a credentialed value sits in the archive or in the source, naming counts and ids only', async () => {
    await withinRolledBack(true, async (client) => {
      const a = await insertDoc(client);
      const b = await insertDoc(client);
      await runFile(client, ARCHIVE);

      // A credential reaching the archive after the copy (by hand or by a bad redaction).
      await client.query('SAVEPOINT archive_hit');
      await client.query('UPDATE allye_ops.archived_documentation_items SET content = $1 WHERE id = $2', [
        `x ${fixture('plus-scheme')} y`,
        a,
      ]);
      let message = '';
      await runFile(client, DROP).catch((error: Error) => {
        message = error.message;
      });
      expect(message).toMatch(/refused: 1 row\(s\) of allye_ops\.archived_documentation_items match the credentialed-URL detector/);
      expect(message).toMatch(/content \(1 row\(s\)\)/);
      expect(message).toContain(a);
      expect(message).not.toContain(fixture('plus-scheme'));
      expect(await regclass(client, 'public.documentation_items')).not.toBeNull();
      await client.query('ROLLBACK TO SAVEPOINT archive_hit');

      // A credential written to an archived source row after the copy (joiner-split, in an array).
      await client.query('UPDATE public.documentation_items SET keywords = ARRAY[$1] WHERE id = $2', [
        fixture('zwj-splits-separator'),
        b,
      ]);
      message = '';
      await runFile(client, DROP).catch((error: Error) => {
        message = error.message;
      });
      expect(message).toMatch(/refused: 1 row\(s\) of public\.documentation_items match the credentialed-URL detector/);
      expect(message).toMatch(/keywords \(1 row\(s\)\)/);
      expect(message).toContain(b);
      expect(message).not.toContain(fixture('zwj-splits-separator'));
      expect(await regclass(client, 'public.documentation_items')).not.toBeNull();

      // Fix, then the drop succeeds.
      await client.query(`UPDATE public.documentation_items SET keywords = ARRAY['k1'] WHERE id = $1`, [b]);
      await runFile(client, DROP);
      await runFile(client, 'verify.sql');
      expect(await regclass(client, 'public.documentation_items')).toBeNull();
    });
  }, 60_000);

  it('verify.sql refuses a missing archive when the ledger or the work-items archive shows the table existed', async () => {
    await withinRolledBack(false, async (client) => {
      expect(await regclass(client, 'allye_ops.archived_documentation_items')).toBeNull();
      await client.query('SAVEPOINT ledger_evidence');
      await client.query(BOOTSTRAP_SQL);
      await client.query(
        `INSERT INTO allye_ops.schema_migrations (migration_id, file_name, phase, checksum, applied_by, duration_ms)
         VALUES ('202610111200_embedding_v2_expand', '01_embedding_v2_columns.sql', 'pre', repeat('0', 64), 'drop-legacy-documentation test', 0)
         ON CONFLICT DO NOTHING`,
      );
      await expect(client.query(sqlOf('verify.sql'))).rejects.toThrow(/ledger shows public\.documentation_items existed/);
      await client.query('ROLLBACK TO SAVEPOINT ledger_evidence');

      await client.query('SAVEPOINT archive_evidence');
      await client.query('CREATE SCHEMA IF NOT EXISTS allye_ops');
      await client.query('CREATE TABLE allye_ops.archived_documentation_related_work_items (id text PRIMARY KEY, related_work_items text)');
      await expect(client.query(sqlOf('verify.sql'))).rejects.toThrow(/archived_documentation_related_work_items shows public\.documentation_items existed/);
      await client.query('ROLLBACK TO SAVEPOINT archive_evidence');

      // Neither piece of evidence: the NOTICE path.
      await runFile(client, 'verify.sql');
    });
  }, 60_000);

  it('AC-10 / D-23 / AC-12: P from the migration agrees with the guard on the shared fixture table, is a superset on the sqlConservative rows and misses the sqlMisses rows', async () => {
    const p = predicateFromMigration(ARCHIVE);
    const joiners = joinersFromMigration(ARCHIVE);
    const client = await pool.connect();
    try {
      const mismatches: string[] = [];
      for (const c of CASES) {
        const { rows } = await client.query(
          `SELECT ($1::text ~ $2::text OR regexp_replace($1::text, ${joiners}, '', 'g') ~ $2::text) AS hit`,
          [c.text, p],
        );
        const expected = c.sqlConservative ? true : c.sqlMisses ? false : c.credentialed;
        if (rows[0].hit !== expected) mismatches.push(`${c.id}: P=${rows[0].hit}, expected ${expected}`);
      }
      expect(mismatches).toEqual([]);
      const conservative = CASES.filter((c) => c.sqlConservative);
      expect(conservative.length).toBeGreaterThan(0);
      expect(conservative.every((c) => c.credentialed === false)).toBe(true);
      const misses = CASES.filter((c) => c.sqlMisses);
      expect(misses.length).toBeGreaterThan(0);
      expect(misses.every((c) => c.credentialed === true && !c.sqlConservative)).toBe(true);
      expect(CASES.some((c) => c.credentialed && !c.sqlMisses)).toBe(true);
      expect(CASES.some((c) => !c.credentialed && !c.sqlConservative)).toBe(true);
    } finally {
      client.release();
    }
  }, 60_000);
});
