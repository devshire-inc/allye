import { Injectable, Optional } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { KbSweeperLock } from "../sweepers/sweeper-lock.js";
import { utcDayWindow } from "./kb-caps.hook.js";
import { KbLimitsConfig } from "./kb-limits-config.js";

export const KB_VERSION_BYTES_SWEEPER_LOCK = "kb-version-bytes";
export const KB_VERSION_BYTES_METRIC = "kb_version_bytes";
/** Transaction timeout and the tx-local statement timeout of the grouped read. */
const TIMEOUT_MS = 90_000;
const STATEMENT_TIMEOUT_MS = 60_000;

export interface KbVersionBytesRow {
  tenantId: string;
  /** Version rows of the tenant. */
  versions: number;
  /** Stored bytes of the tenant's version rows (title and content, as PostgreSQL stores them). */
  bytes: number;
  /** The part of `bytes` of rows created during the current UTC day. */
  addedTodayBytes: number;
}

/**
 * The `kb_version_bytes` metric (ALY-42 NFR-04, D-19): version storage per tenant, exported once a day.
 * It is a METRIC, not a quota: there are no counters, no reconciliation job and nothing is ever refused
 * because of it. The numbers are computed from `kb_page_versions` by one grouped statement under the
 * shared sweeper lock (`KbSweeperLock`, AC-40) and written as one structured log line per tenant.
 *
 * Content free: the statement reads `pg_column_size(content_md)` and `pg_column_size(title)` only
 * (stored size: cheap, no detoast of the text) and never the text; a line carries the tenant id, three
 * integers and the UTC day. Nothing of a page, title or heading ever reaches the log (NFR-03).
 *
 * Cost and cadence: one sequential pass over the version table, daily, off-peak (03:23 UTC); the
 * statement is a read, idempotent, and every instance's tick is serialized by the lock, so a second
 * instance repeats the same gauge value a few seconds later (harmless for a gauge). No usage tables.
 *
 * N INSTANCES: every instance fires its own tick at 03:23 UTC. An instance that already emitted for the
 * current UTC day (`lastEmittedDay`, in memory) skips; the others still run once each, serialized by the
 * lock, so at most N identical lines per tenant and day (a restart can add one more). The read runs with
 * a transaction-local `statement_timeout` of 60 s: a pass that cannot finish is cancelled and the next
 * day's tick retries, it never holds the table for long.
 *
 * ALERTING: a tenant whose `added_today_bytes` exceeds `KB_METRIC_VERSION_BYTES_WARN` (5 GiB default) also
 * gets one WARN line `kb_version_bytes_threshold` (ids and numbers only) so ops can alert. Nothing is refused.
 */
@Injectable()
export class KbVersionBytesMetric {
  private lastEmittedDay: string | null = null;

  constructor(
    private readonly lock: KbSweeperLock,
    @Optional() private readonly limits: KbLimitsConfig = new KbLimitsConfig(),
  ) {}

  /** `null` when another instance holds the sweeper lock. */
  async collect(nowMs: number = Date.now()): Promise<KbVersionBytesRow[] | null> {
    const { start, end } = utcDayWindow(nowMs);
    return this.lock.runExclusive(
      KB_VERSION_BYTES_SWEEPER_LOCK,
      async (tx) => {
        await tx.$queryRaw(Prisma.sql`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`);
        const rows = await tx.$queryRaw<
          Array<{ tenant_id: string; versions: number; bytes: bigint | number; added_today: bigint | number }>
        >(Prisma.sql`
          SELECT tenant_id,
                 COUNT(*)::int AS versions,
                 COALESCE(SUM(pg_column_size(content_md) + pg_column_size(title)), 0)::bigint AS bytes,
                 COALESCE(SUM(pg_column_size(content_md) + pg_column_size(title))
                          FILTER (WHERE started_at >= ${start} AND started_at < ${end}), 0)::bigint AS added_today
            FROM kb_page_versions
           GROUP BY tenant_id`);
        return rows.map((r) => ({
          tenantId: r.tenant_id,
          versions: Number(r.versions),
          bytes: Number(r.bytes),
          addedTodayBytes: Number(r.added_today),
        }));
      },
      { timeoutMs: TIMEOUT_MS },
    );
  }

  /** Collects and logs one line per tenant; returns the number of tenants exported, or `null` when skipped (lock held elsewhere or already emitted for this UTC day). */
  async emit(nowMs: number = Date.now()): Promise<number | null> {
    const day = new Date(utcDayWindow(nowMs).start).toISOString().slice(0, 10);
    if (this.lastEmittedDay === day) return null;
    const rows = await this.collect(nowMs);
    if (rows === null) return null;
    this.lastEmittedDay = day;
    const warnAt = this.limits.values.versionBytesWarn;
    for (const row of rows) {
      LoggerService.logInfo(KB_VERSION_BYTES_METRIC, {
        service: "KbVersionBytesMetric",
        method: "emit",
        data: {
          metric: KB_VERSION_BYTES_METRIC,
          tenant_id: row.tenantId,
          bytes: row.bytes,
          versions: row.versions,
          added_today_bytes: row.addedTodayBytes,
          day,
        },
      });
      if (row.addedTodayBytes > warnAt) {
        LoggerService.logWarn("kb_version_bytes_threshold", {
          service: "KbVersionBytesMetric",
          method: "emit",
          data: {
            code: "KB_VERSION_BYTES_THRESHOLD",
            metric: KB_VERSION_BYTES_METRIC,
            tenant_id: row.tenantId,
            added_today_bytes: row.addedTodayBytes,
            threshold_bytes: warnAt,
            day,
          },
        });
      }
    }
    return rows.length;
  }

  /** Daily. Never throws out of the timer; logs a code only. Runs whatever the state of any project (AC-40). */
  @Cron("23 3 * * *", { timeZone: "UTC" })
  async tick(): Promise<void> {
    try {
      await this.emit();
    } catch {
      try {
        LoggerService.logError("kb version bytes metric failed", {
          service: "KbVersionBytesMetric",
          method: "tick",
          data: { code: "KB_VERSION_BYTES_FAILED" },
        });
      } catch {
        /* logging must never throw out of the timer */
      }
    }
  }
}
