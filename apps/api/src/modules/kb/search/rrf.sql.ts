import { Prisma } from "@prisma/client";

/**
 * Reciprocal Rank Fusion of the knowledge base hybrid search (ALY-48 AC-06), computed in SQL:
 *
 *   score(chunk) = 1 / (RRF_K + rank_fts) + 1 / (RRF_K + rank_vec)
 *
 * with 1-based ranks inside each leg's top RRF_LEG_LIMIT; a chunk found by one leg only gets that
 * leg's term (the other is 0). Fused rows are ordered by score DESC, then chunk id ASC (bytewise,
 * COLLATE "C") so ties are deterministic. The unit spec mirrors this formula in TypeScript against a
 * hand-computed fixture; keep both in step.
 */
export const RRF_K = 60;
/** Rows each leg contributes to the fusion (after the ACL filter). */
export const RRF_LEG_LIMIT = 50;

/** `LIMIT 50` of a leg (a code constant, inlined). */
export const RRF_LEG_LIMIT_SQL = Prisma.raw(`LIMIT ${RRF_LEG_LIMIT}`);

/**
 * The `fts`, `vec` and `fused` CTEs. Each leg must select `chunk_id` and `rnk` (1-based, from its own
 * top RRF_LEG_LIMIT). The fused relation has `chunk_id` and `score` (float8).
 */
export function rrfCtes(ftsLeg: Prisma.Sql, vecLeg: Prisma.Sql): Prisma.Sql {
  const k = Prisma.raw(String(RRF_K));
  return Prisma.sql`fts AS (${ftsLeg}),
      vec AS (${vecLeg}),
      fused AS (
        SELECT COALESCE(f.chunk_id, v.chunk_id) AS chunk_id,
               (COALESCE(1.0::float8 / (${k} + f.rnk), 0) + COALESCE(1.0::float8 / (${k} + v.rnk), 0))::float8 AS score
          FROM fts f
          FULL OUTER JOIN vec v ON v.chunk_id = f.chunk_id
      )`;
}

/** Final order of the fused rows: score DESC, then chunk id. */
export const RRF_ORDER_BY = Prisma.sql`ORDER BY fu.score DESC, fu.chunk_id COLLATE "C" ASC`;
