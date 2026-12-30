import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import {
  AGENT_BIND_MODES,
  AGENT_BIND_ROLES,
  AGENT_BIND_SOURCES,
  AGENT_CLIENT_END_REASONS,
  AGENT_CLIENT_KINDS,
  AGENT_GATES,
  AGENT_PATTERNS,
  AGENT_RUN_STATES,
  AGENT_SERVER_END_REASONS,
  AGENT_SUB_OUTCOMES,
  AGENT_SUBAGENT_ROLES,
} from '../../../modules/agent-runs/agent-run-vocabulary.js';

const { discover } = require('../../../../scripts/db/lib/discover.cjs');
const { balanced } = require('../../integration/agent-runs/agent-runs-apply.cjs');

/**
 * ALY-201.1 (AC-15, BR-08, NFR-03, D-01): db/migrations/202610230412_agent_runs read as text, with no database.
 * The real application and verify.sql run is CI-only (migrations-check and the agent-runs-apply.cjs helper).
 */
const MIGRATIONS = join(__dirname, '..', '..', '..', '..', 'db', 'migrations');
const ID = '202610230412_agent_runs';
const HOOK_ID = '202610222341_hook_credentials';
const TABLES = ['agent_runs', 'agent_subagents', 'agent_run_events'];
const read = (file: string) => readFileSync(join(MIGRATIONS, ID, file), 'utf8');
/** SQL without comment lines, so wording in comments never satisfies or breaks a rule. */
const code = (file: string) =>
  read(file)
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

/** Every named CHECK with a fragment of its expression that pins the D-01 vocabulary. */
const CHECKS: Array<[string, string[], string[]?]> = [
  ['agent_runs_agent_kind_check', ["'claude-code'", "'codex'", "'opencode'", "'pi'", "'omp'"]],
  ['agent_runs_client_session_hash_check', ["'^[0-9a-f]{64}$'"]],
  ['agent_runs_short_id_check', ["'^[0-9a-f]{4,8}$'"]],
  ['agent_runs_role_check', ["'bridge'", "'session'"]],
  ['agent_runs_bridge_mode_check', ["'launch'", "'mission'", "'blueprint'", "'dispatch'", "'repair'", "'optimize'", "'shield'", "'inspect'", "'survey'"]],
  ['agent_runs_state_check', ["'started'", "'working'", "'waiting_input'", "'idle'", "'error'", "'ended'"]],
  ['agent_runs_end_reason_check', ["'clear'", "'resume'", "'logout'", "'prompt_input_exit'", "'live_off'", "'other'", "'expired'", "'revoked'", "'superseded'"]],
  ['agent_runs_current_tool_check', ['allye:[a-z_]{1,40}', '[A-Za-z][A-Za-z0-9_]{0,31}']],
  ['agent_runs_note_code_check', ['[a-z][a-z_]{0,47}']],
  ['agent_runs_binding_source_check', ["'skill'", "'mcp'", "'env'", "'branch'"]],
  ['agent_runs_gates_check', ['"SHIELD_CLEAR"', '"WATCHER_APPROVED"', '"MISSION_COMPLETE"', '"CI_PENDING"', 'jsonb_typeof']],
  ['agent_runs_project_id_check', ['"project_id" ~ \'^[A-Za-z0-9_-]{1,64}$\'']],
  ['agent_runs_team_id_check', ['"team_id" ~ \'^[A-Za-z0-9_-]{1,64}$\'']],
  ['agent_runs_last_seq_check', ['"last_seq" >= 0'], ['>= 0']],
  ['agent_runs_event_window_count_check', ['"event_window_count" >= 0'], ['>= 0']],
  ['agent_subagents_task_id_check', ['"task_id" ~ \'^[A-Za-z0-9_-]{1,64}$\'']],
  ['agent_subagents_client_agent_id_check', ['[A-Za-z0-9_-]{1,64}']],
  ['agent_subagents_agent_type_check', ['[A-Za-z0-9:_-]{1,64}']],
  ['agent_subagents_role_check', ["'mothership'", "'armorer'", "'recon'", "'architect'", "'strategist'", "'pilot'", "'copilot'", "'medic'", "'shield'", "'optimizer'", "'watcher'", "'navigator'", "'dispatcher'"]],
  ['agent_subagents_state_check', ["'running'", "'ended'", "'lost'"]],
  ['agent_subagents_outcome_check', ["'pass'", "'fail'", "'blocked'", "'unknown'"]],
  ['agent_subagents_outcome_code_check', ['[a-z][a-z_]{0,47}']],
  ['agent_subagents_last_tool_check', ['allye:[a-z_]{1,40}', '[A-Za-z][A-Za-z0-9_]{0,31}']],
  ['agent_run_events_kind_check', ["'state'", "'sub_start'", "'sub_stop'", "'bind'", "'gates'"]],
  [
    'agent_run_events_payload_check',
    [
      "jsonb_typeof(\"payload\") = 'object'",
      'octet_length("payload"::text) <= 2048',
      'NOT jsonb_path_exists("payload"',
      '@.type() == "object"',
      '@.type() == "array"',
      '@ like_regex "^.{65,}$"',
    ],
    ['2048', 'object', 'array', 'jsonb_path_exists', 'like_regex', '65,'],
  ],
];

