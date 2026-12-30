import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import type { Pool, PoolClient } from 'pg';
import {
  MIGRATION_SPEC_LOCK_KEY,
  MIGRATION_SPEC_LOCK_SQL,
  withMigrationSpecTransaction,
} from '../../integration/migrations/migration-spec-lock.js';

/**
 * ALY-54.7 / AC-16: the migration integration specs share one CI database and take role, schema and
 * allye_ops locks in different orders inside their transactions. Every transaction they open goes
 * through src/test/integration/migrations/migration-spec-lock.ts, which takes one shared pg advisory
 * transaction lock as its first statement, so the specs serialize on the database whatever their
 * internal order. This spec runs locally (no database): it reads every migration spec and fails when
 * one opens a transaction, a connection or a statement outside the helper (an explicit allowlist names
 * the existing read/autocommit calls, each with its reason), or does not use the helper. Synthetic cases
 * prove the detector cannot pass vacuously.
 */
const SRC_ROOT = join(__dirname, '..', '..', '..');
const MIGRATIONS_DIR = join(SRC_ROOT, 'test', 'integration', 'migrations');
const HELPER_IMPORT = /from\s+['"]\.\/migration-spec-lock\.js['"]/;

type BypassKind =
  | 'transaction statement'
  | 'prisma transaction'
  | 'prisma raw sql'
  | 'pool connection or statement'
  | 'separate client'
  | 'pool under another name'
  | 'aliased pg import'
  | 'scripts/db import';

interface Bypass {
  kind: BypassKind;
  line: number;
  /** The trimmed source line where the match starts. */
  text: string;
}

interface Literal {
  /** Index of the opening quote. */
  start: number;
  content: string;
}

/**
 * The string literals ('...', "...", `...`) of a TS source, comments skipped, plus the source with
 * comments and literal contents blanked (same length, newlines kept) for the code rules. A light
 * scanner, not a parser: '...' and "..." end at a newline; `${...}` stays inside its template.
 */
function tokenize(source: string): { literals: Literal[]; code: string } {
  const literals: Literal[] = [];
  const code = source.split('');
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k += 1) if (code[k] !== '\n') code[k] = ' ';
  };
  let i = 0;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    if (two === '//' || two === '/*') {
      const close = source.indexOf(two === '//' ? '\n' : '*/', i + 2);
      const stop = close < 0 ? source.length : two === '//' ? close : close + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    const quote = source[i];
    if (quote === "'" || quote === '"' || quote === '`') {
      let j = i + 1;
      while (j < source.length && source[j] !== quote && (quote === '`' || source[j] !== '\n')) {
        j += source[j] === '\\' ? 2 : 1;
      }
      literals.push({ start: i, content: source.slice(i + 1, j) });
      blank(i + 1, j);
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return { literals, code: code.join('') };
}

/** Dollar-quoted bodies ($$ ... $$, $tag$ ... $tag$): PL/pgSQL, whose BEGIN / END are not transactions. */
const DOLLAR_QUOTED = /\$([A-Za-z_][A-Za-z_0-9]*)?\$[\s\S]*?\$\1\$/g;
/** Statements that open or end a transaction (ROLLBACK TO SAVEPOINT stays inside it). */
const TX_STATEMENT = String.raw`(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ABORT|ROLLBACK(?!\s+TO\b)|PREPARE\s+TRANSACTION)\b`;
/** At the start of a literal, or after a statement terminator inside it. */
const TX_IN_SQL = new RegExp(String.raw`(?:^|;)\s*${TX_STATEMENT}`, 'i');

const CODE_PATTERNS: Array<{ kind: BypassKind; pattern: RegExp }> = [
  { kind: 'prisma transaction', pattern: /\$transaction\s*\(/g },
  { kind: 'prisma raw sql', pattern: /\$(?:queryRaw|executeRaw)(?:Unsafe)?\b/g },
  { kind: 'pool connection or statement', pattern: /\b\w*[pP]ool\??\.(?:connect|query)\s*\(/g },
  { kind: 'separate client', pattern: /\bnew\s+(?:\w+\.)?Client\s*\(/g },
];

/** `new Pool(` (or `new pg.Pool(`) must be assigned to a *pool identifier, which the pool rule watches. */
const NEW_POOL = /\bnew\s+(?:\w+\.)?Pool\s*\(/g;
const POOL_NAME = /^\w*[pP]ool$/;

/** Pool / Client imported from pg under another name would escape the construction rules. */
const PG_BINDINGS = [/\bimport\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*['"]pg['"]/g, /\{([^{}]*)\}\s*=\s*require\s*\(\s*['"]pg['"]\s*\)/g];

/** scripts/db exports that are data or pure functions: the spec runs them on the helper's client. */
const PURE_SCRIPTS_DB_EXPORTS: Record<string, string> = {
  BOOTSTRAP_SQL: 'the ledger bootstrap SQL text, run by the spec on the helper client',
  splitStatements: 'a pure SQL splitter, no database access',
  EXPOSED_TABLES_SQL: 'exposure report SQL text, run by the spec on the helper client',
  BACKUP_TABLES_SQL: 'exposure report SQL text, run by the spec on the helper client',
  ARCHIVED_TABLES_SQL: 'exposure report SQL text, run by the spec on the helper client',
  runReport: 'takes an injected query function and opens no connection of its own',
};
const DESTRUCTURED_BINDING = [/\{([^{}]*)\}\s*=\s*require\s*\(\s*$/, /\bimport\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*$/];

/** `{ a, b: c, d as e }` -> [[a, a], [b, c], [d, e]] (imported name, local name). */
const bindingNames = (list: string): Array<[string, string]> =>
  list
    .split(',')
    .map((name) => name.trim().split(/\s*:\s*|\s+as\s+/))
    .filter(([name]) => Boolean(name))
    .map(([name, alias]) => [name, alias ?? name]);

/** Every place where a migration spec reaches the database or opens a transaction without the helper. */
function lockBypasses(source: string): Bypass[] {
  const lines = source.split('\n');
  const at = (kind: BypassKind, index: number): Bypass => {
    const line = source.slice(0, index).split('\n').length;
    return { kind, line, text: lines[line - 1].trim() };
  };
  const { literals, code } = tokenize(source);
  const found: Bypass[] = [];

  for (const { start, content } of literals) {
    if (TX_IN_SQL.test(content.replace(DOLLAR_QUOTED, ' '))) found.push(at('transaction statement', start));
    if (/\bscripts\/db\//.test(content)) {
      // Runner / ledger functions run their own statements; only data and pure helpers may be imported.
      const statement = code.slice(0, start).slice(code.slice(0, start).lastIndexOf(';') + 1);
      const names = DESTRUCTURED_BINDING.map((pattern) => pattern.exec(statement)?.[1]).find((list) => list !== undefined);
      if (names === undefined || bindingNames(names).some(([name]) => !(name in PURE_SCRIPTS_DB_EXPORTS))) {
        found.push(at('scripts/db import', start));
      }
    }
  }
  for (const { kind, pattern } of CODE_PATTERNS) {
    for (const match of code.matchAll(pattern)) found.push(at(kind, match.index ?? 0));
  }
  for (const match of code.matchAll(NEW_POOL)) {
    const target = /([\w$]+)\s*=\s*$/.exec(code.slice(0, match.index))?.[1];
    if (!target || !POOL_NAME.test(target)) found.push(at('pool under another name', match.index ?? 0));
  }
  for (const pattern of PG_BINDINGS) {
    for (const match of source.matchAll(pattern)) {
      const aliased = bindingNames(match[1]).some(([name, local]) => (name === 'Pool' || name === 'Client') && local !== name);
      if (aliased) found.push(at('aliased pg import', match.index ?? 0));
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/** Kinds an allowlist entry may cover: autocommit or read access, never a transaction statement. */
const ALLOWLISTABLE: BypassKind[] = ['pool connection or statement', 'separate client', 'prisma raw sql'];

interface Allowed {
  spec: string;
  /** The trimmed source line, exactly; one entry covers one occurrence. */
  text: string;
  reason: string;
}

/** Existing legitimate calls outside the helper. A new, uncategorised one fails the scan. */
const ALLOWED: Allowed[] = [
  {
    spec: 'test/integration/migrations/drop-legacy-documentation.integration.spec.ts',
    text: 'const client = await pool.connect();',
    reason: 'AC-10 evaluates the migration regex with read-only SELECTs: no transaction, no DDL, no role or schema',
  },
  {
    spec: 'test/integration/migrations/core-documents-drop.integration.spec.ts',
    text: 'const blocker = await pool.connect();',
    reason: 'ALY-173 AC-08 holds a competing ACCESS SHARE lock from a second connection (one autocommit SELECT with pg_sleep, no transaction, no DDL) so the 5 s lock timeout of 10_drop.post.sql can fire',
  },
];

/** Splits the bypasses of `files` into allowlisted ones and the rest; reports allowlist entries never used. */
function classify(files: Array<{ spec: string; source: string }>, allowed: Allowed[]) {
  const unused = [...allowed];
  const unexpected: string[] = [];
  for (const { spec, source } of files) {
    for (const bypass of lockBypasses(source)) {
      const entry = ALLOWLISTABLE.includes(bypass.kind)
        ? unused.findIndex((candidate) => candidate.spec === spec && candidate.text === bypass.text)
        : -1;
      if (entry >= 0) unused.splice(entry, 1);
      else unexpected.push(`${spec}:${bypass.line} [${bypass.kind}] ${bypass.text}`);
    }
  }
  return { unexpected, unused };
}

function migrationSpecs(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return migrationSpecs(path);
    return name.endsWith('.spec.ts') ? [path] : [];
  });
}

describe('migration integration specs take one shared lock (ALY-54 AC-16)', () => {
  const specs = migrationSpecs(MIGRATIONS_DIR);
  const rel = (path: string) => relative(SRC_ROOT, path);

  it('finds the migration integration specs (the scan is not vacuous)', () => {
    expect(specs.map(rel)).toEqual(
      expect.arrayContaining([
        'test/integration/migrations/core-documents-drop.integration.spec.ts',
        'test/integration/migrations/drop-legacy-documentation.integration.spec.ts',
        'test/integration/migrations/kb-core-documents-text.integration.spec.ts',
        'test/integration/migrations/team-follows-project.integration.spec.ts',
      ]),
    );
  });

  const scan = () => classify(specs.map((path) => ({ spec: rel(path), source: readFileSync(path, 'utf8') })), ALLOWED);

  it('no migration spec opens a transaction, a connection or a statement outside the helper (allowlist aside)', () => {
    expect(scan().unexpected).toEqual([]);
  });

  it('every allowlist entry still matches a call and gives its reason', () => {
    expect(scan().unused).toEqual([]);
    expect(ALLOWED.filter((entry) => entry.reason.trim().length === 0)).toEqual([]);
  });

  it('every migration spec imports the shared lock helper', () => {
    const missing = specs.filter((path) => !HELPER_IMPORT.test(readFileSync(path, 'utf8'))).map(rel);
    expect(missing).toEqual([]);
  });

  describe('the detector', () => {
    it.each([
      // SQL transaction statements, on one line or spread over several.
      ["await client.query('BEGIN');"],
      ['await client.query("begin")'],
      ['await client.query(`BEGIN ISOLATION LEVEL SERIALIZABLE`)'],
      ["await client.query('START TRANSACTION')"],
      ['await client.query(`\n  BEGIN;\n`)'],
      ["await client.query(\n  `\n    START\n    TRANSACTION`,\n)"],
      ["await client.query('COMMIT')"],
      ['await client.query("commit;")'],
      ['await client.query(`\n  COMMIT\n`)'],
      ["await client.query('ROLLBACK')"],
      ['await client.query("rollback;")'],
      ["await client.query('END')"],
      ["await client.query('ABORT')"],
      ["await client.query(`PREPARE TRANSACTION 'migration_spec'`)"],
      // A transaction statement after a terminator inside one literal.
      ["await client.query('SELECT 1; COMMIT')"],
      ['await client.query(`UPDATE t SET x = 1;\n  END`)'],
      ["await client.query(`CREATE TABLE t (id int); ROLLBACK`)"],
      // Prisma transactions and raw SQL.
      ['await prisma.$transaction(async (tx) => tx.user.count())'],
      ['await prisma.$transaction([a, b])'],
      ['await prisma.$executeRaw`CREATE SCHEMA IF NOT EXISTS allye_ops`'],
      ["await prisma.$queryRawUnsafe('SELECT 1')"],
      // Connections and statements outside the helper.
      ['const client = await pool.connect();'],
      ["await pool.query('CREATE SCHEMA IF NOT EXISTS allye_ops')"],
      ['const admin = new Client({ connectionString: url });'],
      ['const admin = new pg.Client();'],
      // Connections tied to construction, not names (a pool under another name, aliased pg imports).
      ["const admin = new Pool({ connectionString: url });\nawait admin.query('x');"],
      ['const admin = new pg.Pool();'],
      ['await withMigrationSpecTransaction(new Pool(), body);'],
      ["import { Pool as PgPool } from 'pg';"],
      ["import { Client as Connection, PoolClient } from 'pg';"],
      ["const { Pool: P } = require('pg');"],
      // Runner / ledger functions of scripts/db (they run their own statements and transactions).
      ["const { bootstrapLedger } = require('../../../../scripts/db/lib/ledger.cjs');"],
      ["const { BOOTSTRAP_SQL, bootstrapLedger } = require('../../../../scripts/db/lib/ledger.cjs');"],
      ["const ledger = require('../../../../scripts/db/lib/ledger.cjs');"],
      ["import { applyMigrations } from '../../../../scripts/db/migrate.cjs';"],
    ])('flags %s', (source) => {
      expect(lockBypasses(source)).toHaveLength(1);
    });

    it.each([
      ["`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'x') THEN CREATE ROLE x NOLOGIN; END IF; END $$`"],
      ['`DO $$\nDECLARE\n  role_name text;\nBEGIN\n  NULL;\nEND\n$$`'],
      ["await client.query('SAVEPOINT migration_file')"],
      ["await client.query('ROLLBACK TO SAVEPOINT migration_file')"],
      ["await client.query('RELEASE SAVEPOINT migration_file')"],
      ["await client.query('SAVEPOINT a; RELEASE SAVEPOINT a; ROLLBACK TO SAVEPOINT b')"],
      ['`DO $tag$ BEGIN PERFORM 1; END; $tag$`'],
      ["// await client.query('BEGIN') here would bypass the lock; END"],
      ["/* client.query('COMMIT') */ const x = 1;"],
      ['const BEGIN_MARKER = 1;'],
      ["const { BOOTSTRAP_SQL } = require('../../../../scripts/db/lib/ledger.cjs');"],
      ["const { splitStatements } = require('../../../../scripts/db/lib/directives.cjs');"],
      ['pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });'],
      ['this.pool = new pg.Pool();'],
      ['const adminPool = new Pool();'],
      ["import { Pool, PoolClient } from 'pg';"],
      ["import type { Pool, PoolClient } from 'pg';"],
      ['prisma = new PrismaClient({ datasources: { db: { url } } });'],
      ['await pool?.end();'],
      ['await withMigrationSpecTransaction(pool, (client) => client.query(sql), { commit: true });'],
    ])('does not flag %s', (source) => {
      expect(lockBypasses(source)).toEqual([]);
    });

    it('reports the line where a multi-line opener starts', () => {
      expect(lockBypasses("const a = 1;\nawait client.query(\n  `\n  BEGIN`,\n);")).toEqual([
        { kind: 'transaction statement', line: 3, text: '`' },
      ]);
    });

    describe('the allowlist', () => {
      const spec = 'test/integration/migrations/x.integration.spec.ts';
      const allowed: Allowed[] = [{ spec, text: 'const client = await pool.connect();', reason: 'read-only' }];

      it('covers one occurrence per entry; a second, uncategorised one fails', () => {
        const once = 'const client = await pool.connect();';
        expect(classify([{ spec, source: once }], allowed)).toEqual({ unexpected: [], unused: [] });
        expect(classify([{ spec, source: `${once}\n${once}` }], allowed).unexpected).toEqual([
          `${spec}:2 [pool connection or statement] const client = await pool.connect();`,
        ]);
      });

      it('only covers its own spec, and never a transaction statement', () => {
        expect(classify([{ spec: 'other.spec.ts', source: 'const client = await pool.connect();' }], allowed).unexpected).toHaveLength(1);
        const begin: Allowed[] = [{ spec, text: "await client.query('BEGIN');", reason: 'not allowed' }];
        expect(classify([{ spec, source: "await client.query('BEGIN');" }], begin).unexpected).toHaveLength(1);
      });

      it('a multi-line pool.query with DDL in team-follows-project is flagged against the real allowlist', () => {
        const teamFollows = 'test/integration/migrations/team-follows-project.integration.spec.ts';
        const source = 'const { rows } = await pool.query(\n  `CREATE SCHEMA IF NOT EXISTS allye_ops`,\n);';
        expect(classify([{ spec: teamFollows, source }], ALLOWED).unexpected).toEqual([
          `${teamFollows}:1 [pool connection or statement] const { rows } = await pool.query(`,
        ]);
      });

      it('reports an entry that no longer matches any call', () => {
        expect(classify([{ spec, source: 'const x = 1;' }], allowed).unused).toEqual(allowed);
      });
    });

    it('does not accept a spec without the helper import', () => {
      expect(HELPER_IMPORT.test("import { describeDb } from '../modules/projects/projects-db.harness.js';")).toBe(false);
      expect(HELPER_IMPORT.test("import { withMigrationSpecTransaction } from './migration-spec-lock.js';")).toBe(true);
    });
  });
});

/** The statement the helper uses to read the current (top-level) transaction id. */
const TXID = 'SELECT txid_current()::text AS txid';

/**
 * A pool whose single client records every statement (with its parameters) and its release. `failing`
 * maps a statement text to the error message it throws; `txids` are the successive txid_current()
 * answers (the same id twice by default: the body stayed in the locked transaction).
 */
function recordingPool(failing: Record<string, string> = {}, txids: string[] = ['42', '42']) {
  const log: string[] = [];
  const client = {
    query: jest.fn(async (text: string, values?: unknown[]) => {
      log.push(values ? `${text} ${JSON.stringify(values)}` : text);
      if (failing[text]) throw new Error(failing[text]);
      return { rows: text === TXID ? [{ txid: txids.shift() }] : [] };
    }),
    release: jest.fn((error?: Error | boolean) => {
      log.push(error instanceof Error ? `release(${error.message})` : 'release');
    }),
  };
  const pool = { connect: jest.fn(async () => client) } as unknown as Pool;
  return { pool, log };
}

describe('withMigrationSpecTransaction (ALY-54 AC-16)', () => {
  const LOCK = `${MIGRATION_SPEC_LOCK_SQL} ${JSON.stringify([MIGRATION_SPEC_LOCK_KEY])}`;
  const selectBody = async (client: PoolClient) => {
    await client.query('SELECT body');
  };
  const failingBody = async () => {
    throw new Error('body failed');
  };

  it('takes one pg advisory transaction lock on a fixed key', () => {
    expect(MIGRATION_SPEC_LOCK_SQL).toBe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))');
    expect(MIGRATION_SPEC_LOCK_KEY).toBe('allye:migration-integration-specs');
  });

  it('by default opens the transaction, takes the lock as its first statement, runs the body, checks it is still the locked transaction and always rolls back', async () => {
    const { pool, log } = recordingPool();
    const result = await withMigrationSpecTransaction(pool, async (client) => {
      await client.query('SELECT body');
      return 42;
    });
    expect(result).toBe(42);
    expect(log).toEqual(['BEGIN', LOCK, TXID, 'SELECT body', TXID, 'ROLLBACK', 'release']);
  });

  it('in commit mode takes the same lock first, checks the transaction and commits', async () => {
    const { pool, log } = recordingPool();
    await withMigrationSpecTransaction(pool, selectBody, { commit: true });
    expect(log).toEqual(['BEGIN', LOCK, TXID, 'SELECT body', TXID, 'COMMIT', 'release']);
  });

  const MODES = [
    ['rollback', {}],
    ['commit', { commit: true }],
  ] as const;

  it.each(MODES)('in %s mode a failing body rolls back, releases the client and rethrows', async (_mode, options) => {
    const { pool, log } = recordingPool();
    await expect(withMigrationSpecTransaction(pool, failingBody, options)).rejects.toThrow('body failed');
    expect(log).toEqual(['BEGIN', LOCK, TXID, 'ROLLBACK', 'release']);
  });

  it.each(MODES)(
    'in %s mode, when the ROLLBACK after a failing body fails too, rethrows the body error and destroys the client',
    async (_mode, options) => {
      const { pool, log } = recordingPool({ ROLLBACK: 'connection lost' });
      await expect(withMigrationSpecTransaction(pool, failingBody, options)).rejects.toThrow('body failed');
      expect(log).toEqual(['BEGIN', LOCK, TXID, 'ROLLBACK', 'release(connection lost)']);
    },
  );

  it('a failing BEGIN is rolled back and rethrown; the body never runs', async () => {
    const { pool, log } = recordingPool({ BEGIN: 'begin failed' });
    await expect(withMigrationSpecTransaction(pool, selectBody)).rejects.toThrow('begin failed');
    expect(log).toEqual(['BEGIN', 'ROLLBACK', 'release']);
  });

  it('a failing lock is rolled back and rethrown; the body never runs', async () => {
    const { pool, log } = recordingPool({ [MIGRATION_SPEC_LOCK_SQL]: 'lock failed' });
    await expect(withMigrationSpecTransaction(pool, selectBody, { commit: true })).rejects.toThrow('lock failed');
    expect(log).toEqual(['BEGIN', LOCK, 'ROLLBACK', 'release']);
  });

  it('a failing COMMIT ({ commit: true }) is followed by a ROLLBACK and rethrown; the client goes back to the pool', async () => {
    const { pool, log } = recordingPool({ COMMIT: 'commit failed' });
    await expect(withMigrationSpecTransaction(pool, selectBody, { commit: true })).rejects.toThrow('commit failed');
    expect(log).toEqual(['BEGIN', LOCK, TXID, 'SELECT body', TXID, 'COMMIT', 'ROLLBACK', 'release']);
  });

  it('a failing closing ROLLBACK after a successful body (default mode) is rethrown and the client destroyed', async () => {
    const { pool, log } = recordingPool({ ROLLBACK: 'connection lost' });
    await expect(withMigrationSpecTransaction(pool, selectBody)).rejects.toThrow('connection lost');
    expect(log).toEqual(['BEGIN', LOCK, TXID, 'SELECT body', TXID, 'ROLLBACK', 'ROLLBACK', 'release(connection lost)']);
  });

  it.each(MODES)(
    'in %s mode a body that ended the locked transaction (another txid at the end) is refused: rolled back, released, never committed',
    async (_mode, options) => {
      const { pool, log } = recordingPool({}, ['100', '101']);
      await expect(withMigrationSpecTransaction(pool, selectBody, options)).rejects.toMatchObject({
        name: 'MigrationSpecTransactionEndedError',
        message: 'the body ended the locked transaction',
      });
      expect(log).toEqual(['BEGIN', LOCK, TXID, 'SELECT body', TXID, 'ROLLBACK', 'release']);
    },
  );
});
