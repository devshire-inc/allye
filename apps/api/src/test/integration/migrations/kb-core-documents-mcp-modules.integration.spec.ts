import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { ensureLegacyCoreDocumentTables } from './helpers/legacy-core-documents-fixture.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-54.14 (AC-15): db/migrations/202610142104_kb_core_documents_mcp_modules on a real PostgreSQL (CI only).
 *
 * fenix_mcp_modules is seeded with the live wording (served core document, 2026-10-14) or the wording of
 * the repo fixture (kb-core-documents-text.integration.spec.ts), LF and CRLF; allye_mcp_modules with the
 * seed wording (db/insert core_compact.sql) and two sibling core documents stay untouched. Every
 * transaction goes through the shared migration-spec lock (ALY-54 AC-16) and is rolled back; each
 * migration file runs in its own savepoint, like the runner's per-file transaction.
 */
const MIGRATION_ID = '202610142104_kb_core_documents_mcp_modules';
const FOLDER = join(__dirname, '../../../../db/migrations', MIGRATION_ID);
const POST = '00_core_documents.post.sql';
const VERIFY = 'verify.sql';
const DOWN = 'down.sql';
const BACKUP = 'allye_ops.kb_core_documents_mcp_modules_backup';
const EXTRA_ROLE = 'kb_core_docs_modules_test_reader';
const NOTICE_PREFIX = 'kb_core_documents_mcp_modules';
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

interface DocText {
  content: string;
  metadata: string;
}

const LIVE_CONTENT = '# MCP Modules\nMapping between MCP handlers and the API modules they orchestrate.';
const liveMetadata = (knowledge: string) =>
  [
    '## Handler → Modules',
    '- Productivity: todo_items',
    '- Intelligence: memories, memory_intelligence',
    knowledge,
    '- User Config: user_core_documents',
    '- Initialization: auth, core_documents, user_core_documents',
    '- Health: health',
    '',
    '## Classification',
    '- Category: modules',
    '- Priority: high',
    '- Context: mcp_system_architecture',
    '- Usage: reference_mcp_used_modules_only',
  ].join('\n');

/** fenix_mcp_modules before and after, per wording; every expected text is written out by hand. */
const VARIANTS: Array<[string, DocText, DocText]> = [
  [
    'live wording, LF',
    { content: LIVE_CONTENT, metadata: liveMetadata('- Knowledge: work_items, modes, rules, mode_rules, documentation_items') },
    { content: LIVE_CONTENT, metadata: liveMetadata('- Knowledge: work_items, modes, rules, mode_rules, kb') },
  ],
  [
    'repo fixture wording, CRLF, with a "Documentation Items" mention in the content',
    {
      content: '# MCP Modules\r\nKnowledge sources: Documentation Items.\r\n',
      metadata: '## Handler → Modules\r\n- Knowledge: work_items, modes, rules, documentation_items\r\n- Health: health\r\n',
    },
    {
      content: '# MCP Modules\r\nKnowledge sources: Knowledge Base.\r\n',
      metadata: '## Handler → Modules\r\n- Knowledge: work_items, modes, rules, kb\r\n- Health: health\r\n',
    },
  ],
  [
    'repo fixture wording, single line',
    { content: '# MCP Modules', metadata: '- Knowledge: work_items, modes, rules, documentation_items' },
    { content: '# MCP Modules', metadata: '- Knowledge: work_items, modes, rules, kb' },
  ],
];
const [, LIVE, LIVE_EXPECTED] = VARIANTS[0];

const TARGET = 'fenix_mcp_modules';
// Must stay untouched: the seed document (no legacy entry) and two sibling core documents, one with a
// decoy Knowledge line outside the name scope of this folder.
const UNTOUCHED: Record<string, DocText> = {
  allye_mcp_modules: {
    content: LIVE_CONTENT,
    metadata: '## Handler → Modules\n- Knowledge: work_items, modes, skills\n- Health: health',
  },
  fenix_data_sources: {
    content: '# Data Sources\nCanonical repositories that feed the assistant with tenant-aware context.',
    metadata: '## MCP Modules\n- Work Items, Modes, Rules, Mode Rules, Knowledge Base\n- Knowledge: work_items, modes, rules, documentation_items',
  },
  fenix_mcp_consolidated_system: {
    content: '# MCP Consolidated System',
    metadata: '## Handlers\n- Knowledge — work items, modes, rules, knowledge base',
  },
};
const UNTOUCHED_NAMES = Object.keys(UNTOUCHED);
const ALL_NAMES = [TARGET, ...UNTOUCHED_NAMES];
const VERSION = '1.1';
const SEEDED_AT = new Date('2021-06-01T00:00:00.000Z');
const RESET_AT = new Date('2020-01-01T00:00:00.000Z');

