import { reciprocalRankFusion } from '../../../../modules/memories/reciprocal-rank-fusion.util.js';

describe('reciprocalRankFusion()', () => {
  it('scores a single stream by 1/(k+rank) with default k=60', () => {
    const result = reciprocalRankFusion([
      [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    ]);

    expect(result.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(result[0].rrfScore).toBeCloseTo(1 / 61, 10);
    expect(result[1].rrfScore).toBeCloseTo(1 / 62, 10);
    expect(result[2].rrfScore).toBeCloseTo(1 / 63, 10);
  });

  it('sums contributions across streams for an id present in both', () => {
    // 'a' is rank 1 in stream 0 and rank 2 in stream 1.
    // 'b' is rank 1 in stream 1 only.
    const result = reciprocalRankFusion([
      [{ id: 'a' }],
      [{ id: 'b' }, { id: 'a' }],
    ]);

    const a = result.find((r) => r.id === 'a')!;
    const b = result.find((r) => r.id === 'b')!;

    expect(a.rrfScore).toBeCloseTo(1 / 61 + 1 / 62, 10);
    expect(b.rrfScore).toBeCloseTo(1 / 61, 10);
    // fused across two streams outranks a single rank-1 hit
    expect(result[0].id).toBe('a');
  });

  it('gives 0 contribution from streams where the id is absent', () => {
    const result = reciprocalRankFusion([
      [{ id: 'a' }, { id: 'b' }],
      [{ id: 'a' }],
    ]);

    const b = result.find((r) => r.id === 'b')!;
    expect(b.rrfScore).toBeCloseTo(1 / 62, 10);
  });

  it('changes relative ordering when k is customized', () => {
    // stream 0: a at rank 1, b at rank 5
    // stream 1: b at rank 1
    const streams = [
      [{ id: 'a' }, { id: 'x' }, { id: 'y' }, { id: 'z' }, { id: 'b' }],
      [{ id: 'b' }],
    ];

    const withHighK = reciprocalRankFusion(streams, { k: 1000 });
    const withLowK = reciprocalRankFusion(streams, { k: 0 });

    // With k=0, b's rank-1 contribution (1/1) dominates a's rank-1 (1/1) + nothing,
    // since b also gets a rank-1 contribution from stream 1: 1/1 (stream0 rank5=1/5) + 1/1 (stream1 rank1)
    // a: 1/1 (stream0 rank1) + 0 = 1
    // b: 1/5 (stream0 rank5) + 1/1 (stream1 rank1) = 1.2
    expect(withLowK[0].id).toBe('b');

    // With k=1000, all contributions are nearly identical regardless of rank,
    // so a (present in stream0 only) and b (present in both) still differ,
    // but the gap shrinks dramatically compared to k=0.
    const aScoreHighK = withHighK.find((r) => r.id === 'a')!.rrfScore;
    const bScoreHighK = withHighK.find((r) => r.id === 'b')!.rrfScore;
    const aScoreLowK = withLowK.find((r) => r.id === 'a')!.rrfScore;
    const bScoreLowK = withLowK.find((r) => r.id === 'b')!.rrfScore;

    expect(bScoreHighK - aScoreHighK).toBeLessThan(bScoreLowK - aScoreLowK);
  });

  it('applies per-stream weights, letting a weighted stream flip the ranking', () => {
    // a: rank 1 in stream 0 (vector) only.
    // b: rank 2 in stream 1 (fts) only -- with equal weights a's rank-1
    // contribution beats b's rank-2 contribution; weighting stream 1
    // heavily flips that (comparing a vs b directly since a third item
    // occupies stream 1's rank 1 slot and isn't part of this comparison).
    const streams = [
      [{ id: 'a' }],
      [{ id: 'c' }, { id: 'b' }],
    ];

    const equalWeights = reciprocalRankFusion(streams, { k: 60, weights: [1, 1] });
    const aEqual = equalWeights.find((r) => r.id === 'a')!;
    const bEqual = equalWeights.find((r) => r.id === 'b')!;
    expect(aEqual.rrfScore).toBeGreaterThan(bEqual.rrfScore);

    const ftsWeighted = reciprocalRankFusion(streams, { k: 60, weights: [1, 100] });
    const aWeighted = ftsWeighted.find((r) => r.id === 'a')!;
    const bWeighted = ftsWeighted.find((r) => r.id === 'b')!;
    expect(bWeighted.rrfScore).toBeGreaterThan(aWeighted.rrfScore);
  });

  it('returns [] for an empty streams array', () => {
    expect(reciprocalRankFusion([])).toEqual([]);
  });

  it('returns [] when all streams are empty', () => {
    expect(reciprocalRankFusion([[], []])).toEqual([]);
  });

  it('throws when weights length does not match streams length', () => {
    expect(() =>
      reciprocalRankFusion([[{ id: 'a' }], [{ id: 'b' }]], { weights: [1] }),
    ).toThrow();
  });

  it('only counts the first occurrence of a duplicate id within the same stream', () => {
    const result = reciprocalRankFusion([
      [{ id: 'a' }, { id: 'b' }, { id: 'a' }],
    ]);

    const a = result.find((r) => r.id === 'a')!;
    expect(a.rrfScore).toBeCloseTo(1 / 61, 10);
    expect(a.contributions).toHaveLength(1);
    expect(a.contributions[0].rank).toBe(1);
  });

  it('records per-stream contributions with streamIndex and rank', () => {
    const result = reciprocalRankFusion([
      [{ id: 'a' }, { id: 'b' }],
      [{ id: 'b' }, { id: 'a' }],
    ]);

    const a = result.find((r) => r.id === 'a')!;
    expect(a.contributions).toEqual(
      expect.arrayContaining([
        { streamIndex: 0, rank: 1 },
        { streamIndex: 1, rank: 2 },
      ]),
    );
  });
});
