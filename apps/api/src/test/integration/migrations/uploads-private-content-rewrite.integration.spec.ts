import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool, PoolClient } from 'pg';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { runNoTransactionFile } from './helpers/no-transaction-file.js';
import { withMigrationSpecTransaction } from './migration-spec-lock.js';

const { testDatabaseUrl, seed, ids } = require('../../../../scripts/oauth-v2/fixtures.cjs');
const { splitStatements } = require('../../../../scripts/db/lib/directives.cjs');

/**
 * ALY-221.1 (AC-01, AC-02, AC-03, AC-05, AC-06, BR-01..BR-03, BR-05, D-30..D-33): the uploads content rewrite
 * on a real PostgreSQL (CI only). The post file is no-transaction (it COMMITs per batch), so the fixtures are
 * committed under two fresh tenants and removed in afterAll; the file runs the way the runner runs it
 * (helpers/no-transaction-file.ts). down.sql and the grant checks run in transactions that are always rolled back.
 */
const MIGRATION_ID = '202610242343_uploads_private_content_rewrite';
const FOLDER = join(__dirname, '../../../../db/migrations', MIGRATION_ID);
const POST = '00_rewrite.post.sql';
const DOWN = 'down.sql';
const BACKUP = 'allye_ops.uploads_private_content_backup';
const EXTRA_ROLE = 'uploads_rewrite_test_reader';
const NOTICE_PREFIX = 'uploads_private_content_rewrite';
const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

const PROD = 'gevtarbqbhspdnhqwyio.supabase.co';
const HML = 'abcdefghij0123456789.supabase.co'; // 20 characters
const OLD = new Date('2020-01-01T00:00:00.000Z');
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const uuid = () => randomUUID();

type Form = 'public' | 'base' | 'storage' | 'hml';
const url = (form: Form, path: string): string =>
  ({
    public: `https://${PROD}/storage/v1/object/public/uploads/${path}`,
    base: `https://${PROD}/storage/v1/${path}`,
    storage: `storage://uploads/${path}`,
    hml: `https://${HML}/storage/v1/object/public/uploads/${path}`,
  })[form];

interface Att {
  id: string;
  path: string;
}

