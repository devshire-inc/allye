import { PrismaClient } from "@prisma/client";

/** One SQL statement as seen by Prisma. Only the duration is kept: never the query text parameters (ALY-180 BR-09). */
export interface CountedStatement {
  durationMs: number;
}

export interface QueryCounter {
  /** Statements since the last reset. */
  count(): number;
  durations(): number[];
  reset(): void;
}

/** A Prisma client that records every statement it sends, for statement counts per request on seeded data. */
export function createCountingPrisma(): { prisma: PrismaClient; counter: QueryCounter } {
  const prisma = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  let statements: CountedStatement[] = [];
  (prisma as unknown as { $on(event: "query", cb: (e: { duration: number }) => void): void }).$on("query", (e) => {
    statements.push({ durationMs: e.duration });
  });
  return {
    prisma,
    counter: {
      count: () => statements.length,
      durations: () => statements.map((s) => s.durationMs),
      reset: () => {
        statements = [];
      },
    },
  };
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
