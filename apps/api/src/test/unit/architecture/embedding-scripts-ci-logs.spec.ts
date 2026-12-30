import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The Supabase pooler notice names a host; it must never reach a CI log.
 * Structural: the backfill prints it only outside GitHub Actions, the flip never prints it.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const read = (f: string) => readFileSync(join(ROOT, 'scripts', f), 'utf8');

describe('embedding scripts keep hostnames out of CI logs', () => {
  it('backfill prints the pooler notice only when GITHUB_ACTIONS is not "true"', () => {
    const src = read('backfill-embeddings-v2.ts');
    const prints = src.split('\n').filter((l) => /console\.(log|error|warn)\([^)]*notice/.test(l));
    expect(prints.length).toBeGreaterThan(0);
    for (const l of prints) expect(l).toMatch(/ENV\.GITHUB_ACTIONS\s*!==\s*'true'/);
  });

  it('flip never prints the pooler notice', () => {
    const src = read('flip-embedding-version.ts');
    expect(src).not.toMatch(/console\.(log|error|warn)\([^)]*notice/);
    expect(src).not.toMatch(/diag\([^)]*notice/);
  });
});
