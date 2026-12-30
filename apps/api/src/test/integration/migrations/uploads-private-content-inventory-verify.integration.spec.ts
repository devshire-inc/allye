import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { runNoTransactionFile } from './helpers/no-transaction-file.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl, seed, ids } = require('../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-221.2 (AC-07, AC-08, D-34): inventory.sql and verify.sql of the uploads content rewrite on a real
 * PostgreSQL (CI only). The post file creates the backup table (it is run once, the way the runner runs it);
 * fixtures are committed under two fresh tenants and removed in afterAll. inventory.sql runs inside a READ ONLY
 * transaction; verify.sql runs in transactions that are always rolled back, the way the runner runs it.
 * Global counts also include rows of other specs, so inventory assertions compare against a baseline taken
 * before the fixture text was written.
 */
const MIGRATION_ID = '202610242343_uploads_private_content_rewrite';
const FOLDER = join(__dirname, '../../../../db/migrations', MIGRATION_ID);
const BACKUP = 'allye_ops.uploads_private_content_backup';
const EXTRA_ROLE = 'uploads_rewrite_test_reader';
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');
const PROD = 'gevtarbqbhspdnhqwyio.supabase.co';
const uuid = () => randomUUID();
const url = (path: string) => `https://${PROD}/storage/v1/object/public/uploads/${path}`;

interface InvRow {
  section: string;
  source_table: string;
  column_name: string;
  category: string;
  n: string;
  tenant_id: string | null;
  storage_path: string | null;
}

