import type { Paginated, ProjectOverview, ProjectPriority, SpecStatus, SpecSummary } from "@/types/projects.types";
import type { OverviewEpic } from "@/types/projects.types";

/** One page per lane (AC-04, BR-04): at most 20 rows in Team, 50 for the Me lists. */
export const LANE_LIMIT = 20;
export const ME_LANE_LIMIT = 50;
/** Shipped window (BR-06): specs done in the last 7 days. */
export const SHIPPED_DAYS = 7;

/** BR-06: the pipeline lanes and the real data behind them. Discovery is epic-based, the rest spec statuses. */
export const LANE_STATUS = {
  discovery: "epics (not cancelled) with no non-cancelled specs",
  blueprint: "draft",
  review: "in_review",
  queue: "approved",
  building: "in_progress",
  shipped: "done",
} as const;

export type PipelineLane = keyof typeof LANE_STATUS;

/** Spec statuses requested per spec lane. */
export const SPEC_LANE_STATUS: Record<Exclude<PipelineLane, "discovery">, SpecStatus> = {
  blueprint: "draft",
  review: "in_review",
  queue: "approved",
  building: "in_progress",
  shipped: "done",
};

/** Timestamps the list may carry once ALY-183 ships; every one is optional (BR-06 fallback to `updated_at`). */
export interface LaneSpec extends SpecSummary {
  done_at?: string | null;
  submitted_at?: string | null;
  approved_at?: string | null;
}

/** Overview epic tagged with the project it came from. */
export interface LaneEpic extends OverviewEpic {
  project_id: string;
}

export function dedupeById<T extends { id: string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
}

const PRIORITY_RANK: Record<ProjectPriority, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function splitKey(key: string): { prefix: string; n: number } {
  const match = /^(.*?)-(\d+)$/.exec(key);
  return match ? { prefix: match[1], n: Number(match[2]) } : { prefix: key, n: 0 };
}

/** Natural key order: `ALY-9` before `ALY-10`. */
export function compareKeys(a: string, b: string): number {
  const x = splitKey(a);
  const y = splitKey(b);
  return x.prefix === y.prefix ? x.n - y.n : x.prefix < y.prefix ? -1 : 1;
}

/** Queue order (D2, derived in the app): spec priority, then key. Pure; never mutates the input. */
export function sortQueue<T extends { priority: ProjectPriority; key: string }>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (a, b) => (PRIORITY_RANK[a.priority] ?? 99) - (PRIORITY_RANK[b.priority] ?? 99) || compareKeys(a.key, b.key),
  );
}

/** Time a done spec counts as shipped: `done_at` when the API sends it, else `updated_at`. */
export function shippedAt(spec: LaneSpec): number {
  const raw = spec.done_at || spec.updated_at;
  const time = raw ? Date.parse(raw) : Number.NaN;
  return time;
}

/**
 * Shipped lane (BR-06): done specs finished within the last 7 days, filtered in the app. The count is what
 * the window shows, never the all-time `pagination.total`. It is exact when older rows were dropped (the window
 * is fully visible) or the page is not full; a full page entirely inside the window may hold more, so the
 * count is a lower bound (`approximate`).
 */
export function shippedWindow(
  page: Paginated<LaneSpec>,
  now: number,
  days = SHIPPED_DAYS,
): { rows: LaneSpec[]; total: number; approximate: boolean } {
  const since = now - days * 24 * 60 * 60 * 1000;
  const unique = dedupeById(page.items);
  const rows = unique.filter((spec) => {
    const time = shippedAt(spec);
    return Number.isFinite(time) && time >= since;
  });
  const cut = rows.length < unique.length;
  const full = page.items.length >= page.pagination.limit && page.pagination.total > page.items.length;
  return { rows, total: rows.length, approximate: !cut && full };
}

/** Discovery (BR-06): non-cancelled epics with no non-cancelled specs (`progress.total = 0`). */
export function discoveryEpics(projectId: string, overview: ProjectOverview | undefined): LaneEpic[] {
  return (overview?.epics ?? [])
    .filter((epic) => epic.status !== "cancelled" && epic.progress?.total === 0)
    .map((epic) => ({ ...epic, project_id: projectId }));
}

/** Epics in flight: `status = in_progress`. */
export function inFlightEpics(projectId: string, overview: ProjectOverview | undefined): LaneEpic[] {
  return (overview?.epics ?? []).filter((epic) => epic.status === "in_progress").map((epic) => ({ ...epic, project_id: projectId }));
}

/**
 * Me ribbon (ALY-187 BR-01, D-02): the overview epics (not cancelled) that hold at least one spec I own, in overview
 * order. An epic has no owner; "mine" comes from the epic reference on the loaded specs of mine. Pure.
 */
export function myEpics(
  overviewEpics: readonly LaneEpic[],
  mySpecs: readonly Pick<LaneSpec, "epic">[],
): LaneEpic[] {
  const owned = new Set(mySpecs.flatMap((spec) => (spec.epic ? [spec.epic.id] : [])));
  return overviewEpics.filter((epic) => epic.status !== "cancelled" && owned.has(epic.id));
}

/** Team velocity: the overview figures summed over the projects (missing ones count as 0). */
export function sumVelocity(overviews: readonly (ProjectOverview | undefined)[]): number {
  return overviews.reduce((sum, overview) => sum + (overview?.velocity_specs_per_week ?? 0), 0);
}

/** Per-status spec counts summed over the overviews. */
export function sumSpecsByStatus(overviews: readonly (ProjectOverview | undefined)[]): Record<SpecStatus, number> {
  const out: Record<SpecStatus, number> = { draft: 0, in_review: 0, approved: 0, in_progress: 0, done: 0, cancelled: 0 };
  for (const overview of overviews) {
    for (const key of Object.keys(out) as SpecStatus[]) out[key] += overview?.specs_by_status?.[key] ?? 0;
  }
  return out;
}
