// Page lock bounds shared by the chunk write (tx1, reindex.service) and the embed store (tx2, embed.step).
/** Wait for a page lock at most this long; a busy page is skipped (not a failure) and picked up next tick. */
export const PAGE_LOCK_TIMEOUT_MS = 5_000;
export const PAGE_STATEMENT_TIMEOUT_MS = 15_000;
export const PAGE_TX_TIMEOUT_MS = 25_000;
