import type { MemoryRelationType } from "../dto/save-memory.dto.js";

/**
 * Memory content cap, in Unicode code points (NOT UTF-16 units), inclusive,
 * counted over the whole merged result including the dated section header
 * (D-18). Later slices add the other constants here.
 */
export const MEMORY_CONTENT_CAP = 10000;

/**
 * Row-lock wait budget of the UPDATE transaction, in milliseconds (AC-36).
 * Initial value; when a save deadline exists the caller passes a smaller one
 * through `updateAggregatedLocked(..., { lockTimeoutMs })`.
 */
export const LOCK_TIMEOUT_MS = 3000;

/**
 * Relation edges a save may write toward memories the saver does NOT own
 * (AC-07), and per save overall (D-13). Enforced in the repository write.
 */
export const RELATION_CAP_PER_SAVE = 5;

/**
 * The only relation types an edge toward a non-owned target may carry. A
 * subset of the DTO enum `MEMORY_RELATION_TYPES`; the repository write uses
 * that same type, no second copy of the enum.
 */
export const ALLOWED_NON_OWNED_RELATIONS = [
  "similar",
  "contradicts",
] as const satisfies readonly MemoryRelationType[];

/** Most items one POST /memories/relocation-candidates/apply may carry (AC-29, D-26). */
export const RELOCATION_MAX_ITEMS = 50;

/**
 * Sector classification calls (LLM) that may be in flight at once, per
 * process and across all requests (AC-29, D-26).
 */
export const SECTOR_CLASSIFICATION_MAX_IN_FLIGHT = 3;

/**
 * Per-call budget of one LLM sector classification, in milliseconds, counted
 * INSIDE its slot. On expiry the call falls back to the tag heuristic and the
 * slot is released; the underlying request may keep running (the SDK call
 * takes no abort signal), which is why the slot is not held for it.
 */
export const SECTOR_CLASSIFICATION_TIMEOUT_MS = 10000;

/**
 * Most classifications that may WAIT for a slot. Past it a call does not
 * wait: it returns the tag-heuristic result at once.
 */
export const SECTOR_CLASSIFICATION_MAX_QUEUE = 50;

/**
 * Request and traversal caps (ALY-36 AC-23, D-26). Client-supplied values over
 * a cap are a 400 naming the field (DTO); internal callers are clamped or
 * chunked to the same constants.
 */

/** Most rows one list/search/graph request may ask for. */
export const MEMORY_MAX_LIMIT = 100;

/** Deepest graph traversal (GET /memories/:id/graph `depth`, search `graph_depth`). */
export const MEMORY_GRAPH_MAX_DEPTH = 3;

/** Most nodes one graph response may carry (`limit` of the graph routes). */
export const MEMORY_GRAPH_MAX_NODES = 200;

/** Most tags a request may carry (search filter, list filter, save/create/patch). */
export const MEMORY_MAX_TAGS = 20;

/** Longest search query, in Unicode code points. */
export const MEMORY_QUERY_MAX_CODE_POINTS = 2000;

/** Longest title, in Unicode code points. */
export const MEMORY_TITLE_MAX_CODE_POINTS = 200;

/** Longest single tag, in Unicode code points. */
export const MEMORY_TAG_MAX_CODE_POINTS = 100;

/** Most similar memories the save path reads as candidates for the resolver. */
export const MEMORY_MAX_CANDIDATES = 8;

/**
 * Most ids hydrated or expanded in one SQL statement. Longer lists are split
 * into chunks of this size by the repositories (never rejected, never dropped).
 */
export const MEMORY_HYDRATION_BATCH_MAX = 50;

/** Splits `items` into consecutive chunks of at most `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** Clamps a graph depth coming from inside the code to [1, MEMORY_GRAPH_MAX_DEPTH]. */
export function clampGraphDepth(depth: number): number {
  if (!Number.isFinite(depth)) return MEMORY_GRAPH_MAX_DEPTH;
  return Math.min(Math.max(Math.trunc(depth), 1), MEMORY_GRAPH_MAX_DEPTH);
}

/** Clamps a graph node limit coming from inside the code to [1, MEMORY_GRAPH_MAX_NODES]. */
export function clampGraphNodes(limit: number): number {
  if (!Number.isFinite(limit)) return MEMORY_GRAPH_MAX_NODES;
  return Math.min(Math.max(Math.trunc(limit), 1), MEMORY_GRAPH_MAX_NODES);
}

/**
 * Access-count queue (ALY-36 AC-27, D-28). Reads never wait on the database: a
 * read records into an in-process map, flushed every window by one short
 * transaction per reader and batch.
 */

/** Window = flush interval, in milliseconds. A reader's per-memory cap resets with each flush. */
export const ACCESS_FLUSH_INTERVAL_MS = 5000;

/**
 * Most reads one reader can add to one memory per window. 100 hits in a window
 * count as 5, so hammering a memory cannot inflate access_count (each window
 * adds at most this much per reader and memory).
 */
export const ACCESS_PER_READER_MEMORY_CAP = 5;

/**
 * Most distinct (reader, memory) entries held at once (about 1 MB). When full,
 * NEW keys are dropped and counted; existing keys keep coalescing. The map never grows past it.
 */
export const ACCESS_MAX_ENTRIES = 5000;

/** Most ids in one flush transaction (bound arrays, short lock hold). */
export const ACCESS_MAX_BATCH = 200;

/** Windows a row locked by someone else (an author's merge) is carried before it is dropped and counted. */
export const ACCESS_MAX_CONTENTION_RETRIES = 3;

/** Times a batch that failed with a database error is put back once before it is dropped and counted. */
export const ACCESS_MAX_ERROR_RETRIES = 1;

/** Upper bound of the flush on shutdown, in milliseconds; the rest is dropped and counted. */
export const ACCESS_SHUTDOWN_TIMEOUT_MS = 3000;

/** Defensive lock_timeout inside the flush transaction, in milliseconds (SKIP LOCKED never waits on a foreign lock). */
export const ACCESS_FLUSH_LOCK_TIMEOUT_MS = 1000;

/**
 * Most distinct memories ONE reader may hold in the queue at once. Over it, new keys of that
 * reader are dropped and counted (existing keys keep coalescing), so one account paging through
 * results cannot fill the global map and starve other readers.
 */
export const ACCESS_MAX_ENTRIES_PER_READER = 500;
