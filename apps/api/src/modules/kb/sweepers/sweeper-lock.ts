import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";

const LOCK_PREFIX = "kb:sweeper:";
/** Default transaction timeout; a sweeper that needs more raises it explicitly per call. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Exclusive execution of a sweeper across instances (ALY-42 D-16, AC-40).
 *
 * There is no shared helper in the repository to reuse: the other modules call
 * `pg_advisory_xact_lock(hashtext(...))` inline (blocking, 32-bit keys). Sweepers must not queue up
 * behind each other, so this helper TRIES the lock: `pg_try_advisory_xact_lock(hashtextextended(key,
 * 0))` (64-bit) inside an interactive transaction. The lock is transaction scoped, so commit or
 * rollback releases it and it can never leak through the connection pool.
 *
 * Contract for sweepers:
 *  - `fn` receives the transaction client and runs inside the lock's transaction; use `tx` only,
 *    never the global prisma client (it would run outside the transaction and the lock);
 *  - process a BOUNDED batch per `runExclusive` call (a few hundred rows) and loop outside, so the
 *    transaction stays short; the default timeout is 30 s and callers raise it explicitly;
 *  - the result is `null` when another instance holds the lock (the caller skips the run), so a
 *    sweeper returns a counter, never `null`;
 *  - work must be idempotent: a crash rolls the batch back and the next tick repeats it.
 */
@Injectable()
export class KbSweeperLock {
  constructor(private readonly prisma: PrismaService) {}

  async runExclusive<T>(
    name: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options: { timeoutMs?: number } = {},
  ): Promise<T | null> {
    if (!name || !name.trim()) throw new Error("a sweeper lock needs a name");
    const key = `${LOCK_PREFIX}${name}`;
    return this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${key}::text, 0)) AS acquired`;
        if (!rows[0]?.acquired) return null;
        return fn(tx);
      },
      { timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
    );
  }
}
