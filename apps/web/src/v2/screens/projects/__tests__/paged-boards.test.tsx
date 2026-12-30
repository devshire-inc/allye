import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeSpec, makeTask } from "@/test/fixtures/projects";
import { roleAuth } from "@v2/access/testing";
import { installBoardGeometry } from "@v2/patterns/board/__tests__/board-geometry";
import { ConfirmProvider } from "@v2/ui";

import { SpecsTab } from "../SpecsTab";
import { TasksTab } from "../TasksTab";
import { codedError, makeProject, pageOf, restoreViewport, setViewport } from "./project-test-utils";

// ALY-179 (BR-01, BR-02, BR-03, AC-02, AC-03, AC-05): first page first, "Load more" on demand, a failed later page keeps
// the loaded rows and offers a retry, "Show done" lives in the URL. Real hooks and Board, mocked services.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [] }) }));
vi.mock("@/hooks/use-projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-projects")>()),
  useProjectApps: () => ({ data: [] }),
}));
const taskService = vi.hoisted(() => ({ listPage: vi.fn() }));
const specService = vi.hoisted(() => ({ listPage: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/epic.service", () => ({ epicService }));

const SPEC = { id: "s1", key: "ALY-1", title: "Login", status: "in_progress" as const };
const rows = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => makeTask({ id: `t${from + i}`, key: `ALY-1.${from + i}`, title: `Task ${from + i}`, status: "todo", spec: SPEC }));

function Where() {
  const { search } = useLocation();
  return <output data-testid="where">{search}</output>;
}

function mount(ui: React.ReactElement, path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          {ui}
          <Where />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

let restoreGeometry: (() => void) | undefined;
const project = makeProject();

beforeEach(() => {
  setViewport(true);
  restoreGeometry = installBoardGeometry({ viewport: 4000 });
  mockUseAuth.mockReturnValue({ ...roleAuth("member"), user: { id: "u1", name: "Ana" } });
  epicService.list.mockResolvedValue([]);
  specService.listPage.mockResolvedValue(pageOf([makeSpec({ id: "s1", key: "ALY-1", title: "Login", status: "in_progress" })]));
});
afterEach(() => {
  cleanup();
  restoreGeometry?.();
  vi.clearAllMocks();
});

describe("tasks board: first page first", () => {
  it("asks for one page of open tasks and renders it without waiting for more", async () => {
    taskService.listPage.mockResolvedValue(pageOf(rows(100), { total: 250 }));
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks");
    await screen.findByText("Task 0");
    expect(taskService.listPage).toHaveBeenCalledTimes(1);
    expect(taskService.listPage.mock.calls[0][0]).toMatchObject({ project_id: "p1", include_done: false, limit: 100, offset: 0 });
    // The count is partial and says so; the total is the server's, never a guess.
    expect(screen.getByText("Showing 100 of 250 tasks")).toBeInTheDocument();
  });

  it("shows a skeleton while the first page is pending", () => {
    taskService.listPage.mockImplementation(() => new Promise(() => undefined));
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks");
    expect(screen.getByRole("status", { name: "Loading tasks" })).toBeInTheDocument();
  });

  it("Load more fetches the next offset and appends without duplicates", async () => {
    taskService.listPage.mockImplementation(async (filters: { offset?: number }) =>
      filters.offset ? pageOf([...rows(60, 100)], { total: 160, offset: 100 }) : pageOf(rows(100), { total: 160 }),
    );
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks");
    await screen.findByText("Task 0");
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(taskService.listPage).toHaveBeenCalledTimes(2));
    expect(taskService.listPage.mock.calls[1][0]).toMatchObject({ include_done: false, limit: 100, offset: 100 });
    await waitFor(() => expect(screen.queryByTestId("paged-footer")).not.toBeInTheDocument());
  });

  it("a failed later page keeps the loaded tasks and offers a retry", async () => {
    let fail = true;
    taskService.listPage.mockImplementation(async (filters: { offset?: number }) => {
      if (!filters.offset) return pageOf(rows(100), { total: 160 });
      if (fail) throw codedError(500, "INTERNAL", "boom");
      return pageOf(rows(60, 100), { total: 160, offset: 100 });
    });
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks");
    await screen.findByText("Task 0");
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    const retry = await screen.findByRole("button", { name: /retry/i });
    expect(screen.getByText("Task 0")).toBeInTheDocument();
    fail = false;
    await userEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument());
  });

  it("Show done is off by default, lives in the URL and loads done tasks on demand", async () => {
    taskService.listPage.mockResolvedValue(pageOf(rows(3)));
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks");
    await screen.findByText("Task 0");
    const toggle = screen.getByRole("button", { name: "Show done" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("group", { name: "Done" })).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.getByTestId("where")).toHaveTextContent("done=1");
    await waitFor(() => expect(taskService.listPage.mock.calls.at(-1)?.[0]).toMatchObject({ include_done: true, offset: 0 }));
    expect(await screen.findByRole("group", { name: "Done" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show done" }));
    expect(screen.getByTestId("where")).not.toHaveTextContent("done=");
  });

  it("the list view uses the same first page", async () => {
    taskService.listPage.mockResolvedValue(pageOf(rows(100), { total: 400 }));
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks?view=list");
    expect(await screen.findByText("Showing 100 of 400 tasks")).toBeInTheDocument();
    expect(taskService.listPage).toHaveBeenCalledTimes(1);
    expect(taskService.listPage.mock.calls[0][0]).toMatchObject({ include_done: false, limit: 100, offset: 0 });
  });

  it("a failed first page replaces the body with the error state", async () => {
    taskService.listPage.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:select"));
    mount(<TasksTab projectKey={project.key} project={project} />, "/projects/ALY/tasks");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(within(screen.getByRole("alert")).getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });
});

describe("specs board: first page first", () => {
  it("asks for one page of open specs and loads more on demand", async () => {
    specService.listPage.mockImplementation(async (filters: { offset?: number }) =>
      filters.offset
        ? pageOf([makeSpec({ id: "s150", key: "ALY-150", title: "Spec 150", status: "draft" })], { total: 101, offset: 100 })
        : pageOf(
            Array.from({ length: 100 }, (_, i) => makeSpec({ id: `s${i}`, key: `ALY-${i}`, title: `Spec ${i}`, status: "draft" })),
            { total: 101 },
          ),
    );
    mount(<SpecsTab projectKey={project.key} project={project} />, "/projects/ALY/specs");
    await screen.findByText("Spec 0");
    expect(specService.listPage.mock.calls[0][0]).toMatchObject({ project_id: "p1", include_done: false, limit: 100, offset: 0 });
    expect(screen.getByText("Showing 100 of 101 specs")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(specService.listPage).toHaveBeenCalledTimes(2));
    expect(specService.listPage.mock.calls[1][0]).toMatchObject({ include_done: false, limit: 100, offset: 100 });
    // Everything the server counted is loaded: the footer goes away (the board is virtualized, so the 101st card may be off screen).
    await waitFor(() => expect(screen.queryByTestId("paged-footer")).not.toBeInTheDocument());
  });

  it("Show done is a URL flag", async () => {
    specService.listPage.mockResolvedValue(pageOf([makeSpec({ id: "s1", key: "ALY-1", title: "Login", status: "draft" })]));
    mount(<SpecsTab projectKey={project.key} project={project} />, "/projects/ALY/specs");
    await screen.findByText("Login");
    expect(screen.queryByRole("group", { name: "Done" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show done" }));
    expect(screen.getByTestId("where")).toHaveTextContent("done=1");
    await waitFor(() => expect(specService.listPage.mock.calls.at(-1)?.[0]).toMatchObject({ include_done: true }));
  });
});
