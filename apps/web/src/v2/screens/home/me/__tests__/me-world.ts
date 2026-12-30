import type { Task, TaskStatus } from "@/types/projects.types";

import { codedError } from "../../__tests__/harness";
import { makeSpec, makeTask, wrapOne, wrapPage } from "../../team/__tests__/team-world";

export { makeSpec, makeTask };

/** Mocked API of the Me view tests (ALY-187): routed by URL, same shapes the services return. */
export interface MeWorld {
  projects: { id: string; key: string }[];
  /** Overview epics per project id. */
  overviewEpics: Record<string, unknown[]>;
  /** `GET /epics?project_id` rows per project id. */
  epics: Record<string, unknown[]>;
  /** Rows of `owner_id=me` by FIRST status of the request (`draft` carries the open page). */
  mine: unknown[];
  mineDone: unknown[];
  review: unknown[];
  reviewTotal?: number;
  /** `mine=true` tasks. */
  myTasks: unknown[];
  myTasksTotal?: number;
  /** `blocked=true` tasks. */
  blocked: unknown[];
  todos: unknown[];
  failUrl: RegExp | null;
  holdUrl: RegExp | null;
}

export function emptyMeWorld(): MeWorld {
  return {
    projects: [{ id: "p1", key: "ALY" }],
    overviewEpics: {},
    epics: {},
    mine: [],
    mineDone: [],
    review: [],
    myTasks: [],
    blocked: [],
    todos: [],
    failUrl: null,
    holdUrl: null,
  };
}

export function routeMe(world: MeWorld, url: string) {
  if (world.holdUrl?.test(url)) return new Promise(() => undefined);
  if (world.failUrl?.test(url)) return Promise.reject(codedError("request timed out"));
  const q = new URLSearchParams(url.split("?")[1]);
  if (url.startsWith("/api/projects?")) {
    return Promise.resolve(wrapPage(world.projects.map((p) => ({ ...p, name: `Project ${p.key}`, status: "active" }))));
  }
  const overview = /^\/api\/projects\/([^/]+)\/overview/.exec(url);
  if (overview) return Promise.resolve(wrapOne({ epics: world.overviewEpics[overview[1]!] ?? [], velocity_specs_per_week: 0 }));
  if (url.startsWith("/api/epics?")) return Promise.resolve(wrapPage(world.epics[q.get("project_id") ?? ""] ?? []));
  if (url.startsWith("/api/specs?")) {
    if (q.get("owner_id") === "me") {
      return Promise.resolve(wrapPage(q.get("status") === "done" ? world.mineDone : world.mine));
    }
    return Promise.resolve(wrapPage(world.review, world.reviewTotal ?? world.review.length));
  }
  if (url.startsWith("/api/tasks?")) {
    if (q.get("blocked") === "true") return Promise.resolve(wrapPage(world.blocked));
    return Promise.resolve(wrapPage(world.myTasks, world.myTasksTotal ?? world.myTasks.length));
  }
  if (url.startsWith("/api/todo-items")) return Promise.resolve({ data: { data: world.todos } });
  return Promise.reject(new Error(`unexpected ${url}`));
}

export const myTask = (key: string, status: TaskStatus, over: Record<string, unknown> = {}) =>
  makeTask({ id: `t-${key}`, key, title: `Title of ${key}`, status, assignee: { id: "u1", name: "Test User" }, ...over }) as unknown as Task;
