/** Small pure helpers for the Projects screens (kept out of component files for fast refresh). */

import type { ProjectApp, ProjectOverview } from '@/types/projects.types'

/** Card summary: the description's text without markdown syntax, clamped to two lines by CSS. */
export function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Most used `default_branch` among the apps (ties → first seen), or undefined. */
export function mostCommonBranch(apps: Pick<ProjectApp, 'default_branch'>[]): string | undefined {
  const counts = new Map<string, number>();
  apps.forEach((a) => a.default_branch && counts.set(a.default_branch, (counts.get(a.default_branch) ?? 0) + 1));
  let best: string | undefined;
  let max = 0;
  counts.forEach((n, branch) => {
    if (n > max) {
      max = n;
      best = branch;
    }
  });
  return best;
}

/**
 * 'Total specs' everywhere = non-cancelled specs (same definition as the project card): the API's
 * `specs_count`, or `specs_total - cancelled` with older APIs.
 */
export function activeSpecsCount(overview: ProjectOverview): { count: number; cancelled: number } {
  const cancelled = overview.specs_cancelled ?? overview.specs_by_status?.cancelled ?? 0;
  const count = overview.specs_count ?? Math.max(0, (overview.specs_total ?? 0) - cancelled);
  return { count, cancelled };
}
