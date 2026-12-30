import { evaluateFlip } from '../../../../modules/embeddings/embedding-version.guard';

const TABLES = ['memories', 'other_table', 'api_endpoint_embeddings'] as const;
const full = (over: Record<string, unknown> = {}) =>
  ({
    memories: { total: 10, missingV2: 0 },
    other_table: { total: 5, missingV2: 0 },
    api_endpoint_embeddings: { total: 7, missingV2: 0 },
    ...over,
  }) as never;
const run = (counts: unknown, provisional = false) =>
  evaluateFlip({ counts: counts as never, v2ThresholdsProvisional: provisional, tablesExpected: TABLES });

describe('evaluateFlip (ALY-38.11, AC-08, D-53)', () => {
  it('allows only with 100 percent v2 coverage and measured thresholds', () => {
    expect(run(full())).toEqual({ allowed: true, reasons: [] });
  });

  it('treats an empty table (total 0, missing 0) as covered', () => {
    expect(run(full({ other_table: { total: 0, missingV2: 0 } })).allowed).toBe(true);
  });

  it('refuses a table below 100 percent, naming it', () => {
    const r = run(full({ memories: { total: 10, missingV2: 1 } }));
    expect(r).toEqual({ allowed: false, reasons: ['coverage_below_100:memories'] });
  });

  it('lists every failing table in the expected order', () => {
    const r = run(
      full({
        api_endpoint_embeddings: { total: 3, missingV2: 3 },
        memories: { total: 1, missingV2: 1 },
      }),
    );
    expect(r.reasons).toEqual(['coverage_below_100:memories', 'coverage_below_100:api_endpoint_embeddings']);
  });

  it('refuses while the v2 thresholds are provisional, even at full coverage', () => {
    expect(run(full(), true)).toEqual({ allowed: false, reasons: ['thresholds_provisional'] });
  });

  it('combines coverage and provisional reasons (provisional last)', () => {
    const r = run(full({ memories: { total: 2, missingV2: 2 } }), true);
    expect(r.reasons).toEqual(['coverage_below_100:memories', 'thresholds_provisional']);
  });

  it('fails closed on a missing table', () => {
    const counts = full() as Record<string, unknown>;
    delete counts.other_table;
    expect(run(counts)).toEqual({ allowed: false, reasons: ['counts_unavailable:other_table'] });
  });

  it('fails closed with no counts at all', () => {
    expect(run({}).reasons).toEqual(TABLES.map((t) => `counts_unavailable:${t}`));
    expect(run(undefined).allowed).toBe(false);
    expect(run(null).allowed).toBe(false);
  });

  it.each([
    ['NaN total', { total: NaN, missingV2: 0 }],
    ['NaN missing', { total: 1, missingV2: NaN }],
    ['Infinity', { total: Infinity, missingV2: 0 }],
    ['negative total', { total: -1, missingV2: 0 }],
    ['negative missing', { total: 1, missingV2: -1 }],
    ['fractional', { total: 1.5, missingV2: 0 }],
    ['string number', { total: '3', missingV2: '0' }],
    ['missing more than total', { total: 1, missingV2: 2 }],
    ['undefined fields', {}],
    ['null entry', null],
  ])('fails closed on %s', (_n, entry) => {
    expect(run(full({ memories: entry }))).toEqual({
      allowed: false,
      reasons: ['counts_unavailable:memories'],
    });
  });

  it('is not fooled by an extra unexpected table and still requires the expected ones', () => {
    const r = run({ other: { total: 0, missingV2: 0 } });
    expect(r.allowed).toBe(false);
  });

  it('requires at least one expected table (empty list is never allowed)', () => {
    const r = evaluateFlip({ counts: {} as never, v2ThresholdsProvisional: false, tablesExpected: [] });
    expect(r.allowed).toBe(false);
  });

  it('only ever emits closed tokens', () => {
    const r = run({ memories: { total: NaN, missingV2: 0 }, other_table: { total: 1, missingV2: 1 } }, true);
    for (const t of r.reasons) {
      expect(t).toMatch(/^(coverage_below_100|counts_unavailable):[a-z_]+$|^thresholds_provisional$/);
    }
  });
});
