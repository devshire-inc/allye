import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { ensureLegacyCoreDocumentTables } from './helpers/legacy-core-documents-fixture.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-62.1 (AC-02, D-16): db/migrations/202610141200_kb_core_documents_text on a real PostgreSQL (CI only).
 *
 * The core documents are seeded with the live wording (fenix_*, from the served core documents, CRLF
 * included) and the seed-file wording (allye_* from db/insert core.sql / core_compact.sql, plus the
 * fenix-era "rules" lines of the old full seed). Everything runs inside a transaction that is always
 * rolled back; each migration file runs in its own savepoint, like the runner's per-file transaction.
 */
const MIGRATION_ID = '202610141200_kb_core_documents_text';
const FOLDER = join(__dirname, '../../../../db/migrations', MIGRATION_ID);
const POST = '00_core_documents.post.sql';
const VERIFY = 'verify.sql';
const BACKUP = 'allye_ops.kb_core_documents_text_backup';
const EXTRA_ROLE = 'kb_core_docs_text_test_reader';
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

interface DocText {
  content: string;
  metadata: string;
}

const ORIGINAL: Record<string, DocText> = {
  // Live wording (served core documents).
  fenix_data_sources: {
    content: '# Data Sources\nCanonical repositories that feed the assistant with tenant-aware context.\nKeep documentation pages current.',
    metadata:
      '## MCP Modules\n- Auth, Core Documents, User Core Documents\n- Work Items, Modes, Rules, Mode Rules, Documentation Items\n- Health status endpoints',
  },
  fenix_mcp_consolidated_system: {
    content: '# MCP Consolidated System\r\nSee the documentation guide.\r\n',
    metadata:
      '## Handlers\r\n- Productivity — task and TODO operations\r\n- Knowledge — work items, modes, rules, documentation\r\n- Initialization — bootstrap flows and documentation setup\r\n',
  },
  // Seed-file wording (db/insert core.sql, core_compact.sql; fenix-era "rules" tool line).
  allye_data_sources: {
    content:
      '### Knowledge Modules (MCP KnowledgeHandler)\n12. Skills - Internal instructional content\n13. Documentation Items - Hierarchical documentation system (15 endpoints)\n\n### For Documentation Content',
    metadata: '- MCP_KNOWLEDGE: work_items|modes|skills|documentation_items\n- MCP_SYSTEM: health',
  },
  allye_mcp_consolidated_system: {
    content:
      '## MCP HANDLERS IMPLEMENTED\n- **KnowledgeHandler** - Work items, modes, skills, documentation items\n- **fenix_knowledge** - Knowledge operations (work_items, modes, rules, documentation_items)\n- **allye_knowledge** - Knowledge operations (work_items, modes, skills, documentation_items)',
    metadata: '## Handlers\n- Knowledge — work items, modes, skills, documentation',
  },
};

const EXPECTED: Record<string, DocText> = {
  fenix_data_sources: {
    content: ORIGINAL.fenix_data_sources.content,
    metadata:
      '## MCP Modules\n- Auth, Core Documents, User Core Documents\n- Work Items, Modes, Rules, Mode Rules, Knowledge Base\n- Health status endpoints',
  },
  fenix_mcp_consolidated_system: {
    content: ORIGINAL.fenix_mcp_consolidated_system.content,
    metadata:
      '## Handlers\r\n- Productivity — task and TODO operations\r\n- Knowledge — work items, modes, rules, knowledge base\r\n- Initialization — bootstrap flows and documentation setup\r\n',
  },
  allye_data_sources: {
    content:
      '### Knowledge Modules (MCP KnowledgeHandler)\n12. Skills - Internal instructional content\n13. Knowledge Base - Company and project knowledge base spaces\n\n### For Documentation Content',
    metadata: '- MCP_KNOWLEDGE: work_items|modes|skills\n- MCP_SYSTEM: health',
  },
  allye_mcp_consolidated_system: {
    content:
      '## MCP HANDLERS IMPLEMENTED\n- **KnowledgeHandler** - Work items, modes, skills, knowledge base\n- **fenix_knowledge** - Knowledge operations (work_items, modes, rules)\n- **allye_knowledge** - Knowledge operations (work_items, modes, skills)',
    metadata: '## Handlers\n- Knowledge — work items, modes, skills, knowledge base',
  },
};

// Out of scope of D-16 (known leftover): must stay untouched.
const MODULES_DOC = {
  name: 'fenix_mcp_modules',
  content: '# MCP Modules',
  metadata: '- Knowledge: work_items, modes, rules, documentation_items',
};

