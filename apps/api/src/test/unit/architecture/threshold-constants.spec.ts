import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

/**
 * ALY-38.5 (AC-07, A6): the exported v1 threshold aliases are for tests and
 * tooling only. Production code must read thresholdsFor(version), so nothing
 * outside the defining module reads them, and EMBEDDING_THRESHOLDS.v1 is only
 * touched by the alias definitions.
 */
const SRC = join(__dirname, '..', '..', '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'test' ? [] : walk(p);
    return p.endsWith('.ts') ? [p] : [];
  });
}
const files = walk(SRC).map((p) => ({ rel: relative(SRC, p).replace(/\\/g, '/'), text: readFileSync(p, 'utf8') }));
const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

describe('v1 threshold aliases are not read by production code', () => {
  const ALIAS_READS = [
    /SMART_MEMORY_CONFIG\s*\.\s*(linkingThreshold|searchThreshold|searchFallbackThreshold)\b/,
    /CONFLICT_RESOLVER_CONFIG\s*\.\s*(noopSimilarityFloor|noopSimilarityCeiling)\b/,
  ];

  it.each(ALIAS_READS.map((r) => [r.source, r] as const))('nothing reads %s', (_n, re) => {
    const offenders = files.filter((f) => re.test(strip(f.text))).map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it('EMBEDDING_THRESHOLDS.v1 is read only by the two alias definitions (and the table module)', () => {
    const offenders = files
      .filter((f) => f.rel !== 'modules/embeddings/embedding-thresholds.ts')
      .filter((f) => /EMBEDDING_THRESHOLDS\s*\.\s*v1\b/.test(strip(f.text)))
      .map((f) => f.rel)
      .sort();
    expect(offenders).toEqual([
      'modules/memories/conflict-resolver.service.ts',
      'modules/memories/smart-memory.service.ts',
    ]);
  });

  it('the detector is not vacuous', () => {
    expect(ALIAS_READS[0].test('x = SMART_MEMORY_CONFIG.searchThreshold;')).toBe(true);
    expect(ALIAS_READS[1].test('CONFLICT_RESOLVER_CONFIG.noopSimilarityCeiling')).toBe(true);
    expect(ALIAS_READS[0].test('SMART_MEMORY_CONFIG.maxSimilarResults')).toBe(false);
  });
});
