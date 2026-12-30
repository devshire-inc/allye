import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * ALY-38.11 (AC-08, D-53, D-59): structure of the read-only flip preflight. Reflection over
 * the script wrapper and the coverage service sources: the command must never write.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const script = readFileSync(join(ROOT, 'scripts', 'flip-embedding-version.ts'), 'utf8');
const service = readFileSync(join(ROOT, 'src/modules/embeddings/embedding-coverage.service.ts'), 'utf8');
const guard = readFileSync(join(ROOT, 'src/modules/embeddings/embedding-version.guard.ts'), 'utf8');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('flip-embedding-version script', () => {
  it('snapshots the environment before any src module is required', () => {
    const snap = script.indexOf('const ENV');
    expect(snap).toBeGreaterThan(0);
    const firstSrcRequire = script.indexOf("require('../src/");
    expect(firstSrcRequire).toBeGreaterThan(snap);
    expect(script.slice(0, snap)).not.toMatch(/\.\.\/src\//);
    expect(script).not.toMatch(/^import .*\.\.\/src\//m);
  });

  it('never reads process.env after the snapshot', () => {
    const body = script.slice(script.indexOf('const ENV') + 'const ENV'.length);
    expect(body.match(/process\.env/g)?.length ?? 0).toBe(1); // the snapshot spread itself
  });

  it('is wired as exactly the documented package script', () => {
    expect(pkg.scripts['db:flip-embedding-version']).toBe('ts-node scripts/flip-embedding-version.ts');
  });

  it('accepts only --to v2', () => {
    expect(script).toContain("argv[0] === '--to' && argv[1] === 'v2'");
    expect(script).toContain("'--to=v2'");
    expect(script).toMatch(/invalid_args[\s\S]*return 2/);
  });

  it('prints only the closed stdout line shapes', () => {
    const logs = [...stripComments(script).matchAll(/console\.log\((`[^`]*`|'[^']*')\)/g)].map((m) => m[1]);
    expect(logs).toEqual([
      '`FLIP REFUSED ${failure}`',
      '`COUNT ${table} total=${c.total} missing_v2=${c.missingV2}`',
      '`THRESHOLDS v2 provisional=${provisional}`',
      "'FLIP ALLOWED'",
      '`FLIP REFUSED ${decision.reasons.join(\',\')}`',
      "'FLIP REFUSED preflight_failed'",
    ]);
    // nothing else writes to stdout
    expect(stripComments(script)).not.toMatch(/process\.stdout|console\.(info|debug)/);
  });

  it('never prints a url, an error message or a notice', () => {
    const code = stripComments(script);
    expect(code).not.toMatch(/\.message|\.stack|notice\)|url\.href\)|databaseUrl\)/);
    expect(code).not.toMatch(/console\.(log|error)\([^)]*(url|DATABASE_URL)/);
  });
});

describe('the preflight never writes (script + coverage service)', () => {
  const FORBIDDEN: Array<[string, RegExp]> = [
    ['INSERT', /\bINSERT\b/i],
    ['UPDATE', /\bUPDATE\b/i],
    ['DELETE', /\bDELETE\b/i],
    ['ALTER', /\bALTER\b/i],
    ['DROP', /\bDROP\b/i],
    ['TRUNCATE', /\bTRUNCATE\b/i],
    ['session SET', /\bSET\s+(?!LOCAL\b|TRANSACTION\b)[a-z_]/i],
    ['advisory lock', /advisory|pg_try_advisory|pg_advisory/i],
    ['provider port', /buildEmbeddingV2Port|loadLlmConfig|OPENROUTER/],
  ];
  for (const [name, text] of [
    ['script', script],
    ['coverage service', service],
    ['guard', guard],
  ] as const) {
    it(`${name} has no write, lock or provider text`, () => {
      for (const [what, re] of FORBIDDEN) {
        expect({ what, hit: re.test(text) }).toEqual({ what, hit: false });
      }
    });
  }

  it('the coverage service reads inside READ ONLY transactions with a LOCAL timeout', () => {
    expect(service).toContain('READ ONLY');
    expect(service).toMatch(/SET LOCAL statement_timeout = /);
  });

  it('the guard is pure: no imports with IO, only types', () => {
    expect(guard).not.toMatch(/^import (?!type)/m);
    expect(guard).not.toMatch(/process\.|require\(|Date\.now|fetch\(/);
  });
});
