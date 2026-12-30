import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// Runner's own parser/splitter: the test proves the files survive it unchanged.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseDirectives, splitStatements, findTransactionControl } = require(
  '../../../../scripts/db/lib/directives.cjs',
);

/**
 * ALY-38.2 (AC-02, AC-06, BR-02, D-58, D-04): the embedding v2 expand migration
 * is additive, uses the production dimension and keeps pgvector HNSW limits.
 * Offline and deterministic: reads the SQL files, no database.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const FOLDER = '202610111200_embedding_v2_expand';
const FOLDER_DIR = join(ROOT, 'db', 'migrations', FOLDER);

// EMBEDDING_DIMENSIONS is read as text from its definitions: importing those modules
// drags Prisma and the LLM stack into a SQL-text test.
function constantFrom(rel: string): number {
  const m = /export const EMBEDDING_DIMENSIONS\s*=\s*(\d+)/.exec(
    readFileSync(join(ROOT, rel), 'utf8'),
  );
  if (!m) throw new Error(`EMBEDDING_DIMENSIONS not found in ${rel}`);
  return Number(m[1]);
}
const EMBEDDING_DIMENSIONS = constantFrom(
  'src/modules/llm/infrastructure/embedding-attestation.ts',
);
const HNSW_MAX_DIMENSIONS = 2000;

const TABLES = ['memories', 'documentation_items', 'api_endpoint_embeddings'];

function sqlFiles(): string[] {
  if (!existsSync(FOLDER_DIR)) return [];
  return readdirSync(FOLDER_DIR).filter((f) => f.endsWith('.sql'));
}

function readSql(file: string): string {
  return readFileSync(join(FOLDER_DIR, file), 'utf8');
}

function allSql(): string {
  return sqlFiles().map(readSql).join('\n');
}

/** Strips -- line comments so prose in comments cannot trip the rules. */
function code(sql: string): string {
  return sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, ''))
    .join('\n');
}

