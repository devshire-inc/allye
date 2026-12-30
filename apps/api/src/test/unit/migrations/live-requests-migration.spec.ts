import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const { discover } = require('../../../../scripts/db/lib/discover.cjs');
const apply = require('../../integration/agent-runs/agent-runs-apply.cjs');

/**
 * ALY-268.1 (AC-12, AC-16, BR-04, D-07, D-13): db/migrations/202610301200_live_requests read as text, with no database.
 * The trigger, function and privilege behaviour is proven against a real database (verify.sql probe, integration task).
 */
const MIGRATIONS = join(__dirname, '..', '..', '..', '..', 'db', 'migrations');
const ID = '202610301200_live_requests';
const PREVIOUS = '202610291200_live_fixes';
const TABLES = ['live_requests', 'live_request_audit', 'live_push_subscriptions'];
const read = (file: string) => readFileSync(join(MIGRATIONS, ID, file), 'utf8');
const code = (file: string) =>
  read(file)
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

describe('db/migrations 202610301200_live_requests (ALY-268.1)', () => {
  it('sorts after the previous folder and is one pre file with verify.sql, down.sql and a README', () => {
    const folders = discover(MIGRATIONS) as Array<{ id: string; steps: Array<{ fileName: string; phase: string }>; verify: string | null; down: string | null }>;
    const ids = folders.map((folder) => folder.id);
    expect(ID > PREVIOUS).toBe(true);
    expect(ids.indexOf(ID)).toBeGreaterThan(ids.indexOf(PREVIOUS));
    // later folders may follow (ALY-289.1 adds live_request_options): membership and ordering, not "newest"
    expect(ids).toContain(ID);
    const folder = folders.find((candidate) => candidate.id === ID);
    expect(folder?.steps.map((step) => [step.fileName, step.phase])).toEqual([['00_schema.sql', 'pre']]);
    expect(folder?.verify).not.toBeNull();
    expect(folder?.down).not.toBeNull();
    expect(existsSync(join(MIGRATIONS, ID, 'README.md'))).toBe(true);
  });

  describe('00_schema.sql', () => {
    const sql = code('00_schema.sql');

    it('is additive: no DROP TABLE/COLUMN, no ALTER of an existing table, no data change', () => {
      expect(sql).not.toMatch(/\bDROP\s+(TABLE|COLUMN|INDEX|CONSTRAINT)\b/i);
      expect(sql).not.toMatch(/ALTER TABLE public\."(?!live_)\w+"/);
      expect(sql).not.toMatch(/\bINSERT\b|\bUPDATE\b\s+public|\bTRUNCATE\s+TABLE/i);
      expect(sql).not.toMatch(/ALTER TYPE|CREATE EXTENSION/i);
    });

    it('guards its preconditions and refuses to run on drift', () => {
      expect(sql).toMatch(/to_regclass\('public\.agent_runs'\) IS NULL/);
      expect(sql).toMatch(/relname IN \('live_requests', 'live_request_audit', 'live_push_subscriptions'\)/);
      expect(sql).toMatch(/to_regprocedure\('public\.live_requests_retention_delete_run\(text\)'\) IS NOT NULL/);
    });

    it.each(TABLES)('creates %s with id TEXT and no DB default on the id', (table) => {
      expect(sql).toMatch(new RegExp(`CREATE TABLE public\\."${table}" \\(\\s+"id" TEXT NOT NULL,`));
    });

    it('has the columns of the spec Data section (plus tenant_id, nonce_failures and seq)', () => {
      for (const column of ['tenant_id', 'run_id', 'user_id', 'credential_id', 'kind', 'tu', 'h', 'hash', 'risk', 'tool', 'phrase', 'questions', 'state', 'answerable', 'decision', 'nonce_failures', 'expires_at', 'created_at', 'resolved_at', 'delivered_at', 'pushed_at']) {
        expect(sql).toMatch(new RegExp(`CREATE TABLE public\\."live_requests" \\([\\s\\S]*?"${column}" `));
      }
      for (const column of ['request_id', 'run_id', 'seq', 'event', 'actor_kind', 'actor_user_id', 'client_kind', 'device', 'latency_ms', 'tool', 'risk', 'input_hash', 'phrase_hash', 'decision_summary', 'credential_id', 'at']) {
        expect(sql).toMatch(new RegExp(`CREATE TABLE public\\."live_request_audit" \\([\\s\\S]*?"${column}" `));
      }
      for (const column of ['user_id', 'endpoint', 'keys', 'created_at', 'last_ok_at']) {
        expect(sql).toMatch(new RegExp(`CREATE TABLE public\\."live_push_subscriptions" \\([\\s\\S]*?"${column}" `));
      }
      expect(sql).toMatch(/"questions" JSONB,/);
      expect(sql).toMatch(/"decision" JSONB,/);
      expect(sql).toMatch(/"device" VARCHAR\(100\)/);
    });

    it('has no nonce column and no foreign key on the audit table', () => {
      expect(sql).not.toMatch(/"nonce" /);
      expect(sql).not.toMatch(/"live_request_audit"[^;]*FOREIGN KEY/);
      expect(sql).not.toMatch(/ALTER TABLE public\."live_request_audit" ADD CONSTRAINT "\w+" FOREIGN KEY/);
      expect(sql).toMatch(/CREATE UNIQUE INDEX "live_request_audit_run_id_seq_key" ON public\."live_request_audit"\("run_id", "seq"\)/);
    });

    it('indexes (run_id, state) and expires_at, and cascades requests from the run', () => {
      expect(sql).toMatch(/CREATE INDEX "live_requests_run_id_state_idx" ON public\."live_requests"\("run_id", "state"\)/);
      expect(sql).toMatch(/CREATE INDEX "live_requests_expires_at_idx" ON public\."live_requests"\("expires_at"\)/);
      expect(sql).toMatch(/"live_requests_run_id_fkey" FOREIGN KEY \("run_id"\) REFERENCES public\."agent_runs"\("id"\) ON DELETE CASCADE ON UPDATE CASCADE/);
    });

    it('has the partial stale-text index with the predicate the sweeper backstops use', () => {
      expect(sql).toContain(
        `CREATE INDEX "live_requests_stale_text_idx" ON public."live_requests"("created_at")\n  WHERE "phrase" IS NOT NULL OR "questions" IS NOT NULL OR jsonb_exists("decision", 'message') OR "decision"::text LIKE '%"other"%';`,
      );
      expect(read('verify.sql')).toContain("'live_requests_stale_text_idx'");
    });

    it('pins the state, kind, risk and event vocabularies', () => {
      expect(sql).toMatch(/"live_requests_state_check" CHECK \(\s*"state" IN \('pending', 'answered', 'delivered', 'undelivered', 'terminal', 'expired'\)/);
      expect(sql).toMatch(/"live_requests_kind_check" CHECK \("kind" IN \('question', 'permission'\)\)/);
      expect(sql).toMatch(/"live_requests_risk_check" CHECK \("risk" IN \('normal', 'high'\)\)/);
      expect(sql).toMatch(/"live_request_audit_event_check" CHECK \(\s*"event" IN \('opened', 'answered', 'delivered', 'undelivered', 'terminal', 'expired'\)/);
    });

    it('rejects UPDATE and TRUNCATE always and DELETE unless the transaction-local setting is on', () => {
      expect(sql).toMatch(/CREATE TRIGGER "live_request_audit_no_update" BEFORE UPDATE ON public\."live_request_audit"\s+FOR EACH ROW/);
      expect(sql).toMatch(/CREATE TRIGGER "live_request_audit_delete_guard" BEFORE DELETE ON public\."live_request_audit"\s+FOR EACH ROW/);
      expect(sql).toMatch(/CREATE TRIGGER "live_request_audit_no_truncate" BEFORE TRUNCATE ON public\."live_request_audit"\s+FOR EACH STATEMENT/);
      expect(sql).toMatch(/current_setting\('allye\.live_requests_retention', true\), ''\) = 'on'/);
      const guard = /CREATE OR REPLACE FUNCTION public\.live_request_audit_guard\(\)[\s\S]*?\$fn\$;/.exec(sql)?.[0] ?? '';
      expect(guard).not.toMatch(/SECURITY DEFINER/);
      expect(guard).toMatch(/SET search_path/);
      expect(guard.match(/RAISE EXCEPTION/g)).toHaveLength(2);
    });

    it('defines the retention function as SECURITY DEFINER with a pinned search_path, switching the setting on only around the audit DELETE', () => {
      const fn = /CREATE OR REPLACE FUNCTION public\.live_requests_retention_delete_run\(p_run_id text\)[\s\S]*?\$fn\$;/.exec(sql)?.[0] ?? '';
      expect(fn).toMatch(/SECURITY DEFINER/);
      expect(fn).toMatch(/SET search_path = pg_catalog, public/);
      expect(fn).toMatch(/RETURNS integer/);
      const on = fn.indexOf("set_config('allye.live_requests_retention', 'on', true)");
      const del = fn.indexOf('DELETE FROM public.live_request_audit WHERE run_id = p_run_id');
      const off = fn.indexOf("set_config('allye.live_requests_retention', 'off', true)");
      const requests = fn.indexOf('DELETE FROM public.live_requests WHERE run_id = p_run_id');
      expect(on).toBeGreaterThan(-1);
      expect(del).toBeGreaterThan(on);
      expect(off).toBeGreaterThan(del);
      expect(requests).toBeGreaterThan(off);
      // the setting is only ever set (transaction-local) by this function; the trigger function never sets it
      expect((sql.match(/set_config\('allye\.live_requests_retention'/g) ?? []).length).toBe(2);
      expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.live_requests_retention_delete_run\(text\) FROM PUBLIC;/);
    });

    it('revokes DELETE and TRUNCATE on the audit table from PUBLIC and service_role, and everything from anon and authenticated', () => {
      expect(sql).toMatch(/REVOKE DELETE, TRUNCATE ON TABLE public\."live_request_audit" FROM PUBLIC;/);
      expect(sql).toMatch(/REVOKE DELETE, TRUNCATE ON TABLE public\.live_request_audit FROM service_role;/);
      expect(sql).toMatch(/FOREACH role_name IN ARRAY ARRAY\['anon', 'authenticated'\] LOOP\s+IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = role_name\)/);
      for (const table of TABLES) expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM %I`);
      expect(sql).not.toMatch(/\bGRANT\b|CREATE POLICY/);
    });

    it('enables row level security on all three tables', () => {
      for (const table of TABLES) expect(sql).toMatch(new RegExp(`ALTER TABLE public\\."${table}" ENABLE ROW LEVEL SECURITY`));
    });
  });

  describe('verify.sql', () => {
    const sql = code('verify.sql');

    it('is a single DO block that raises and probes the guards', () => {
      expect(sql.match(/DO \$\$/g)).toHaveLength(1);
      expect((sql.match(/RAISE EXCEPTION/g) ?? []).length).toBeGreaterThanOrEqual(15);
      expect(sql).toMatch(/UPDATE on live_request_audit was not rejected/);
      expect(sql).toMatch(/direct DELETE on live_request_audit was not rejected/);
      expect(sql).toMatch(/live_requests_retention_delete_run\(probe_run\) <> 1/);
      expect(sql).toMatch(/prosecdef/);
      expect(sql).toMatch(/search_path=%/);
      expect(sql).toMatch(/has_function_privilege\('public'/);
      expect(sql).toMatch(/live_request_audit must have no foreign key/);
    });

    it.each(['live_requests_state_check', 'live_request_audit_event_check', 'live_push_subscriptions_keys_check'])('requires the validated CHECK %s', (name) => {
      expect(sql).toContain(`'${name}'`);
      expect(sql).toMatch(/c\.convalidated/);
    });
  });

  it('down.sql drops the triggers, functions and tables, and nothing else', () => {
    const down = code('down.sql');
    expect(down.match(/DROP TRIGGER IF EXISTS/g)).toHaveLength(3);
    expect(down.match(/DROP FUNCTION IF EXISTS/g)).toHaveLength(2);
    for (const table of TABLES) expect(down).toContain(`DROP TABLE IF EXISTS public."${table}"`);
    expect(down).not.toMatch(/agent_runs/);
  });

  describe('the CI test database harness (agent-runs-apply.cjs)', () => {
    it('classifies every statement of the file and applies the functions, triggers and revokes it cannot get from db push', () => {
      const parsed = apply.parseSchema(read('00_schema.sql'));
      expect(parsed.tables).toEqual(TABLES);
      expect(parsed.functions.map((f: { signature: string }) => f.signature).sort()).toEqual([
        'public.live_request_audit_guard()',
        'public.live_requests_retention_delete_run(text)',
      ]);
      expect(parsed.triggers.map((t: { name: string }) => t.name).sort()).toEqual([
        'live_request_audit_delete_guard',
        'live_request_audit_no_truncate',
        'live_request_audit_no_update',
      ]);
      expect(parsed.functionRevokes).toHaveLength(2);
      expect(parsed.tableRevokes.map((r: { table: string }) => r.table)).toEqual(['live_request_audit']);
      expect(parsed.serviceRevoke).toMatch(/service_role/);
      expect(parsed.revoke).toMatch(/REVOKE ALL ON TABLE public\.live_requests/);
      expect(parsed.rls).toEqual(TABLES);
      expect(parsed.foreignKeys).toEqual(['live_requests_run_id_fkey']);
      expect(parsed.checks.length).toBe(18);
    });

    it('lists the folder in the harness MIGRATIONS', () => {
      expect(apply.LIVE_REQUESTS).toBe(ID);
      expect(apply.MIGRATIONS).toContain(ID);
    });
  });
});
