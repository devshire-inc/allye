import { kbLimitExceeded } from "../kb.errors.js";
import { KB_LIMIT_NAMES } from "../limits/kb-limits.js";
import { KbPageInsertConflict } from "./kb-pages.repository.js";

/** The whole transaction is retried this many times on a unique violation or a deadlock (SQLSTATE 23505, 40P01). */
export const TRANSACTION_ATTEMPTS = 3;

/** SQLSTATE of a raw-query error as Prisma surfaces it (P2010 meta.code, P2002 unique, P2034 deadlock). */
export function sqlStateOf(error: unknown): string | null {
  const e = error as { code?: unknown; meta?: { code?: unknown }; message?: unknown } | null;
  if (!e || typeof e !== "object") return null;
  if (e.code === "P2002") return "23505";
  if (e.code === "P2034") return "40P01";
  if (typeof e.meta?.code === "string") return e.meta.code;
  if (typeof e.message === "string") {
    const m = /\b(23505|40P01|55P03)\b/.exec(e.message);
    if (m) return m[1];
    if (/lock timeout/i.test(e.message)) return "55P03";
  }
  return null;
}

/** SQLSTATE 55P03 (lock_not_available): the space-tree lock was not obtained within `lock_timeout`. */
export function isLockTimeout(error: unknown): boolean {
  return sqlStateOf(error) === "55P03";
}

/**
 * Prisma P2028: the interactive transaction expired or was closed (its `timeout`, e.g. a very large
 * restore or purge slice, or a pool wait). The work rolled back completely; it is contention, not a
 * server fault, so it is answered like a lock timeout (429 `space_write_contention`).
 */
export function isTransactionExpired(error: unknown): boolean {
  const e = error as { code?: unknown } | null;
  return !!e && typeof e === "object" && e.code === "P2028";
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof KbPageInsertConflict) return true;
  const state = sqlStateOf(error);
  return state === "23505" || state === "40P01";
}


/**
 * Runs one space-tree write transaction with the retry policy shared by create and move:
 *  - a lock timeout (55P03) or an expired transaction (P2028) is answered at once: 429
 *    `space_write_contention`, Retry-After 2 (nothing was committed);
 *  - a unique violation, a deadlock or a position insert conflict retries the whole transaction up
 *    to `TRANSACTION_ATTEMPTS` times; when the attempts are exhausted the caller gets the same 429
 *    `space_write_contention` (never a raw 500): the conflict is contention, not a server fault;
 *  - any other error propagates unchanged.
 */
export async function withSpaceTransactionRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (isLockTimeout(error) || isTransactionExpired(error)) throw spaceWriteContention();
      if (!isRetryable(error)) throw error;
      if (attempt >= TRANSACTION_ATTEMPTS) throw spaceWriteContention();
    }
  }
}

/** The 429 `space_write_contention` answer (also used by the restore time budget). */
export function spaceWriteContention() {
  return kbLimitExceeded(KB_LIMIT_NAMES.contention, {
    status: 429,
    headers: { "Retry-After": "2" },
    hint: "Another change to this space is in progress. Retry shortly.",
  });
}
