import type { OverviewEpic, SpecStatus, TaskStatus } from "@/types/projects.types";

import { codedError } from "../../__tests__/harness";

/** Mocked API of the Team view tests (ALY-186): one world, routed by URL, same shapes the services return. */
export interface World {
  projects: { id: string; key: string }[];
  /** Rows per spec status, as the page returns them (`total` defaults to the row count). */
  specs: Partial<Record<SpecStatus, unknown[]>>;
  specTotals: Partial<Record<SpecStatus, number>>;
  epics: Record<string, OverviewEpic[]>;
  velocity: number;
  tasksNow: unknown[];
  blocked: unknown[];
  failUrl: RegExp | null;
}

export function emptyWorld(): World {
  return { projects: [{ id: "p1", key: "ALY" }], specs: {}, specTotals: {}, epics: {}, velocity: 0, tasksNow: [], blocked: [], failUrl: null };
}

export const wrapPage = (items: unknown[], total = items.length) => ({
  data: { data: { statusCode: 200, message: "ok", data: items, pagination: { limit: 20, offset: 0, total } } },
});
export const wrapOne = (data: unknown) => ({ data: { data: { statusCode: 200, message: "ok", data } } });

export function route(world: World, url: string) {
  if (world.failUrl?.test(url)) return Promise.reject(codedError("request timed out"));
  if (url.startsWith("/api/projects?")) {
    return Promise.resolve(wrapPage(world.projects.map((p) => ({ ...p, name: `Project ${p.key}`, status: "active" }))));
  }
  const overview = /^\/api\/projects\/([^/]+)\/overview/.exec(url);
  if (overview) {
    return Promise.resolve(wrapOne({ epics: world.epics[overview[1]!] ?? [], velocity_specs_per_week: world.velocity }));
  }
  if (url.startsWith("/api/specs?")) {
    const status = (new URLSearchParams(url.split("?")[1]).get("status") ?? "").split(",")[0] as SpecStatus;
    const rows = world.specs[status] ?? [];
    return Promise.resolve(wrapPage(rows, world.specTotals[status] ?? rows.length));
  }
  if (url.startsWith("/api/tasks?")) {
    const blocked = new URLSearchParams(url.split("?")[1]).get("blocked") === "true";
    return Promise.resolve(wrapPage(blocked ? world.blocked : world.tasksNow));
  }
  if (url.startsWith("/api/todo-items")) return Promise.resolve({ data: { data: [] } });
  return Promise.reject(new Error(`unexpected ${url}`));
}

const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000 - 60_000).toISOString();
export { ago };

export function makeSpec(over: Record<string, unknown> = {}) {
  return {
    id: "s1",
    key: "ALY-1",
    project_id: "p1",
    epic: null,
    title: "A spec",
    type: "functional",
    status: "draft",
    priority: "medium",
    owner: { id: "u1", name: "Ana Lima" },
    tags: [],
    apps: [],
    current_version: 1,
    approvals_on_current: 0,
    task_stats: { total: 2, done: 0, cancelled: 0 },
    updated_at: ago(1),
    ...over,
  };
}

export function makeEpic(over: Partial<OverviewEpic> = {}): OverviewEpic {
  return { id: "e1", key: "ALY-100", title: "An epic", status: "planned", progress: { done: 0, total: 0, percent: 0 }, ...over };
}

export function makeTask(over: Record<string, unknown> = {}) {
  return {
    id: "t1",
    key: "ALY-1.1",
    project_id: "p1",
    spec: { id: "s1", key: "ALY-1", title: "A spec", status: "in_progress" },
    title: "Do the thing",
    status: "in_progress" as TaskStatus,
    priority: "medium",
    assignee: null,
    refs: [],
    files: [],
    verify: null,
    notes: null,
    position: 0,
    branch_name: null,
    pr_url: null,
    blocked: false,
    blocked_by: [],
    started_at: null,
    completed_at: null,
    created_at: ago(2),
    updated_at: ago(1),
    ...over,
  };
}
