import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../database/prisma.service.js";
import {
  BACKFILL_TABLES,
  EMBEDDABLE_ROWS,
  buildCountSql,
  errorClass,
  type BackfillTable,
  type PgClientLike,
} from "./backfill.service.js";
import { EmbeddingsService } from "./embeddings.service.js";
import type { TableCoverageCounts } from "./embedding-version.guard.js";

/**
 * v2 coverage of the embeddable rows (ALY-38.11, AC-08, AC-09, BR-06, D-53).
 *
 * Read only: one REPEATABLE READ / READ ONLY transaction with a LOCAL statement
 * timeout, counting with the SAME predicates the backfill uses (EMBEDDABLE_ROWS,
 * buildCountSql) so the flip preflight, the gauge and the backfill can never
 * disagree about which rows count.
 */
export const COVERAGE_STATEMENT_TIMEOUT_MS = 10_000;

export type CoverageKind = "total" | "missing";

/** Counting statement over a closed table union: constants only, no parameters. */
export function coverageCountSql(table: BackfillTable, kind: CoverageKind): string {
  return kind === "missing"
    ? buildCountSql(table)
    : `SELECT count(*)::int AS n FROM ${table} t WHERE ${EMBEDDABLE_ROWS[table]}`;
}

export interface CoverageTx {
  count(table: BackfillTable, kind: CoverageKind): Promise<number>;
}
export interface CoverageDb {
  readTransaction<T>(fn: (tx: CoverageTx) => Promise<T>): Promise<T>;
}

export type CoverageReport = Record<BackfillTable, TableCoverageCounts>;

/** Adapter over a `pg` client (the flip script). */
export function pgCoverageDb(client: PgClientLike): CoverageDb {
  return {
    async readTransaction<T>(fn: (tx: CoverageTx) => Promise<T>): Promise<T> {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try {
        await client.query(`SET LOCAL statement_timeout = ${COVERAGE_STATEMENT_TIMEOUT_MS}`);
        const out = await fn({
          count: async (table, kind) => {
            const res = await client.query(coverageCountSql(table, kind));
            return Number(res.rows[0]?.n);
          },
        });
        await client.query("COMMIT");
        return out;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          /* the original error wins */
        }
        throw error;
      }
    },
  };
}

type PrismaTxLike = {
  $executeRaw: (q: Prisma.Sql) => Promise<unknown>;
  $queryRaw: (q: Prisma.Sql) => Promise<unknown>;
};
export type PrismaLike = {
  $transaction: <T>(fn: (tx: PrismaTxLike) => Promise<T>, options?: { isolationLevel?: unknown; timeout?: number }) => Promise<T>;
};

/** Adapter over the application's Prisma client (the boot gauge). */
export class PrismaCoverageDb implements CoverageDb {
  constructor(private readonly prisma: PrismaLike) {}

  readTransaction<T>(fn: (tx: CoverageTx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
        await tx.$executeRaw(Prisma.sql`SET LOCAL statement_timeout = 10000`);
        return fn({
          count: async (table, kind) => {
            const rows = (await tx.$queryRaw(
              Prisma.sql`${Prisma.raw(coverageCountSql(table, kind))}`,
            )) as Array<{ n?: unknown }>;
            return Number(rows?.[0]?.n);
          },
        });
      },
      // timeout above the SET LOCAL statement_timeout so Prisma's default 5 s
      // interactive-transaction timeout cannot preempt it.
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 15_000 },
    );
  }
}

/** Per table { total, missingV2 }. Values are returned as read (NaN stays NaN: the guard fails closed). */
export async function readCoverage(db: CoverageDb): Promise<CoverageReport> {
  return db.readTransaction(async (tx) => {
    const out = {} as CoverageReport;
    for (const table of BACKFILL_TABLES) {
      const total = await tx.count(table, "total");
      const missingV2 = await tx.count(table, "missing");
      out[table] = { total, missingV2 };
    }
    return out;
  });
}