describe('embedding v2 expand migration (ALY-38.2)', () => {
  it('has the folder with README, a columns file and an indexes file', () => {
    expect(existsSync(join(FOLDER_DIR, 'README.md'))).toBe(true);
    expect(sqlFiles()).toEqual([
      '01_embedding_v2_columns.sql',
      '02_embedding_v2_indexes.sql',
    ]);
  });

  it('declares every vector(N) with N == EMBEDDING_DIMENSIONS and N <= 2000', () => {
    const dims = [...code(allSql()).matchAll(/vector\((\d+)\)/gi)].map((m) =>
      Number(m[1]),
    );
    expect(dims.length).toBe(TABLES.length);
    for (const n of dims) {
      expect(n).toBe(EMBEDDING_DIMENSIONS);
      expect(n).toBeLessThanOrEqual(HNSW_MAX_DIMENSIONS);
    }
  });

  it('adds the three v2 columns idempotently to all three tables', () => {
    const sql = code(readSql('01_embedding_v2_columns.sql'));
    for (const table of TABLES) {
      expect(sql).toMatch(new RegExp(`ALTER TABLE public\\."?${table}"?`, 'i'));
    }
    expect(
      (sql.match(/ADD COLUMN IF NOT EXISTS "?embedding_v2"? vector\(768\)/gi) ?? [])
        .length,
    ).toBe(3);
    expect(
      (sql.match(/ADD COLUMN IF NOT EXISTS "?embedding_model_v2"? VARCHAR\(50\)/gi) ?? [])
        .length,
    ).toBe(3);
    expect(
      (sql.match(/ADD COLUMN IF NOT EXISTS "?embedded_at_v2"? TIMESTAMP\(3\)/gi) ?? [])
        .length,
    ).toBe(3);
  });

  it('replaces the stale model default on documentation_items and api_endpoint_embeddings only', () => {
    const sql = code(readSql('01_embedding_v2_columns.sql'));
    const defaults = [
      ...sql.matchAll(
        /ALTER TABLE public\."?(\w+)"?\s+ALTER COLUMN "?embedding_model"? SET DEFAULT 'gemini-embedding-001'/gi,
      ),
    ].map((m) => m[1]);
    expect(defaults.sort()).toEqual(
      ['api_endpoint_embeddings', 'documentation_items'].sort(),
    );
  });

  it('creates the HNSW indexes concurrently, idempotently, outside a transaction', () => {
    const raw = readSql('02_embedding_v2_indexes.sql');
    const d = parseDirectives(raw, '02');
    expect(d.transaction).toBe(false);
    expect(d.lockTimeout).toBe('60s');
    expect(d.statementTimeout).toBe('30min');
    expect(findTransactionControl(raw)).toBeNull();
    const creates = (splitStatements(raw) as string[])
      .map((s) => code(s).trim())
      .filter((s) => /^CREATE\s/i.test(s));
    expect(creates).toHaveLength(TABLES.length);
    for (const table of TABLES) {
      const s = creates.find((x) => x.includes(`ON public."${table}"`));
      expect(s).toBeDefined();
      expect(s).toMatch(/^CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_\w+_embedding_v2_hnsw/i);
      expect(s).toMatch(/USING hnsw \("embedding_v2" vector_cosine_ops\)/i);
    }
  });

  it('drops only an invalid leftover before each CREATE (self-healing)', () => {
    const stmts = (splitStatements(readSql('02_embedding_v2_indexes.sql')) as string[]).map(
      (s) => code(s).trim(),
    );
    const drops = stmts.filter((s) => /\bDROP\b/i.test(s));
    expect(drops).toHaveLength(TABLES.length);
    for (const s of drops) {
      expect(s).toMatch(/^DO \$\$/);
      expect(s).toMatch(/NOT i\.indisvalid/);
      expect(s).toMatch(/DROP INDEX public\.idx_\w+_embedding_v2_hnsw;/);
      expect(s).not.toMatch(/\bCONCURRENTLY\b/);
    }
    // every DROP guard is immediately followed by the CREATE of the same index
    stmts.forEach((s, i) => {
      if (!/\bDROP\b/i.test(s)) return;
      const name = /DROP INDEX public\.(\w+);/.exec(s)![1];
      expect(stmts[i + 1]).toMatch(new RegExp(`^CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name}\\b`));
    });
  });

  it('keeps index creation out of the transactional columns file', () => {
    expect(code(readSql('01_embedding_v2_columns.sql'))).not.toMatch(/CREATE\s+INDEX/i);
    expect(readSql('01_embedding_v2_columns.sql')).not.toMatch(/allye:no-transaction/);
  });

  it('is expand-only: no drop, type change, NOT NULL or rename (D-58)', () => {
    const sql = code(allSql());
    // the only DROP is the guarded invalid-index cleanup in the index file (see its own test)
    const withoutGuards = sql.replace(/DROP INDEX public\.idx_\w+_embedding_v2_hnsw;/g, '');
    expect(withoutGuards).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/ALTER\s+COLUMN\s+"?\w+"?\s+(SET DATA\s+)?TYPE\b/i);
    expect(sql).not.toMatch(/SET\s+NOT\s+NULL/i);
    expect(sql).not.toMatch(/\bRENAME\b/i);
    for (const f of sqlFiles()) expect(findTransactionControl(readSql(f))).toBeNull();
  });

  it('never alters the v1 embedding column, only the model default', () => {
    const sql = code(allSql());
    const alters = [...sql.matchAll(/ALTER COLUMN\s+"?(\w+)"?/gi)].map((m) => m[1]);
    expect(alters.length).toBeGreaterThan(0);
    for (const col of alters) expect(col).toBe('embedding_model');
    expect(sql).not.toMatch(/ADD COLUMN[^;]*"?\bembedding"?\s+vector/i);
  });

  it('sorts after every migration folder that existed when it was created', () => {
    // Later migrations (for example the kb folders) legitimately sort after this one, so the
    // check is pinned to the last folder of develop at creation time instead of "all others".
    const lastAtCreation = '202610082139_skill_distribution_runtime_version';
    const others = readdirSync(join(ROOT, 'db', 'migrations'), { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== FOLDER && d.name <= lastAtCreation)
      .map((d) => d.name);
    expect(others.length).toBeGreaterThan(0);
    for (const o of others) expect(FOLDER > o).toBe(true);
    expect(FOLDER > lastAtCreation).toBe(true);
  });

  it('prisma schema declares the v2 fields and no stale text-embedding-004 default', () => {
    const schema = readFileSync(join(ROOT, 'prisma', 'schema.prisma'), 'utf8');
    expect(schema).not.toContain('text-embedding-004');
    // memories and api_endpoint_embeddings: documentation_items was dropped in ALY-62.4
    // (db/migrations/202610141300_drop_legacy_documentation).
    expect(
      (schema.match(/embedding_v2\s+Unsupported\("vector\(768\)"\)\?/g) ?? []).length,
    ).toBe(2);
    expect(
      (schema.match(/embedding_model_v2\s+String\?\s+@db\.VarChar\(50\)/g) ?? []).length,
    ).toBe(2);
    expect((schema.match(/embedded_at_v2\s+DateTime\?/g) ?? []).length).toBe(2);
  });
});