/** The CHECK expression of one constraint inside 00_schema.sql (balanced parentheses). */
function checkExpression(sql: string, name: string): string {
  const start = sql.indexOf(`CONSTRAINT "${name}" CHECK`);
  if (start < 0) return '';
  const open = sql.indexOf('(', start);
  let depth = 0;
  for (let i = open; i < sql.length; i += 1) {
    if (sql[i] === '(') depth += 1;
    if (sql[i] === ')' && --depth === 0) return sql.slice(open, i + 1);
  }
  return '';
}

describe('db/migrations 202610230412_agent_runs (ALY-201.1)', () => {
  it('is discovered after the hook credentials folder as one pre file with verify.sql, down.sql and a README', () => {
    const folders = discover(MIGRATIONS) as Array<{ id: string; steps: Array<{ fileName: string; phase: string }>; verify: string | null; down: string | null }>;
    const ids = folders.map((folder) => folder.id);
    expect(ids).toContain(ID);
    expect(ID > HOOK_ID).toBe(true);
    expect(ids.indexOf(ID)).toBeGreaterThan(ids.indexOf(HOOK_ID));
    const folder = folders.find((candidate) => candidate.id === ID);
    expect(folder?.steps.map((step) => [step.fileName, step.phase])).toEqual([['00_schema.sql', 'pre']]);
    expect(folder?.verify).not.toBeNull();
    expect(folder?.down).not.toBeNull();
    expect(existsSync(join(MIGRATIONS, ID, 'README.md'))).toBe(true);
  });

  describe('00_schema.sql', () => {
    const sql = code('00_schema.sql');

    it('guards the preconditions and refuses to run when a table already exists', () => {
      expect(sql).toMatch(/to_regclass\('public\.users'\) IS NULL OR to_regclass\('public\.tenants'\) IS NULL/);
      expect(sql).toMatch(/relname IN \('agent_runs', 'agent_subagents', 'agent_run_events'\)/);
    });

    it.each(TABLES)('creates %s without a DB default on id and with no DROP, ALTER COLUMN or backfill', (table) => {
      expect(sql).toMatch(new RegExp(`CREATE TABLE public\\."${table}" \\(\\s+"id" TEXT NOT NULL,`));
      expect(sql).not.toMatch(/\bDEFAULT\b|\bDROP\b|\bUPDATE\b public|\bINSERT\b/);
    });

    it('has the columns, unique keys and indexes of the data section', () => {
      expect(sql).toMatch(/"client_session_hash" CHAR\(64\) NOT NULL/);
      expect(sql).toMatch(/"short_id" VARCHAR\(8\) NOT NULL/);
      expect(sql).toMatch(/"current_tool" VARCHAR\(64\)/);
      expect(sql).toMatch(/"note_code" VARCHAR\(48\)/);
      expect(sql).toMatch(/"gates" JSONB NOT NULL/);
      expect(sql).toMatch(/"last_seq" BIGINT NOT NULL/);
      expect(sql).toMatch(/"event_window_started_at" TIMESTAMP\(3\) NOT NULL,\s+"event_window_count" INTEGER NOT NULL,/);
      expect(sql).toMatch(/CREATE INDEX "agent_run_events_run_id_received_at_idx" ON public\."agent_run_events"\("run_id", "received_at"\)/);
      expect(sql).toMatch(/"payload" JSONB NOT NULL/);
      expect(sql).toMatch(/CREATE UNIQUE INDEX "agent_runs_tenant_id_user_id_agent_kind_client_session_hash_key" ON public\."agent_runs"\("tenant_id", "user_id", "agent_kind", "client_session_hash"\)/);
      expect(sql).toMatch(/CREATE UNIQUE INDEX "agent_subagents_run_id_client_agent_id_key" ON public\."agent_subagents"\("run_id", "client_agent_id"\)/);
      expect(sql).toMatch(/CREATE INDEX "agent_runs_tenant_id_user_id_ended_at_idx" ON public\."agent_runs"\("tenant_id", "user_id", "ended_at"\)/);
      expect(sql).toMatch(/CREATE INDEX "agent_runs_state_received_at_idx" ON public\."agent_runs"\("state", "received_at"\)/);
      expect(sql).toMatch(/CREATE INDEX "agent_runs_spec_id_idx" ON public\."agent_runs"\("spec_id"\)/);
      expect(sql).toMatch(/CREATE INDEX "agent_run_events_user_id_received_at_idx" ON public\."agent_run_events"\("user_id", "received_at"\)/);
      expect(sql).toMatch(/CREATE INDEX "agent_run_events_tenant_id_user_id_received_at_idx" ON public\."agent_run_events"\("tenant_id", "user_id", "received_at"\)/);
    });

    it('uses the specified foreign key actions', () => {
      const fk = (name: string, action: string) =>
        expect(sql).toMatch(new RegExp(`CONSTRAINT "${name}" FOREIGN KEY \\("\\w+"\\) REFERENCES public\\."\\w+"\\("id"\\) ON DELETE ${action} ON UPDATE CASCADE`));
      fk('agent_runs_user_id_fkey', 'RESTRICT');
      fk('agent_runs_tenant_id_fkey', 'RESTRICT');
      fk('agent_runs_hook_credential_id_fkey', 'RESTRICT');
      fk('agent_runs_spec_id_fkey', 'SET NULL');
      fk('agent_runs_task_id_fkey', 'SET NULL');
      fk('agent_subagents_run_id_fkey', 'CASCADE');
      fk('agent_run_events_run_id_fkey', 'CASCADE');
    });

    it.each(CHECKS)('names the CHECK %s and pins its vocabulary', (name, fragments) => {
      const expression = checkExpression(sql, name);
      expect(expression).not.toBe('');
      for (const fragment of fragments) expect(expression).toContain(fragment);
    });

    it('enables row level security on all three tables, creates no policy and grants nothing', () => {
      for (const table of TABLES) expect(sql).toMatch(new RegExp(`ALTER TABLE public\\."${table}" ENABLE ROW LEVEL SECURITY`));
      expect(sql).not.toMatch(/CREATE POLICY|\bGRANT\b/);
    });

    it('revokes everything on the three tables from anon and authenticated, guarded by pg_roles', () => {
      expect(sql).toMatch(/FOREACH role_name IN ARRAY ARRAY\['anon', 'authenticated'\] LOOP\s+IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = role_name\)/);
      for (const table of TABLES) expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM %I`);
    });
  });

  describe('verify.sql', () => {
    const sql = code('verify.sql');
    const raises = sql.match(/RAISE EXCEPTION/g) ?? [];

    it('is a single DO block that raises', () => {
      expect(sql.match(/DO \$\$/g)).toHaveLength(1);
      expect(raises.length).toBeGreaterThanOrEqual(8);
    });

    it.each(CHECKS.map(([name]) => name))('requires the validated CHECK %s', (name) => {
      expect(sql).toContain(`'${name}'`);
    });

    it('raises on missing tables, CHECKs, RLS off, any policy, anon/authenticated privileges, columns, indexes and foreign keys', () => {
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: [^']*is missing/);
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: missing or not validated CHECK/);
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: row level security is not enabled/);
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: [^']*must have no policy/);
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: PostgREST roles still hold privileges/);
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: missing or mistyped columns/);
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: missing or invalid indexes/);
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: foreign keys/);
      expect(sql).toMatch(/c\.convalidated/);
      expect(sql).toMatch(/relrowsecurity/);
      expect(sql).toMatch(/pg_policies/);
      expect(sql).toMatch(/has_table_privilege/);
    });

    it('pins the foreign key actions r, n and c', () => {
      expect(sql).toMatch(/'agent_runs_user_id_fkey'[^)]*'r'/);
      expect(sql).toMatch(/'agent_runs_spec_id_fkey'[^)]*'n'/);
      expect(sql).toMatch(/'agent_subagents_run_id_fkey'[^)]*'c'/);
      expect(sql).toMatch(/'agent_run_events_run_id_fkey'[^)]*'c'/);
      expect(sql).toMatch(/confdeltype = expected\.action/);
    });

    it('pins the unique indexes and the bigint last_seq', () => {
      expect(sql).toContain("'agent_runs_tenant_id_user_id_agent_kind_client_session_hash_key', true");
      expect(sql).toContain("'agent_subagents_run_id_client_agent_id_key', true");
      expect(sql).toMatch(/'last_seq', 'bigint', 'NO'/);
      expect(sql).toContain("'event_window_started_at', 'timestamp without time zone', 'NO'");
      expect(sql).toContain("'event_window_count', 'integer', 'NO'");
      expect(sql).toContain("'agent_run_events_run_id_received_at_idx', false");
      expect(sql).toContain("'agent_run_events_tenant_id_user_id_received_at_idx', false");
    });
  });

  describe('down.sql', () => {
    const sql = code('down.sql');

    it('drops the children before agent_runs and touches nothing else', () => {
      const drops = [...sql.matchAll(/DROP TABLE IF EXISTS public\."(\w+)"/g)].map((match) => match[1]);
      expect(drops).toHaveLength(3);
      expect(drops[2]).toBe('agent_runs');
      expect([...drops].sort()).toEqual([...TABLES].sort());
      expect(sql.replace(/DROP TABLE IF EXISTS public\."\w+";/g, '').trim()).toBe('');
    });
  });

  describe('CHECK vocabulary parity with agent-run-vocabulary.ts (exact sets, not toContain)', () => {
    const sql = code('00_schema.sql');
    /** The quoted literals of an IN (...) list, or the double-quoted words of the gates JSON literal. */
    const literals = (name: string, quote: "'" | '"' = "'") => {
      const expression = checkExpression(sql, name);
      expect(expression).not.toBe('');
      return [...expression.matchAll(new RegExp(`${quote}([^${quote}]+)${quote}`, 'g'))].map((match) => match[1]);
    };
    const sorted = (values: readonly string[]) => [...values].sort();

    it.each([
      ['agent_runs_agent_kind_check', AGENT_CLIENT_KINDS],
      ['agent_runs_state_check', AGENT_RUN_STATES],
      ['agent_runs_end_reason_check', [...AGENT_CLIENT_END_REASONS, ...AGENT_SERVER_END_REASONS]],
      ['agent_runs_binding_source_check', AGENT_BIND_SOURCES],
      ['agent_runs_role_check', AGENT_BIND_ROLES],
      ['agent_runs_bridge_mode_check', AGENT_BIND_MODES],
      ['agent_subagents_role_check', AGENT_SUBAGENT_ROLES],
      ['agent_subagents_outcome_check', AGENT_SUB_OUTCOMES],
      ['agent_subagents_state_check', ['running', 'ended', 'lost']],
      ['agent_run_events_kind_check', ['state', 'sub_start', 'sub_stop', 'bind', 'gates']],
    ] as Array<[string, readonly string[]]>)('%s is exactly the vocabulary set', (name, expected) => {
      expect(sorted(literals(name))).toEqual(sorted(expected));
    });

    it('agent_runs_gates_check is exactly the four gates', () => {
      expect(sorted(literals('agent_runs_gates_check', '"').filter((value) => value !== 'gates'))).toEqual(sorted(AGENT_GATES));
    });

    it.each([
      ['agent_runs_client_session_hash_check', AGENT_PATTERNS.sessionHash.source],
      ['agent_runs_current_tool_check', AGENT_PATTERNS.tool.source],
      ['agent_subagents_last_tool_check', AGENT_PATTERNS.tool.source],
      ['agent_subagents_client_agent_id_check', AGENT_PATTERNS.subId.source],
      ['agent_subagents_agent_type_check', AGENT_PATTERNS.subType.source],
    ])('%s carries exactly the wire pattern', (name, source) => {
      expect(literals(name)).toContain(source);
      expect(literals(name).filter((value) => value.startsWith('^'))).toEqual([source]);
    });

    it('the ids of project, team and subagent task are bounded to a short id charset, NULL allowed', () => {
      for (const name of ['agent_runs_project_id_check', 'agent_runs_team_id_check', 'agent_subagents_task_id_check']) {
        expect(literals(name)).toEqual(['^[A-Za-z0-9_-]{1,64}$']);
        expect(checkExpression(sql, name)).toMatch(/IS NULL OR/);
      }
    });

    it('non-enumeration CHECKs are exactly their expression (an emptied or weakened one fails)', () => {
      const squash = (value: string) => value.replace(/\s+/g, ' ').replace(/^\( /, '(').replace(/ \)$/, ')');
      expect(squash(checkExpression(sql, 'agent_runs_last_seq_check'))).toBe('("last_seq" >= 0)');
      expect(squash(checkExpression(sql, 'agent_runs_event_window_count_check'))).toBe('("event_window_count" >= 0)');
      expect(squash(checkExpression(sql, 'agent_run_events_payload_check'))).toBe(
        `(jsonb_typeof("payload") = 'object' AND octet_length("payload"::text) <= 2048 AND NOT jsonb_path_exists("payload", 'strict $.* ? (@.type() == "object" || @.type() == "array" || (@.type() == "string" && @ like_regex "^.{65,}$"))'))`,
      );
    });
  });

  describe('verify.sql detects a CHECK that exists by name but is emptied or weakened', () => {
    const sql = code('verify.sql');

    it('compares pg_get_constraintdef with expected fragments and raises', () => {
      expect(sql).toMatch(/pg_get_constraintdef\(c\.oid\)/);
      expect(sql).toMatch(/strpos\(pg_get_constraintdef\(c\.oid\), expected\.fragment\) > 0/);
      expect(sql).toMatch(/RAISE EXCEPTION 'agent_runs verify: CHECK constraints emptied or weakened/);
    });

    it.each(CHECKS)('has a fragment row for every vocabulary value of %s', (...[name, schemaFragments, override]) => {
      const table = name.startsWith('agent_run_events') ? 'agent_run_events' : name.startsWith('agent_subagents') ? 'agent_subagents' : 'agent_runs';
      const fragments = override ?? schemaFragments.map((fragment) => fragment.replace(/["']/g, '').replace(/^[a-z_]+ ~ /, ''));
      for (const fragment of fragments) expect(sql).toContain(`('${table}', '${name}', '${fragment}')`);
    });
  });

  describe('agent-runs-apply.cjs balanced()', () => {
    it('returns the balanced expression', () => {
      expect(balanced("x (a (b) 'c)') y", 2)).toBe("(a (b) 'c)')");
    });

    it('throws on an unterminated quote instead of looping', () => {
      expect(() => balanced("(a 'b", 0)).toThrow(/unterminated quote/);
      expect(() => balanced('(a "b', 0)).toThrow(/unterminated quote/);
    });

    it('throws on unbalanced parentheses', () => {
      expect(() => balanced('(a (b)', 0)).toThrow(/unbalanced/);
    });
  });
});

/**
 * ALY-257.1 (AC-13, AC-15, AC-21, D-02, D-04, D-06, D-09, D-12, D-22): db/migrations/202610281200_live_timeline read as text,
 * with no database. The real apply and verify.sql run is CI-only; nothing here executes SQL.
 */
describe('db/migrations 202610281200_live_timeline (ALY-257.1)', () => {
  const TL = '202610281200_live_timeline';
  const INVITE_ID = '202610260500_invite_codes';
  const tlRead = (file: string) => readFileSync(join(MIGRATIONS, TL, file), 'utf8');
  const tlCode = (file: string) =>
    tlRead(file)
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
  const SUB_COLUMNS = [
    ['description', 'VARCHAR(140)'],
    ['summary', 'VARCHAR(140)'],
    ['attempt', 'INTEGER'],
    ['next_step', 'VARCHAR(24)'],
    ['checks_ok', 'INTEGER'],
    ['checks_run', 'INTEGER'],
    ['find_critical', 'INTEGER'],
    ['find_high', 'INTEGER'],
    ['find_medium', 'INTEGER'],
    ['find_low', 'INTEGER'],
    ['find_info', 'INTEGER'],
    ['gate', 'VARCHAR(24)'],
  ];

  it('is discovered after the invite codes folder as one pre file with verify.sql, down.sql and a README', () => {
    const folders = discover(MIGRATIONS) as Array<{ id: string; steps: Array<{ fileName: string; phase: string }>; verify: string | null; down: string | null }>;
    const ids = folders.map((folder) => folder.id);
    expect(ids).toContain(TL);
    expect(TL > INVITE_ID).toBe(true);
    expect(ids.indexOf(TL)).toBeGreaterThan(ids.indexOf(ID));
    const folder = folders.find((candidate) => candidate.id === TL);
    expect(folder?.steps.map((step) => [step.fileName, step.phase])).toEqual([['00_schema.sql', 'pre']]);
    expect(folder?.verify).not.toBeNull();
    expect(folder?.down).not.toBeNull();
    expect(existsSync(join(MIGRATIONS, TL, 'README.md'))).toBe(true);
  });

  describe('00_schema.sql (additive only)', () => {
    const sql = tlCode('00_schema.sql');

    it('sets a lock timeout and guards the preconditions and a drift of the new table', () => {
      expect(tlRead('00_schema.sql')).toMatch(/^-- allye:lock-timeout=\d+s$/m);
      expect(sql).toMatch(/to_regclass\('public\.agent_runs'\) IS NULL/);
      expect(sql).toMatch(/to_regclass\('public\.user_settings'\) IS NULL/);
      expect(sql).toMatch(/to_regclass\('public\.agent_run_specs'\) IS NOT NULL/);
    });

    it('adds the subagent text and chip columns, all nullable and without a default', () => {
      for (const [column, type] of SUB_COLUMNS) {
        expect(sql).toMatch(new RegExp(`ADD COLUMN "${column}" ${type.replace(/[()]/g, '\\$&')}(,|;)`));
      }
      expect(sql).toMatch(/ALTER TABLE public\."agent_subagents"\s+ADD COLUMN/);
    });

    it('adds user_settings.detailed_live as BOOLEAN NOT NULL DEFAULT true (D-04, D-22)', () => {
      expect(sql).toMatch(/ALTER TABLE public\."user_settings" ADD COLUMN "detailed_live" BOOLEAN NOT NULL DEFAULT true;/);
    });

    it('creates agent_run_specs with the composite key, timestamps and cascading foreign keys (D-12)', () => {
      expect(sql).toMatch(/CREATE TABLE public\."agent_run_specs" \(\s+"run_id" TEXT NOT NULL,\s+"spec_id" TEXT NOT NULL,\s+"first_seen_at" TIMESTAMP\(3\) NOT NULL,\s+"last_seen_at" TIMESTAMP\(3\) NOT NULL,/);
      expect(sql).toMatch(/CONSTRAINT "agent_run_specs_pkey" PRIMARY KEY \("run_id", "spec_id"\)/);
      expect(sql).toMatch(/CREATE INDEX "agent_run_specs_spec_id_idx" ON public\."agent_run_specs"\("spec_id"\)/);
      expect(sql).toMatch(/CONSTRAINT "agent_run_specs_run_id_fkey" FOREIGN KEY \("run_id"\) REFERENCES public\."agent_runs"\("id"\) ON DELETE CASCADE ON UPDATE CASCADE/);
      expect(sql).toMatch(/CONSTRAINT "agent_run_specs_spec_id_fkey" FOREIGN KEY \("spec_id"\) REFERENCES public\."specs"\("id"\) ON DELETE CASCADE ON UPDATE CASCADE/);
    });

    it('enables row level security with no policy and revokes anon/authenticated on agent_run_specs', () => {
      expect(sql).toMatch(/ALTER TABLE public\."agent_run_specs" ENABLE ROW LEVEL SECURITY/);
      expect(sql).toContain('REVOKE ALL ON TABLE public.agent_run_specs FROM %I');
      expect(sql).toMatch(/FOREACH role_name IN ARRAY ARRAY\['anon', 'authenticated'\] LOOP\s+IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = role_name\)/);
      expect(sql).not.toMatch(/CREATE POLICY|\bGRANT\b/);
    });

    it('widens agent_run_events_kind_check with task: NOT VALID, then VALIDATE, in this same file (AC-13)', () => {
      const drop = sql.indexOf('DROP CONSTRAINT IF EXISTS "agent_run_events_kind_check"');
      const add = sql.indexOf('ADD CONSTRAINT "agent_run_events_kind_check" CHECK');
      const validate = sql.indexOf('VALIDATE CONSTRAINT "agent_run_events_kind_check"');
      expect(drop).toBeGreaterThan(-1);
      expect(add).toBeGreaterThan(drop);
      expect(validate).toBeGreaterThan(add);
      const expression = checkExpression(sql, 'agent_run_events_kind_check');
      expect(sql.slice(add, validate)).toMatch(/NOT VALID/);
      const values = [...expression.matchAll(/'([^']+)'/g)].map((match) => match[1]);
      expect([...values].sort()).toEqual(['bind', 'gates', 'state', 'sub_start', 'sub_stop', 'task']);
    });

    it('names a CHECK per new chip column, each added NOT VALID and validated', () => {
      const names = [
        'agent_subagents_attempt_check',
        'agent_subagents_next_step_check',
        'agent_subagents_checks_check',
        'agent_subagents_findings_check',
        'agent_subagents_gate_check',
      ];
      for (const name of names) {
        expect(checkExpression(sql, name)).not.toBe('');
        expect(sql).toContain(`VALIDATE CONSTRAINT "${name}"`);
      }
      expect(checkExpression(sql, 'agent_subagents_attempt_check')).toMatch(/"attempt" BETWEEN 0 AND 2/);
      for (const value of ['reviewers', 'pilot_correction', 'mothership', 'watcher', 'done']) {
        expect(checkExpression(sql, 'agent_subagents_next_step_check')).toContain(`'${value}'`);
      }
      expect(checkExpression(sql, 'agent_subagents_gate_check')).toContain("'SHIELD_CLEAR'");
      expect(checkExpression(sql, 'agent_subagents_gate_check')).toContain("'WATCHER_APPROVED'");
      expect(checkExpression(sql, 'agent_subagents_checks_check')).toMatch(/BETWEEN 0 AND 99/);
      expect(checkExpression(sql, 'agent_subagents_findings_check')).toMatch(/BETWEEN 0 AND 99/);
      expect(sql.match(/NOT VALID/g)?.length).toBe(names.length + 1);
    });

    it('backfills agent_run_specs from the bound spec of every open run, idempotently (AC-15)', () => {
      expect(sql).toMatch(/INSERT INTO public\."agent_run_specs"\s*\("run_id", "spec_id", "first_seen_at", "last_seen_at"\)/);
      expect(sql).toMatch(/FROM public\."agent_runs"[\s\S]*"ended_at" IS NULL[\s\S]*"spec_id" IS NOT NULL/);
      expect(sql).toMatch(/ON CONFLICT \("run_id", "spec_id"\) DO NOTHING/);
    });

    it('is additive only: no DROP of a table or column, no RENAME, no SET NOT NULL, no TRUNCATE, no DELETE or UPDATE', () => {
      expect(sql).not.toMatch(/DROP TABLE|DROP COLUMN|RENAME|SET NOT NULL|TRUNCATE|\bDELETE FROM|\bUPDATE\b public|ALTER COLUMN|ALTER TYPE/);
      const drops = [...sql.matchAll(/DROP CONSTRAINT[^;]*/g)].map((match) => match[0]);
      expect(drops).toEqual(['DROP CONSTRAINT IF EXISTS "agent_run_events_kind_check"']);
      expect(sql).not.toMatch(/CREATE INDEX CONCURRENTLY/);
    });
  });

  describe('verify.sql', () => {
    const sql = tlCode('verify.sql');

    it('is a single DO block that raises, and checks every new object', () => {
      expect(sql.match(/DO \$\$/g)).toHaveLength(1);
      expect(sql.match(/RAISE EXCEPTION/g)?.length).toBeGreaterThanOrEqual(6);
      for (const [column] of SUB_COLUMNS) expect(sql).toContain(`'${column}'`);
      expect(sql).toContain("'detailed_live'");
      expect(sql).toContain("'agent_run_specs'");
      expect(sql).toContain("'agent_run_specs_pkey'");
      expect(sql).toContain("'agent_run_specs_spec_id_idx'");
      for (const name of ['agent_run_events_kind_check', 'agent_subagents_attempt_check', 'agent_subagents_next_step_check', 'agent_subagents_checks_check', 'agent_subagents_findings_check', 'agent_subagents_gate_check']) {
        expect(sql).toContain(`'${name}'`);
      }
      expect(sql).toMatch(/c\.convalidated/);
      expect(sql).toMatch(/relrowsecurity/);
      expect(sql).toMatch(/pg_policies/);
      expect(sql).toMatch(/has_table_privilege/);
      expect(sql).toMatch(/pg_get_constraintdef\(c\.oid\)/);
      expect(sql).toContain("'agent_run_events_kind_check', 'task'");
      expect(sql).toMatch(/confdeltype/);
      expect(sql).toMatch(/column_default/);
    });
  });

  describe('down.sql', () => {
    const sql = tlCode('down.sql');

    it('narrows the kind CHECK tolerating task rows (NOT VALID, never validated), drops the table and the columns', () => {
      expect(sql).toMatch(/DROP TABLE IF EXISTS public\."agent_run_specs"/);
      expect(sql).toMatch(/DROP COLUMN IF EXISTS "detailed_live"/);
      for (const [column] of SUB_COLUMNS) expect(sql).toContain(`DROP COLUMN IF EXISTS "${column}"`);
      const add = sql.indexOf('ADD CONSTRAINT "agent_run_events_kind_check"');
      expect(add).toBeGreaterThan(-1);
      expect(sql.slice(add)).toMatch(/NOT VALID/);
      expect(sql).not.toMatch(/VALIDATE CONSTRAINT "agent_run_events_kind_check"/);
      const expression = checkExpression(sql, 'agent_run_events_kind_check');
      expect(expression).not.toContain("'task'");
      expect(expression).toContain("'gates'");
    });
  });

  describe('agent-runs-apply.cjs applies the new folder', () => {
    const apply = require('../../integration/agent-runs/agent-runs-apply.cjs');

    it('exposes both folders and keeps the first one as the default', () => {
      expect(apply.MIGRATION).toBe(ID);
      expect(apply.MIGRATIONS).toEqual([ID, TL, '202610291200_live_fixes', '202610301200_live_requests', '202611031701_live_request_options']);
      expect(apply.migrationFilesFor(TL).schema).toBe(join(MIGRATIONS, TL, '00_schema.sql'));
    });

    it('still classifies every statement of the original folder (throws on unknown ones)', () => {
      const parsed = apply.parseSchema(read('00_schema.sql'));
      expect(parsed.tables).toEqual(TABLES);
      expect(parsed.checks).toHaveLength(CHECKS.length);
      expect(parsed.columns).toEqual([]);
      expect(() => apply.parseSchema('SELECT 1;')).toThrow(/unclassified statement/);
    });

    it('classifies the new folder: the table, columns for db push, the widened CHECK, the new CHECKs, rls, revoke and backfill', () => {
      const parsed = apply.parseSchema(tlRead('00_schema.sql'));
      expect(parsed.tables).toEqual(['agent_run_specs']);
      expect(parsed.columns.map((c: { table: string; column: string }) => `${c.table}.${c.column}`)).toEqual([
        ...SUB_COLUMNS.map(([column]) => `agent_subagents.${column}`),
        'user_settings.detailed_live',
      ]);
      const names = parsed.checks.map((c: { name: string }) => c.name);
      expect(names).toEqual([
        'agent_run_events_kind_check',
        'agent_subagents_attempt_check',
        'agent_subagents_next_step_check',
        'agent_subagents_checks_check',
        'agent_subagents_findings_check',
        'agent_subagents_gate_check',
      ]);
      const kind = parsed.checks[0];
      expect(kind.replaces).toBe(true);
      expect(kind.literals.sort()).toEqual(['bind', 'gates', 'state', 'sub_start', 'sub_stop', 'task']);
      expect(kind.sql).toContain('NOT VALID');
      expect(kind.sql).toContain('VALIDATE CONSTRAINT "agent_run_events_kind_check"');
      expect(parsed.rls).toEqual(['agent_run_specs']);
      expect(parsed.revoke).toContain('agent_run_specs');
      expect(parsed.backfill).toMatch(/^INSERT INTO public\."agent_run_specs"/);
    });
  });
});

/**
 * ALY-262.2 (AC-03, AC-04, AC-10, D-06, D-11): db/migrations/202610291200_live_fixes read as text, with no database. The
 * real apply and verify.sql run is CI-only; nothing here executes SQL.
 */
describe('db/migrations 202610291200_live_fixes (ALY-262.2)', () => {
  const LF = '202610291200_live_fixes';
  const TL = '202610281200_live_timeline';
  const lfRead = (file: string) => readFileSync(join(MIGRATIONS, LF, file), 'utf8');
  const lfCode = (file: string) =>
    lfRead(file)
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
  const COLUMNS = [
    ['agent_subagents', 'segment', 'INTEGER NOT NULL DEFAULT 0'],
    ['agent_subagents', 'activity', 'JSONB'],
    ['agent_subagents', 'phase', 'TEXT'],
    ['agent_runs', 'activity', 'JSONB'],
    ['agent_runs', 'label', 'TEXT'],
    ['agent_runs', 'label_source', 'TEXT'],
    ['agent_runs', 'cwd_base', 'TEXT'],
    ['agent_runs', 'state_flips', 'INTEGER NOT NULL DEFAULT 0'],
    ['agent_runs', 'pr_number', 'INTEGER'],
  ];
  const CHECK_NAMES = [
    'agent_subagents_segment_check',
    'agent_subagents_phase_check',
    'agent_runs_label_check',
    'agent_runs_label_source_check',
    'agent_runs_cwd_base_check',
    'agent_runs_state_flips_check',
    'agent_runs_pr_number_check',
  ];

  it('is discovered after live_timeline as one pre file with verify.sql, down.sql and a README', () => {
    const folders = discover(MIGRATIONS) as Array<{ id: string; steps: Array<{ fileName: string; phase: string }>; verify: string | null; down: string | null }>;
    const ids = folders.map((folder) => folder.id);
    expect(ids).toContain(LF);
    expect(LF > TL).toBe(true);
    expect(ids.indexOf(LF)).toBeGreaterThan(ids.indexOf(TL));
    const folder = folders.find((candidate) => candidate.id === LF);
    expect(folder?.steps.map((step) => [step.fileName, step.phase])).toEqual([
      ['00_schema.sql', 'pre'],
      ['10_drop_old_subagent_key.post.sql', 'post'],
    ]);
    expect(folder?.verify).not.toBeNull();
    expect(folder?.down).not.toBeNull();
    expect(existsSync(join(MIGRATIONS, LF, 'README.md'))).toBe(true);
  });

  describe('00_schema.sql (additive only)', () => {
    const sql = lfCode('00_schema.sql');

    it('starts with the 5 s lock timeout directive and guards the preconditions and drift', () => {
      expect(lfRead('00_schema.sql')).toMatch(/^-- allye:lock-timeout=5s$/m);
      expect(sql).toMatch(/to_regclass\('public\.agent_runs'\) IS NULL OR to_regclass\('public\.agent_subagents'\) IS NULL/);
      expect(sql).toContain('drift guard');
    });

    it.each(COLUMNS)('adds %s.%s as %s', (table, column, type) => {
      expect(sql).toMatch(new RegExp(`ALTER TABLE public\\."${table}"[^;]*ADD COLUMN "${column}" ${type}(,|;)`));
    });

    it('is additive: no DROP, no ALTER COLUMN, no UPDATE, no INSERT, no DELETE', () => {
      expect(sql).not.toMatch(/\bDROP\b|\bALTER COLUMN\b|\bUPDATE\b|\bINSERT\b|\bDELETE\b|\bRENAME\b/);
    });

    it('creates the widened unique key and keeps the old one (its DROP belongs to a later post file)', () => {
      expect(sql).toMatch(/CREATE UNIQUE INDEX "agent_subagents_run_id_client_agent_id_segment_key" ON public\."agent_subagents"\("run_id", "client_agent_id", "segment"\)/);
      expect(sql).not.toContain('agent_subagents_run_id_client_agent_id_key');
    });

    it.each(CHECK_NAMES)('adds %s NOT VALID and validates it', (name) => {
      expect(sql).toMatch(new RegExp(`ADD CONSTRAINT "${name}" CHECK \\([\\s\\S]*?\\) NOT VALID;\\s+ALTER TABLE public\\."\\w+" VALIDATE CONSTRAINT "${name}"`));
    });

    it('pins the check expressions', () => {
      expect(sql).toMatch(/"segment" BETWEEN 0 AND 7/);
      expect(sql).toMatch(/"phase" IN \('stage', 'publish'\)/);
      expect(sql).toMatch(/char_length\("label"\) <= 60/);
      expect(sql).toMatch(/"label_source" IN \('explicit', 'ai'\)/);
      expect(sql).toMatch(/char_length\("cwd_base"\) <= 100/);
      expect(sql).toMatch(/"state_flips" >= 0/);
      expect(sql).toMatch(/"pr_number" BETWEEN 1 AND 9999999/);
    });

    it('does not touch the outcome_code or the kind CHECK', () => {
      expect(sql).not.toContain('agent_subagents_outcome_code_check');
      expect(sql).not.toContain('agent_run_events_kind_check');
    });
  });

  describe('10_drop_old_subagent_key.post.sql (contract step)', () => {
    const sql = lfCode('10_drop_old_subagent_key.post.sql');

    it('refuses without the widened key, then drops only the old key (no CASCADE, idempotent)', () => {
      expect(lfRead('10_drop_old_subagent_key.post.sql')).toMatch(/^-- allye:lock-timeout=5s$/m);
      expect(sql).toContain("ic.relname = 'agent_subagents_run_id_client_agent_id_segment_key'");
      expect(sql).toContain('RAISE EXCEPTION');
      expect(sql).toContain('DROP INDEX IF EXISTS public."agent_subagents_run_id_client_agent_id_key";');
      expect(sql).not.toMatch(/CASCADE|\bDROP COLUMN\b|\bDELETE\b|\bUPDATE\b/);
      expect(sql.match(/\bDROP\b/g)).toHaveLength(1);
    });

    it('the Prisma model holds the triple only (no drift against the post state)', () => {
      const schema = readFileSync(join(__dirname, '../../../../prisma/schema.prisma'), 'utf8');
      const model = schema.slice(schema.indexOf('model AgentSubagent {'), schema.indexOf('@@map("agent_subagents")'));
      expect(model).toContain('@@unique([run_id, client_agent_id, segment])');
      expect(model).not.toContain('@@unique([run_id, client_agent_id])');
    });
  });

  describe('verify.sql, down.sql and README.md', () => {
    it('verify.sql names every column, the widened key, the old key (gone after the post file, by ledger row) and every CHECK', () => {
      const text = lfCode('verify.sql');
      for (const [table, column] of COLUMNS) expect(text).toContain(`('${table}', '${column}'`);
      expect(text).toContain("'agent_subagents_run_id_client_agent_id_segment_key'");
      expect(text).toContain('agent_subagents_run_id_client_agent_id_key');
      expect(text).toContain("'10_drop_old_subagent_key.post.sql'");
      for (const name of CHECK_NAMES) expect(text).toContain(`'${name}'`);
      expect(text).toContain('RAISE EXCEPTION');
    });

    it('down.sql recreates the old key before dropping the widened one, then drops every column', () => {
      const text = lfCode('down.sql');
      expect(text.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS "agent_subagents_run_id_client_agent_id_key"')).toBeGreaterThan(-1);
      expect(text.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS "agent_subagents_run_id_client_agent_id_key"')).toBeLessThan(
        text.indexOf('DROP INDEX IF EXISTS public."agent_subagents_run_id_client_agent_id_segment_key"'),
      );
      expect(text).toContain('DROP INDEX IF EXISTS public."agent_subagents_run_id_client_agent_id_segment_key"');
      for (const [, column] of COLUMNS) expect(text).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    });
  });

  describe('agent-runs-apply.cjs applies the folder', () => {
    const apply = require('../../integration/agent-runs/agent-runs-apply.cjs');

    it('classifies every statement: columns for db push, the unique index, the CHECKs, no table, rls or backfill', () => {
      const parsed = apply.parseSchema(lfRead('00_schema.sql'));
      expect(parsed.tables).toEqual([]);
      expect(parsed.columns.map((c: { table: string; column: string }) => `${c.table}.${c.column}`)).toEqual(
        COLUMNS.map(([table, column]) => `${table}.${column}`),
      );
      expect(parsed.indexes).toEqual(['agent_subagents_run_id_client_agent_id_segment_key']);
      expect(parsed.checks.map((c: { name: string }) => c.name)).toEqual(CHECK_NAMES);
      expect(parsed.rls).toEqual([]);
      expect(parsed.backfill).toBeNull();
    });

    it('classifies the post file: the precondition guard is skipped, the only known statement drops the old key', () => {
      expect(apply.parsePost(lfRead('10_drop_old_subagent_key.post.sql'))).toEqual({
        dropIndexes: ['agent_subagents_run_id_client_agent_id_key'],
      });
      expect(apply.migrationFilesFor(LF).posts.map((f: string) => f.split('/').pop())).toEqual(['10_drop_old_subagent_key.post.sql']);
      expect(() => apply.parsePost('DROP TABLE public."agent_runs"')).toThrow(/unclassified post statement/);
    });
  });
});
