import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// The runner's own discovery and transaction-control check: the folder must be accepted as is.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { discover } = require('../../../../scripts/db/lib/discover.cjs');

/**
 * ALY-54.14 (AC-15): db/migrations/202610142104_kb_core_documents_mcp_modules, read as text (no
 * database). The real-database proof is
 * src/test/integration/migrations/kb-core-documents-mcp-modules.integration.spec.ts (CI only).
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const MIGRATIONS_DIR = join(ROOT, 'db', 'migrations');
const MIGRATION_ID = '202610142104_kb_core_documents_mcp_modules';
const FOLDER = join(MIGRATIONS_DIR, MIGRATION_ID);
const POST = '00_core_documents.post.sql';

interface Step {
  migrationId: string;
  fileName: string;
  phase: 'pre' | 'post';
}

const sqlOf = (file: string) => readFileSync(join(FOLDER, file), 'utf8');

/** Strips -- line comments so prose in comments cannot satisfy or trip the rules. */
const code = (sql: string) =>
  sql
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');

interface Replacement {
  ord: number;
  mode: 'line' | 'text';
  pattern: string;
  replacement: string;
}

/** The replacement table of the post file: VALUES rows (ord, 'line' | 'text', pattern, replacement). */
function replacementsOf(sql: string): Replacement[] {
  const literal = String.raw`'((?:[^']|'')*)'`;
  const row = new RegExp(String.raw`\((\d+),\s*'(line|text)',\s*${literal},\s*${literal}\)`, 'g');
  const unquote = (text: string) => text.replace(/''/g, "'");
  return [...code(sql).matchAll(row)].map((match) => ({
    ord: Number(match[1]),
    mode: match[2] as Replacement['mode'],
    pattern: unquote(match[3]),
    replacement: unquote(match[4]),
  }));
}

/**
 * JS stand-in for PostgreSQL's regexp_replace(text, pattern, replacement, 'gn') ('line' mode) and
 * replace(text, from, to) ('text' mode). Covers only the ARE features a line pattern may use here:
 * \m / \M (word start / end), \r, \n and \1..\9 in the replacement; anything else fails the test,
 * so the stand-in cannot silently diverge from PostgreSQL. The real-database spec runs the file itself.
 */
function applyReplacement(text: string, { mode, pattern, replacement }: Replacement): string {
  if (mode === 'text') return text.split(pattern).join(replacement);
  const unsupported = pattern.replace(/\\[mMrn()]/g, '').match(/\\./);
  if (unsupported) throw new Error(`pattern escape ${unsupported[0]} is not emulated`);
  const js = pattern.replace(/\\m/g, String.raw`\b(?=\w)`).replace(/\\M/g, String.raw`\b(?<=\w)`);
  return text.replace(new RegExp(js, 'gm'), replacement.replace(/\\([1-9])/g, '$$$1'));
}

/** Every replacement of the post file, in order, as the DO block applies them to content and metadata. */
const rewrite = (text: string) =>
  replacementsOf(sqlOf(POST))
    .sort((a, b) => a.ord - b.ord)
    .reduce(applyReplacement, text);

// The live metadata (served core document, 2026-10-14) and the wording of the repo fixture
// (kb-core-documents-text.integration.spec.ts), each with its expected result written out by hand.
const LIVE_METADATA = [
  '## Handler → Modules',
  '- Productivity: todo_items',
  '- Intelligence: memories, memory_intelligence',
  '- Knowledge: work_items, modes, rules, mode_rules, documentation_items',
  '- User Config: user_core_documents',
  '- Initialization: auth, core_documents, user_core_documents',
  '- Health: health',
  '',
  '## Classification',
  '- Category: modules',
  '- Priority: high',
].join('\n');
const LIVE_EXPECTED = [
  '## Handler → Modules',
  '- Productivity: todo_items',
  '- Intelligence: memories, memory_intelligence',
  '- Knowledge: work_items, modes, rules, mode_rules, kb',
  '- User Config: user_core_documents',
  '- Initialization: auth, core_documents, user_core_documents',
  '- Health: health',
  '',
  '## Classification',
  '- Category: modules',
  '- Priority: high',
].join('\n');

