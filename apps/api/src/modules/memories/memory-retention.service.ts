import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron, CronExpression } from "@nestjs/schedule";
import { getMemoryRetentionMode, MemoryRetentionMode } from "../../config/environments.js";
import { PrismaService } from "../../database/prisma.service.js";
import { NOT_IN_DELETED_TEAM } from "./domain/memory-access.policy.js";
import { MemoryAccessQueueService } from "./memory-access-queue.service.js";
import {
  computeRetentionScore,
  DEFAULT_RETENTION_PARAMS,
  RetentionScoreParams,
} from "./retention-score.util.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const MEMORY_RETENTION_CONFIG = {
  cronExpression: CronExpression.EVERY_DAY_AT_3AM,
  /** Policy window: a last_accessed inside it (by any reader of a team memory) is a hard keep. */
  staleDaysThreshold: 90,
  minAgeDaysThreshold: 30,
  /** D-23: at most this many rows archived per run (archive mode). */
  maxArchivePerRun: 100,
  /** Keyset page size for examined rows. */
  pageSize: 500,
  /** Separate page budget bounding the rows examined per run (maxPages * pageSize). */
  maxPages: 20,
} as const;

interface RetentionRow {
  id: string;
  user_id: string;
  created_at: Date;
  last_accessed: Date;
  priority_score: number;
  access_count: number;
}

export interface MemoryRetentionReport {
  mode: MemoryRetentionMode;
  examined: number;
  eligible: number;
  archived: number;
  capped: boolean;
  pages: number;
  /**
   * Access-count updates the queue lost since the previous report (cap full, locked rows
   * past the retry cap, failed flushes, shutdown). Non-zero means last_accessed may be
   * stale for some rows, so review before enabling archive (AC-21).
   */
  accessQueueDrops: number;
}

@Injectable()
export class MemoryRetentionService {
  private readonly logger = new Logger(MemoryRetentionService.name);

