/**
 * Retention score (TEMA-2104, part of TEMA-2026 "Decay/retention + reforço no
 * acesso"): combines a memory's base salience (its `priority_score`, 0..1)
 * with an exponential age-decay, plus a reinforcement bonus driven by how
 * often — and how recently — the memory has been accessed.
 *
 *   score = salience * exp(-lambda * ageDays)
 *         + sigma * log(1 + accessCount) * exp(-mu * daysSinceAccess)
 *
 * This is a pure function: the caller is responsible for converting
 * `created_at` / `last_accessed` Date columns into day-counts (`ageDays`,
 * `daysSinceAccess`) before calling it, so there is zero Date/timezone logic
 * here and the math is trivially unit-testable.
 */
export interface RetentionScoreInput {
  /** Memory's base salience — this schema's `priority_score`, expected in 0..1. */
  salience: number;
  /** Age of the memory in days (created_at -> now). */
  ageDays: number;
  /** Number of times the memory has been accessed (`access_count`). */
  accessCount: number;
  /** Days since the memory was last accessed (last_accessed -> now). */
  daysSinceAccess: number;
}

export interface RetentionScoreParams {
  /** Decay rate applied to the base salience term, per day. */
  lambda: number;
  /** Weight applied to the reinforcement (access) term. */
  sigma: number;
  /** Decay rate applied to the reinforcement term, per day since last access. */
  mu: number;
}

/**
 * Default decay/reinforcement parameters, tuned for a ~90-day retention
 * sweep window:
 *
 * - `lambda = ln(2) / 45 ≈ 0.0154`: the base salience term halves roughly
 *   every 45 days, so a memory with average salience (~0.5) still carries a
 *   meaningful signal through the 30-90 day window the retention sweep cares
 *   about, without letting stale-but-once-important memories linger forever.
 * - `sigma = 0.05`: kept small on purpose. `log(1 + accessCount)` grows
 *   unboundedly (if slowly) with raw access counts, so sigma is scaled down
 *   to make sure the reinforcement term stays a *bonus* on top of salience
 *   rather than dominating it — e.g. even a heavily-accessed memory
 *   (accessCount = 50, log(51) ≈ 3.93) only contributes ~0.20 at full
 *   strength (sigma * 3.93 ≈ 0.196), comparable to a single salience point.
 * - `mu = ln(2) / 14 ≈ 0.0495`: intentionally larger than lambda (half-life ≈ 14 days) —
 *   "not accessed recently" should erode the reinforcement bonus faster than
 *   age erodes the base salience, since recency-of-access is a weaker/more
 *   volatile signal than the memory's intrinsic importance.
 */
export const DEFAULT_RETENTION_PARAMS: RetentionScoreParams = {
  lambda: Math.log(2) / 45,
  sigma: 0.05,
  mu: Math.log(2) / 14,
};

/**
 * Computes the retention score for a single memory. Pure function: no I/O,
 * no framework dependencies, safe to call repeatedly with the same input.
 */
export function computeRetentionScore(
  input: RetentionScoreInput,
  params: RetentionScoreParams = DEFAULT_RETENTION_PARAMS,
): number {
  const salienceTerm = input.salience * Math.exp(-params.lambda * input.ageDays);
  const reinforcementTerm =
    params.sigma *
    Math.log(1 + input.accessCount) *
    Math.exp(-params.mu * input.daysSinceAccess);

  return salienceTerm + reinforcementTerm;
}