const TARGET_NAMES = Object.keys(ORIGINAL);
const ALL_NAMES = [...TARGET_NAMES, MODULES_DOC.name];
const SEEDED_AT = new Date('2021-06-01T00:00:00.000Z');
const RESET_AT = new Date('2020-01-01T00:00:00.000Z');

interface DocRow {
  id: string;
  name: string;
  content: string;
  metadata: string;
  updated_at: Date;
}

describeDb('db/migrations 202610141200_kb_core_documents_text', () => {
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

  /**
   * Runs `body` in a transaction that is always rolled back, under the shared migration-spec lock
   * (ALY-54 AC-16); the core documents start from `seedDocs`.
   */
  const withinRolledBack = (seedDocs: boolean, body: (client: PoolClient) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await client.query('CREATE SCHEMA IF NOT EXISTS allye_ops');
      // ALY-173 D-02: the table is no longer in prisma/schema.prisma; created here, rolled back with the transaction.
      await ensureLegacyCoreDocumentTables(client);
      await client.query('DELETE FROM public.core_documents WHERE name = ANY($1)', [ALL_NAMES]);
      if (seedDocs) {
        const docs = [...TARGET_NAMES.map((name) => ({ name, ...ORIGINAL[name] })), MODULES_DOC];
        for (const doc of docs) {
          await client.query(
            `INSERT INTO public.core_documents (id, name, content, version, metadata, created_at, updated_at)
             VALUES ($1, $2, $3, '2.2', $4, $5, $5)`,
            [randomUUID(), doc.name, doc.content, doc.metadata, SEEDED_AT],
          );
        }
      }
      await body(client);
    });

  const docs = async (client: PoolClient): Promise<Record<string, DocRow>> => {
    const { rows } = await client.query<DocRow>(
      'SELECT id, name, content, metadata, updated_at FROM public.core_documents WHERE name = ANY($1)',
      [ALL_NAMES],
    );
    return Object.fromEntries(rows.map((row) => [row.name, row]));
  };

  /** Collects the NOTICE messages of this folder raised while `body` runs. */
  const notices = async (client: PoolClient, body: () => Promise<void>): Promise<string[]> => {
    const seen: string[] = [];
    const listener = (msg: { message?: string }) => {
      if (msg.message?.startsWith('kb_core_documents_text')) seen.push(msg.message);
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

  const nonOwnerGrants = async (client: PoolClient) => {
    const { rows: table } = await client.query(
      `SELECT x.grantee, x.privilege_type FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
        WHERE c.oid = '${BACKUP}'::regclass AND x.grantee <> c.relowner`,
    );
    const { rows: columns } = await client.query(
      `SELECT a.attname, x.grantee FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE a.attrelid = '${BACKUP}'::regclass AND a.attnum > 0 AND x.grantee <> c.relowner`,
    );
    return { table, columns };
  };

  beforeAll(() => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
  });

  afterAll(async () => {
    await pool?.end();
  }, 60_000);

  it('AC-02 / D-16: replaces only the legacy wording (LF and CRLF), keeps other "documentation" words, saves the originals and passes verify.sql', async () => {
    await withinRolledBack(true, async (client) => {
      const before = await docs(client);

      await runFile(client, POST);
      await runFile(client, VERIFY);

      const after = await docs(client);
      for (const name of TARGET_NAMES) {
        expect({ name, content: after[name].content, metadata: after[name].metadata }).toEqual({ name, ...EXPECTED[name] });
        expect(after[name].updated_at.getTime()).not.toBe(SEEDED_AT.getTime());
      }
      expect(after[MODULES_DOC.name]).toEqual(before[MODULES_DOC.name]);

      const { rows: saved } = await client.query(
        `SELECT id, name, content, metadata, updated_at FROM ${BACKUP} WHERE id = ANY($1) ORDER BY name`,
        [TARGET_NAMES.map((name) => before[name].id)],
      );
      expect(saved).toEqual(
        [...TARGET_NAMES].sort().map((name) => ({
          id: before[name].id,
          name,
          content: ORIGINAL[name].content,
          metadata: ORIGINAL[name].metadata,
          updated_at: SEEDED_AT,
        })),
      );
    });
  }, 60_000);

  it('AC-02: a rerun changes nothing (content, metadata, updated_at, backup) and only reports skipped replacements', async () => {
    await withinRolledBack(true, async (client) => {
      await runFile(client, POST);
      await client.query('UPDATE public.core_documents SET updated_at = $1 WHERE name = ANY($2)', [RESET_AT, TARGET_NAMES]);
      const first = await docs(client);
      const { rows: backupBefore } = await client.query(`SELECT * FROM ${BACKUP} ORDER BY id`);

      const rerunNotices = await notices(client, () => runFile(client, POST));

      expect(await docs(client)).toEqual(first);
      for (const name of TARGET_NAMES) expect(first[name].updated_at.getTime()).toBe(RESET_AT.getTime());
      const { rows: backupAfter } = await client.query(`SELECT * FROM ${BACKUP} ORDER BY id`);
      expect(backupAfter).toEqual(backupBefore);
      expect(rerunNotices.length).toBeGreaterThan(0);
      expect(rerunNotices.every((message) => message.includes('skipped'))).toBe(true);

      await runFile(client, VERIFY);
    });
  }, 60_000);

  it('AC-02: with the documents absent the post file is a no-op and verify.sql passes', async () => {
    await withinRolledBack(false, async (client) => {
      await runFile(client, POST);
      await runFile(client, VERIFY);
      expect(await docs(client)).toEqual({});
    });
  }, 60_000);

  it('AC-02: verify.sql raises on leftover "Documentation Items", "documentation_items" or a Knowledge handler line naming documentation', async () => {
    await withinRolledBack(true, async (client) => {
      await runFile(client, POST);

      expect(
        await errorInSavepoint(client, async () => {
          await client.query(
            `UPDATE public.core_documents SET metadata = metadata || E'\\n- Documentation Items' WHERE name = 'fenix_data_sources'`,
          );
          await client.query(sqlOf(VERIFY));
        }),
      ).toMatch(/legacy documentation wording still present in fenix_data_sources/);

      expect(
        await errorInSavepoint(client, async () => {
          await client.query(
            `UPDATE public.core_documents SET content = content || ' documentation_items' WHERE name = 'allye_mcp_consolidated_system'`,
          );
          await client.query(sqlOf(VERIFY));
        }),
      ).toMatch(/legacy documentation wording still present in allye_mcp_consolidated_system/);

      expect(
        await errorInSavepoint(client, async () => {
          await client.query(
            `UPDATE public.core_documents SET metadata = replace(metadata, 'rules, knowledge base', 'rules, documentation')
              WHERE name = 'fenix_mcp_consolidated_system'`,
          );
          await client.query(sqlOf(VERIFY));
        }),
      ).toMatch(/Knowledge handler line still names documentation in fenix_mcp_consolidated_system/);

      // The untouched "documentation" words elsewhere do not trip verify.sql.
      expect(await errorInSavepoint(client, () => client.query(sqlOf(VERIFY)).then(() => undefined))).toBe('');
    });
  }, 60_000);

  it('the backup table ends with no grantee besides the owner (fixed roles, default ACLs, column grants) and verify.sql checks it', async () => {
    await withinRolledBack(true, async (client) => {
      // Supabase-like grants: PUBLIC and the PostgREST roles get every new allye_ops table by default,
      // plus a global default ACL for a role outside the fixed REVOKE list.
      for (const role of ['anon', 'authenticated', 'service_role', EXTRA_ROLE]) await ensureRole(client, role);
      await client.query(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA allye_ops GRANT ALL ON TABLES TO PUBLIC, anon, authenticated, service_role',
      );
      await client.query(`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO ${EXTRA_ROLE}`);

      await runFile(client, POST);
      await runFile(client, VERIFY);
      expect(await nonOwnerGrants(client)).toEqual({ table: [], columns: [] });
      for (const role of ['anon', 'authenticated', 'service_role', EXTRA_ROLE]) {
        const { rows } = await client.query(
          `SELECT has_table_privilege($1, '${BACKUP}', 'SELECT') AS can,
                  has_any_column_privilege($1, '${BACKUP}', 'SELECT') AS col`,
          [role],
        );
        expect(rows[0]).toEqual({ can: false, col: false });
      }

      // Column grants (PUBLIC and a role) are revoked by a rerun.
      await client.query(`GRANT SELECT (content) ON ${BACKUP} TO PUBLIC`);
      await client.query(`GRANT SELECT (name) ON ${BACKUP} TO ${EXTRA_ROLE}`);
      await runFile(client, POST);
      await runFile(client, VERIFY);
      expect(await nonOwnerGrants(client)).toEqual({ table: [], columns: [] });

      expect(
        await errorInSavepoint(client, async () => {
          await client.query(`GRANT SELECT ON ${BACKUP} TO authenticated`);
          await client.query(sqlOf(VERIFY));
        }),
      ).toMatch(/privileges on allye_ops\.kb_core_documents_text_backup beyond the owner/);

      expect(
        await errorInSavepoint(client, async () => {
          await client.query(`GRANT SELECT (id) ON ${BACKUP} TO ${EXTRA_ROLE}`);
          await client.query(sqlOf(VERIFY));
        }),
      ).toMatch(/column privileges on allye_ops\.kb_core_documents_text_backup beyond the owner/);
    });
  }, 60_000);
});
