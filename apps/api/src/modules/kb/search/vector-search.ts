import { Prisma } from "@prisma/client";

/**
 * Vector leg helpers of the knowledge base search (ALY-48 AC-06, AC-07, D-111). Reimplemented here on
 * purpose: kb imports nothing from the llm or embeddings modules (no-direct-sdk lint).
 *
 * Distance: cosine (`<=>`), served by the HNSW index `kb_chunks_embedding_hnsw_idx`
 * (vector_cosine_ops). The query vector is ONE bound text parameter cast with `::vector`; it is never
 * interpolated into the SQL text.
 *
 * Filtered HNSW recall (D-111). The vector leg filters by tenant, readable spaces, live rows, the
 * personal rule and the current model INSIDE the index scan's consumer, so a plain HNSW scan that
 * returns `ef_search` candidates can come back short on a selective filter. Settings, all `SET LOCAL`
 * (transaction scoped, reset at commit/rollback), chosen from the installed pgvector version, probed
 * once per process:
 *  - pgvector >= 0.8.0: `hnsw.iterative_scan = relaxed_order` (the scan keeps going until the LIMIT is
 *    filled), bounded by `hnsw.max_scan_tuples = HNSW_MAX_SCAN_TUPLES`, with `hnsw.ef_search =
 *    HNSW_EF_SEARCH_ITERATIVE` (at least the leg's LIMIT 50). Relaxed order is safe: the leg re-ranks
 *    its own rows by distance before fusion.
 *  - older pgvector (no iterative scan), a missing extension row or a failed probe: the documented
 *    bounded fallback `hnsw.ef_search = HNSW_EF_SEARCH_FALLBACK` (a wider candidate list, still well
 *    below pgvector's 1000 maximum). Recall on a very selective filter can be below the iterative
 *    scan's; the real-database suite (ALY-48.4) measures it.
 */

/**
 * The ONE size constant of kb vectors: the `kb_chunks.embedding` column is vector(768); a query vector
 * or an embed-step result of another size is never used or stored. Defined here so this module
 * imports nothing from the embed step (the embed step reuses `isQueryVector` without an import cycle).
 */
export const KB_QUERY_VECTOR_DIMENSIONS = 768;
/** First pgvector release with HNSW iterative index scans. */
const ITERATIVE_SCAN_MIN_VERSION: readonly number[] = [0, 8, 0];
/** Initial candidate list of an iterative scan (>= the leg LIMIT of 50). */
export const HNSW_EF_SEARCH_ITERATIVE = 100;
/** Upper bound of tuples an iterative scan visits (pgvector's default, pinned so a server setting cannot raise it). */
export const HNSW_MAX_SCAN_TUPLES = 20_000;
/** Bounded fallback without iterative scan: a wider candidate list (pgvector accepts up to 1000). */
export const HNSW_EF_SEARCH_FALLBACK = 400;

/** The persisted current model a query vector was checked against, and the vector as a pgvector literal. */
export interface KbQueryVector {
  /** `[x1,x2,...]`, bound as one text parameter and cast with `::vector`. */
  literal: string;
  model: string;
  dimensions: number;
}

/** One-row probe of the installed pgvector version (`[]` when the extension is not installed). */
export const PGVECTOR_VERSION_PROBE = Prisma.sql`SELECT extversion FROM pg_extension WHERE extname = 'vector'`;

/** Largest magnitude a pgvector component (float4) holds; above it the cast overflows. */
export const FLOAT4_MAX_MAGNITUDE = 3.4e38;
/** Smallest normal float4 (2^-126): the squared norm must reach it. */
export const FLOAT4_MIN_NORMAL = 2 ** -126;

/**
 * Squared L2 norm as pgvector computes it for cosine (float4 components, float4 accumulator), every
 * step rounded with `Math.fround`. A vector whose components are representable but whose squares
 * underflow (about |x| < 1e-19 everywhere) has a float4 norm of 0 and a NaN cosine distance.
 */
export function float4SquaredNorm(vector: readonly number[]): number {
  let sum = 0;
  for (const x of vector) {
    const f = Math.fround(x);
    sum = Math.fround(sum + Math.fround(f * f));
  }
  return sum;
}

/**
 * The one validation of a vector, for queries and for embed-step results before they are stored:
 * exactly 768 finite numbers, each within float4 range, and a float4 squared norm that is finite (no
 * overflow to Infinity, which gives a NaN cosine too) and at least the smallest normal float4
 * (subnormals count as zero, so a server that flushes them still gets a non-zero norm).
 */
export function isQueryVector(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === KB_QUERY_VECTOR_DIMENSIONS &&
    value.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= FLOAT4_MAX_MAGNITUDE) &&
    isUsableNorm(float4SquaredNorm(value))
  );
}

function isUsableNorm(squaredNorm: number): boolean {
  return Number.isFinite(squaredNorm) && squaredNorm >= FLOAT4_MIN_NORMAL;
}

/** pgvector text form of a vector already checked by `isQueryVector`. */
export function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

/** Cosine distance of the chunk's embedding to the bound query vector. */
export function cosineDistance(literal: string): Prisma.Sql {
  return Prisma.sql`c.embedding <=> ${literal}::vector`;
}

/** True for pgvector >= 0.8.0 (numeric comparison of the dotted version); unknown or malformed is false. */
export function supportsIterativeScan(extversion: string | null): boolean {
  if (extversion === null || !/^\d+(\.\d+)*$/.test(extversion.trim())) return false;
  const parts = extversion.trim().split(".").map(Number);
  for (let i = 0; i < ITERATIVE_SCAN_MIN_VERSION.length; i += 1) {
    const have = parts[i] ?? 0;
    const want = ITERATIVE_SCAN_MIN_VERSION[i]!;
    if (have !== want) return have > want;
  }
  return true;
}

/** The `SET LOCAL` statements of the vector leg for the probed version; run inside the search transaction. */
export function vectorScanSettings(extversion: string | null): Prisma.Sql[] {
  // SET takes no bind parameters: the values are the integer module constants above, inlined.
  if (supportsIterativeScan(extversion)) {
    return [
      Prisma.sql`SET LOCAL hnsw.iterative_scan = relaxed_order`,
      Prisma.sql`SET LOCAL hnsw.max_scan_tuples = ${Prisma.raw(String(HNSW_MAX_SCAN_TUPLES))}`,
      Prisma.sql`SET LOCAL hnsw.ef_search = ${Prisma.raw(String(HNSW_EF_SEARCH_ITERATIVE))}`,
    ];
  }
  return [Prisma.sql`SET LOCAL hnsw.ef_search = ${Prisma.raw(String(HNSW_EF_SEARCH_FALLBACK))}`];
}