export function getCoverage(client: PgClientLike): Promise<CoverageReport> {
  return readCoverage(pgCoverageDb(client));
}

// ─── Gauge ──────────────────────────────────────────────────────────────

export interface EmbeddingCoverageEvent {
  table: BackfillTable;
  version: "v2";
  total: number;
  missing: number;
  /** covered / total, 4 decimals; 1 for an empty table. */
  ratio: number;
  level: "info" | "warn";
}

export interface EmbeddingCoverageAlerts {
  record(event: EmbeddingCoverageEvent): void;
}

export const EMBEDDING_COVERAGE_ALERTS = Symbol("EMBEDDING_COVERAGE_ALERTS");

/**
 * Default sink: one structured line per table, counts only. The warn level IS the
 * alert (a log-based alert rule fires on `embedding.coverage ... level=warn`).
 */
export class LoggingEmbeddingCoverageAlerts implements EmbeddingCoverageAlerts {
  private readonly logger = new Logger("EmbeddingCoverage");

  record(e: EmbeddingCoverageEvent): void {
    const line =
      `embedding.coverage table=${e.table} version=${e.version} total=${e.total} ` +
      `missing=${e.missing} ratio=${e.ratio} level=${e.level}`;
    if (e.level === "warn") this.logger.warn(line);
    else this.logger.log(line);
  }
}

export const DEFAULT_COVERAGE_INTERVAL_MS = 10 * 60 * 1000;
export const EMBEDDING_COVERAGE_INTERVAL_MS = Symbol("EMBEDDING_COVERAGE_INTERVAL_MS");

@Injectable()
export class EmbeddingCoverageService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(EmbeddingCoverageService.name);
  private readonly db: CoverageDb;
  private readonly alerts: EmbeddingCoverageAlerts;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight = false;
  private readonly intervalMs: number;

  constructor(
    private readonly embeddings: EmbeddingsService,
    prisma: PrismaService,
    @Optional() @Inject(EMBEDDING_COVERAGE_ALERTS) alerts?: EmbeddingCoverageAlerts,
    @Optional() @Inject(EMBEDDING_COVERAGE_INTERVAL_MS) intervalMs?: number,
  ) {
    this.intervalMs =
      typeof intervalMs === "number" && Number.isFinite(intervalMs) && intervalMs >= 1000
        ? intervalMs
        : DEFAULT_COVERAGE_INTERVAL_MS;
    this.db = new PrismaCoverageDb(prisma as unknown as PrismaLike);
    this.alerts = alerts ?? new LoggingEmbeddingCoverageAlerts();
  }

  /** Never awaits the gauge and never throws: boot must not depend on coverage (BR-06, D-53). */
  onApplicationBootstrap(): void {
    try {
      if (this.embeddings.activeVersion !== "v2") return;
      void this.emitOnce();
      if (this.timer === undefined) {
        this.timer = setInterval(() => void this.emitOnce(), this.intervalMs);
        this.timer.unref?.();
      }
    } catch (error) {
      this.logger.warn(`embedding.coverage_unavailable error_class=${errorClass(error)}`);
    }
  }

  onModuleDestroy(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One measurement + one event per table. Swallows and logs an error class only. */
  async emitOnce(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const report = await readCoverage(this.db);
      for (const table of BACKFILL_TABLES) {
        const { total, missingV2 } = report[table];
        if (!Number.isInteger(total) || !Number.isInteger(missingV2) || total < 0 || missingV2 < 0 || missingV2 > total) {
          this.logger.warn(`embedding.coverage_unavailable table=${table}`);
          continue;
        }
        const ratio = total === 0 ? 1 : Math.round(((total - missingV2) / total) * 10000) / 10000;
        this.alerts.record({
          table,
          version: "v2",
          total,
          missing: missingV2,
          ratio,
          level: missingV2 > 0 ? "warn" : "info",
        });
      }
    } catch (error) {
      this.logger.warn(`embedding.coverage_unavailable error_class=${errorClass(error)}`);
    } finally {
      this.inFlight = false;
    }
  }
}
