import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const { discover } = require('../../../../scripts/db/lib/discover.cjs');

/**
 * ALY-173 (AC-01, AC-04, AC-07, AC-08, BR-02, BR-04, D-04): the two migration folders read as text, with no
 * database (the real run is the CI-only spec src/test/integration/migrations/core-documents-drop.integration.spec.ts
 * and the drift gate). Pins the properties a reviewer would otherwise have to trust.
 */
const MIGRATIONS = join(__dirname, '..', '..', '..', '..', 'db', 'migrations');
const ARCHIVE_ID = '202610211200_archive_drop_core_documents';
const FN_ID = '202610211210_drop_default_team_backfill_fn';
const read = (id: string, file: string) => readFileSync(join(MIGRATIONS, id, file), 'utf8');
/** SQL without comment lines, so wording in comments never satisfies or breaks a rule. */
const code = (id: string, file: string) =>
  read(id, file)
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

describe('db/migrations 202610211200_archive_drop_core_documents (ALY-173)', () => {
  const folders = discover(MIGRATIONS) as Array<{
    id: string;
    steps: Array<{ fileName: string; phase: string; directives: { lockTimeout?: string; statementTimeout?: string; transaction: boolean } }>;
    verify: string | null;
    down: string | null;
  }>;
  const folder = (id: string) => folders.find((candidate) => candidate.id === id);

  it('is discovered after the latest earlier folder, with two post files, a verify.sql, a down.sql and a README', () => {
    const archive = folder(ARCHIVE_ID);
    expect(archive?.steps.map((step) => [step.fileName, step.phase])).toEqual([
      ['00_archive.post.sql', 'post'],
      ['10_drop.post.sql', 'post'],
    ]);
    expect(archive?.verify).not.toBeNull();
    expect(archive?.down).not.toBeNull();
    expect(existsSync(join(MIGRATIONS, ARCHIVE_ID, 'README.md'))).toBe(true);
    const ids = folders.map((candidate) => candidate.id);
    const later = ids.filter((id) => id > ARCHIVE_ID);
    expect(later[0]).toBe(FN_ID);
    expect(ids.indexOf(ARCHIVE_ID)).toBeLessThan(ids.indexOf(FN_ID));
  });

  describe('00_archive.post.sql', () => {
    const sql = code(ARCHIVE_ID, '00_archive.post.sql');

    it('creates the restricted allye_ops archive with a primary key, no FKs or indexes, and copies missing ids only', () => {
      expect(sql).toMatch(/CREATE SCHEMA IF NOT EXISTS allye_ops;/);
      expect(sql).toMatch(/REVOKE ALL ON SCHEMA allye_ops FROM PUBLIC;/);
      expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS allye_ops\.%I \(LIKE public\.%I, PRIMARY KEY \(id\)\)/);
      expect(sql).not.toMatch(/INCLUDING (ALL|INDEXES|CONSTRAINTS)/);
      expect(sql).not.toMatch(/FOREIGN KEY|REFERENCES/);
      expect(sql).toMatch(/'archived_' \|\| src_name/);
      expect(sql).toMatch(/LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE/);
      expect(sql).toMatch(/WHERE NOT EXISTS \(SELECT 1 FROM allye_ops\.%1\$I a WHERE a\.id = s\.id\)/);
    });

    it('locks the sources before creating or copying anything', () => {
      expect(sql.indexOf('SHARE ROW EXCLUSIVE')).toBeGreaterThan(-1);
      expect(sql.indexOf('SHARE ROW EXCLUSIVE')).toBeLessThan(sql.indexOf('CREATE TABLE IF NOT EXISTS allye_ops'));
      expect(sql.indexOf('SHARE ROW EXCLUSIVE')).toBeLessThan(sql.indexOf('INSERT INTO allye_ops'));
    });

    it('removes every grant: PUBLIC, the PostgREST roles guarded by pg_roles, table and column ACL sweeps, default privileges, RLS without policies', () => {
      expect(sql).toMatch(/REVOKE ALL ON TABLE allye_ops\.%I FROM PUBLIC/);
      expect(sql).toMatch(/FOREACH role_name IN ARRAY ARRAY\['anon', 'authenticated', 'service_role'\] LOOP\s+IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = role_name\)/);
      expect(sql).toMatch(/aclexplode\(c\.relacl\)[\s\S]*?x\.grantee <> c\.relowner\s+AND NOT r\.rolsuper/);
      expect(sql).toMatch(/aclexplode\(a\.attacl\)[\s\S]*?x\.grantee <> c\.relowner/);
      expect(sql).toMatch(/aclexplode\(n\.nspacl\)[\s\S]*?x\.grantee <> n\.nspowner\s+AND NOT r\.rolsuper/);
      expect(sql).toMatch(/ALTER DEFAULT PRIVILEGES IN SCHEMA allye_ops REVOKE ALL ON TABLES FROM PUBLIC/);
      expect(sql).toMatch(/ENABLE ROW LEVEL SECURITY/);
      expect(sql).not.toMatch(/CREATE POLICY|\bGRANT\b/);
    });

    it('prints a report-only credential count and never a value', () => {
      expect(sql).toMatch(/credential-like text \(report only/);
      expect(sql).not.toMatch(/RAISE (NOTICE|EXCEPTION)[^;]*\b(content|metadata)\b[^;]*,\s*[a-z_.]*(content|metadata)\s*[,;]/);
    });
  });

  describe('10_drop.post.sql', () => {
    const sql = code(ARCHIVE_ID, '10_drop.post.sql');

    it('has a 5 second lock timeout and a statement timeout, and runs in the runner transaction', () => {
      const step = folder(ARCHIVE_ID)?.steps.find((candidate) => candidate.fileName === '10_drop.post.sql');
      expect(step?.directives.lockTimeout).toBe('5s');
      expect(step?.directives.statementTimeout).toBeDefined();
      expect(step?.directives.transaction).toBe(true);
    });

    it('locks both tables ACCESS EXCLUSIVE before checking or dropping anything', () => {
      const lock = sql.indexOf("LOCK TABLE %s IN ACCESS EXCLUSIVE MODE");
      expect(lock).toBeGreaterThan(-1);
      expect(lock).toBeLessThan(sql.indexOf('SELECT count(*)'));
      expect(lock).toBeLessThan(sql.indexOf('EXCEPT'));
      expect(lock).toBeLessThan(sql.indexOf('DROP TABLE'));
      expect(sql).toMatch(/ORDER BY n DESC/); // user_core_documents first, the same order as 00_archive.post.sql
    });

    it('proves every source id is archived and every row md5 equal, raising before any DROP, and prints observed counts', () => {
      expect(sql).toMatch(/NOT EXISTS \(SELECT 1 FROM allye_ops\.%I a WHERE a\.id = s\.id\)/);
      expect(sql).toMatch(/md5\(ROW\(%1\$s\)::text\).*EXCEPT SELECT a\.id, md5\(ROW\(%1\$s\)::text\)/s);
      expect(sql).toMatch(/RAISE EXCEPTION 'archive_drop_core_documents drop refused: % row\(s\) of public\.% are not in/);
      expect(sql).toMatch(/RAISE EXCEPTION 'archive_drop_core_documents drop refused: % row\(s\) of public\.% differ from/);
      expect(sql).toMatch(/RAISE NOTICE 'archive_drop_core_documents drop: public\.% rows=% archive_rows=% archive_only=%/);
      expect(sql.lastIndexOf('RAISE EXCEPTION')).toBeLessThan(sql.indexOf('DROP TABLE'));
    });

    it('drops with RESTRICT, never CASCADE, and only guarded by IF EXISTS', () => {
      expect(sql).toMatch(/DROP TABLE IF EXISTS public\.user_core_documents RESTRICT;/);
      expect(sql).toMatch(/DROP TABLE IF EXISTS public\.core_documents RESTRICT;/);
      expect(sql).not.toMatch(/CASCADE|TRUNCATE|DELETE FROM/);
    });
  });

  describe('verify.sql and down.sql', () => {
    it('verify.sql asserts RLS, no policies, a primary key, zero grantees on tables, columns and schema, and the dropped tables', () => {
      const sql = code(ARCHIVE_ID, 'verify.sql');
      expect(sql).toMatch(/relrowsecurity/);
      expect(sql).toMatch(/pg_policy/);
      expect(sql).toMatch(/contype = 'p'/);
      expect(sql).toMatch(/aclexplode\(c\.relacl\)/);
      expect(sql).toMatch(/aclexplode\(a\.attacl\)/);
      expect(sql).toMatch(/aclexplode\(s\.nspacl\)/);
      expect(sql).toMatch(/has_table_privilege\(r\.oid, (src|arch),/);
      expect(sql).toMatch(/still exists after 10_drop\.post\.sql/);
    });

    it('down.sql refuses when a table exists, restores from the archive with the original constraint names, RLS and revokes', () => {
      const sql = code(ARCHIVE_ID, 'down.sql');
      expect(sql.indexOf('RAISE EXCEPTION')).toBeLessThan(sql.indexOf('CREATE TABLE'));
      expect(sql).toMatch(/to_regclass\('public\.core_documents'\) IS NOT NULL OR to_regclass\('public\.user_core_documents'\) IS NOT NULL/);
      expect(sql).toMatch(/to_regclass\('allye_ops\.archived_core_documents'\) IS NULL OR to_regclass\('allye_ops\.archived_user_core_documents'\) IS NULL/);
      for (const name of [
        'core_documents_pkey',
        'user_core_documents_pkey',
        'core_documents_name_key',
        'user_core_documents_name_user_id_key',
        'user_core_documents_user_id_idx',
        'user_core_documents_user_id_fkey',
      ]) {
        expect(sql).toContain(`"${name}"`);
      }
      expect(sql).toMatch(/ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID/);
      expect(sql).toMatch(/INSERT INTO public\."core_documents"[\s\S]*FROM allye_ops\.archived_core_documents/);
      expect(sql).toMatch(/INSERT INTO public\."user_core_documents"[\s\S]*FROM allye_ops\.archived_user_core_documents/);
      expect(sql.indexOf('INSERT INTO public."user_core_documents"')).toBeLessThan(sql.indexOf('ADD CONSTRAINT "user_core_documents_user_id_fkey"'));
      expect(sql).toMatch(/ALTER TABLE public\."core_documents" ENABLE ROW LEVEL SECURITY;/);
      expect(sql).toMatch(/ALTER TABLE public\."user_core_documents" ENABLE ROW LEVEL SECURITY;/);
      expect(sql).toMatch(/REVOKE ALL ON TABLE public\."core_documents", public\."user_core_documents" FROM PUBLIC;/);
      expect(sql).toMatch(/ARRAY\['anon', 'authenticated', 'service_role'\][\s\S]*pg_roles/);
      expect(sql).not.toMatch(/DROP TABLE|DROP FUNCTION/);
    });
  });
});

describe('db/migrations 202610211210_drop_default_team_backfill_fn (ALY-173 AC-04, BR-04, D-04)', () => {
  const FN_SOURCE = '202610041200_team_follows_project/10_default_team_backfill_fn.sql';

  it('drops only backfill_default_team_from_core_doc() with its explicit signature, without CASCADE, after the dependency checks', () => {
    const sql = code(FN_ID, '00_drop_fn.post.sql');
    expect(sql).toMatch(/DROP FUNCTION IF EXISTS public\.backfill_default_team_from_core_doc\(\);/);
    expect(sql).not.toMatch(/CASCADE|try_jsonb|user_tenant_settings/);
    expect(sql).toMatch(/cron\.job/);
    expect(sql).toMatch(/pg_proc/);
    expect(sql).toMatch(/pg_depend/);
    expect(sql.indexOf('RAISE EXCEPTION')).toBeLessThan(sql.indexOf('DROP FUNCTION'));
  });

  it('down.sql recreates the function exactly as 10_default_team_backfill_fn.sql lines 39-120 define it, and prints a notice instead of refusing while the tables are missing', () => {
    const original = readFileSync(join(MIGRATIONS, FN_SOURCE), 'utf8').split('\n').slice(38, 120).join('\n');
    const down = read(FN_ID, 'down.sql');
    expect(original).toMatch(/^CREATE OR REPLACE FUNCTION public\.backfill_default_team_from_core_doc\(\)/);
    expect(down).toContain(original);
    expect(down.indexOf("to_regclass('public.user_core_documents') IS NULL")).toBeLessThan(down.indexOf(original));
    expect(down).toMatch(/RAISE NOTICE 'drop_default_team_backfill_fn down/);
    expect(down).not.toMatch(/RAISE EXCEPTION/);
  });

  it('verify.sql checks the function, its mentions and cron jobs are gone and touches no table', () => {
    const sql = code(FN_ID, 'verify.sql');
    expect(sql).toMatch(/p\.proname = 'backfill_default_team_from_core_doc'/);
    expect(sql).not.toMatch(/ALTER TABLE|DROP CONSTRAINT|user_tenant_settings/);
    expect(existsSync(join(MIGRATIONS, FN_ID, 'README.md'))).toBe(true);
  });
});
