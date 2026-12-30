import {
  computeRetentionScore,
  DEFAULT_RETENTION_PARAMS,
  RetentionScoreInput,
  RetentionScoreParams,
} from '../../../../modules/memories/retention-score.util.js';

describe('computeRetentionScore()', () => {
  it('scores a fresh, high-salience, just-accessed memory high', () => {
    const input: RetentionScoreInput = {
      salience: 0.9,
      ageDays: 0,
      accessCount: 10,
      daysSinceAccess: 0,
    };

    const score = computeRetentionScore(input, DEFAULT_RETENTION_PARAMS);

    // salience term is fully preserved (exp(0) = 1) and the reinforcement
    // term is at its maximum (exp(0) = 1), so the score must exceed the
    // raw salience.
    expect(score).toBeGreaterThan(input.salience);
  });

  it('scores a very old, low-salience, never-reinforced memory near just the decayed salience term', () => {
    const input: RetentionScoreInput = {
      salience: 0.1,
      ageDays: 365,
      accessCount: 0,
      daysSinceAccess: 365,
    };

    const score = computeRetentionScore(input, DEFAULT_RETENTION_PARAMS);
    const expectedSalienceTerm =
      input.salience * Math.exp(-DEFAULT_RETENTION_PARAMS.lambda * input.ageDays);

    // accessCount = 0 => log(1 + 0) = 0 => reinforcement term is exactly 0.
    expect(score).toBeCloseTo(expectedSalienceTerm, 10);
    expect(score).toBeLessThan(input.salience);
  });

  it('increases monotonically as accessCount increases, holding other inputs fixed', () => {
    const base: RetentionScoreInput = {
      salience: 0.5,
      ageDays: 30,
      accessCount: 1,
      daysSinceAccess: 5,
    };

    const scoreLow = computeRetentionScore(base, DEFAULT_RETENTION_PARAMS);
    const scoreMid = computeRetentionScore(
      { ...base, accessCount: 5 },
      DEFAULT_RETENTION_PARAMS,
    );
    const scoreHigh = computeRetentionScore(
      { ...base, accessCount: 20 },
      DEFAULT_RETENTION_PARAMS,
    );

    expect(scoreMid).toBeGreaterThan(scoreLow);
    expect(scoreHigh).toBeGreaterThan(scoreMid);
  });

  it('decreases the reinforcement contribution monotonically as daysSinceAccess increases', () => {
    const base: RetentionScoreInput = {
      salience: 0.5,
      ageDays: 30,
      accessCount: 10,
      daysSinceAccess: 0,
    };

    const reinforcementAt = (daysSinceAccess: number, params: RetentionScoreParams) =>
      params.sigma *
      Math.log(1 + base.accessCount) *
      Math.exp(-params.mu * daysSinceAccess);

    const r0 = reinforcementAt(0, DEFAULT_RETENTION_PARAMS);
    const r10 = reinforcementAt(10, DEFAULT_RETENTION_PARAMS);
    const r100 = reinforcementAt(100, DEFAULT_RETENTION_PARAMS);

    expect(r0).toBeGreaterThan(r10);
    expect(r10).toBeGreaterThan(r100);

    // and the full score follows the same ordering since the salience term
    // is unaffected by daysSinceAccess
    const scoreAt0 = computeRetentionScore(
      { ...base, daysSinceAccess: 0 },
      DEFAULT_RETENTION_PARAMS,
    );
    const scoreAt10 = computeRetentionScore(
      { ...base, daysSinceAccess: 10 },
      DEFAULT_RETENTION_PARAMS,
    );
    const scoreAt100 = computeRetentionScore(
      { ...base, daysSinceAccess: 100 },
      DEFAULT_RETENTION_PARAMS,
    );

    expect(scoreAt0).toBeGreaterThan(scoreAt10);
    expect(scoreAt10).toBeGreaterThan(scoreAt100);
  });

  it('is a pure computation: identical input yields identical output across calls', () => {
    const input: RetentionScoreInput = {
      salience: 0.42,
      ageDays: 17,
      accessCount: 3,
      daysSinceAccess: 4,
    };

    const first = computeRetentionScore(input, DEFAULT_RETENTION_PARAMS);
    const second = computeRetentionScore(input, DEFAULT_RETENTION_PARAMS);

    expect(second).toBe(first);
  });

  it('treats accessCount = 0 as exactly zero reinforcement (log(1+0) = 0, not NaN)', () => {
    const input: RetentionScoreInput = {
      salience: 0.6,
      ageDays: 10,
      accessCount: 0,
      daysSinceAccess: 10,
    };

    const score = computeRetentionScore(input, DEFAULT_RETENTION_PARAMS);
    const expectedSalienceTerm =
      input.salience * Math.exp(-DEFAULT_RETENTION_PARAMS.lambda * input.ageDays);

    expect(Number.isNaN(score)).toBe(false);
    expect(score).toBeCloseTo(expectedSalienceTerm, 10);
  });

  it('applies no decay when ageDays = 0 and daysSinceAccess = 0 (exp(0) = 1)', () => {
    const params: RetentionScoreParams = { lambda: 0.05, sigma: 0.1, mu: 0.2 };
    const input: RetentionScoreInput = {
      salience: 0.7,
      ageDays: 0,
      accessCount: 4,
      daysSinceAccess: 0,
    };

    const score = computeRetentionScore(input, params);
    const expected =
      input.salience * 1 + params.sigma * Math.log(1 + input.accessCount) * 1;

    expect(score).toBeCloseTo(expected, 10);
  });

  it('matches a hand-computed value for arbitrary custom params', () => {
    const params: RetentionScoreParams = { lambda: 0.02, sigma: 0.08, mu: 0.1 };
    const input: RetentionScoreInput = {
      salience: 0.8,
      ageDays: 20,
      accessCount: 6,
      daysSinceAccess: 3,
    };

    const expected =
      input.salience * Math.exp(-params.lambda * input.ageDays) +
      params.sigma * Math.log(1 + input.accessCount) * Math.exp(-params.mu * input.daysSinceAccess);

    expect(computeRetentionScore(input, params)).toBeCloseTo(expected, 10);
  });
});