describeDb('db/migrations 202610242343_uploads_private_content_rewrite', () => {
  let pool: Pool;
  const T1 = uuid();
  const T2 = uuid();
  const TEAM1 = uuid();
  const TEAM2 = uuid();
  const PROJ1 = uuid();
  const PROJ2 = uuid();
  const S1 = uuid(); // spec of T1 with every markup context
  const S2 = uuid(); // spec of T2
  const E1 = uuid();
  const K1 = uuid(); // task with every "left" case
  const K2 = uuid(); // task already rewritten
  const K3 = uuid(); // task near the 2000 character limit
  const C1 = uuid();
  const C2 = uuid();
  const C3 = uuid();
  const V1 = uuid();
  const tag = uuid().slice(0, 8);

  const originals: Record<string, string> = {};
  const expected: Record<string, string> = {};
  let firstNotices: string[] = [];
  let sharedAttC1: Att;
  let sharedAttC2: Att;

  const q = (client: PoolClient, text: string, params: unknown[] = []) => client.query(text, params);

  const att = async (client: PoolClient, tenant: string, team: string, etype: string, eid: string, opts: { path?: string; ext?: string } = {}): Promise<Att> => {
    const id = uuid();
    const path = opts.path ?? `${tenant}/${etype}/${uuid()}/${uuid()}.${opts.ext ?? 'png'}`;
    await q(
      client,
      `INSERT INTO attachments (id, tenant_id, team_id, entity_type, entity_id, storage_path, filename, mime_type, size_bytes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'a.png', 'image/png', 10, $7)`,
      [id, tenant, team, etype, eid, path, ids.user],
    );
    return { id, path };
  };
  const ref = (a: Att) => `/api/storage/${a.id}`;

  const row = async (client: PoolClient, sql: string, id: string) => (await q(client, sql, [id])).rows[0];
  const colOf = {
    comments: 'content',
    specs: 'content',
    spec_versions: 'content',
    epics: 'description',
    tasks: 'notes',
  } as const;
  const current = async (client: PoolClient, table: keyof typeof colOf, id: string): Promise<string> =>
    (await row(client, `SELECT ${colOf[table]} AS v FROM public.${table} WHERE id = $1`, id)).v;
  const snapshot = async (client: PoolClient) => {
    const out: Record<string, unknown> = {};
    for (const [table, ids2] of Object.entries({
      comments: [C1, C2, C3],
      specs: [S1, S2],
      spec_versions: [V1],
      epics: [E1],
      tasks: [K1, K2, K3],
    })) {
      const { rows } = await q(client, `SELECT * FROM public.${table} WHERE id = ANY($1) ORDER BY id`, [ids2]);
      out[table] = rows;
    }
    out.backup = (await q(client, `SELECT * FROM ${BACKUP} WHERE tenant_id = ANY($1) ORDER BY source_table, row_id`, [[T1, T2]])).rows;
    return out;
  };

  const seedFixtures = (client: PoolClient) => seedAll(client);

  async function seedAll(client: PoolClient) {
    for (const [tenant, team] of [
      [T1, TEAM1],
      [T2, TEAM2],
    ]) {
      await q(client, "INSERT INTO tenants(id,user_id,name,type,plan_id) VALUES($1,$2,$3,'enterprise',$4)", [tenant, ids.user, `uploads ${tag} ${tenant.slice(0, 4)}`, ids.plan]);
      await q(client, 'INSERT INTO teams(id,tenant_id,name,prefix) VALUES($1,$2,$3,$4)', [team, tenant, `team ${tag}`, `U${tenant.slice(0, 3)}`.toUpperCase()]);
    }
    for (const [proj, tenant, team, key] of [
      [PROJ1, T1, TEAM1, 'UA'],
      [PROJ2, T2, TEAM2, 'UB'],
    ]) {
      await q(client, 'INSERT INTO projects(id,tenant_id,team_id,name,key,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,now())', [proj, tenant, team, `p ${tag}`, key, ids.user]);
    }
    for (const [spec, tenant, proj, key] of [
      [S1, T1, PROJ1, 'UA-1'],
      [S2, T2, PROJ2, 'UB-1'],
    ]) {
      await q(client, 'INSERT INTO specs(id,tenant_id,project_id,key,title,owner_id,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$6,$7)', [spec, tenant, proj, key, 't', ids.user, OLD]);
    }
    await q(client, 'INSERT INTO epics(id,tenant_id,project_id,key,title,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [E1, T1, PROJ1, 'UA-2', 'e', ids.user, OLD]);
    for (const [task, key] of [
      [K1, 'UA-1.1'],
      [K2, 'UA-1.2'],
      [K3, 'UA-1.3'],
    ]) {
      await q(client, 'INSERT INTO tasks(id,tenant_id,project_id,spec_id,key,title,created_by,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [task, T1, PROJ1, S1, key, 't', ids.user, OLD]);
    }
    await q(client, 'INSERT INTO spec_versions(id,spec_id,version,title,content,created_by) VALUES($1,$2,1,$3,$4,$5)', [V1, S1, 't', 'placeholder', ids.user]);
    for (const c of [C1, C2, C3]) {
      await q(client, "INSERT INTO comments(id,tenant_id,team_id,entity_type,entity_id,created_by,content,updated_at) VALUES($1,$2,$3,'spec',$4,$5,'placeholder',$6)", [c, T1, TEAM1, S1, ids.user, OLD]);
    }

    // S1: every markup context, one attachment of (spec, S1) each; rewritten in place.
    const contexts: Array<[Form, string, (u: string) => string]> = [
      ['public', '', (u) => `inline [doc](${u}) end`],
      ['public', '', (u) => `image ![alt](${u})`],
      ['public', '', (u) => `title ![alt](${u} "a title")`],
      ['public', '', (u) => `angle [a](<${u}>)`],
      ['public', '', (u) => `html <img src="${u}" alt="">`],
      ['public', '', (u) => `single <a href='${u}'>x</a>`],
      ['public', '', (u) => `[ref]: ${u}`],
      ['public', '?width=10&amp;t=1', (u) => `amp ![q](${u})`],
      ['public', '?a=b', (u) => `query ![q](${u})`],
      ['base', '', (u) => `base form ![b](${u})`],
      ['storage', '', (u) => `storage form ![s](${u})`],
      ['hml', '', (u) => `hml host ![h](${u})`],
      ['public', '', (u) => '```\n' + u + '\n```'],
    ];
    const s1Atts: Att[] = [];
    const orig: string[] = [];
    const exp: string[] = [];
    for (const [form, query, render] of contexts) {
      const a = await att(client, T1, TEAM1, 'spec', S1);
      s1Atts.push(a);
      orig.push(render(url(form, a.path) + query));
      exp.push(render(ref(a))); // the query string goes with the URL token
    }
    // the same token twice rewrites both occurrences
    orig.push(`again ${url('public', s1Atts[0].path)} and ${url('public', s1Atts[0].path)}`);
    exp.push(`again ${ref(s1Atts[0])} and ${ref(s1Atts[0])}`);
    originals.s1 = orig.join('\n');
    expected.s1 = exp.join('\n');
    await q(client, 'UPDATE specs SET content = $2 WHERE id = $1', [S1, originals.s1]);

    // spec_versions: tenant through the spec, entity ('spec', spec_id)
    const av = await att(client, T1, TEAM1, 'spec', S1);
    originals.v1 = `old version ![v](${url('public', av.path)})`;
    expected.v1 = `old version ![v](${ref(av)})`;
    await q(client, 'UPDATE spec_versions SET content = $2 WHERE id = $1', [V1, originals.v1]);

    // comments: two attachments share one path under two comments; each comment gets its own id (AC-04 SQL half)
    const sharedPath = `${T1}/comment/${uuid()}/${uuid()}.jpg`;
    sharedAttC1 = await att(client, T1, TEAM1, 'comment', C1, { path: sharedPath });
    sharedAttC2 = await att(client, T1, TEAM1, 'comment', C2, { path: sharedPath });
    originals.c1 = `c1 ![x](${url('public', sharedPath)})`;
    originals.c2 = `c2 ![x](${url('base', sharedPath)})`;
    expected.c1 = `c1 ![x](${ref(sharedAttC1)})`;
    expected.c2 = `c2 ![x](${ref(sharedAttC2)})`;
    // C3 uses a path that exists only under comment C1 (foreign entity): left
    originals.c3 = `c3 ![x](${url('public', sharedPath)}) and ![y](${url('public', (await att(client, T1, TEAM1, 'comment', C1)).path)})`;
    expected.c3 = originals.c3;
    await q(client, 'UPDATE comments SET content = $2 WHERE id = $1', [C1, originals.c1]);
    await q(client, 'UPDATE comments SET content = $2 WHERE id = $1', [C2, originals.c2]);
    await q(client, 'UPDATE comments SET content = $2 WHERE id = $1', [C3, originals.c3]);
    // C3's first token (sharedPath) has no attachment under C3 -> unmatched, left; adjust: it must stay identical.

    // epics: ambiguous (two attachments, same path, same entity) is left; the valid one is rewritten
    const ambiguousPath = `${T1}/epic/${uuid()}/${uuid()}.webp`;
    await att(client, T1, TEAM1, 'epic', E1, { path: ambiguousPath });
    await att(client, T1, TEAM1, 'epic', E1, { path: ambiguousPath });
    const ae = await att(client, T1, TEAM1, 'epic', E1, { ext: 'gif' });
    originals.e1 = `amb ${url('public', ambiguousPath)} ok ![e](${url('storage', ae.path)})`;
    expected.e1 = `amb ${url('public', ambiguousPath)} ok ![e](${ref(ae)})`;
    await q(client, 'UPDATE epics SET description = $2 WHERE id = $1', [E1, originals.e1]);

    // K1: one matched token (twice) and every left case
    const ok = await att(client, T1, TEAM1, 'task', K1);
    const noAtt = `${T1}/task/${uuid()}/${uuid()}.png`;
    const foreignTenantPath = `${T2}/task/${uuid()}/${uuid()}.png`;
    await att(client, T2, TEAM2, 'task', K1, { path: foreignTenantPath }); // exists, but under another tenant
    const pctAtt = await att(client, T1, TEAM1, 'task', K1);
    const pctPath = pctAtt.path.replace('/task/', '%2Ftask%2F');
    const dotAtt = await att(client, T1, TEAM1, 'task', K1);
    const commaAtt = await att(client, T1, TEAM1, 'task', K1);
    const otherHostAtt = await att(client, T1, TEAM1, 'task', K1);
    const shortHostAtt = await att(client, T1, TEAM1, 'task', K1);
    const left = [
      `none ${url('public', noAtt)}`,
      `foreign ${url('public', foreignTenantPath)}`,
      `pct ${url('public', pctPath)}`,
      `dot ${url('public', dotAtt.path)}.`,
      `comma ${url('public', commaAtt.path)},`,
      `host https://example.com/storage/v1/object/public/uploads/${otherHostAtt.path}`,
      `short https://abcdefghij012345678.supabase.co/storage/v1/${shortHostAtt.path}`,
    ];
    originals.k1 = `ok ${url('public', ok.path)} again ${url('storage', ok.path)}\n${left.join('\n')}`;
    expected.k1 = `ok ${ref(ok)} again ${ref(ok)}\n${left.join('\n')}`;
    await q(client, 'UPDATE tasks SET notes = $2 WHERE id = $1', [K1, originals.k1]);

    // K2: already rewritten
    const done = await att(client, T1, TEAM1, 'task', K2);
    originals.k2 = `already ![x](${ref(done)})`;
    expected.k2 = originals.k2;
    await q(client, 'UPDATE tasks SET notes = $2 WHERE id = $1', [K2, originals.k2]);

    // K3: close to the 2000 character limit before the rewrite
    const long: string[] = [];
    const longExp: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const a = await att(client, T1, TEAM1, 'task', K3);
      long.push(url('public', a.path));
      longExp.push(ref(a));
    }
    originals.k3 = long.join(' ');
    expected.k3 = longExp.join(' ');
    await q(client, 'UPDATE tasks SET notes = $2 WHERE id = $1', [K3, originals.k3]);

    // S2 (other tenant): rewritten against its own tenant
    const a2 = await att(client, T2, TEAM2, 'spec', S2);
    originals.s2 = `t2 ![x](${url('base', a2.path)})`;
    expected.s2 = `t2 ![x](${ref(a2)})`;
    await q(client, 'UPDATE specs SET content = $2 WHERE id = $1', [S2, originals.s2]);
  }

  async function cleanup() {
    await withMigrationSpecTransaction(
      pool,
      async (client) => {
        const tenants = [T1, T2];
        await q(client, `DELETE FROM ${BACKUP} WHERE tenant_id = ANY($1)`, [tenants]).catch(() => undefined);
        for (const table of ['attachments', 'comments', 'tasks', 'epics']) {
          await q(client, `DELETE FROM public.${table} WHERE tenant_id = ANY($1)`, [tenants]);
        }
        await q(client, 'DELETE FROM spec_versions WHERE spec_id = ANY($1)', [[S1, S2]]);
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
    await withMigrationSpecTransaction(pool, seedFixtures, { commit: true });
    firstNotices = await runNoTransactionFile(pool, sqlOf(POST), NOTICE_PREFIX);
  }, 120_000);

  afterAll(async () => {
    if (pool) {
      await cleanup().catch(() => undefined);
      await pool.end();
    }
  }, 60_000);

  const withinRolledBack = (body: (client: PoolClient) => Promise<void>) =>
    withMigrationSpecTransaction(pool, async (client) => {
      await client.query('CREATE SCHEMA IF NOT EXISTS allye_ops');
      await body(client);
    });

  it('AC-02: replaces the URL token in every markup context and keeps the surrounding markup', async () => {
    await withinRolledBack(async (client) => {
      expect(await current(client, 'specs', S1)).toBe(expected.s1);
      expect(await current(client, 'spec_versions', V1)).toBe(expected.v1);
      expect(await current(client, 'epics', E1)).toBe(expected.e1);
      expect(await current(client, 'specs', S2)).toBe(expected.s2);
      // sanity: the fixture really contains the three allowed forms, an &amp; query and a fence
      expect(originals.s1).toContain('/storage/v1/object/public/uploads/');
      expect(originals.s1).toContain('&amp;');
      expect(originals.s1).toContain('storage://uploads/');
      expect(originals.s1).toContain('```');
      expect(expected.s1).not.toMatch(/supabase\.co|storage:\/\//);
    });
  });

  it('AC-02 / D-33: each comment is rewritten to the id of its own entity attachment when two share a path', async () => {
    await withinRolledBack(async (client) => {
      expect(sharedAttC1.path).toBe(sharedAttC2.path);
      expect(await current(client, 'comments', C1)).toBe(expected.c1);
      expect(await current(client, 'comments', C2)).toBe(expected.c2);
      expect(expected.c1).not.toBe(expected.c2);
    });
  });

  it('AC-03: leaves non-allowed hosts, foreign tenants, percent-encoded, malformed, missing, foreign-entity and ambiguous tokens, and reports counts', async () => {
    await withinRolledBack(async (client) => {
      expect(await current(client, 'tasks', K1)).toBe(expected.k1);
      expect(await current(client, 'comments', C3)).toBe(originals.c3);
      expect(await current(client, 'epics', E1)).toBe(expected.e1); // ambiguous left, valid rewritten
    });
    const line = (name: string) => firstNotices.filter((n) => n.includes(` ${name}:`)).join('\n');
    expect(line('tasks.notes')).toMatch(
      /candidate rows \d+, rows changed 2, tokens rewritten 12, left: non-allowed host 2, foreign tenant 1, percent-encoded 1, malformed 2, no own-entity attachment 1, ambiguous 0/,
    );
    expect(line('epics.description')).toMatch(/rows changed 1, tokens rewritten 1, left: .*ambiguous 1/);
    expect(line('comments.content')).toMatch(/rows changed 2, tokens rewritten 2, left: .*no own-entity attachment [1-9]/);
  });

  it('AC-05: a row already holding /api/storage/<uuid> is not a candidate and keeps its text and updated_at', async () => {
    await withinRolledBack(async (client) => {
      expect(await current(client, 'tasks', K2)).toBe(originals.k2);
      expect((await row(client, 'SELECT updated_at FROM tasks WHERE id = $1', K2)).updated_at).toEqual(OLD);
      const { rows } = await q(client, `SELECT 1 FROM ${BACKUP} WHERE row_id = $1`, [K2]);
      expect(rows).toHaveLength(0);
    });
  });

  it('AC-05: tasks.notes still fits 2000 characters and is shorter after the rewrite', async () => {
    await withinRolledBack(async (client) => {
      const after = await current(client, 'tasks', K3);
      expect(originals.k3.length).toBeGreaterThan(1500);
      expect(originals.k3.length).toBeLessThanOrEqual(2000);
      expect(after).toBe(expected.k3);
      expect(after.length).toBeLessThan(originals.k3.length);
      expect(after.length).toBeLessThanOrEqual(2000);
    });
  });

  it('D-31: updated_at is not bumped on any rewritten row', async () => {
    await withinRolledBack(async (client) => {
      for (const [table, id] of [
        ['specs', S1],
        ['epics', E1],
        ['tasks', K1],
        ['comments', C1],
      ] as const) {
        expect((await row(client, `SELECT updated_at FROM ${table} WHERE id = $1`, id)).updated_at).toEqual(OLD);
      }
    });
  });

  it('AC-01: every changed row is backed up first with tenant, original text and the hash of the rewritten text; unchanged rows are not', async () => {
    await withinRolledBack(async (client) => {
      const { rows } = await q(client, `SELECT source_table, row_id, column_name, tenant_id, original, rewritten_sha256 FROM ${BACKUP} WHERE tenant_id = ANY($1) ORDER BY source_table, row_id`, [[T1, T2]]);
      const want = [
        ['comments', C1, 'content', T1, originals.c1, expected.c1],
        ['comments', C2, 'content', T1, originals.c2, expected.c2],
        ['epics', E1, 'description', T1, originals.e1, expected.e1],
        ['spec_versions', V1, 'content', T1, originals.v1, expected.v1],
        ['specs', S1, 'content', T1, originals.s1, expected.s1],
        ['specs', S2, 'content', T2, originals.s2, expected.s2],
        ['tasks', K1, 'notes', T1, originals.k1, expected.k1],
        ['tasks', K3, 'notes', T1, originals.k3, expected.k3],
      ].map(([source_table, row_id, column_name, tenant_id, original, rewritten]) => ({
        source_table,
        row_id,
        column_name,
        tenant_id,
        original,
        rewritten_sha256: sha(rewritten as string),
      }));
      const key = (r: { source_table: string; row_id: string }) => `${r.source_table}/${r.row_id}`;
      expect([...rows].sort((a, b) => key(a).localeCompare(key(b)))).toEqual([...want].sort((a, b) => key(a).localeCompare(key(b))));
    });
  });

  it('AC-05 / BR-05: a second run changes nothing (rows, updated_at, backup) and rewrites zero tokens', async () => {
    let before: Record<string, unknown> = {};
    await withinRolledBack(async (client) => {
      before = await snapshot(client);
    });
    const notices = await runNoTransactionFile(pool, sqlOf(POST), NOTICE_PREFIX);
    await withinRolledBack(async (client) => {
      expect(await snapshot(client)).toEqual(before);
    });
    const summaries = notices.filter((n) => /candidate rows/.test(n));
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.every((n) => /rows changed 0, tokens rewritten 0/.test(n))).toBe(true);
  });

  it('NFR-01: more candidate rows than one batch are all rewritten, keyset by primary key (resumable)', async () => {
    const extra = Array.from({ length: 205 }, () => uuid()).sort();
    const atts: Att[] = [];
    await withMigrationSpecTransaction(
      pool,
      async (client) => {
        for (const id of extra) {
          const a = await att(client, T1, TEAM1, 'comment', id);
          atts.push(a);
          await q(client, "INSERT INTO comments(id,tenant_id,team_id,entity_type,entity_id,created_by,content,updated_at) VALUES($1,$2,$3,'spec',$4,$5,$6,now())", [id, T1, TEAM1, S1, ids.user, `x ${url('base', a.path)}`]);
        }
      },
      { commit: true },
    );
    const refOf = new Map(extra.map((id, i) => [id, ref(atts[i])]));
    const notices = await runNoTransactionFile(pool, sqlOf(POST), NOTICE_PREFIX);
    await withinRolledBack(async (client) => {
      const { rows } = await q(client, 'SELECT id, content FROM comments WHERE id = ANY($1) ORDER BY id', [extra]);
      expect(rows.map((r) => [r.id, r.content])).toEqual(rows.map((r) => [r.id, `x ${refOf.get(r.id)}`]));
      expect(rows).toHaveLength(205);
      const { rows: saved } = await q(client, `SELECT count(*)::int AS n FROM ${BACKUP} WHERE row_id = ANY($1)`, [extra]);
      expect(saved[0].n).toBe(205);
    });
    expect(notices.some((n) => /comments\.content: .*rows changed 205/.test(n))).toBe(true);
    await withMigrationSpecTransaction(
      pool,
      async (client) => {
        await q(client, `DELETE FROM ${BACKUP} WHERE row_id = ANY($1)`, [extra]);
        await q(client, 'DELETE FROM comments WHERE id = ANY($1)', [extra]);
        await q(client, 'DELETE FROM attachments WHERE entity_id = ANY($1)', [extra]);
      },
      { commit: true },
    );
  }, 120_000);

  it('AC-06: down.sql restores rows not edited since, skips and lists the edited ones, and keeps the backup table', async () => {
    await withinRolledBack(async (client) => {
      await q(client, "UPDATE specs SET content = content || ' edited later' WHERE id = $1", [S1]);
      const seen: string[] = [];
      const listener = (msg: { message?: string }) => {
        if (msg.message?.startsWith(NOTICE_PREFIX)) seen.push(msg.message);
      };
      client.on('notice', listener);
      try {
        await client.query(sqlOf(DOWN));
      } finally {
        client.removeListener('notice', listener);
      }
      expect(await current(client, 'comments', C1)).toBe(originals.c1);
      expect(await current(client, 'comments', C2)).toBe(originals.c2);
      expect(await current(client, 'epics', E1)).toBe(originals.e1);
      expect(await current(client, 'spec_versions', V1)).toBe(originals.v1);
      expect(await current(client, 'tasks', K1)).toBe(originals.k1);
      expect(await current(client, 'tasks', K3)).toBe(originals.k3);
      expect(await current(client, 'specs', S2)).toBe(originals.s2);
      expect(await current(client, 'specs', S1)).toBe(`${expected.s1} edited later`);
      expect(seen.some((n) => n.includes(`specs.content row ${S1} edited since the rewrite, not restored`))).toBe(true);
      expect((await q(client, `SELECT to_regclass('${BACKUP}') AS t`)).rows[0].t).not.toBeNull();
      expect((await row(client, 'SELECT updated_at FROM tasks WHERE id = $1', K1)).updated_at).toEqual(OLD);
    });
  });

  it('AC-06: down.sql is a no-op when the backup table is missing', async () => {
    await withinRolledBack(async (client) => {
      await client.query(`DROP TABLE ${BACKUP}`);
      await client.query(sqlOf(DOWN));
      expect(await current(client, 'tasks', K1)).toBe(expected.k1);
    });
  });

  it('AC-01 / D-30: the backup table has RLS and no policies and no privileges for PUBLIC, anon, authenticated, service_role or any other grantee', async () => {
    await withinRolledBack(async (client) => {
      for (const role of ['anon', 'authenticated', 'service_role', EXTRA_ROLE]) {
        await client.query(
          `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE ${role} NOLOGIN; END IF; END $$`,
        );
      }
      await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA allye_ops GRANT ALL ON TABLES TO PUBLIC, anon, authenticated, service_role');
      await client.query(`ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO ${EXTRA_ROLE}`);
      await client.query(`DROP TABLE ${BACKUP}`);

      // Only the statements before the batch loop: the loop COMMITs and cannot run inside this rolled-back transaction.
      const statements = splitStatements(sqlOf(POST)) as string[];
      const setup = statements.slice(0, statements.findIndex((s) => s.includes('pg_temp.uploads_rewrite_text')));
      expect(setup.length).toBeGreaterThan(3);
      const apply = async () => {
        for (const statement of setup) await client.query(statement);
      };
      const grants = async () => {
        const { rows: table } = await client.query(
          `SELECT x.grantee FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x WHERE c.oid = '${BACKUP}'::regclass AND x.grantee <> c.relowner`,
        );
        const { rows: columns } = await client.query(
          `SELECT a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid CROSS JOIN LATERAL aclexplode(a.attacl) x
            WHERE a.attrelid = '${BACKUP}'::regclass AND a.attnum > 0 AND x.grantee <> c.relowner`,
        );
        return { table, columns };
      };

      await apply();
      expect(await grants()).toEqual({ table: [], columns: [] });
      for (const role of ['anon', 'authenticated', 'service_role', EXTRA_ROLE]) {
        const { rows } = await client.query(
          `SELECT has_table_privilege($1, '${BACKUP}', 'SELECT') AS can, has_any_column_privilege($1, '${BACKUP}', 'SELECT') AS col`,
          [role],
        );
        expect(rows[0]).toEqual({ can: false, col: false });
      }
      const { rows: rls } = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid = '${BACKUP}'::regclass`);
      expect(rls[0].relrowsecurity).toBe(true);
      const { rows: policies } = await client.query("SELECT 1 FROM pg_policies WHERE schemaname = 'allye_ops' AND tablename = 'uploads_private_content_backup'");
      expect(policies).toHaveLength(0);

      // Column grants added later are revoked by a re-run.
      await client.query(`GRANT SELECT (original) ON ${BACKUP} TO PUBLIC`);
      await client.query(`GRANT SELECT (row_id) ON ${BACKUP} TO ${EXTRA_ROLE}`);
      await apply();
      expect(await grants()).toEqual({ table: [], columns: [] });
    });
  });
});