interface DocRow {
  id: string;
  name: string;
  content: string;
  metadata: string;
  version: string;
  updated_at: Date;
}

describeDb('db/migrations 202610142104_kb_core_documents_mcp_modules', () => {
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
   * (ALY-54 AC-16); fenix_mcp_modules starts from `target` (absent when null) and the other documents
   * from UNTOUCHED (absent when `target` is null).
   */
  const withinRolledBack = (target: DocText | null, body: (client: PoolClient) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await client.query('CREATE SCHEMA IF NOT EXISTS allye_ops');
      // ALY-173 D-02: the table is no longer in prisma/schema.prisma; created here, rolled back with the transaction.
      await ensureLegacyCoreDocumentTables(client);
      await client.query('DELETE FROM public.core_documents WHERE name = ANY($1)', [ALL_NAMES]);
      if (target) {
        const seeds = [{ name: TARGET, ...target }, ...UNTOUCHED_NAMES.map((name) => ({ name, ...UNTOUCHED[name] }))];
        for (const doc of seeds) {
          await client.query(
            `INSERT INTO public.core_documents (id, name, content, version, metadata, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $6)`,
            [randomUUID(), doc.name, doc.content, VERSION, doc.metadata, SEEDED_AT],
          );
        }
      }
      await body(client);
    });

  const docs = async (client: PoolClient): Promise<Record<string, DocRow>> => {
    const { rows } = await client.query<DocRow>(
      'SELECT id, name, content, metadata, version, updated_at FROM public.core_documents WHERE name = ANY($1)',
      [ALL_NAMES],
    );
    return Object.fromEntries(rows.map((row) => [row.name, row]));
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

  const backupExists = async (client: PoolClient) =>
    (await client.query<{ present: boolean }>(`SELECT to_regclass('${BACKUP}') IS NOT NULL AS present`)).rows[0].present;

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

  it.each(VARIANTS)(
    'AC-15: lists kb instead of documentation_items (%s), touches nothing else, saves the originals and passes verify.sql',
    async (_wording, original, expected) => {
      await withinRolledBack(original, async (client) => {
        const before = await docs(client);

        await runFile(client, POST);
        await runFile(client, VERIFY);

        const after = await docs(client);
        expect({ content: after[TARGET].content, metadata: after[TARGET].metadata }).toEqual(expected);
        expect(after[TARGET].version).toBe(VERSION);
        expect(after[TARGET].updated_at.getTime()).not.toBe(SEEDED_AT.getTime());
        for (const name of UNTOUCHED_NAMES) expect(after[name]).toEqual(before[name]);

        const { rows: saved } = await client.query(`SELECT id, name, content, metadata, updated_at FROM ${BACKUP} ORDER BY name`);
        expect(saved).toEqual(
          [TARGET, 'allye_mcp_modules'].sort().map((name) => ({
            id: before[name].id,
            name,
            content: name === TARGET ? original.content : UNTOUCHED[name].content,
            metadata: name === TARGET ? original.metadata : UNTOUCHED[name].metadata,
            updated_at: SEEDED_AT,
          })),
        );
      });
    },
    60_000,
  );

  it('AC-15: a rerun changes nothing (content, metadata, updated_at, backup) and only reports skipped replacements', async () => {
    await withinRolledBack(LIVE, async (client) => {
      await runFile(client, POST);
      await client.query('UPDATE public.core_documents SET updated_at = $1 WHERE name = $2', [RESET_AT, TARGET]);
      const first = await docs(client);
      expect(first[TARGET].metadata).toBe(LIVE_EXPECTED.metadata);
      const { rows: backupBefore } = await client.query(`SELECT * FROM ${BACKUP} ORDER BY id`);

      const rerunNotices = await notices(client, () => runFile(client, POST));

      expect(await docs(client)).toEqual(first);
      expect(first[TARGET].updated_at.getTime()).toBe(RESET_AT.getTime());
      const { rows: backupAfter } = await client.query(`SELECT * FROM ${BACKUP} ORDER BY id`);
      expect(backupAfter).toEqual(backupBefore);
      // Two replacements on each of the two mcp_modules documents, all skipped.
      expect(rerunNotices).toHaveLength(4);
      expect(rerunNotices.every((message) => message.includes('skipped'))).toBe(true);

      await runFile(client, VERIFY);
    });
  }, 60_000);

  it('AC-15: with the documents absent the post file only reports it and verify.sql passes', async () => {
    await withinRolledBack(null, async (client) => {
      const reported = await notices(client, () => runFile(client, POST));
      await runFile(client, VERIFY);
      expect(await docs(client)).toEqual({});
      expect(reported).toEqual([expect.stringMatching(/^kb_core_documents_mcp_modules: no mcp_modules core document/)]);
    });
  }, 60_000);

  it('AC-15: verify.sql raises on leftover "documentation_items" or "Documentation Items" in the mcp_modules documents only', async () => {
    await withinRolledBack(LIVE, async (client) => {
      await runFile(client, POST);

      expect(
        await errorInSavepoint(client, async () => {
          await client.query(`UPDATE public.core_documents SET metadata = metadata || E'\\n- Archive: documentation_items' WHERE name = $1`, [
            TARGET,
          ]);
          await client.query(sqlOf(VERIFY));
        }),
      ).toMatch(/legacy documentation wording still present in fenix_mcp_modules/);

      expect(
        await errorInSavepoint(client, async () => {
          await client.query(`UPDATE public.core_documents SET content = content || ' Documentation Items' WHERE name = 'allye_mcp_modules'`);
          await client.query(sqlOf(VERIFY));
        }),
      ).toMatch(/legacy documentation wording still present in allye_mcp_modules/);

      // The decoy documentation_items of fenix_data_sources is outside this folder's scope.
      expect(await errorInSavepoint(client, () => client.query(sqlOf(VERIFY)).then(() => undefined))).toBe('');
    });
  }, 60_000);

  it('AC-15: on PostgreSQL only the whole-word entry of the real "- Knowledge: " line is rewritten, and verify.sql rejects the decoys left elsewhere', async () => {
    const withDecoys: DocText = {
      content: LIVE_CONTENT,
      metadata: [
        '## Handler → Modules',
        '- Archive: documentation_items',
        '- Knowledge: work_items, modes, rules, mode_rules, documentation_items',
        '- Knowledge: x, documentation_items_archive',
        '  - Knowledge: documentation_items',
      ].join('\n'),
    };
    await withinRolledBack(withDecoys, async (client) => {
      await runFile(client, POST);

      const after = await docs(client);
      expect({ content: after[TARGET].content, metadata: after[TARGET].metadata }).toEqual({
        content: LIVE_CONTENT,
        metadata: [
          '## Handler → Modules',
          '- Archive: documentation_items',
          '- Knowledge: work_items, modes, rules, mode_rules, kb',
          '- Knowledge: x, documentation_items_archive',
          '  - Knowledge: documentation_items',
        ].join('\n'),
      });

      expect(await errorInSavepoint(client, () => client.query(sqlOf(VERIFY)).then(() => undefined))).toMatch(
        /legacy documentation wording still present in fenix_mcp_modules/,
      );
    });
  }, 60_000);

  it('down.sql restores the saved text and drops the copy', async () => {
    await withinRolledBack(LIVE, async (client) => {
      const before = await docs(client);
      await runFile(client, POST);
      expect((await docs(client))[TARGET].metadata).toBe(LIVE_EXPECTED.metadata);

      await runFile(client, DOWN);

      const restored = await docs(client);
      expect({ content: restored[TARGET].content, metadata: restored[TARGET].metadata }).toEqual(LIVE);
      expect(restored[TARGET].version).toBe(VERSION);
      for (const name of UNTOUCHED_NAMES) expect(restored[name]).toEqual(before[name]);
      expect(await backupExists(client)).toBe(false);
    });
  }, 60_000);

  it('the backup table ends with no grantee besides the owner (fixed roles, default ACLs, column grants) and verify.sql checks it', async () => {
    await withinRolledBack(LIVE, async (client) => {
      // Supabase-like grants: PUBLIC and the PostgREST roles get every new allye_ops table by default,
      // plus a global default ACL for a role outside the fixed REVOKE list.
      for (const role of ['anon', 'authenticated', 'service_role', EXTRA_ROLE]) await ensureRole(client, role);
      await client.query(
        'ALTER DEFAULT PRIVILEGES IN SCHEMA allye_ops GRANT ALL ON TABLES TO PUBLIC, anon, authenticated, service_role',
      );
      await client.query(`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO ${EXTRA_ROLE}`);

      // The post file creates the copy here, so the default privileges above really apply to it.
      expect(await backupExists(client)).toBe(false);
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
      ).toMatch(/privileges on allye_ops\.kb_core_documents_mcp_modules_backup beyond the owner/);

      expect(
        await errorInSavepoint(client, async () => {
          await client.query(`GRANT SELECT (id) ON ${BACKUP} TO ${EXTRA_ROLE}`);
          await client.query(sqlOf(VERIFY));
        }),
      ).toMatch(/column privileges on allye_ops\.kb_core_documents_mcp_modules_backup beyond the owner/);
    });
  }, 60_000);
});
