/**
 * Reciprocal Rank Fusion (TEMA-2096, part of TEMA-2024 hybrid search): fuses
 * N independently ranked streams (vector, FTS, graph-expansion, ...) into a
 * single ranking without needing the streams' scores to be comparable.
 * score(id) = sum over streams s that contain id of weight_s / (k + rank_s(id)).
 */
export interface RankedStreamItem {
  id: string;
  /** original stream-native score, kept for debugging/telemetry only — not used in the RRF math */
  score?: number;
}

export interface RrfOptions {
  /** default 60 */
  k?: number;
  /** per-stream weight multiplier; defaults to an array of 1s matching streams.length */
  weights?: number[];
}

export interface RrfResult {
  id: string;
  rrfScore: number;
  contributions: Array<{ streamIndex: number; rank: number }>;
}

const DEFAULT_K = 60;

export function reciprocalRankFusion(
  streams: RankedStreamItem[][],
  options: RrfOptions = {},
): RrfResult[] {
  const k = options.k ?? DEFAULT_K;
  const weights = options.weights ?? streams.map(() => 1);

  if (weights.length !== streams.length) {
    throw new Error(
      `reciprocalRankFusion: weights.length (${weights.length}) must match streams.length (${streams.length})`,
    );
  }

  const scoresById = new Map<string, RrfResult>();

  streams.forEach((stream, streamIndex) => {
    const seenInStream = new Set<string>();
    stream.forEach((item, index) => {
      if (seenInStream.has(item.id)) {
        return;
      }
      seenInStream.add(item.id);

      const rank = index + 1;
      const contribution = weights[streamIndex] / (k + rank);

      const existing = scoresById.get(item.id);
      if (existing) {
        existing.rrfScore += contribution;
        existing.contributions.push({ streamIndex, rank });
      } else {
        scoresById.set(item.id, {
          id: item.id,
          rrfScore: contribution,
          contributions: [{ streamIndex, rank }],
        });
      }
    });
  });

  return Array.from(scoresById.values()).sort((a, b) => b.rrfScore - a.rrfScore);
}
