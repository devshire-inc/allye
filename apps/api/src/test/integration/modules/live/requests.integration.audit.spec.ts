import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import {
  applyDbObjects,
  cleanupLiveSeeds,
  createAgentRunsSeedTracker,
  createNode,
  describeDb,
  hex64,
  insertRequest,
  seedOwner,
  testDatabaseUrl,
  type AgentRunsSeedTracker,
  type Owner,
  type RequestsNode,
} from './live-requests-db.harness.js';

/**
 * ALY-268.10 AC-12, BR-04, AC-16, D-13 on the REAL migration as applied by the CI-style harness (prisma db push plus
 * agent-runs-apply.cjs): the audit trigger, the security-definer retention function and the revokes. Raw `pg` sessions are used
 * where the SQLSTATE and the exact transaction matter. The test database user is the table owner (a superuser), so the privilege
 * proofs run as a throwaway low-privilege role that exists only for this suite. Skipped locally without OAUTH_DATABASE_URL, failed
 * in CI without it; a skipped run is never evidence.
 */
describeDb('ALY-268.10 audit protection and retention function on PostgreSQL (CI-only)', () => {
  let node: RequestsNode;
  let tracker: AgentRunsSeedTracker;
  let client: Client;
  const lowRole = `ly10_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

  beforeAll(async () => {
    await applyDbObjects();
    node = await createNode();
    client = new Client({ connectionString: testDatabaseUrl() });
    await client.connect();
    await client.query(`CREATE ROLE ${lowRole} NOLOGIN`);
    await client.query(`GRANT SELECT, INSERT ON public.live_request_audit, public.live_requests TO ${lowRole}`);
  }, 180_000);
  beforeEach(() => {
    tracker = createAgentRunsSeedTracker();
  });
  afterEach(async () => {
    await cleanupLiveSeeds(node.prisma, tracker);
  });
  afterAll(async () => {
    if (client) {
      await client.query(`DROP OWNED BY ${lowRole}`).catch(() => undefined);
      await client.query(`DROP ROLE IF EXISTS ${lowRole}`).catch(() => undefined);
      await client.end().catch(() => undefined);
    }
    await node?.close();
  });

  /** Three audit rows (seq 1..3) of one request of a fresh run. */
  async function seedAudited(): Promise<{ owner: Owner; requestId: string }> {
    const owner = await seedOwner(node.prisma, tracker);
    const request = await insertRequest(node, owner);
    for (const event of ['opened', 'answered', 'delivered'] as const) {
      await node.repository.appendAudit({
        id: randomUUID(),
        tenantId: owner.user.tenantId,
        requestId: request.id,
        runId: owner.run.id,
        event,
        actorKind: 'system',
        actorUserId: null,
        clientKind: null,
        device: null,
        latencyMs: null,
        tool: 'Bash',
        risk: 'normal',
        inputHash: request.hash,
        phraseHash: null,
        decisionSummary: null,
        credentialId: null,
      });
    }
    return { owner, requestId: request.id };
  }

  const auditSeqs = async (runId: string) =>
    (await node.prisma.$queryRaw<Array<{ seq: number }>>`SELECT seq FROM live_request_audit WHERE run_id = ${runId} ORDER BY seq`).map((r) => r.seq);

  /** Runs `statements` in one transaction, always rolled back; resolves with the error of the last one (or null). */
  async function inRolledBackTx(statements: string[]): Promise<{ code?: string; message: string } | null> {
    await client.query('BEGIN');
    try {
      for (const statement of statements) await client.query(statement);
      return null;
    } catch (error) {
      return error as { code?: string; message: string };
    } finally {
      await client.query('ROLLBACK');
    }
  }

  it('the audit rows carry the per-run sequence 1, 2, 3 in order', async () => {
    const { owner } = await seedAudited();
    expect(await auditSeqs(owner.run.id)).toEqual([1, 2, 3]);
  });

  describe('as the application (table owner): the trigger is the guard', () => {
    it('a direct UPDATE is refused with 42501 and the row is unchanged', async () => {
      const { owner } = await seedAudited();
      const error = await inRolledBackTx([`UPDATE live_request_audit SET tool = 'Tampered' WHERE run_id = '${owner.run.id}'`]);
      expect(error).toMatchObject({ code: '42501', message: expect.stringContaining('append-only') });
      const tools = await node.prisma.$queryRaw<Array<{ tool: string }>>`SELECT DISTINCT tool FROM live_request_audit WHERE run_id = ${owner.run.id}`;
      expect(tools).toEqual([{ tool: 'Bash' }]);
    });

    it('a direct DELETE is refused with 42501 and every row stays', async () => {
      const { owner } = await seedAudited();
      const error = await inRolledBackTx([`DELETE FROM live_request_audit WHERE run_id = '${owner.run.id}'`]);
      expect(error).toMatchObject({ code: '42501', message: expect.stringContaining('append-only') });
      expect(await auditSeqs(owner.run.id)).toEqual([1, 2, 3]);
    });

    it('TRUNCATE is refused (also with CASCADE) and every row stays', async () => {
      const { owner } = await seedAudited();
      expect(await inRolledBackTx(['TRUNCATE live_request_audit'])).toMatchObject({ code: '42501', message: expect.stringContaining('TRUNCATE') });
      expect(await inRolledBackTx(['TRUNCATE live_request_audit CASCADE'])).toMatchObject({ code: '42501' });
      expect(await auditSeqs(owner.run.id)).toEqual([1, 2, 3]);
    });

    it('INSERT ... ON CONFLICT DO UPDATE on the (run, seq) key is refused and does not overwrite the row', async () => {
      const { owner, requestId } = await seedAudited();
      const error = await inRolledBackTx([
        `INSERT INTO live_request_audit (id, tenant_id, request_id, run_id, seq, event, actor_kind, tool, risk, input_hash)
         VALUES ('${randomUUID()}', '${owner.user.tenantId}', '${requestId}', '${owner.run.id}', 1, 'opened', 'system', 'Overwritten', 'normal', '${hex64()}')
         ON CONFLICT (run_id, seq) DO UPDATE SET tool = EXCLUDED.tool`,
      ]);
      expect(error).toMatchObject({ code: '42501', message: expect.stringContaining('append-only') });
      const tools = await node.prisma.$queryRaw<Array<{ tool: string }>>`SELECT DISTINCT tool FROM live_request_audit WHERE run_id = ${owner.run.id}`;
      expect(tools).toEqual([{ tool: 'Bash' }]);
    });

    it('the (run, seq) key is unique: a plain INSERT of an existing seq fails with 23505', async () => {
      const { owner, requestId } = await seedAudited();
      const error = await inRolledBackTx([
        `INSERT INTO live_request_audit (id, tenant_id, request_id, run_id, seq, event, actor_kind, tool, risk, input_hash)
         VALUES ('${randomUUID()}', '${owner.user.tenantId}', '${requestId}', '${owner.run.id}', 2, 'opened', 'system', 'Dup', 'normal', '${hex64()}')`,
      ]);
      expect(error).toMatchObject({ code: '23505' });
    });
  });

  describe('the retention function', () => {
    it('deletes the audit rows and the requests of that run only, and returns the audit rows it deleted', async () => {
      const first = await seedAudited();
      const second = await seedAudited();
      const deleted = await node.prisma.$queryRaw<Array<{ n: number }>>`SELECT public.live_requests_retention_delete_run(${first.owner.run.id}) AS n`;
      expect(deleted[0].n).toBe(3);
      expect(await auditSeqs(first.owner.run.id)).toEqual([]);
      expect(await node.repository.findById(first.owner.user.tenantId, first.requestId)).toBeNull();
      expect(await auditSeqs(second.owner.run.id)).toEqual([1, 2, 3]);
      expect(await node.repository.findById(second.owner.user.tenantId, second.requestId)).not.toBeNull();
      const again = await node.prisma.$queryRaw<Array<{ n: number }>>`SELECT public.live_requests_retention_delete_run(${first.owner.run.id}) AS n`;
      expect(again[0].n).toBe(0);
    });

    it('switches the setting off again before it returns: the rest of the transaction cannot delete another run', async () => {
      const first = await seedAudited();
      const second = await seedAudited();
      await client.query('BEGIN');
      try {
        await client.query('SELECT public.live_requests_retention_delete_run($1)', [first.owner.run.id]);
        const setting = await client.query(`SELECT current_setting('allye.live_requests_retention', true) AS v`);
        expect(setting.rows[0].v).toBe('off');
        await expect(client.query('DELETE FROM live_request_audit WHERE run_id = $1', [second.owner.run.id])).rejects.toMatchObject({ code: '42501' });
      } finally {
        await client.query('ROLLBACK');
      }
      expect(await auditSeqs(second.owner.run.id)).toEqual([1, 2, 3]);
    });

    it('a bare run delete cascades the requests but leaves the audit rows (no foreign key); the function still clears them by run id', async () => {
      const { owner, requestId } = await seedAudited();
      await node.prisma.agentRun.delete({ where: { id: owner.run.id } });
      expect(await node.repository.findById(owner.user.tenantId, requestId)).toBeNull();
      expect(await auditSeqs(owner.run.id)).toEqual([1, 2, 3]);
      const cleared = await node.prisma.$queryRaw<Array<{ n: number }>>`SELECT public.live_requests_retention_delete_run(${owner.run.id}) AS n`;
      expect(cleared[0].n).toBe(3);
      expect(await auditSeqs(owner.run.id)).toEqual([]);
    });

    it('the repository path (retentionDeleteRun) is the same function', async () => {
      const { owner } = await seedAudited();
      expect(await node.repository.retentionDeleteRun(owner.run.id)).toBe(3);
      expect(await auditSeqs(owner.run.id)).toEqual([]);
    });
  });

  describe('a deleted middle row is detectable', () => {
    it('the sequence shows a gap (seq 2 missing between 1 and 3); the tamper is rolled back', async () => {
      const { owner } = await seedAudited();
      await client.query('BEGIN');
      try {
        // what a holder of the table owner role could do by setting the transaction-local switch itself: the gap is the evidence
        await client.query(`SELECT set_config('allye.live_requests_retention', 'on', true)`);
        await client.query('DELETE FROM live_request_audit WHERE run_id = $1 AND seq = 2', [owner.run.id]);
        const gaps = await client.query(
          `SELECT g AS missing FROM generate_series(1, (SELECT max(seq) FROM live_request_audit WHERE run_id = $1)) AS g
            WHERE NOT EXISTS (SELECT 1 FROM live_request_audit a WHERE a.run_id = $1 AND a.seq = g)`,
          [owner.run.id],
        );
        expect(gaps.rows).toEqual([{ missing: 2 }]);
      } finally {
        await client.query('ROLLBACK');
      }
      expect(await auditSeqs(owner.run.id)).toEqual([1, 2, 3]);
    });
  });

  describe('as a low-privilege role (not the table owner)', () => {
    const asRole = (statements: string[], spoof = false) =>
      inRolledBackTx([`SET LOCAL ROLE ${lowRole}`, ...(spoof ? [`SET LOCAL allye.live_requests_retention = 'on'`] : []), ...statements]);

    it('cannot DELETE or UPDATE the audit table, even after setting the retention switch itself (the GUC cannot be spoofed into a delete)', async () => {
      const { owner } = await seedAudited();
      const sql = `DELETE FROM live_request_audit WHERE run_id = '${owner.run.id}'`;
      expect(await asRole([sql])).toMatchObject({ code: '42501', message: expect.stringContaining('permission denied') });
      expect(await asRole([sql], true)).toMatchObject({ code: '42501', message: expect.stringContaining('permission denied') });
      expect(await asRole([`UPDATE live_request_audit SET tool = 'x' WHERE run_id = '${owner.run.id}'`], true)).toMatchObject({ code: '42501' });
      expect(await auditSeqs(owner.run.id)).toEqual([1, 2, 3]);
    });

    it('cannot TRUNCATE the audit table', async () => {
      const { owner } = await seedAudited();
      expect(await asRole(['TRUNCATE live_request_audit'], true)).toMatchObject({ code: '42501', message: expect.stringContaining('permission denied') });
      expect(await auditSeqs(owner.run.id)).toEqual([1, 2, 3]);
    });

    it('cannot call the retention function (EXECUTE is revoked from PUBLIC)', async () => {
      const { owner } = await seedAudited();
      expect(await asRole([`SELECT public.live_requests_retention_delete_run('${owner.run.id}')`])).toMatchObject({
        code: '42501',
        message: expect.stringContaining('permission denied for function'),
      });
      expect(await asRole([`SELECT public.live_request_audit_guard()`])).toMatchObject({ code: '42501' });
      expect(await auditSeqs(owner.run.id)).toEqual([1, 2, 3]);
    });

    it('with the table grants it was given it still sees no row and cannot insert: row level security without a policy closes the door', async () => {
      const { owner, requestId } = await seedAudited();
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE ${lowRole}`);
        const visible = await client.query('SELECT count(*)::int AS n FROM live_request_audit');
        expect(visible.rows[0].n).toBe(0);
        await expect(
          client.query(
            `INSERT INTO live_request_audit (id, tenant_id, request_id, run_id, seq, event, actor_kind, tool, risk, input_hash)
             VALUES ($1, $2, $3, $4, 4, 'terminal', 'system', 'Bash', 'normal', $5)`,
            [randomUUID(), owner.user.tenantId, requestId, owner.run.id, hex64()],
          ),
        ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('row-level security') });
      } finally {
        await client.query('ROLLBACK');
      }
    });
  });

  describe('privileges and row level security in the catalog', () => {
    it('PUBLIC has no DELETE or TRUNCATE on the audit table and no EXECUTE on either function; anon, authenticated and service_role hold nothing', async () => {
      const probe = await client.query(
        `SELECT has_table_privilege('public', 'public.live_request_audit', 'DELETE') AS pub_delete,
                has_table_privilege('public', 'public.live_request_audit', 'TRUNCATE') AS pub_truncate,
                has_function_privilege('public', 'public.live_requests_retention_delete_run(text)', 'EXECUTE') AS pub_retention,
                has_function_privilege('public', 'public.live_request_audit_guard()', 'EXECUTE') AS pub_guard`,
      );
      expect(probe.rows[0]).toEqual({ pub_delete: false, pub_truncate: false, pub_retention: false, pub_guard: false });
      const roles = await client.query(`SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')`);
      for (const { rolname } of roles.rows as Array<{ rolname: string }>) {
        const held = await client.query(
          `SELECT has_table_privilege($1, 'public.live_request_audit', 'DELETE, TRUNCATE') AS audit_delete,
                  has_function_privilege($1, 'public.live_requests_retention_delete_run(text)', 'EXECUTE') AS retention,
                  has_table_privilege($1, 'public.live_requests', 'SELECT, INSERT, UPDATE, DELETE') AS requests,
                  has_table_privilege($1, 'public.live_push_subscriptions', 'SELECT, INSERT, UPDATE, DELETE') AS push`,
          [rolname],
        );
        expect({ rolname, ...held.rows[0] }).toEqual({ rolname, audit_delete: false, retention: false, requests: false, push: false });
      }
    });

    it('the three tables have row level security enabled, and the retention function is SECURITY DEFINER with a pinned search_path', async () => {
      const tables = await client.query(
        `SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('live_requests', 'live_request_audit', 'live_push_subscriptions') AND relkind = 'r' ORDER BY relname`,
      );
      expect(tables.rows).toEqual([
        { relname: 'live_push_subscriptions', relrowsecurity: true },
        { relname: 'live_request_audit', relrowsecurity: true },
        { relname: 'live_requests', relrowsecurity: true },
      ]);
      const fn = await client.query(
        `SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'live_requests_retention_delete_run' AND pronamespace = 'public'::regnamespace`,
      );
      expect(fn.rows).toHaveLength(1);
      expect(fn.rows[0].prosecdef).toBe(true);
      expect(fn.rows[0].proconfig).toEqual(['search_path=pg_catalog, public']);
      const triggers = await client.query(
        `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.live_request_audit'::regclass AND NOT tgisinternal ORDER BY tgname`,
      );
      expect(triggers.rows.map((r: { tgname: string }) => r.tgname)).toEqual(['live_request_audit_delete_guard', 'live_request_audit_no_truncate', 'live_request_audit_no_update']);
    });

    it('the applied objects are stable: a second apply changes nothing (idempotent harness)', async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { applyAgentRuns } = require('../../agent-runs/agent-runs-apply.cjs') as { applyAgentRuns(): Promise<{ present: boolean; changed: number; error?: string }> };
      expect(await applyAgentRuns()).toMatchObject({ present: true, changed: 0 });
    });
  });
});