describeDb('db/migrations 202610242343_uploads_private_content_rewrite inventory.sql and verify.sql', () => {
  let pool: Pool;
  const T1 = uuid();
  const T2 = uuid();
  const TEAM1 = uuid();
  const TEAM2 = uuid();
  const PROJ1 = uuid();
  const S1 = uuid();
  const E1 = uuid();
  const K1 = uuid();
  const K2 = uuid();
  const tag = uuid().slice(0, 8);
  const tenants: string[] = [T1, T2];

  let baseline: InvRow[] = [];
  let after: InvRow[] = [];
  let ambiguousPath = '';
  let unmatchedPath = '';
  let scanOrphanPath = '';
  let rewritableUrl = '';

  const q = (client: PoolClient, text: string, params: unknown[] = []) => client.query(text, params);
  const att = async (client: PoolClient, tenant: string, team: string, etype: string, eid: string, path?: string) => {
    const id = uuid();
    const p = path ?? `${tenant}/${etype}/${uuid()}/${uuid()}.png`;
    await q(
      client,
      `INSERT INTO attachments (id, tenant_id, team_id, entity_type, entity_id, storage_path, filename, mime_type, size_bytes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'a.png', 'image/png', 10, $7)`,
      [id, tenant, team, etype, eid, p, ids.user],
    );
    return { id, path: p };
  };

  async function seedStructure(client: PoolClient) {
    for (const [tenant, team] of [
      [T1, TEAM1],
      [T2, TEAM2],
    ]) {
      await q(client, "INSERT INTO tenants(id,user_id,name,type,plan_id) VALUES($1,$2,$3,'enterprise',$4)", [tenant, ids.user, `inv ${tag} ${tenant.slice(0, 4)}`, ids.plan]);
      await q(client, 'INSERT INTO teams(id,tenant_id,name,prefix) VALUES($1,$2,$3,$4)', [team, tenant, `team ${tag}`, `V${tenant.slice(0, 3)}`.toUpperCase()]);
    }
    await q(client, 'INSERT INTO projects(id,tenant_id,team_id,name,key,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,now())', [PROJ1, T1, TEAM1, `p ${tag}`, 'VA', ids.user]);
    await q(client, 'INSERT INTO specs(id,tenant_id,project_id,key,title,owner_id,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$6,now())', [S1, T1, PROJ1, 'VA-1', 't', ids.user]);
    await q(client, 'INSERT INTO epics(id,tenant_id,project_id,key,title,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,now())', [E1, T1, PROJ1, 'VA-2', 'e', ids.user]);
    for (const [task, key] of [
      [K1, 'VA-1.1'],
      [K2, 'VA-1.2'],
    ]) {
      await q(client, 'INSERT INTO tasks(id,tenant_id,project_id,spec_id,key,title,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,now())', [task, T1, PROJ1, S1, key, 't', ids.user]);
    }
  }

  async function seedText(client: PoolClient) {
    const done = await att(client, T1, TEAM1, 'task', K1);
    const foreignEntity = await att(client, T1, TEAM1, 'task', K2);
    const foreignTenantPath = `${T2}/task/${uuid()}/${uuid()}.png`;
    await att(client, T2, TEAM2, 'task', K1, foreignTenantPath);
    ambiguousPath = `${T1}/task/${uuid()}/${uuid()}.png`;
    await att(client, T1, TEAM1, 'task', K1, ambiguousPath);
    await att(client, T1, TEAM1, 'task', K1, ambiguousPath);
    unmatchedPath = `${T1}/task/${uuid()}/${uuid()}.png`;
    const pctPath = `${T1}%2Ftask%2F${uuid()}/${uuid()}.png`;
    const malformed = `${T1}/task/${uuid()}/${uuid()}.png.`;
    const notes = [
      `rewritten ![x](/api/storage/${done.id})`,
      `host ${`https://example.com/storage/v1/object/public/uploads/${T1}/task/${uuid()}/${uuid()}.png`}`,
      `tenant ${url(foreignTenantPath)}`,
      `pct ${url(pctPath)}`,
      `mal ${url(malformed)}`,
      `none ${url(unmatchedPath)}`,
      `foreign ${url(foreignEntity.path)}`,
      `amb ${url(ambiguousPath)}`,
    ].join('\n');
    await q(client, 'UPDATE tasks SET notes = $2 WHERE id = $1', [K1, notes]);
    await q(client, 'UPDATE specs SET content = $2 WHERE id = $1', [S1, `rewritten ![x](/api/storage/${done.id})`]);
    // a path still registered for E1, kept aside to build a "would be rewritten" token in the failing case
    const epicAtt = await att(client, T1, TEAM1, 'epic', E1);
    rewritableUrl = url(epicAtt.path);
    // scan-only column: one registered object and one that no attachment registers
    scanOrphanPath = `${T1}/task/${uuid()}/${uuid()}.png`;
    await q(client, 'UPDATE projects SET description = $2 WHERE id = $1', [PROJ1, `${url(done.path)} and storage://uploads/${scanOrphanPath}`]);
  }

  const readOnlyInventory = (): Promise<InvRow[]> =>
    withMigrationSpecTransaction(pool, async (client) => {
      await client.query('SET TRANSACTION READ ONLY');
      const { rows } = await client.query<InvRow>(sqlOf('inventory.sql'));
      // the transaction really is read only: DDL is refused (savepoint keeps it usable)
      await client.query('SAVEPOINT ro');
      await expect(client.query('CREATE TEMP TABLE inventory_must_fail(x int)')).rejects.toThrow(/read-only transaction/);
      await client.query('ROLLBACK TO ro');
      return rows;
    });

  const count = (rows: InvRow[], section: string, table: string, column: string, category: string): number =>
    Number(rows.find((r) => r.section === section && r.source_table === table && r.column_name === column && r.category === category)?.n ?? 0);
  const delta = (table: string, column: string, category: string, section = 'rewritten_column') =>
    count(after, section, table, column, category) - count(baseline, section, table, column, category);

  /** Runs verify.sql on the client the way the runner does; resolves with the NOTICE/WARNING messages. */
  const runVerify = async (client: PoolClient): Promise<string[]> => {
    const seen: string[] = [];
    const listener = (msg: { message?: string }) => {
      if (msg.message?.startsWith('uploads_private_content_rewrite')) seen.push(msg.message);
    };
    client.on('notice', listener);
    try {
      await client.query(sqlOf('verify.sql'));
    } finally {
      client.removeListener('notice', listener);
    }
    return seen;
  };
  const verifyFails = async (client: PoolClient, pattern: RegExp) => {
    await client.query('SAVEPOINT v');
    await expect(runVerify(client)).rejects.toThrow(pattern);
    await client.query('ROLLBACK TO v');
  };

  async function cleanup() {
    await withMigrationSpecTransaction(
      pool,
      async (client) => {
        for (const table of ['attachments', 'tasks', 'epics']) await q(client, `DELETE FROM public.${table} WHERE tenant_id = ANY($1)`, [tenants]);
        await q(client, 'DELETE FROM specs WHERE tenant_id = ANY($1)', [tenants]);
        await q(client, 'DELETE FROM projects WHERE tenant_id = ANY($1)', [tenants]);
        await q(client, 'DELETE FROM teams WHERE tenant_id = ANY($1)', [tenants]);
        await q(client, 'DELETE FROM tenants WHERE id = ANY($1)', [tenants]);
      },
      { commit: true },
    );
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 5000 });
    await seed(pool);
    // creates allye_ops.uploads_private_content_backup with RLS on and no grants (the post file's own setup)
    await runNoTransactionFile(pool, sqlOf('00_rewrite.post.sql'), 'uploads_private_content_rewrite');
    await withMigrationSpecTransaction(pool, seedStructure, { commit: true });
    baseline = await readOnlyInventory();
    await withMigrationSpecTransaction(pool, seedText, { commit: true });
    after = await readOnlyInventory();
  }, 120_000);

  afterAll(async () => {
    if (pool) {
      await cleanup().catch(() => undefined);
      await pool.end();
    }
  }, 60_000);

  describe('inventory.sql (AC-07)', () => {
    it('lists every candidate category per rewritten column, read-only', () => {
      for (const [category, n] of [
        ['non_allowed_host', 1],
        ['foreign_tenant', 1],
        ['percent_encoded', 1],
        ['malformed', 1],
        ['unmatched', 1],
        ['foreign_entity', 1],
        ['ambiguous', 1],
        ['rewritable_remaining', 0],
        ['allowed_form_total', 6],
      ] as const) {
        expect([category, delta('tasks', 'notes', category)]).toEqual([category, n]);
      }
      expect(delta('specs', 'content', 'allowed_form_total')).toBe(0);
      const sections = new Set(after.map((r) => r.section));
      expect(sections).toEqual(new Set(['rewritten_column', 'scan_only_column', 'unregistered_object']));
      const tables = new Set(after.filter((r) => r.section === 'rewritten_column').map((r) => `${r.source_table}.${r.column_name}`));
      expect(tables).toEqual(new Set(['comments.content', 'specs.content', 'spec_versions.content', 'epics.description', 'tasks.notes']));
    });

    it('counts the scan-only columns (rows and allowed-form tokens)', () => {
      expect(delta('projects', 'description', 'rows_with_reference', 'scan_only_column')).toBe(1);
      expect(delta('projects', 'description', 'allowed_form_tokens', 'scan_only_column')).toBe(2);
      const scan = new Set(after.filter((r) => r.section === 'scan_only_column').map((r) => `${r.source_table}.${r.column_name}`));
      expect(scan).toEqual(
        new Set([
          'projects.description',
          'project_apps.description',
          'memories.content',
          'todo_items.content',
          'kb_pages.content_md',
          'kb_page_versions.content_md',
          'kb_chunks.text',
          'spec_anchors.text',
        ]),
      );
    });

    it('lists the objects referenced from content that no attachment row registers', () => {
      const objects = after
        .filter((r) => r.section === 'unregistered_object' && r.category === 'object' && tenants.includes(r.tenant_id as string))
        .map((r) => `${r.source_table}.${r.column_name} ${r.tenant_id} ${r.storage_path}`)
        .sort();
      expect(objects).toEqual([`projects.description ${T1} ${scanOrphanPath}`, `tasks.notes ${T1} ${unmatchedPath}`].sort());
      // registered, foreign-entity, ambiguous, foreign-tenant (registered under T2), percent and malformed ones are not listed
      expect(objects.join('\n')).not.toContain(ambiguousPath);
      const total = (rows: InvRow[]) => count(rows, 'unregistered_object', 'tasks', 'notes', 'total');
      expect(total(after) - total(baseline)).toBe(1);
    });

    it('reports a missing table and treats a missing attachments table as empty', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await client.query('ALTER TABLE public.todo_items RENAME TO todo_items_inv_renamed');
        await client.query('ALTER TABLE public.attachments RENAME TO attachments_inv_renamed');
        const { rows } = await client.query<InvRow>(sqlOf('inventory.sql'));
        expect(rows.some((r) => r.source_table === 'todo_items' && r.category === 'table_missing')).toBe(true);
        // with no attachments every registered token is unregistered
        expect(count(rows, 'unregistered_object', 'projects', 'description', 'total')).toBeGreaterThanOrEqual(2);
      });
    });
  });

  describe('verify.sql (AC-08)', () => {
    it('passes on a rewritten state, prints the dispositioned counts and flags scan-only columns without failing', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        const messages = await runVerify(client);
        const disposition = messages.find((m) => m.includes('tasks.notes dispositioned'));
        expect(disposition).toMatch(/non-allowed host [1-9]\d*, foreign tenant [1-9]\d*, percent-encoded [1-9]\d*, malformed [1-9]\d*, no attachment [1-9]\d*, foreign entity [1-9]\d*, ambiguous [1-9]\d*/);
        expect(messages.some((m) => /needs \w+ sign-off.*projects\.description/.test(m))).toBe(true);
      });
    });

    it('is silent about a scan-only column that holds no reference', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await client.query("UPDATE projects SET description = NULL WHERE description LIKE '%/storage/v1/%' OR description LIKE '%storage://uploads/%'");
        const messages = await runVerify(client);
        expect(messages.some((m) => m.includes('projects.description'))).toBe(false);
      });
    });

    it('fails when a token the rewrite would replace is still in a rewritten column', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await client.query('UPDATE epics SET description = $2 WHERE id = $1', [E1, `late ![x](${rewritableUrl})`]);
        await verifyFails(client, /rewrite incomplete:.* epics\.description: 1 token/);
      });
    });

    it('passes when only dispositioned leftovers remain', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await client.query('UPDATE epics SET description = $2 WHERE id = $1', [E1, `none ${url(unmatchedPath)} amb ${url(ambiguousPath)}`]);
        await expect(runVerify(client)).resolves.toBeDefined();
      });
    });

    it('passes without the attachments table and without the backup table', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await client.query('ALTER TABLE public.attachments RENAME TO attachments_ver_renamed');
        await expect(runVerify(client)).resolves.toBeDefined();
      });
      await withMigrationSpecTransaction(pool, async (client) => {
        await client.query(`DROP TABLE ${BACKUP}`);
        const messages = await runVerify(client);
        expect(messages.some((m) => m.includes('does not exist'))).toBe(true);
      });
    });

    it('passes on the backup table as the post file leaves it', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        await expect(runVerify(client)).resolves.toBeDefined();
      });
    });

    it('fails when the backup has a grant to PUBLIC, anon, authenticated, service_role or another role, or loses RLS or gains a policy', async () => {
      await withMigrationSpecTransaction(pool, async (client) => {
        for (const role of ['anon', 'authenticated', 'service_role', EXTRA_ROLE]) {
          await client.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`);
        }
        for (const grantee of ['PUBLIC', 'anon', 'authenticated', 'service_role', EXTRA_ROLE]) {
          await client.query('SAVEPOINT g');
          await client.query(`GRANT SELECT ON ${BACKUP} TO ${grantee}`);
          await verifyFails(client, new RegExp(`privileges on ${BACKUP} beyond the owner: ${grantee} SELECT`));
          await client.query('ROLLBACK TO g');
        }
        await client.query('SAVEPOINT c');
        await client.query(`GRANT SELECT (original) ON ${BACKUP} TO ${EXTRA_ROLE}`);
        await verifyFails(client, /column privileges on .* beyond the owner: .*SELECT\(original\)/);
        await client.query('ROLLBACK TO c');
        await client.query('SAVEPOINT r');
        await client.query(`ALTER TABLE ${BACKUP} DISABLE ROW LEVEL SECURITY`);
        await verifyFails(client, /RLS is off/);
        await client.query('ROLLBACK TO r');
        await client.query('SAVEPOINT p');
        await client.query(`CREATE POLICY inv_test_policy ON ${BACKUP} USING (false)`);
        await verifyFails(client, /has a policy/);
        await client.query('ROLLBACK TO p');
      });
    });
  });
});
