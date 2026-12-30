import {
  EMBEDDING_THRESHOLDS,
  EMBEDDING_THRESHOLD_KEYS,
  thresholdsFor,
  resolveEmbeddingVersion,
  defaultThresholdForTables,
  assertEmbeddingVersion,
} from '../../../../modules/embeddings/embedding-thresholds.js';

/** ALY-38.5 / AC-07, D-56: thresholds are a table per embedding version: [key, v1, v2]. */
const EXPECTED: Array<[string, number, number]> = [
  ['memorySimilar', 0.7, 0.7],
  ['teamSimilar', 0.6, 0.6],
  ['memoriesLight', 0.5, 0.5],
  ['apiCatalog', 0.7, 0.425],
  ['smartMemory.link', 0.6, 0.6],
  ['smartMemory.search', 0.75, 0.75],
  ['smartMemory.fallback', 0.55, 0.55],
  ['smartMemory.noopIdentical', 0.97, 0.97],
  ['conflictResolver.noopFloor', 0.9, 0.9],
  ['conflictResolver.noopCeiling', 0.97, 0.97],
];

describe('EMBEDDING_THRESHOLDS (ALY-38.5)', () => {
  it('holds exactly the accepted keys and values, none provisional', () => {
    expect([...EMBEDDING_THRESHOLD_KEYS].sort()).toEqual(EXPECTED.map(([key]) => key).sort());
    for (const [key, v1, v2] of EXPECTED) {
      expect([key, (EMBEDDING_THRESHOLDS.v1 as unknown as Record<string, number>)[key]]).toEqual([key, v1]);
      expect([key, (EMBEDDING_THRESHOLDS.v2 as unknown as Record<string, number>)[key]]).toEqual([key, v2]);
    }
    expect(EMBEDDING_THRESHOLDS.v1.provisional).toBe(false);
    expect(EMBEDDING_THRESHOLDS.v2.provisional).toBe(false);
  });

  it('no longer defines the documentation key (ALY-54 AC-14)', () => {
    for (const v of ['v1', 'v2'] as const) {
      expect(Object.keys(EMBEDDING_THRESHOLDS[v])).not.toContain('documentation');
      expect(Object.keys(thresholdsFor(v))).not.toContain('documentation');
    }
  });

  it('thresholdsFor reads the table by version at call time', () => {
    expect(thresholdsFor('v1')).toBe(EMBEDDING_THRESHOLDS.v1);
    expect(thresholdsFor('v2')).toBe(EMBEDDING_THRESHOLDS.v2);
  });

  it('resolveEmbeddingVersion is v2 only for exactly "v2"', () => {
    expect(resolveEmbeddingVersion('v2')).toBe('v2');
    expect(resolveEmbeddingVersion('v1')).toBe('v1');
    expect(resolveEmbeddingVersion(undefined)).toBe('v1');
    expect(resolveEmbeddingVersion('V2')).toBe('v1');
  });

  it('defaultThresholdForTables: the memory threshold for [] and [memories] in v1 and v2 (ALY-62 AC-07)', () => {
    for (const v of ['v1', 'v2'] as const) {
      const t = EMBEDDING_THRESHOLDS[v];
      expect(defaultThresholdForTables(v, ['memories'])).toBe(t.memorySimilar);
      expect(defaultThresholdForTables(v, [])).toBe(t.memorySimilar);
    }
  });

  it('assertEmbeddingVersion is strict', () => {
    expect(assertEmbeddingVersion('v1')).toBe('v1');
    expect(assertEmbeddingVersion('v2')).toBe('v2');
    for (const bad of [undefined, null, 'V1', '', 'v3', 1]) {
      expect(() => assertEmbeddingVersion(bad)).toThrow('invalid embedding version');
    }
  });
});
