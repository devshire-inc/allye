import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeSpec, makeTask } from "@/test/fixtures/projects";
import type { SpecSummary, Task } from "@/types/projects.types";
import { roleAuth } from "@v2/access/testing";
import { installBoardGeometry } from "@v2/patterns/board/__tests__/board-geometry";
import { ConfirmProvider } from "@v2/ui";

import { SpecsTab } from "../SpecsTab";
import { TasksTab } from "../TasksTab";
import { makeProject, restoreViewport, setViewport } from "./project-test-utils";

// ALY-179 (AC-01, AC-02, AC-04, AC-07): request budget of the project boards on the 1,900-task project, through the
// REAL services over a fake transport. "Depth" is the length of the longest chain of requests where each one starts
// after the previous one completed: the sequential requests the user waits for. Counts are static (no production calls).

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [] }) }));
vi.mock("@/services/epic.service", () => ({ epicService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/hooks/use-projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-projects")>()),
  useProjectApps: () => ({ data: [] }),
}));

const TOTAL_TASKS = 1900;
const OPEN_TASKS = 400;
const TOTAL_SPECS = 290;
const OPEN_SPECS = 40;

interface Logged {
  url: string;
  params: URLSearchParams;
  start: number;
  depth: number;
}
const log: Logged[] = [];
let completed: number[] = [];
let tick = 0;

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/services/api", () => ({ default: api }));

function allTasks(): Task[] {
  return Array.from({ length: TOTAL_TASKS }, (_, i) =>
    makeTask({
      id: `t${i}`,
      key: `ALY-1.${i}`,
      title: `Task ${i}`,
      status: i < OPEN_TASKS ? "todo" : "done",
      spec: { id: "s0", key: "ALY-1", title: "Spec", status: "in_progress" },
    }),
  );
}
function allSpecs(): SpecSummary[] {
  return Array.from({ length: TOTAL_SPECS }, (_, i) =>
    makeSpec({ id: `s${i}`, key: `ALY-${i + 1}`, title: `Spec ${i}`, status: i < OPEN_SPECS ? "in_progress" : "done" }),
  );
}

function install() {
  const tasks = allTasks();
  const specs = allSpecs();
  api.get.mockImplementation(async (url: string) => {
    const [path, query = ""] = url.split("?");
    const params = new URLSearchParams(query);
    const start = ++tick;
    // The depth of this request is one more than the deepest request completed before it started.
    const depth = 1 + Math.max(0, ...log.filter((l) => completed.includes(l.start) && l.start < start).map((l) => l.depth));
    log.push({ url: path, params, start, depth });
    await new Promise((resolve) => setTimeout(resolve, 2));
    completed.push(start);
    tick++;
    const limit = Number(params.get("limit") ?? 20);
    const offset = Number(params.get("offset") ?? 0);
    const pool = path === "/api/tasks" ? tasks : specs;
    const rows = params.get("include_done") === "false" ? pool.filter((r) => r.status !== "done") : pool;
    return {
      data: { data: { data: rows.slice(offset, offset + limit), pagination: { limit, offset, total: rows.length } } },
    };
  });
}

const forPath = (path: string) => log.filter((l) => l.url === path);
const depthOf = (path: string, upTo = Infinity) => Math.max(0, ...forPath(path).filter((l) => l.start <= upTo).map((l) => l.depth));

function mount(ui: React.ReactElement, path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>{ui}</ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

let restoreGeometry: (() => void) | undefined;

beforeEach(() => {
  setViewport(true);
  restoreGeometry = installBoardGeometry({ viewport: 4000 });
  mockUseAuth.mockReturnValue({ ...roleAuth("member"), user: { id: "u1", name: "Ana" } });
  log.length = 0;
  completed = [];
  tick = 0;
  install();
});
afterEach(() => {
  cleanup();
  restoreGeometry?.();
  restoreViewport();
});

describe("project boards request budget (1,900 tasks, 290 specs)", () => {
  it("Tasks board: first card after one /api/tasks request (open items, first page)", async () => {
    const project = makeProject();
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks");
    await screen.findByText("Task 0", undefined, { timeout: 10000 });
    const seen = log.length ? Math.max(...log.map((l) => l.start)) : 0;
    const first = forPath("/api/tasks")[0];
    console.info(`[ALY-179 tasks board] /api/tasks requests at first card=${forPath("/api/tasks").length} depth=${depthOf("/api/tasks", seen)} first include_done=${first.params.get("include_done")} limit=${first.params.get("limit")}`);
    expect(first.params.get("include_done")).toBe("false");
    expect(depthOf("/api/tasks", seen)).toBeLessThanOrEqual(2);
    expect(forPath("/api/tasks").length).toBeLessThanOrEqual(2);
  });

  it("Specs board: first card after one /api/specs request", async () => {
    const project = makeProject();
    mount(<SpecsTab projectKey={project.key} project={project} />, "/projects/ALY/specs");
    await screen.findByText("Spec 0", undefined, { timeout: 10000 });
    const seen = Math.max(...log.map((l) => l.start));
    console.info(`[ALY-179 specs board] /api/specs requests at first card=${forPath("/api/specs").length} depth=${depthOf("/api/specs", seen)} include_done=${forPath("/api/specs")[0].params.get("include_done")}`);
    expect(forPath("/api/specs")[0].params.get("include_done")).toBe("false");
    expect(depthOf("/api/specs", seen)).toBeLessThanOrEqual(2);
  });

  it("never walks every page (no request chain longer than 2)", async () => {
    const project = makeProject();
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks");
    await screen.findByText("Task 0", undefined, { timeout: 10000 });
    await waitFor(() => expect(forPath("/api/tasks").length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(depthOf("/api/tasks")).toBeLessThanOrEqual(2);
  });
});
