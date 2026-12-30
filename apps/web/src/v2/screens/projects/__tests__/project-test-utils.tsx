// Shared fixtures of the project group tests (ALY-72.3). Not a test file: the vi.mock calls stay in each
// test file (they are hoisted per module).
import { AxiosError, type AxiosResponse } from "axios";

import type { Project, ProjectApp, ProjectOverview } from "@/types/projects.types";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

export function codedError(status: number, code: string, message: string, details?: unknown): AxiosError {
  const config = { url: "/api/projects/ALY", method: "get" } as never;
  const body = { error: { statusCode: status, message: { code, message, ...(details ? { details } : {}) } } };
  const response = { status, data: body, headers: {}, config, statusText: "" } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

export function makeApp(overrides: Partial<ProjectApp> = {}): ProjectApp {
  return {
    id: "a1",
    project_id: "p1",
    name: "allye-app",
    repository_url: "https://github.com/allye-app/allye-app",
    default_branch: "develop",
    description: "The web app",
    archived_at: null,
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

export function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "p1",
    key: "ALY",
    name: "Allye",
    description: "Project **description**",
    status: "active",
    team: { id: "team-own", name: "Development" },
    specs_count: 4,
    specs_total: 5,
    specs_done: 2,
    specs_done_percent: 50,
    tasks_total: 10,
    tasks_done: 5,
    created_at: "",
    updated_at: "",
    apps: [makeApp()],
    created_by: "u1",
    ...overrides,
  };
}

export function makeOverview(overrides: Partial<ProjectOverview> = {}): ProjectOverview {
  return {
    specs_total: 10,
    specs_count: 8,
    specs_cancelled: 2,
    specs_by_status: { draft: 3, in_review: 1, approved: 0, in_progress: 1, done: 3, cancelled: 2 },
    specs_done_percent: 37.5,
    velocity_specs_per_week: 2.5,
    avg_approved_to_done_days: 1.5,
    tasks_by_status: { todo: 1, in_progress: 1, in_review: 0, done: 2, cancelled: 0 },
    epics: [
      { id: "e1", key: "ALY-E1", title: "Shell", status: "in_progress", progress: { done: 1, total: 4, percent: 25 } },
      { id: "e2", key: "ALY-E2", title: "Planned epic", status: "planned", progress: { done: 0, total: 2, percent: 0 } },
    ],
    ...overrides,
  };
}

const originalMatchMedia = window.matchMedia;

/** `desktop` true = at or above `md` (the MD_MEDIA_QUERY matches). */
export function setViewport(desktop: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? desktop : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

export function restoreViewport(): void {
  window.matchMedia = originalMatchMedia;
}

/** One page of a list as the services return it (`listPage`), with the server total equal to the rows (ALY-179). */
export function pageOf<T>(items: T[], extra: { limit?: number; offset?: number; total?: number } = {}) {
  return { items, pagination: { limit: extra.limit ?? 100, offset: extra.offset ?? 0, total: extra.total ?? items.length } };
}