describe('db/migrations 202610142104_kb_core_documents_mcp_modules (ALY-54.14, AC-15)', () => {
  it('is one post-phase file the runner accepts, applied after 202610141300_drop_legacy_documentation', () => {
    const ids = readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{12}_/.test(name)).sort();
    expect(ids.filter((id) => id.endsWith('_kb_core_documents_mcp_modules'))).toEqual([MIGRATION_ID]);
    expect(ids.indexOf(MIGRATION_ID)).toBeGreaterThan(ids.indexOf('202610141300_drop_legacy_documentation'));

    const folder = (discover(MIGRATIONS_DIR) as Array<{ id: string; steps: Step[]; verify: string | null; down: string | null }>).find(
      (candidate) => candidate.id === MIGRATION_ID,
    );
    expect(folder?.steps.map(({ fileName, phase }) => ({ fileName, phase }))).toEqual([{ fileName: POST, phase: 'post' }]);
    expect(readFileSync(join(FOLDER, 'README.md'), 'utf8')).toMatch(/^# 202610142104_kb_core_documents_mcp_modules\n/);
  });

  it('saves the original rows in its own allye_ops copy, closed to every non-owner grantee, before any update', () => {
    const sql = code(sqlOf(POST));
    const at = (pattern: RegExp) => {
      const match = pattern.exec(sql);
      expect({ pattern: pattern.source, found: Boolean(match) }).toEqual({ pattern: pattern.source, found: true });
      return match?.index ?? -1;
    };
    const created = at(/CREATE TABLE IF NOT EXISTS allye_ops\.kb_core_documents_mcp_modules_backup \(/);
    const revokePublic = at(/REVOKE ALL ON TABLE allye_ops\.kb_core_documents_mcp_modules_backup FROM PUBLIC;/);
    const fixedRoles = at(
      /FOREACH role_name IN ARRAY ARRAY\['anon', 'authenticated', 'service_role'\] LOOP\s*IF EXISTS \(SELECT 1 FROM pg_roles WHERE rolname = role_name\) THEN\s*EXECUTE format\('REVOKE ALL ON TABLE allye_ops\.kb_core_documents_mcp_modules_backup FROM %I', role_name\);/,
    );
    // Every other grantee of the table ACL and of every column ACL, owner and superusers aside.
    const tableAcl = at(
      /CROSS JOIN LATERAL aclexplode\(c\.relacl\) x[\s\S]*?WHERE c\.oid = 'allye_ops\.kb_core_documents_mcp_modules_backup'::regclass\s*AND x\.grantee <> c\.relowner\s*AND NOT r\.rolsuper\s*LOOP\s*EXECUTE format\('REVOKE ALL ON TABLE allye_ops\.kb_core_documents_mcp_modules_backup FROM %I', grant_row\.rolname\);/,
    );
    const columnAcl = at(
      /CROSS JOIN LATERAL aclexplode\(a\.attacl\) x[\s\S]*?WHERE a\.attrelid = 'allye_ops\.kb_core_documents_mcp_modules_backup'::regclass\s*AND a\.attnum > 0\s*AND NOT a\.attisdropped\s*AND x\.grantee <> c\.relowner\s*AND NOT coalesce\(r\.rolsuper, false\)\s*LOOP\s*EXECUTE format\('REVOKE ALL \(%I\) ON TABLE allye_ops\.kb_core_documents_mcp_modules_backup FROM %s', grant_row\.attname,\s*CASE WHEN grant_row\.grantee = 0 THEN 'PUBLIC' ELSE quote_ident\(grant_row\.rolname\) END\);/,
    );
    const saved = at(
      /INSERT INTO allye_ops\.kb_core_documents_mcp_modules_backup \(id, name, content, metadata, updated_at\)\s*SELECT d\.id, d\.name, d\.content, d\.metadata, d\.updated_at\s*FROM public\.core_documents d\s*WHERE d\.name IN \('fenix_mcp_modules', 'allye_mcp_modules'\)\s*ON CONFLICT \(id\) DO NOTHING;/,
    );
    const firstUpdate = at(/UPDATE public\.core_documents/);
    expect([created, revokePublic, fixedRoles, tableAcl, columnAcl, saved, firstUpdate]).toEqual(
      [created, revokePublic, fixedRoles, tableAcl, columnAcl, saved, firstUpdate].sort((a, b) => a - b),
    );
    // Its own copy: the 202610141200 copy holds other documents and its down.sql drops it.
    expect(sql).not.toMatch(/kb_core_documents_text_backup/);
  });

  it('verify.sql is read-only and raises on leftover legacy wording in the mcp_modules documents (none when they are absent) and on any non-owner privilege on the copy', () => {
    const folder = (discover(MIGRATIONS_DIR) as Array<{ id: string; verify: string | null }>).find(
      (candidate) => candidate.id === MIGRATION_ID,
    );
    expect(folder?.verify).toBe(join(FOLDER, 'verify.sql'));
    const sql = code(sqlOf('verify.sql'));
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|GRANT|REVOKE|TRUNCATE)\b/i);

    // Leftovers: an aggregate over the existing rows, so no row (document absent) means no failure.
    expect(sql).toMatch(
      /SELECT string_agg\(d\.name, ', ' ORDER BY d\.name\) INTO offenders\s*FROM public\.core_documents d\s*WHERE d\.name IN \('fenix_mcp_modules', 'allye_mcp_modules'\)/,
    );
    for (const field of ['content', 'metadata']) {
      for (const wording of ['Documentation Items', 'documentation_items']) {
        expect(sql).toContain(`strpos(d.${field}, '${wording}') > 0`);
      }
    }
    expect(sql).toMatch(
      /IF offenders IS NOT NULL THEN\s*RAISE EXCEPTION 'kb_core_documents_mcp_modules verify: legacy documentation wording still present in %', offenders;/,
    );

    expect(sql).toMatch(
      /IF to_regclass\('allye_ops\.kb_core_documents_mcp_modules_backup'\) IS NULL THEN\s*RAISE EXCEPTION/,
    );
    expect(sql).toMatch(
      /aclexplode\(c\.relacl\) x[\s\S]*?WHERE c\.oid = 'allye_ops\.kb_core_documents_mcp_modules_backup'::regclass\s*AND x\.grantee <> c\.relowner\s*AND NOT coalesce\(r\.rolsuper, false\);\s*IF leftover IS NOT NULL THEN\s*RAISE EXCEPTION 'kb_core_documents_mcp_modules verify: privileges on/,
    );
    expect(sql).toMatch(
      /aclexplode\(a\.attacl\) x[\s\S]*?WHERE a\.attrelid = 'allye_ops\.kb_core_documents_mcp_modules_backup'::regclass\s*AND a\.attnum > 0\s*AND NOT a\.attisdropped\s*AND x\.grantee <> c\.relowner\s*AND NOT coalesce\(r\.rolsuper, false\);\s*IF leftover IS NOT NULL THEN\s*RAISE EXCEPTION 'kb_core_documents_mcp_modules verify: column privileges on/,
    );
  });

  it('down.sql restores the saved text of the changed rows from the copy, then drops the copy', () => {
    const sql = code(sqlOf('down.sql'));
    const restore =
      /UPDATE public\.core_documents d\s*SET content = b\.content,\s*metadata = b\.metadata,\s*updated_at = now\(\)\s*FROM allye_ops\.kb_core_documents_mcp_modules_backup b\s*WHERE d\.id = b\.id\s*AND \(d\.content IS DISTINCT FROM b\.content OR d\.metadata IS DISTINCT FROM b\.metadata\);/.exec(
        sql,
      );
    const drop = /DROP TABLE IF EXISTS allye_ops\.kb_core_documents_mcp_modules_backup;/.exec(sql);
    expect({ restore: Boolean(restore), drop: Boolean(drop) }).toEqual({ restore: true, drop: true });
    expect(restore!.index).toBeLessThan(drop!.index);
    expect(sql).not.toMatch(/kb_core_documents_text_backup/);
  });

  describe('the replacements (PostgreSQL regexp_replace / replace emulated; real run in the CI-only DB spec)', () => {
    it.each([
      ['live wording, LF', LIVE_METADATA, LIVE_EXPECTED],
      ['live wording, CRLF', LIVE_METADATA.replace(/\n/g, '\r\n'), LIVE_EXPECTED.replace(/\n/g, '\r\n')],
      [
        'repo fixture wording, last line without a newline',
        '- Knowledge: work_items, modes, rules, documentation_items',
        '- Knowledge: work_items, modes, rules, kb',
      ],
      [
        'repo fixture wording, CRLF',
        '- Productivity: todo_items\r\n- Knowledge: work_items, modes, rules, documentation_items\r\n- Health: health\r\n',
        '- Productivity: todo_items\r\n- Knowledge: work_items, modes, rules, kb\r\n- Health: health\r\n',
      ],
      // Accepted outcome, pinned: a line that already lists kb next to documentation_items ends with kb
      // twice. Neither the live text nor any fixture has this shape.
      [
        'accepted: the line already lists kb, so kb is listed twice',
        '- Knowledge: work_items, kb, documentation_items',
        '- Knowledge: work_items, kb, kb',
      ],
    ])('lists kb instead of documentation_items in the Knowledge line (%s)', (_shape, before, after) => {
      expect(rewrite(before)).toBe(after);
    });

    it('names the knowledge base instead of any "Documentation Items" mention', () => {
      expect(rewrite('# MCP Modules\nDocumentation Items are served by the API.')).toBe(
        '# MCP Modules\nKnowledge Base are served by the API.',
      );
    });

    it('touches documentation_items only as a whole list entry of the "- Knowledge:" line', () => {
      const untouched = [
        '- Productivity: todo_items, documentation_items',
        'Knowledge: work_items, documentation_items',
        '  - Knowledge: work_items, documentation_items',
        '- Knowledge: work_items, documentation_items_archive',
        '- KNOWLEDGE: work_items|modes|documentation_items',
        '- Knowledge — work items, modes, rules, documentation',
      ].join('\n');
      expect(rewrite(untouched)).toBe(untouched);
    });

    it('is idempotent: a second pass over the result changes nothing', () => {
      for (const text of [LIVE_EXPECTED, LIVE_EXPECTED.replace(/\n/g, '\r\n'), '- Knowledge: work_items, modes, rules, kb']) {
        expect(rewrite(text)).toBe(text);
      }
      expect(rewrite(rewrite(LIVE_METADATA))).toBe(LIVE_EXPECTED);
    });

    it('rewrites content and metadata of the mcp_modules documents only, writes a row only when its text changed (updated_at, never version) and reports a skipped replacement with a NOTICE', () => {
      const sql = code(sqlOf(POST));
      const documentNames = [...sql.matchAll(/'((?:fenix|allye)_[a-z_]+)'/g)].map((match) => match[1]);
      expect([...new Set(documentNames)].sort()).toEqual(['allye_mcp_modules', 'fenix_mcp_modules']);
      expect(replacementsOf(sqlOf(POST)).map(({ ord, mode }) => ({ ord, mode }))).toEqual([
        { ord: 1, mode: 'line' },
        { ord: 2, mode: 'text' },
      ]);
      expect(sql).toMatch(/new_content\s*:=\s*regexp_replace\(doc\.content,\s*spec\.pattern,\s*spec\.replacement,\s*'gn'\)/);
      expect(sql).toMatch(/new_metadata\s*:=\s*regexp_replace\(doc\.metadata,\s*spec\.pattern,\s*spec\.replacement,\s*'gn'\)/);
      expect(sql).toMatch(/new_content\s*:=\s*replace\(doc\.content,\s*spec\.pattern,\s*spec\.replacement\)/);
      expect(sql).toMatch(/new_metadata\s*:=\s*replace\(doc\.metadata,\s*spec\.pattern,\s*spec\.replacement\)/);

      const updates = [...sql.matchAll(/UPDATE public\.core_documents([\s\S]*?);/g)].map((match) => match[1]);
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatch(/^\s*SET content = new_content,\s*metadata = new_metadata,\s*updated_at = now\(\)\s*WHERE id = doc\.id\s*$/);
      expect(sql).toMatch(
        /IF new_content IS DISTINCT FROM doc\.content OR new_metadata IS DISTINCT FROM doc\.metadata THEN\s*UPDATE public\.core_documents/,
      );
      expect(sql).toMatch(/RAISE NOTICE 'kb_core_documents_mcp_modules: [^']*skipped'/);
      expect(sql).toMatch(/RAISE NOTICE 'kb_core_documents_mcp_modules: no mcp_modules core document[^']*'/);
    });

    it('the emulation refuses an escape it does not cover', () => {
      expect(() => applyReplacement('x', { ord: 1, mode: 'line', pattern: String.raw`\d`, replacement: '' })).toThrow(
        /not emulated/,
      );
    });
  });
});
