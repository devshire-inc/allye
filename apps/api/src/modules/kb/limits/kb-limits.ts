/**
 * STRUCTURAL constants of the knowledge base plus the DEFAULT caps (ALY-42 D-19, AC-34). The caps of
 * D-19 are configurable since ALY-42.14: services read the EFFECTIVE values from `KbLimitsConfig`
 * (`kb-limits-config.ts`, environment variables documented there); the values below that D-19 names
 * (`titleChars`, `contentChars`, `depth`, `childrenPerParent`, `pagesPerSpace`) are only their defaults and
 * the structural bounds. Rates and weights live in `kb-rate-limiter.ts`. The names of
 * `KB_LIMIT_NAMES` are the `limit` values answered in `KB_LIMIT_EXCEEDED`.
 */
import type { KbLimitName } from "../kb.contract.js";

export const KB_LIMITS = {
  /** Characters of a title (`title_length`). */
  titleChars: 200,
  /** Characters of the Markdown content of a page (`content_size`). */
  contentChars: 500_000,
  /** Levels of the tree: a root page is at depth 1 (`depth`). */
  depth: 8,
  /** Live children of one parent page, the Inbox included (`children_per_parent`); the space root is bounded by `pagesPerSpace`. */
  childrenPerParent: 500,
  /** Live (non-trashed) pages of one space (`pages_per_space`). */
  pagesPerSpace: 10_000,
  /**
   * Total-rows backstop of a space (live + trashed, until the purge) as a multiple of `pagesPerSpace`
   * (ALY-42.14 obligation of the trash slice): a create is refused with `pages_per_space` past it.
   */
  totalRowsFactor: 2,
  /** Size of the position column; also the cap of the fractional keys. */
  positionLength: 64,
  /** Attempts to store a freshly generated short id before the logged 500 (AC-46). */
  shortIdAttempts: 5,
  /** Ancestors walked when computing a depth, same bound as the database cycle trigger (BR-06). */
  ancestorWalk: 64,
  /** Content validations in flight per caller (the isolated pool queue is global: contract of markdown.ts). */
  validationsInFlightPerUser: 2,
  /**
   * Stale saves being MERGED per caller per instance (below the pool size of 2 so one user can never
   * hold every worker). DONE in ALY-42.14: a merge weighs 3 in the `saves` rate and 1 in the `merges` bucket (the CPU
   * budget: it costs three isolated splits, a re-split, a guard run and up to 250 ms of main-thread CPU).
   * ALY-54 D-01: a second merge of the same caller WAITS for this slot (FIFO, `mergeWaitersPerUser`) instead
   * of answering 429, so two legitimate concurrent stale saves of one user both land.
   */
  mergesInFlightPerUser: 1,
  /**
   * Merges of one caller WAITING for that caller's merge slot (ALY-54 D-01), served FIFO; one more answers
   * `limit.content_busy` (429) at once. `savesInFlightPerUser` (2) already keeps it at one through `savePage`.
   * A waiter holds no database connection and no lock (the merge is decided before the save transaction).
   */
  mergeWaitersPerUser: 1,
  /**
   * Longest a merge waiter waits for its slot (ALY-54 D-01 safety cap, then 429): the pool-derived bound
   * (`mergeWaitBoundMs`, 38,250 ms by default) capped at 10 s. The wait itself is capped at 10 s, so it stays
   * well inside the MCP client's 30 s HTTP timeout, and a typical merge adds well under 1 s.
   */
  mergeWaitMaxMs: 10_000,
  /**
   * Isolated-pool round trips one merge makes while it holds the merge slot (three splits and the re-split,
   * `merge/kb-merge.service.ts`): the upper bound of a merge waiter's safety cap is derived from it and the pool
   * bounds (`mergeWaitBoundMs` in `content/content-validation-gate.ts`).
   */
  isolatedOpsPerMerge: 4,
  /**
   * Merges in flight on one instance across ALL users (rejected with 429, never queued): bounds the sync CPU
   * sections. Checked once the caller holds its own merge slot (ALY-54 D-01: only the per-user slot waits).
   */
  mergesInFlightInstance: 2,
  /** `savePage` calls in flight per caller per instance (each holds a pooled connection while waiting for the page lock). */
  savesInFlightPerUser: 2,
  /** Concurrent page creates per caller per instance; each holds a pooled connection while waiting for the space lock. */
  createsInFlightPerUser: 2,
  /** Page moves per caller per instance; each holds a pooled connection while waiting for the page and space locks. */
  movesInFlightPerUser: 2,
  /** Page deletes plus restores per caller per instance: each holds a pooled connection while it waits for the space lock. */
  trashOpsInFlightPerUser: 2,
  /** Trashed batch roots one `listTrash` answer holds (newest first; the contract has no cursor). */
  trashListMax: 1000,
  /** `SET LOCAL lock_timeout` before the space-tree lock (SQLSTATE 55P03 is answered 429). */
  lockTimeout: "2s",
} as const;

export const KB_LIMIT_NAMES = {
  title: "title_length",
  content: "content_size",
  depth: "depth",
  children: "children_per_parent",
  pages: "pages_per_space",
  position: "position_length",
  /** The space-tree lock was not obtained within the lock timeout (429, retry). */
  contention: "space_write_contention",
  /** More concurrent creates of one caller than one instance accepts (429, retry). */
  concurrentWrites: "concurrent_writes",
  /** ALY-42.14 daily caps, counted from the tables by the `daily-caps` and `agent-caps` save hooks (422, retry tomorrow). */
  versionsPerPagePerDay: "versions_per_page_per_day",
  versionBytesPerDay: "version_bytes_per_day",
  agentCreatesPerDay: "agent_creates_per_day",
  agentMovesPerDay: "agent_moves_per_day",
  agentPagesPerDay: "agent_pages_per_day",
} as const satisfies Record<string, KbLimitName>;
