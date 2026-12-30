import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeEpic, makeTaskDetail } from "@/test/fixtures/projects";
import type { Project, Task } from "@/types/projects.types";
import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { installBoardGeometry } from "@v2/patterns/board/__tests__/board-geometry";
import { ConfirmProvider, Toaster } from "@v2/ui";

import { closeCreateFlow, getCreateFlowRequest } from "../create/create-flow";
import { TasksTab } from "../TasksTab";
import { codedError, makeProject, pageOf, restoreViewport, setViewport } from "./project-test-utils";
import { taskFixtures, taskSpecs } from "./tasks-test-utils";

// Tasks tab (ALY-72.7: AC-06, AC-12, AC-16, BR-03, BR-05, D-03). Real hooks and
// Board pattern, mocked services. jsdom has no layout: the keyboard drags install the Board test geometry.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
const members = vi.hoisted(() => ({ users: [{ id: "u2", name: "Bento", email: "b@x" }] as { id: string; name: string; email: string }[] }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: members.users }) }));
const taskService = vi.hoisted(() => ({ listPage: vi.fn(), transition: vi.fn(), update: vi.fn(), bulkUpdate: vi.fn() }));
const specService = vi.hoisted(() => ({ listPage: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/epic.service", () => ({ epicService }));

let client: QueryClient;

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

function renderTab(path = "/projects/ALY/tasks", project: Project = makeProject()) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Toaster />
          <TasksTab projectKey={project.key} project={project} />
          <Where />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function signIn(role: MatrixRole = "member") {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" } });
}

const where = () => screen.getByTestId("where").textContent ?? "";
const lastFilter = () => taskService.listPage.mock.calls.at(-1)?.[0] as Record<string, unknown>;

async function chooseFilter(name: RegExp, option: string) {
  await userEvent.click(await screen.findByRole("button", { name }));
  await userEvent.click(await screen.findByRole("option", { name: option }));
}

const titlesIn = (name: string) => within(screen.getByRole("group", { name })).queryAllByRole("listitem").map((item) => item.textContent ?? "");

const cardOf = (title: string) =>
  screen
    .getAllByText(title)
    .map((el) => el.closest<HTMLElement>('[data-part="card"][data-state]'))
    .find((card): card is HTMLElement => card !== null)!;

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function press(card: HTMLElement, ...codes: string[]) {
  for (const code of codes) {
    act(() => {
      fireEvent.keyDown(card, { code, key: code === "Space" ? " " : code });
    });
    await flush();
  }
}

async function keyboardDrag(title: string, ...codes: string[]) {
  const card = cardOf(title);
  card.focus();
  await press(card, "Space", ...codes);
}

const transitionResult = (task: Task, to: Task["status"]) => ({
  task: makeTaskDetail({ ...task, status: to }),
  transition: { action: "start", from: task.status, to },
  warnings: {},
});

let restoreGeometry: (() => void) | undefined;
let tasks: Task[];

beforeEach(() => {
  setViewport(true);
  signIn();
  tasks = taskFixtures();
  taskService.listPage.mockImplementation(async () => pageOf(tasks));
  taskService.transition.mockReset();
  taskService.update.mockReset();
  taskService.bulkUpdate.mockReset();
  specService.listPage.mockResolvedValue(pageOf(taskSpecs()));
  epicService.list.mockResolvedValue([makeEpic({ id: "e1", key: "ALY-E1", title: "Shell" })]);
  members.users = [{ id: "u2", name: "Bento", email: "b@x" }];
});
afterEach(() => {
  cleanup();
  restoreGeometry?.();
  restoreGeometry = undefined;
  restoreViewport();
  closeCreateFlow();
  vi.clearAllMocks();
});

describe("tasks tab filters and toggles", () => {
  it("view toggle switches between board list and graph through the URL", async () => {
    renderTab();
    await screen.findByText("Create endpoint");
    expect(screen.getByRole("tab", { name: "Board" })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: "List" }));
    expect(where()).toContain("view=list");
    expect((await screen.findAllByRole("table")).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("tab", { name: "Graph" }));
    expect(where()).toContain("view=graph");
    await userEvent.click(screen.getByRole("tab", { name: "Board" }));
    expect(where()).not.toContain("view=");
  });

  it("search filters by key and title", async () => {
    renderTab();
    await screen.findByText("Create endpoint");
    const searchRow = screen.getByRole("textbox", { name: "Search tasks" }).closest(".basis-full");
    expect(searchRow).toHaveClass("w-full", "basis-full", "md:flex-1", "md:basis-0");
    await userEvent.type(screen.getByRole("textbox", { name: "Search tasks" }), "wire");
    await waitFor(() => expect(where()).toContain("q=wire"));
    await waitFor(() => expect(screen.queryByText("Create endpoint")).not.toBeInTheDocument());
    expect(screen.getByText("Wire the UI")).toBeInTheDocument();
    // Client-side: the API never receives q.
    expect(lastFilter()).not.toHaveProperty("q");
  });

  it("My tasks sends mine and clears the assignee", async () => {
    renderTab("/projects/ALY/tasks?assignee=u2");
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("button", { name: "My tasks" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ mine: true }));
    expect(lastFilter()).not.toHaveProperty("assignee_id");
    expect(where()).toContain("mine=1");
    expect(where()).not.toContain("assignee=");
  });

  it("spec and epic filters narrow the tasks", async () => {
    renderTab();
    await screen.findByText("Create endpoint");
    await chooseFilter(/^spec:/, "ALY-2 · Billing");
    await waitFor(() => expect(lastFilter()).toMatchObject({ spec_id: "ALY-2" }));
    expect(where()).toContain("spec=ALY-2");
    await chooseFilter(/^epic:/, "ALY-E1 · Shell");
    await waitFor(() => expect(lastFilter()).toMatchObject({ epic_id: "ALY-E1" }));
    expect(where()).toContain("epic=ALY-E1");
  });

  it("assignee filter clears My tasks", async () => {
    renderTab("/projects/ALY/tasks?mine=1");
    await screen.findByText("Create endpoint");
    await chooseFilter(/^assignee:/, "Bento");
    await waitFor(() => expect(lastFilter()).toMatchObject({ assignee_id: "u2" }));
    expect(where()).toContain("assignee=u2");
    expect(where()).not.toContain("mine=");
  });

  it("priority filter narrows the tasks", async () => {
    renderTab();
    await screen.findByText("Create endpoint");
    await chooseFilter(/^priority:/, "High");
    await waitFor(() => expect(screen.queryByText("Wire the UI")).not.toBeInTheDocument());
    expect(screen.getByText("Billing task")).toBeInTheDocument();
    expect(where()).toContain("priority=high");
  });

  it("grouping creates swimlanes and list groups", async () => {
    renderTab("/projects/ALY/tasks?group=spec");
    expect(await screen.findByRole("region", { name: "ALY-1 · Login" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "ALY-2 · Billing" })).toBeInTheDocument();
    cleanup();
    renderTab("/projects/ALY/tasks?view=list&group=assignee");
    expect(await screen.findByText("Unassigned")).toBeInTheDocument();
    expect(screen.getAllByText("Bento").length).toBeGreaterThan(0);
  });

  it("done and cancelled toggles follow the URL", async () => {
    renderTab();
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("button", { name: "Show cancelled" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ include_cancelled: true }));
    expect(where()).toContain("cancelled=1");
    // ALY-179: open tasks only, one page, until "Show done" is on.
    expect(lastFilter()).toMatchObject({ include_done: false, limit: 100, offset: 0 });
    expect(screen.getByRole("button", { name: "Show done" })).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(screen.getByRole("button", { name: "Show done" }));
    await waitFor(() => expect(lastFilter()).toMatchObject({ include_done: true }));
    expect(where()).toContain("done=1");
  });
});