  /** TEMA-2105: score below this (computeRetentionScore, TEMA-2104) is eligible for archival. */
  private readonly scoreThreshold: number;
  /** TEMA-2105: lambda/sigma/mu overrides for the retention-score formula, env-driven. */
  private readonly retentionParams: RetentionScoreParams;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    // Optional so the real-DB specs that build this service with two arguments keep working (0 drops).
    @Optional() private readonly accessQueue?: MemoryAccessQueueService,
  ) {
    // Default reasoning (see retention-score.util.ts DEFAULT_RETENTION_PARAMS
    // docblock for the param derivations): a "borderline" memory at the edge
    // of the old flat thresholds -- ~90 days old, priority_score 0.3,
    // access_count 2, last accessed 60 days ago -- scores approximately:
    //   salienceTerm = 0.3 * exp(-ln(2)/45 * 90)              ≈ 0.075
    //   reinforcementTerm = 0.05 * ln(3) * exp(-ln(2)/14 * 60) ≈ 0.003
    //   score ≈ 0.078
    // 0.08 is picked just above that so memories at least as decayed as the
    // old flat-threshold boundary remain archivable under the new formula.
    this.scoreThreshold = this.getNumberConfig(
      "MEMORY_RETENTION_SCORE_THRESHOLD",
      0.08,
    );
    this.retentionParams = {
      lambda: this.getNumberConfig(
        "MEMORY_RETENTION_LAMBDA",
        DEFAULT_RETENTION_PARAMS.lambda,
      ),
      sigma: this.getNumberConfig(
        "MEMORY_RETENTION_SIGMA",
        DEFAULT_RETENTION_PARAMS.sigma,
      ),
      mu: this.getNumberConfig("MEMORY_RETENTION_MU", DEFAULT_RETENTION_PARAMS.mu),
    };
  }

  private getNumberConfig(key: string, defaultValue: number): number {
    const rawValue = this.configService.get<string | number | undefined>(key);
    if (rawValue === undefined || rawValue === null) {
      return defaultValue;
    }
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return defaultValue;
    }
    return parsed;
  }

  @Cron(MEMORY_RETENTION_CONFIG.cronExpression)
  async runScheduledCleanup(): Promise<void> {
    const report = await this.archiveStaleMemories();
    this.logger.log(`Memory retention run: ${JSON.stringify(report)}`);
  }

  /**
   * Retention sweep. Exempt writer in the actor-guard design: it archives other users' rows by
   * policy (no actor), so it deliberately bypasses per-user access checks.
   *
   * - `report` mode (default) only counts; `archive` mode archives at most `maxArchivePerRun` rows.
   * - Candidates: date pre-filters only (no priority or access pre-filter); pinned and
   *   preferences-sector rows are exempt, and so are team memories of a deleted team (ALY-361 BR-09). The exact decision is computeRetentionScore < threshold.
   * - Hard keep: `last_accessed` inside the policy window (a teammate reading a team memory
   *   refreshes it) is never eligible; re-checked in the UPDATE to survive a concurrent read.
   * - Keyset paging by (last_accessed, id) with a separate page budget for examined rows.
   * - Restore: clear archived_at.
   */
  async archiveStaleMemories(): Promise<MemoryRetentionReport> {
    const mode = getMemoryRetentionMode();
    const now = new Date();
    const staleBefore = new Date(now);
    staleBefore.setDate(staleBefore.getDate() - MEMORY_RETENTION_CONFIG.staleDaysThreshold);
    const createdBefore = new Date(now);
    createdBefore.setDate(createdBefore.getDate() - MEMORY_RETENTION_CONFIG.minAgeDaysThreshold);

    // "Critical" is not a persisted concept in the schema; it is covered by pinned/preferences.
    const baseWhere = {
      archived_at: null,
      invalidated_at: null,
      last_accessed: { lt: staleBefore },
      created_at: { lt: createdBefore },
      NOT: { OR: [{ sector: "preferences" }, { pinned: true }] },
      ...NOT_IN_DELETED_TEAM,
    };

    const report: MemoryRetentionReport = {
      mode,
      examined: 0,
      eligible: 0,
      archived: 0,
      capped: false,
      pages: 0,
      accessQueueDrops: this.accessQueue?.takeDropCount() ?? 0,
    };
    let cursor: { id: string; last_accessed: Date } | null = null;

    while (report.pages < MEMORY_RETENTION_CONFIG.maxPages) {
      const page: RetentionRow[] = await this.prisma.memory.findMany({
        where: cursor
          ? {
              AND: [
                baseWhere,
                {
                  OR: [
                    { last_accessed: { gt: cursor.last_accessed } },
                    { last_accessed: cursor.last_accessed, id: { gt: cursor.id } },
                  ],
                },
              ],
            }
          : baseWhere,
        select: {
          id: true,
          user_id: true,
          created_at: true,
          last_accessed: true,
          priority_score: true,
          access_count: true,
        },
        orderBy: [{ last_accessed: "asc" }, { id: "asc" }],
        take: MEMORY_RETENTION_CONFIG.pageSize,
      });
      report.pages += 1;
      report.examined += page.length;

      const eligible = page.filter((memory) => {
        if (memory.last_accessed >= staleBefore) return false; // hard keep
        const score = computeRetentionScore(
          {
            salience: memory.priority_score,
            ageDays: (now.getTime() - memory.created_at.getTime()) / MS_PER_DAY,
            accessCount: memory.access_count,
            daysSinceAccess: (now.getTime() - memory.last_accessed.getTime()) / MS_PER_DAY,
          },
          this.retentionParams,
        );
        return score < this.scoreThreshold;
      });
      report.eligible += eligible.length;

      const fullPage = page.length === MEMORY_RETENTION_CONFIG.pageSize;

      if (mode === "archive" && eligible.length > 0) {
        const room = MEMORY_RETENTION_CONFIG.maxArchivePerRun - report.archived;
        const batch = eligible.slice(0, room);
        const result = await this.prisma.memory.updateMany({
          where: {
            id: { in: batch.map((memory) => memory.id) },
            archived_at: null,
            invalidated_at: null,
            last_accessed: { lt: staleBefore },
            // Exemption re-checked here: a row pinned or moved to preferences after the select stays.
            NOT: { OR: [{ sector: "preferences" }, { pinned: true }] },
            ...NOT_IN_DELETED_TEAM,
          },
          data: { archived_at: now, updated_at: now },
        });
        report.archived += result.count;
        if (report.archived >= MEMORY_RETENTION_CONFIG.maxArchivePerRun) {
          report.capped = eligible.length > batch.length || fullPage;
          return report;
        }
      }

      if (!fullPage) return report;
      const last = page[page.length - 1];
      cursor = { id: last.id, last_accessed: last.last_accessed };
    }

    // Page budget exhausted with more rows possibly left.
    report.capped = true;
    return report;
  }
}

export { MEMORY_RETENTION_CONFIG };
