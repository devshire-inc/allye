import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const { discover } = require('../../../../scripts/db/lib/discover.cjs');

/**
 * ALY-274.1 (AC-06, BR-02, D-05): db/migrations/*_live_push_endpoint_unique read as text, with no database.
 * The real-database proof (dedupe on duplicate rows, unique index, verify.sql) is run by the pilot against a throwaway
 * database and by `db:migrate:check`.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const MIGRATIONS = join(ROOT, 'db', 'migrations');
const PREVIOUS = '202611031701_live_request_options';
const SUFFIX = '_live_push_endpoint_unique';
const INDEX = 'live_push_subscriptions_endpoint_key';

type Folder = { id: string; steps: Array<{ fileName: string; phase: string }>; verify: string | null; down: string | null };
const folders = discover(MIGRATIONS) as Folder[];
const found = folders.find((folder) => folder.id.endsWith(SUFFIX));
const ID = found?.id ?? `<missing>${SUFFIX}`;
const read = (file: string) => readFileSync(join(MIGRATIONS, ID, file), 'utf8');
const code = (file: string) =>
  read(file)
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

describe('db/migrations live_push_endpoint_unique (ALY-274.1)', () => {
  it('sorts after live_request_options and is one pre file with verify.sql, down.sql and a README', () => {
    expect(found).toBeDefined();
    const ids = folders.map((folder) => folder.id);
    expect(ID > PREVIOUS).toBe(true);
    expect(ID).toMatch(/^\d{12}_live_push_endpoint_unique$/);
    expect(ids.indexOf(ID)).toBeGreaterThan(ids.indexOf(PREVIOUS));
    expect(found?.steps.map((step) => [step.fileName, step.phase])).toEqual([['00_schema.sql', 'pre']]);
    expect(found?.verify).not.toBeNull();
    expect(found?.down).not.toBeNull();
    expect(existsSync(join(MIGRATIONS, ID, 'README.md'))).toBe(true);
  });

  describe('00_schema.sql', () => {
    it('has the lock-timeout directive in the leading comment block and a table precondition guard', () => {
      const raw = read('00_schema.sql');
      expect(raw).toMatch(/^-- allye:lock-timeout=5s$/m);
      const leading = raw.split('\n').slice(0, raw.split('\n').findIndex((line) => line.trim() !== '' && !line.trim().startsWith('--')));
      expect(leading.join('\n')).toContain('-- allye:lock-timeout=5s');
      const sql = code('00_schema.sql');
      expect(sql).toMatch(/DO \$\$/);
      expect(sql).toMatch(/to_regclass\('public\.live_push_subscriptions'\) IS NULL/);
      expect(sql).toMatch(/RAISE EXCEPTION '[^']*precondition failed/);
    });

    it('does not open its own transaction (the runner wraps the file)', () => {
      const sql = code('00_schema.sql');
      expect(sql).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK)\b\s*;/i);
      expect(read('00_schema.sql')).not.toMatch(/allye:no-transaction/);
    });

    it('creates the unique index with the exact Prisma name, on endpoint alone and with no predicate', () => {
      const sql = code('00_schema.sql');
      expect(sql).toMatch(/CREATE UNIQUE INDEX live_push_subscriptions_endpoint_key ON public\.live_push_subscriptions \(endpoint\);/);
      expect((sql.match(/CREATE\s+(UNIQUE\s+)?INDEX/gi) ?? []).length).toBe(1);
      expect(sql).not.toMatch(/CONCURRENTLY/i);
      const statement = /CREATE UNIQUE INDEX[^;]*;/.exec(sql)![0];
      expect(statement).not.toMatch(/\bWHERE\b/i);
      expect(statement).toContain(INDEX);
    });

    it('dedupes before the index, keeping per endpoint the newest last_ok_at (nulls last, then created_at, then id)', () => {
      const sql = code('00_schema.sql');
      const del = sql.search(/DELETE FROM public\.live_push_subscriptions/);
      const index = sql.search(/CREATE UNIQUE INDEX/);
      expect(del).toBeGreaterThan(-1);
      expect(index).toBeGreaterThan(del);
      expect(sql).toMatch(/PARTITION BY endpoint/);
      expect(sql).toMatch(/PARTITION BY endpoint ORDER BY last_ok_at DESC NULLS LAST, created_at DESC, id\)/);
      expect(sql).toMatch(/row_number\(\)/i);
      expect(sql).toMatch(/\brn\s*>\s*1\b/);
    });

    it('deletes only duplicates: no TRUNCATE, no DELETE without the rank filter, one DELETE', () => {
      const sql = code('00_schema.sql');
      expect((sql.match(/\bDELETE\b/gi) ?? []).length).toBe(1);
      expect(sql).not.toMatch(/\bTRUNCATE\b/i);
      const del = /DELETE FROM[\s\S]*?;/.exec(sql)![0];
      expect(del).toMatch(/\bWHERE\b/i);
      expect(del).toMatch(/\bIN\s*\(/i);
    });

    it('keeps the old (user_id, endpoint) unique and the RLS: no drop, no policy or trigger change, no other DDL', () => {
      const sql = code('00_schema.sql');
      expect(sql).not.toMatch(/\bDROP\b/i);
      expect(sql).not.toContain('live_push_subscriptions_user_id_endpoint_key');
      expect(sql).not.toMatch(/ROW LEVEL SECURITY|CREATE POLICY|ALTER POLICY|DROP POLICY|GRANT|REVOKE/i);
      expect(sql).not.toMatch(/CREATE\s+(OR REPLACE\s+)?(TRIGGER|FUNCTION|TABLE)|ALTER TABLE|ALTER TYPE|CREATE EXTENSION/i);
      expect(sql).not.toMatch(/\bUPDATE\b|\bINSERT\b/i);
    });
  });

  describe('verify.sql and down.sql', () => {
    it('verify.sql RAISEs when the index is missing, not unique, partial, or duplicates remain; it writes nothing', () => {
      const verify = code('verify.sql');
      expect(verify).toMatch(/RAISE EXCEPTION/);
      expect(verify).toContain(INDEX);
      expect(verify).toMatch(/indisunique/);
      expect(verify).toMatch(/indpred/);
      expect(verify).toMatch(/HAVING count\(\*\) > 1/i);
      expect(verify).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|CREATE)\b/i);
    });

    it('down.sql only drops the new index, with IF EXISTS, and never the old unique', () => {
      const down = code('down.sql');
      expect(down).toMatch(/DROP INDEX IF EXISTS public\.live_push_subscriptions_endpoint_key;/);
      expect((down.match(/\bDROP\b/gi) ?? []).length).toBe(1);
      expect(down).not.toContain('user_id_endpoint_key');
      expect(down).not.toMatch(/\b(DELETE|TRUNCATE)\b/i);
    });
  });

  describe('prisma/schema.prisma', () => {
    const schema = readFileSync(join(ROOT, 'prisma', 'schema.prisma'), 'utf8');
    const model = /model LivePushSubscription \{[\s\S]*?\n\}/.exec(schema)![0];

    it('keeps the (user_id, endpoint) unique and adds the unique on endpoint', () => {
      expect(model).toMatch(/@@unique\(\[user_id, endpoint\]\)/);
      expect(model).toMatch(/@@unique\(\[endpoint\]\)/);
      expect(model).toContain('@@map("live_push_subscriptions")');
    });
  });

  it('the CI harness list is not extended: the index comes from prisma db push there', () => {
    const harness = readFileSync(join(__dirname, '..', '..', 'integration', 'agent-runs', 'agent-runs-apply.cjs'), 'utf8');
    expect(harness).not.toContain(SUFFIX);
  });
});