describe("tasks board", () => {
  it("board shows the fixed columns following the toggles", async () => {
    renderTab();
    await screen.findByText("Create endpoint");
    for (const name of ["Todo", "In progress", "In review"]) expect(screen.getByRole("group", { name })).toBeInTheDocument();
    // Done and Cancelled are opt-in (ALY-179 BR-02).
    expect(screen.queryByRole("group", { name: "Done" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Cancelled" })).not.toBeInTheDocument();
    cleanup();
    renderTab("/projects/ALY/tasks?done=1&cancelled=1");
    await screen.findByText("Create endpoint");
    expect(screen.getByRole("group", { name: "Done" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Cancelled" })).toBeInTheDocument();
  });

  it("card shows key badges title spec refs and assignee", async () => {
    renderTab("/projects/ALY/tasks?done=1");
    await screen.findByText("Create endpoint");
    const card = cardOf("Create endpoint");
    expect(within(card).getByText("ALY-1.1")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "ALY-1" })).toHaveAttribute("href", expect.stringContaining("/projects/ALY/specs/ALY-1"));
    expect(within(card).getByText("AC-03")).toBeInTheDocument();
    expect(within(card).queryByText("AC-04")).not.toBeInTheDocument();
    expect(within(card).getByText("+1")).toBeInTheDocument();
    expect(within(cardOf("Wire the UI")).getByText("blocked")).toHaveAttribute("title", expect.stringContaining("ALY-1.1"));
    expect(within(cardOf("Review copy")).getByText("Bento")).toBeInTheDocument();
    expect(within(cardOf("Ship it")).getByText("Spec cancelled")).toBeInTheDocument();
    expect(within(card).getByText("Unassigned")).toBeInTheDocument();
  });

  it("card menu offers exactly the resolveTaskActions with reasons", async () => {
    renderTab();
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("button", { name: "Actions for ALY-1.1" }));
    const labels = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(labels).toEqual(["Open", "View spec ALY-1", "Start", "Cancel task"]);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Actions for ALY-1.2" }));
    const start = await screen.findByRole("menuitem", { name: "Start" });
    expect(start).toHaveAttribute("aria-disabled", "true");
    expect(start).toHaveAttribute("title", expect.stringContaining("Blocked by ALY-1.1"));
  });

  it("assigning from the card updates the assignee optimistically", async () => {
    let resolve: (value: unknown) => void = () => undefined;
    taskService.update.mockImplementation(() => new Promise((ok) => (resolve = ok)));
    renderTab();
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("button", { name: "Assignee of ALY-1.1" }));
    await userEvent.click(await screen.findByRole("button", { name: "Bento" }));
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { assignee_id: "u2" }));
    await waitFor(() => expect(within(cardOf("Create endpoint")).getByText("Bento")).toBeInTheDocument());
    await act(async () => resolve(makeTaskDetail({ id: "t1", key: "ALY-1.1", assignee: { id: "u2", name: "Bento" } })));
  });

  it("dragging offers only task-transitions targets and explains blocked columns", async () => {
    restoreGeometry = installBoardGeometry();
    renderTab("/projects/ALY/tasks?done=1");
    await screen.findByText("Create endpoint");
    await keyboardDrag("Create endpoint", "ArrowRight", "ArrowRight", "ArrowRight");
    expect(within(screen.getByRole("group", { name: "Done" })).getByText(/Tasks follow Todo/)).toBeInTheDocument();
    await press(cardOf("Create endpoint"), "Escape");
    await keyboardDrag("Wire the UI", "ArrowRight");
    expect(within(screen.getByRole("group", { name: "In progress" })).getByText(/Blocked by ALY-1.1/)).toBeInTheDocument();
    await press(cardOf("Wire the UI"), "Space");
    expect(taskService.transition).not.toHaveBeenCalled();
  });

  it("todo to in review chains start and submit", async () => {
    restoreGeometry = installBoardGeometry();
    taskService.transition.mockImplementation(async (_key: string, action: string) =>
      transitionResult(tasks[0], action === "start" ? "in_progress" : "in_review"),
    );
    renderTab();
    await screen.findByText("Create endpoint");
    await keyboardDrag("Create endpoint", "ArrowRight", "ArrowRight", "Space");
    await waitFor(() => expect(taskService.transition).toHaveBeenCalledTimes(2));
    expect(taskService.transition.mock.calls.map((c) => c[1])).toEqual(["start", "submit"]);
  });

  it("a move updates optimistically and rolls back on rejection", async () => {
    restoreGeometry = installBoardGeometry();
    let reject: (reason: unknown) => void = () => undefined;
    taskService.transition.mockImplementation(() => new Promise((_, no) => (reject = no)));
    renderTab();
    await screen.findByText("Create endpoint");
    await keyboardDrag("Create endpoint", "ArrowRight", "Space");
    const statusOf = () => {
      // The tab's list is a first-page-first (infinite) entry: rows live in its pages (ALY-179).
      const entries = client.getQueriesData<{ pages: { items: Task[] }[] }>({ queryKey: ["tasks"] });
      for (const [, data] of entries) {
        const found = Array.isArray(data?.pages) ? data.pages.flatMap((page) => page.items).find((t) => t.key === "ALY-1.1") : undefined;
        if (found) return found.status;
      }
      return undefined;
    };
    await waitFor(() => expect(statusOf()).toBe("in_progress"));
    await act(async () => reject(codedError(409, "TASK_INVALID_TRANSITION", "no")));
    await waitFor(() => expect(statusOf()).toBe("todo"));
  });

  it("keyboard drag announces the move", async () => {
    restoreGeometry = installBoardGeometry();
    renderTab();
    await screen.findByText("Create endpoint");
    await keyboardDrag("Create endpoint");
    const region = document.querySelector('[id^="DndLiveRegion"]')!;
    expect(region.textContent).toContain("Task ALY-1.1 · Create endpoint");
    await press(cardOf("Create endpoint"), "ArrowRight");
    expect(region.textContent).toContain("In progress");
    await press(cardOf("Create endpoint"), "Escape");
  });

  it("swimlanes group cards by spec and collapse", async () => {
    renderTab("/projects/ALY/tasks?group=spec");
    const lane = await screen.findByRole("region", { name: "ALY-1 · Login" });
    expect(within(lane).getByText("Create endpoint")).toBeInTheDocument();
    await userEvent.click(within(lane).getByRole("button", { name: "Collapse ALY-1 · Login" }));
    expect(within(lane).queryByText("Create endpoint")).not.toBeInTheDocument();
  });

  it("opening a task sets the task param", async () => {
    renderTab("/projects/ALY/tasks?priority=high");
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByText("Create endpoint"));
    expect(where()).toContain("task=ALY-1.1");
    expect(where()).toContain("priority=high");
  });

});

