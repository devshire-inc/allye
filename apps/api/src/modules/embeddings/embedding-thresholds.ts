import type { EmbeddingVersion } from "../llm/ports/embedding.port.js";

/**
 * Similarity thresholds per embedding version (ALY-38.5, AC-07, D-56).
 *
 * A cosine score only means something inside one vector space, so a v1 cut-off
 * must never be applied to v2 scores. Every search/decision threshold is read
 * from this table by version; no module keeps its own number.
 *
 * v1 = the constants the code had before ALY-38. v2 is a copy of v1, accepted
 * without a score sweep (provisional=false means accepted, not measured), except
 * apiCatalog (0.425), which was measured by ALY-92 (D-01).
 */
export interface EmbeddingThresholds {
  /** searchSimilarMemories (personal + team union, dedupe/linking default). */
  memorySimilar: number;
  /** searchSimilarInTeam (relocation conflict candidates). */
  teamSimilar: number;
  /** searchMemoriesLight (phase 1 of the 2-phase retrieval). */
  memoriesLight: number;
  /** api-catalog semantic search (APIs and endpoints). */
  apiCatalog: number;
  /** Auto-linking / candidate band of a save. */
  "smartMemory.link": number;
  /** Primary threshold of user-facing memory search. */
  "smartMemory.search": number;
  /** Fallback threshold when the primary search returns nothing. */
  "smartMemory.fallback": number;
  /** LLM-less fallback: NOOP only on identical content at or above this. */
  "smartMemory.noopIdentical": number;
  /** ConflictResolver deterministic fallback: NOOP floor (needs a verbatim containment). */
  "conflictResolver.noopFloor": number;
  /** ConflictResolver deterministic fallback: NOOP on similarity alone. */
  "conflictResolver.noopCeiling": number;
  /** true while the values were not measured on this version's scores. */
  provisional: boolean;
}

export const EMBEDDING_THRESHOLD_KEYS = [
  "memorySimilar",
  "teamSimilar",
  "memoriesLight",
  "apiCatalog",
  "smartMemory.link",
  "smartMemory.search",
  "smartMemory.fallback",
  "smartMemory.noopIdentical",
  "conflictResolver.noopFloor",
  "conflictResolver.noopCeiling",
] as const;

export const EMBEDDING_THRESHOLDS: Record<EmbeddingVersion, EmbeddingThresholds> = {
  v1: {
    memorySimilar: 0.7,
    teamSimilar: 0.6,
    memoriesLight: 0.5,
    apiCatalog: 0.7,
    "smartMemory.link": 0.6,
    "smartMemory.search": 0.75,
    "smartMemory.fallback": 0.55,
    "smartMemory.noopIdentical": 0.97,
    "conflictResolver.noopFloor": 0.9,
    "conflictResolver.noopCeiling": 0.97,
    provisional: false,
  },
  v2: {
    memorySimilar: 0.7,
    teamSimilar: 0.6,
    memoriesLight: 0.5,
    apiCatalog: 0.425,
    "smartMemory.link": 0.6,
    "smartMemory.search": 0.75,
    "smartMemory.fallback": 0.55,
    "smartMemory.noopIdentical": 0.97,
    "conflictResolver.noopFloor": 0.9,
    "conflictResolver.noopCeiling": 0.97,
    provisional: false,
  },
};

/** The thresholds of one version, read at call time (tests may replace the table). */
export function thresholdsFor(version: EmbeddingVersion): EmbeddingThresholds {
  return EMBEDDING_THRESHOLDS[version];
}

/**
 * Default similarity threshold of a search over a list of tables (item A5):
 * the memory threshold for every searchable table (memories is the only one
 * since the legacy documentation table was removed, ALY-62 AC-07), including
 * an empty list. One helper so the service and the controller can never
 * disagree.
 */
export function defaultThresholdForTables(
  version: EmbeddingVersion,
  _tables: readonly string[],
): number {
  return thresholdsFor(version).memorySimilar;
}

/**
 * Strict version check for anything that picks a vector column: exactly "v1"
 * or "v2", otherwise it throws (never silently falls back).
 */
export function assertEmbeddingVersion(value: unknown): EmbeddingVersion {
  if (value === "v1" || value === "v2") return value;
  throw new Error("invalid embedding version");
}

/**
 * "v2" only for exactly "v2"; anything else (absent, a test double without the
 * accessor) is v1, the byte-identical legacy behaviour.
 */
export function resolveEmbeddingVersion(value: unknown): EmbeddingVersion {
  return value === "v2" ? "v2" : "v1";
}
