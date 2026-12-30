/**
 * ALY-15 D-21 / AC-26: pure planning and reporting of scripts/backfill-app-repo-normalized.ts.
 * The script only does I/O. Imports carry no `.js` suffix, because ts-node loads this file.
 */
import { normalizeRepositoryUrl } from "./repository-url";

export interface AppRepoRow {
  id: string;
  repository_url: string | null;
  repository_url_normalized: string | null;
}

/** Compare-and-set update: written only while `repository_url` still equals `expectedUrl`. */
export interface AppRepoUpdate {
  id: string;
  normalized: string | null;
  expectedUrl: string | null;
}

export interface AppRepoPlan {
  processed: number;
  updates: AppRepoUpdate[];
  /** Apps without a repository URL (normalized value null, not reported by id). */
  noUrlCount: number;
  /** Apps whose URL cannot be normalized: null normalized value, reported by id only. */
  nonNormalizableIds: string[];
}

export function planAppRepoNormalized(rows: readonly AppRepoRow[]): AppRepoPlan {
  const plan: AppRepoPlan = { processed: 0, updates: [], noUrlCount: 0, nonNormalizableIds: [] };
  for (const row of rows) {
    plan.processed++;
    const normalized = normalizeRepositoryUrl(row.repository_url);
    if (row.repository_url === null || row.repository_url === "") plan.noUrlCount++;
    else if (normalized === null) plan.nonNormalizableIds.push(row.id);
    if (normalized !== row.repository_url_normalized) {
      plan.updates.push({ id: row.id, normalized, expectedUrl: row.repository_url });
    }
  }
  return plan;
}

export interface AppRepoReport {
  processed: number;
  updated: number;
  noUrlCount: number;
  nonNormalizableIds: readonly string[];
  dryRun: boolean;
}

/** Counts and the ids of non-normalizable apps only; URLs are never printed (AC-26). */
export function formatAppRepoNormalizedReport(report: AppRepoReport): string {
  const lines = [
    `Processed: ${report.processed}`,
    `${report.dryRun ? "Would update" : "Updated"}: ${report.updated}`,
    `Without URL: ${report.noUrlCount}`,
    `Not normalizable: ${report.nonNormalizableIds.length}`,
  ];
  if (report.nonNormalizableIds.length > 0) {
    lines.push(`Not normalizable ids: ${report.nonNormalizableIds.join(", ")}`);
  }
  return lines.join("\n");
}