describe("tasks list", () => {
  it("list sorts by header and shows blocked badges", async () => {
    renderTab("/projects/ALY/tasks?view=list");
    await screen.findByText("Wire the UI");
    expect(screen.getByText("blocked")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sort by title" }));
    await waitFor(() => expect(where()).toContain("sort=title"));
    expect(lastFilter()).toMatchObject({ sort: "title" });
  });

  it("list row menu offers open full page copy link and task actions", async () => {
    renderTab("/projects/ALY/tasks?view=list");
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("button", { name: "ALY-1.1 actions" }));
    const labels = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
    expect(labels).toEqual(["Open", "Open in full page", "Copy link", "Start", "Cancel task"]);
  });

  it("row selection is offered to writers only", async () => {
    renderTab("/projects/ALY/tasks?view=list");
    await screen.findByText("Create endpoint");
    expect(screen.getByRole("checkbox", { name: "Select ALY-1.1" })).toBeInTheDocument();
    cleanup();
    signIn("viewer");
    renderTab("/projects/ALY/tasks?view=list");
    await screen.findByText("Create endpoint");
    expect(screen.queryByRole("checkbox", { name: "Select ALY-1.1" })).not.toBeInTheDocument();
  });

  it("phone list renders key, title and status per row, with no table and no checkbox column (ALY-177 AC-03)", async () => {
    setViewport(false);
    renderTab("/projects/ALY/tasks?view=list");
    const row = await screen.findByTestId("task-row-ALY-1.1");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(row).getByText("ALY-1.1")).toBeInTheDocument();
    const title = within(row).getByText("Create endpoint");
    expect(title.className).toContain("line-clamp-2");
    expect(title.textContent).not.toBe("•••");
    expect(within(row).getByText("Todo")).toBeInTheDocument();
    expect(within(screen.getByTestId("task-row-ALY-1.2")).getByText("blocked")).toBeInTheDocument();
  });

  it("phone list: tapping a row opens the task, the menu keeps the row actions and Select turns the checkboxes on", async () => {
    setViewport(false);
    renderTab("/projects/ALY/tasks?view=list");
    await screen.findByTestId("task-row-ALY-1.1");
    await userEvent.click(within(screen.getByTestId("task-row-ALY-1.1")).getByText("Create endpoint"));
    await waitFor(() => expect(where()).toContain("task=ALY-1.1"));
    await userEvent.click(screen.getByRole("button", { name: "ALY-1.1 actions" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Open", "Open in full page", "Copy link", "Start", "Cancel task"]);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(screen.getByRole("button", { name: "Select" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select ALY-1.1" }));
    expect(await screen.findByText(/1 selected/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText(/1 selected/)).not.toBeInTheDocument();
  });

  it("bulk bar assigns sets priority and changes status", async () => {
    taskService.bulkUpdate.mockResolvedValue({ results: [] });
    renderTab("/projects/ALY/tasks?view=list");
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("checkbox", { name: "Select ALY-1.1" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select ALY-2.1" }));
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /^Assign/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Bento" }));
    await waitFor(() => expect(taskService.bulkUpdate).toHaveBeenCalledWith({ task_ids: ["t1", "t4"], set: { assignee_id: "u2" } }));
    await userEvent.click(screen.getByRole("button", { name: /^Priority/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Low" }));
    await waitFor(() => expect(taskService.bulkUpdate).toHaveBeenLastCalledWith({ task_ids: ["t1", "t4"], set: { priority: "low" } }));
    await userEvent.click(screen.getByRole("button", { name: /^Change status/ }));
    const options = within(await screen.findByRole("dialog")).getAllByRole("button").map((b) => b.textContent);
    expect(options).toEqual(["Start", "Stop", "Submit for review", "Cancel task"]);
    await userEvent.click(await screen.findByRole("button", { name: "Start" }));
    await waitFor(() => expect(taskService.bulkUpdate).toHaveBeenLastCalledWith({ task_ids: ["t1", "t4"], transition: "start" }));
  });

  it("bulk cancel asks for confirmation", async () => {
    taskService.bulkUpdate.mockResolvedValue({ results: [] });
    renderTab("/projects/ALY/tasks?view=list");
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("checkbox", { name: "Select ALY-1.1" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select ALY-2.1" }));
    await userEvent.click(screen.getByRole("button", { name: /^Change status/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Cancel task" }));
    expect(await screen.findByText("Cancel 2 tasks?")).toBeInTheDocument();
    expect(taskService.bulkUpdate).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel tasks" }));
    await waitFor(() => expect(taskService.bulkUpdate).toHaveBeenCalledWith({ task_ids: ["t1", "t4"], transition: "cancel" }));
  });

  it("bulk failures list each task with its mapped message", async () => {
    taskService.bulkUpdate.mockResolvedValue({
      results: [
        { ref: "t1", id: "t1", key: "ALY-1.1", ok: true },
        { ref: "t4", id: "t4", key: "ALY-2.1", ok: false, error: { code: "TASK_INVALID_TRANSITION", message: "no" } },
      ],
    });
    renderTab("/projects/ALY/tasks?view=list");
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("checkbox", { name: "Select ALY-1.1" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select ALY-2.1" }));
    await userEvent.click(screen.getByRole("button", { name: /^Priority/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Low" }));
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("ALY-2.1")).toBeInTheDocument();
    expect(alert.textContent).toContain("This move isn't allowed.");
    // The failed task stays selected, the successful one does not.
    expect(screen.getByRole("checkbox", { name: "Select ALY-2.1" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select ALY-1.1" })).not.toBeChecked();
  });

});

describe("tasks tab create, empty and loading states", () => {
  it("New task opens the create flow", async () => {
    renderTab("/projects/ALY/tasks?spec=ALY-2");
    await userEvent.click(await screen.findByRole("button", { name: "New task" }));
    expect(getCreateFlowRequest()).toEqual({ kind: "task", projectKey: "ALY", specKey: "ALY-2" });
    closeCreateFlow();
    cleanup();
    renderTab("/projects/ALY/tasks");
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("button", { name: "New task" }));
    await userEvent.click(await screen.findByRole("button", { name: "ALY-1 · Login" }));
    expect(getCreateFlowRequest()).toMatchObject({ kind: "task", specKey: "ALY-1" });
  });

  it("shows the empty states", async () => {
    tasks = [];
    renderTab();
    // Done tasks are hidden by default, so an empty page says so (ALY-179 BR-02).
    expect(await screen.findByText("No open tasks")).toBeInTheDocument();
    expect(screen.getByText(/created from an approved spec/)).toBeInTheDocument();
    expect(screen.getByText(/Done tasks are hidden/)).toBeInTheDocument();
    cleanup();
    renderTab("/projects/ALY/tasks?done=1");
    expect(await screen.findByText("No tasks yet")).toBeInTheDocument();
    expect(screen.queryByText(/Done tasks are hidden/)).not.toBeInTheDocument();
    cleanup();
    renderTab("/projects/ALY/tasks?view=list&priority=high");
    expect(await screen.findByText("No tasks match the filters")).toBeInTheDocument();
  });

});

describe("tasks tab errors", () => {
  const dropOnProgress = async () => {
    restoreGeometry = installBoardGeometry();
    renderTab();
    await screen.findByText("Create endpoint");
    await keyboardDrag("Create endpoint", "ArrowRight", "Space");
    await waitFor(() => expect(taskService.transition).toHaveBeenCalled());
  };
  const inTodo = () => waitFor(() => expect(titlesIn("Todo").join(" ")).toContain("Create endpoint"));

  it("a rejected move shows TASK_BLOCKED with its blocking task links", async () => {
    taskService.transition.mockRejectedValue(
      codedError(409, "TASK_BLOCKED", "blocked", { blocked_by: [{ key: "ALY-0.9", title: "Schema", status: "in_progress" }] }),
    );
    await dropOnProgress();
    expect(await screen.findByText("This task can't start yet: it depends on unfinished tasks.")).toBeInTheDocument();
    expect(screen.getAllByText("This task can't start yet: it depends on unfinished tasks.")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /ALY-0\.9 · Schema/ })).toBeInTheDocument();
    await inTodo();
  });

  it("a rejected start shows TASK_SPEC_NOT_STARTABLE with the spec action", async () => {
    taskService.transition.mockRejectedValue(codedError(409, "TASK_SPEC_NOT_STARTABLE", "no", { spec_key: "ALY-1" }));
    await dropOnProgress();
    expect(await screen.findByText("Spec ALY-1 must be approved before its tasks can start.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open spec" })).toBeInTheDocument();
    await inTodo();
  });

  it("a rejected assign rolls back and shows USER_NOT_TEAM_MEMBER", async () => {
    taskService.update.mockRejectedValue(codedError(422, "USER_NOT_TEAM_MEMBER", "no"));
    renderTab();
    await screen.findByText("Create endpoint");
    await userEvent.click(screen.getByRole("button", { name: "Assignee of ALY-1.1" }));
    await userEvent.click(await screen.findByRole("button", { name: "Bento" }));
    expect(await screen.findByText("That person isn't a member of this project's team.")).toBeInTheDocument();
    await waitFor(() => expect(within(cardOf("Create endpoint")).getByText("Unassigned")).toBeInTheDocument());
  });

  it("a 403 or archived project shows the mapped message", async () => {
    taskService.transition.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "no"));
    await dropOnProgress();
    expect(await screen.findByText("You don't have permission to do this.")).toBeInTheDocument();
    cleanup();
    taskService.transition.mockRejectedValue(codedError(403, "PROJECT_ARCHIVED", "no"));
    await dropOnProgress();
    expect((await screen.findAllByText("This project is archived.")).length).toBeGreaterThan(0);
  });

  it("a rejected tasks query shows the server message in an error state", async () => {
    taskService.listPage.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:select"));
    renderTab();
    expect(await screen.findByText("You don't have permission to do this.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry|try again/i })).toBeInTheDocument();
  });

});
