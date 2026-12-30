import { LoggerService } from "../../../common/logging/logger.service.js";
import type { DirtyStats } from "./infrastructure/kb-chunks.repository.js";

export const KB_INDEX_OLDEST_DIRTY_METRIC = "kb_index_oldest_dirty_age";
/** An oldest dirty page older than this (one hour) is a WARN: the sweeper is stuck or behind (AC-04). */
export const KB_INDEX_AGE_WARN_SECONDS = 3600;

/**
 * The oldest-dirty-age metric as structured log lines (same pattern as `kb_version_bytes`). The age is
 * taken over LIVE dirty pages that can still be retried: trashed pages (marked by their delete, selected
 * after a tenant's live pages, hidden from search; ALY-54) never raise it, but stay counted in
 * `dirty_pages` and `exhausted_pages`. Pages at the attempts cap are counted separately and
 * raise their own WARN (`KB_INDEX_EXHAUSTED`). Pages held by a tenant's daily embedding budget
 * (ALY-48 AC-03) are left out of the age and exported as `held_pages`. The re-embed backlog (chunks
 * not embedded at the persisted model, ALY-48 D-114; recall is degraded until it reaches 0) is
 * `reembed_backlog_chunks`, present only when embeddings are on and the count finished. Content free:
 * counts and seconds only (NFR-03).
 */
export function logIndexSnapshot(stats: DirtyStats, options: { warnExhausted?: boolean } = {}): void {
  const age = stats.oldestAgeSeconds === null ? 0 : Math.round(stats.oldestAgeSeconds);
  const data = {
    metric: KB_INDEX_OLDEST_DIRTY_METRIC,
    oldest_dirty_age_seconds: age,
    dirty_pages: stats.dirtyPages,
    exhausted_pages: stats.exhaustedPages,
    held_pages: stats.heldPages,
    ...(typeof stats.reembedBacklog === "number" ? { reembed_backlog_chunks: stats.reembedBacklog } : {}),
  };
  const context = { service: "KbReindexSweeper", method: "tick", data };
  if (age > KB_INDEX_AGE_WARN_SECONDS) {
    LoggerService.logWarn("kb_index_oldest_dirty_age_threshold", {
      ...context,
      data: { ...data, code: "KB_INDEX_LAGGING", threshold_seconds: KB_INDEX_AGE_WARN_SECONDS },
    });
  } else {
    LoggerService.logInfo(KB_INDEX_OLDEST_DIRTY_METRIC, context);
  }
  if (stats.exhaustedPages > 0 && options.warnExhausted !== false) {
    LoggerService.logWarn("kb_index_exhausted_pages", { ...context, data: { ...data, code: "KB_INDEX_EXHAUSTED" } });
  }
}
