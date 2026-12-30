import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const { discover } = require('../../../../scripts/db/lib/discover.cjs');
const apply = require('../../integration/agent-runs/agent-runs-apply.cjs');

/**
 * ALY-289.1 (AC-21, AC-17, AC-19, D-02): db/migrations/202611031701_live_request_options read as text, with no database.
 * The real-database proof (apply, verify.sql, constraint behaviour) is the integration task.
 */
const MIGRATIONS = join(__dirname, '..', '..', '..', '..', 'db', 'migrations');
const ID = '202611031701_live_request_options';
const PREVIOUS = '202610301200_live_requests';
const read = (file: string) => readFileSync(join(MIGRATIONS, ID, file), 'utf8');
const code = (file: string) =>
  read(file)
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

describe('db/migrations 202611031701_live_request_options (ALY-289.1)', () => {
  it('sorts after live_requests and is one pre file with verify.sql, down.sql and a README', () => {
    const folders = discover(MIGRATIONS) as Array<{ id: string; steps: Array<{ fileName: string; phase: string }>; verify: string | null; down: string | null }>;
    const ids = folders.map((folder) => folder.id);
    expect(ID > PREVIOUS).toBe(true);
    expect(ids.indexOf(ID)).toBeGreaterThan(ids.indexOf(PREVIOUS));
    const folder = folders.find((candidate) => candidate.id === ID);
    expect(folder?.steps.map((step) => [step.fileName, step.phase])).toEqual([['00_schema.sql', 'pre']]);
    expect(folder?.verify).not.toBeNull();
    expect(folder?.down).not.toBeNull();
    expect(existsSync(join(MIGRATIONS, ID, 'README.md'))).toBe(true);
  });

  describe('00_schema.sql', () => {
    const sql = code('00_schema.sql');

    it('has the lock-timeout directive and a precondition guard', () => {
      expect(read('00_schema.sql')).toMatch(/^-- allye:lock-timeout=5s$/m);
      expect(sql).toMatch(/to_regclass\('public\.live_requests'\) IS NULL OR to_regclass\('public\.live_request_audit'\) IS NULL/);
      expect(sql).toMatch(/precondition failed/);
    });

    it('is additive: no UPDATE, INSERT, backfill, trigger, function, index or drop', () => {
      expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE|TRUNCATE)\b/i);
      expect(sql).not.toMatch(/\bDROP\b/i);
      expect(sql).not.toMatch(/CREATE\s+(OR REPLACE\s+)?(TRIGGER|FUNCTION|INDEX|UNIQUE INDEX|TABLE)/i);
      expect(sql).not.toMatch(/ALTER TYPE|CREATE EXTENSION|ALTER FUNCTION|ALTER TABLE [^;]*\b(ENABLE|DISABLE)\b/i);
    });

    it('adds exactly the five columns', () => {
      expect(sql).toMatch(/ALTER TABLE public\."live_requests"\s+ADD COLUMN "options" JSONB,\s+ADD COLUMN "options_partial" BOOLEAN NOT NULL DEFAULT false;/);
      expect(sql).toMatch(
        /ALTER TABLE public\."live_request_audit"\s+ADD COLUMN "option_id" VARCHAR\(32\),\s+ADD COLUMN "option_scope" VARCHAR\(16\),\s+ADD COLUMN "auth_time" BIGINT;/,
      );
      expect((sql.match(/ADD COLUMN/g) ?? []).length).toBe(5);
    });

    it('adds each named CHECK NOT VALID and then validates it', () => {
      const names = [
        ['live_requests', 'live_requests_options_check'],
        ['live_request_audit', 'live_request_audit_option_id_check'],
        ['live_request_audit', 'live_request_audit_option_scope_check'],
        ['live_request_audit', 'live_request_audit_option_pair_check'],
        ['live_request_audit', 'live_request_audit_option_event_check'],
        ['live_request_audit', 'live_request_audit_auth_time_check'],
      ];
      for (const [table, name] of names) {
        expect(sql).toMatch(new RegExp(`ALTER TABLE public\\."${table}" ADD CONSTRAINT "${name}" CHECK \\([\\s\\S]*?\\) NOT VALID;`));
        expect(sql).toContain(`ALTER TABLE public."${table}" VALIDATE CONSTRAINT "${name}";`);
      }
      expect((sql.match(/ADD CONSTRAINT/g) ?? []).length).toBe(names.length);
    });

    it('options must be a JSON array', () => {
      expect(sql).toContain(`"options" IS NULL OR jsonb_typeof("options") = 'array'`);
    });

    it('closes the id and scope lists', () => {
      expect(sql).toContain(
        `"option_id" IN ('allow_once', 'allow_edits_session', 'allow_session', 'allow_folder', 'allow_always', 'switch_auto', 'deny')`,
      );
      expect(sql).toContain(`"option_scope" IN ('once', 'session', 'folder', 'persistent', 'mode')`);
    });

    it('pins the (id, scope) pair of D-02, both null or both set', () => {
      const pairs: Array<[string, string]> = [
        ['allow_once', 'once'],
        ['allow_edits_session', 'mode'],
        ['allow_session', 'session'],
        ['allow_folder', 'folder'],
        ['allow_always', 'persistent'],
        ['switch_auto', 'mode'],
        ['deny', 'once'],
      ];
      expect(sql).toContain(`("option_id" IS NULL AND "option_scope" IS NULL)`);
      for (const [id, scope] of pairs) expect(sql).toContain(`("option_id" = '${id}' AND "option_scope" = '${scope}')`);
      expect((sql.match(/\("option_id" = '/g) ?? []).length).toBe(pairs.length);
    });

    it('makes the pair check NULL-safe: a half pair must not evaluate to NULL', () => {
      const pair = /"live_request_audit_option_pair_check" CHECK \(([\s\S]*?)\) NOT VALID;/.exec(sql)![1];
      expect(pair).toContain(`"option_id" IS NOT NULL AND "option_scope" IS NOT NULL AND (`);
      expect(pair.indexOf('IS NOT NULL')).toBeLessThan(pair.indexOf(`"option_id" = 'allow_once'`));
    });

    it('allows option and auth_time only on answered rows, with auth_time > 0', () => {
      expect(sql).toContain(`"event" = 'answered' OR ("option_id" IS NULL AND "option_scope" IS NULL)`);
      expect(sql).toContain(`"auth_time" IS NULL OR ("auth_time" > 0 AND "event" = 'answered')`);
    });

    it('is parsed by the CI harness: five columns, six CHECKs, nothing unknown', () => {
      const parsed = apply.parseSchema(read('00_schema.sql'));
      expect(parsed.columns.map((c: { table: string; column: string }) => `${c.table}.${c.column}`)).toEqual([
        'live_requests.options',
        'live_requests.options_partial',
        'live_request_audit.option_id',
        'live_request_audit.option_scope',
        'live_request_audit.auth_time',
      ]);
      expect(parsed.checks.map((c: { name: string }) => c.name)).toHaveLength(6);
      expect(parsed.tables).toEqual([]);
      expect(parsed.functions).toEqual([]);
      expect(parsed.triggers).toEqual([]);
      expect(parsed.indexes).toEqual([]);
    });

    it('the harness lists the folder last and exports it', () => {
      expect(apply.LIVE_REQUEST_OPTIONS).toBe(ID);
      expect(apply.MIGRATIONS).toContain(ID);
      expect(apply.MIGRATIONS.indexOf(ID)).toBeGreaterThan(apply.MIGRATIONS.indexOf(PREVIOUS));
    });
  });

  describe('verify.sql and down.sql', () => {
    it('verify.sql RAISEs and checks columns and every CHECK by name', () => {
      const verify = code('verify.sql');
      expect(verify).toMatch(/RAISE EXCEPTION/);
      for (const column of ['options', 'options_partial', 'option_id', 'option_scope', 'auth_time']) expect(verify).toContain(`'${column}'`);
      for (const name of ['live_requests_options_check', 'live_request_audit_option_id_check', 'live_request_audit_option_scope_check', 'live_request_audit_option_pair_check', 'live_request_audit_option_event_check', 'live_request_audit_auth_time_check']) {
        expect(verify).toContain(`'${name}'`);
      }
      expect(verify).toMatch(/convalidated/);
      expect(verify).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
    });

    it('down.sql drops the CHECKs then the five columns, only with IF EXISTS', () => {
      const down = code('down.sql');
      expect((down.match(/DROP CONSTRAINT IF EXISTS/g) ?? []).length).toBe(6);
      expect((down.match(/DROP COLUMN IF EXISTS/g) ?? []).length).toBe(5);
      expect(down).not.toMatch(/DROP (TABLE|COLUMN|CONSTRAINT)(?! IF EXISTS)/i);
    });
  });
});
