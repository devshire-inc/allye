import { inspect } from "node:util";

import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { AxiosError } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";

import { resetLocalDraftsForTests } from "@/lib/local-drafts";
import { queryKeys } from "@/lib/query-keys";
import { makeTask, makeTaskDetail } from "@/test/fixtures/projects";
import { passTime, startRunningClock } from "@/test/running-clock";
import type { SpecAnchor, TaskDetail } from "@/types/projects.types";
import { roleAuth, type MatrixRole } from "@v2/access/testing";

import { codedError, makeApp, makeProject, restoreViewport, setViewport } from "./project-test-utils";
import { renderTaskDrawer, renderTaskScreen } from "./task-test-utils";

// Task screen (ALY-72.9: AC-08, AC-12, AC-16, BR-03). Real hooks, mocked services.
// Notes autosave (ALY-135.2: AC-02, AC-06, AC-07, BR-01..BR-04, BR-06, D-03, D-06, D-07).

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({
  useSearchMembers: () => ({ users: [{ id: "u2", name: "Bento", email: "b@x" }] }),
  useTeamMembers: () => ({ members: [] }),
}));
/** `on`: the notes render the REAL MarkdownField (real lazy TipTap editor) instead of the textarea probe. */
const realNotes = vi.hoisted(() => ({ on: false }));
vi.mock("../group/MarkdownField", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../group/MarkdownField")>();
  return {
    // The notes field (`label="Notes"`): a textarea stands in for the editor (except in the real-editor test). It
    // is controlled as the real `controlled` editor is (a value the screen re-seeds, such as Take theirs or a
    // restored copy, shows in it), sits in a contenteditable host like ProseMirror's, and calls `onCancel` on Esc
    // as the real editor's `onEscape` does. Other MarkdownFields (the comment composer) render nothing.
    MarkdownField: (props: Parameters<typeof actual.MarkdownField>[0]) => {
      const { content, onChange, onCancel, readOnly, label } = props;
      if (realNotes.on && label === "Notes") return <actual.MarkdownField {...props} />;
      return label === "Notes" ? (
        <div contentEditable suppressContentEditableWarning>
          <textarea
            aria-label="Notes editor"
            value={content}
            readOnly={readOnly}
            onChange={(e) => onChange?.(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onCancel?.();
            }}
          />
        </div>
      ) : (
        <div />
      );
    },
    MarkdownText: ({ content }: { content: string }) => <div data-testid="notes-view">{content}</div>,
  };
});

const taskService = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(),
  update: vi.fn(),
  transition: vi.fn(),
  addDependency: vi.fn(),
  removeDependency: vi.fn(),
}));
const projectService = vi.hoisted(() => ({ get: vi.fn(), listApps: vi.fn() }));
const specService = vi.hoisted(() => ({ anchors: vi.fn() }));
const commentService = vi.hoisted(() => ({ getComments: vi.fn() }));
const activityEventService = vi.hoisted(() => ({ getActivityEvents: vi.fn() }));
const storageService = vi.hoisted(() => ({ listAttachments: vi.fn() }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/comment.service", () => ({ commentService }));
vi.mock("@/services/activity-event.service", () => ({ activityEventService }));
vi.mock("@/services/storage.service", () => ({ storageService }));

const ANCHORS = [
  { anchor: "AC-01", kind: "AC", text: "WHEN the link is valid", deprecated: false, version: 1, referenced_by: [] },
  { anchor: "AC-02", kind: "AC", text: "WHEN the link expired", deprecated: false, version: 1, referenced_by: [] },
] as unknown as SpecAnchor[];

function signIn(role: MatrixRole = "member") {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" } });
}

function withTask(overrides: Partial<TaskDetail> = {}, role: MatrixRole = "member") {
  signIn(role);
  const task = makeTaskDetail({ title: "Create endpoint", files: ["allye-app:src/a.ts"], verify: "bun test", ...overrides });
  // The API answers the requested key (legacy keys answer the canonical task).
  taskService.get.mockImplementation(async (key: string) => (key.startsWith("ALY-") && key !== task.key ? { ...task, key, id: key } : task));
  return task;
}

async function ready() {
  const heading = await screen.findByRole("heading", { level: 1 });
  // The project loads separately from the task: wait until the gate context settled.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return heading;
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.HTMLElement.prototype.hasPointerCapture = vi.fn();
  projectService.get.mockResolvedValue(makeProject());
  projectService.listApps.mockResolvedValue([makeApp()]);
  specService.anchors.mockResolvedValue(ANCHORS);
  taskService.list.mockResolvedValue([]);
  taskService.update.mockImplementation(async (_key: string, dto: object) => ({ ...makeTaskDetail(), ...dto }));
  taskService.transition.mockResolvedValue({ task: makeTaskDetail(), transition: { action: "start", from: "todo", to: "in_progress" }, warnings: {} });
  commentService.getComments.mockResolvedValue([]);
  activityEventService.getActivityEvents.mockResolvedValue([]);
  storageService.listAttachments.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  restoreViewport();
});

describe("task screen", () => {
  it("redirects a legacy key to the canonical task URL", async () => {
    withTask();
    renderTaskScreen("/projects/ALY/tasks/LEG-9");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks/ALY-1.1"));
    await screen.findByRole("heading", { level: 1, name: "Create endpoint" });
  });

  it("breadcrumb shows project tasks spec and task", async () => {
    withTask();
    renderTaskScreen();
    await ready();
    const nav = screen.getByRole("navigation", { name: "Task location" });
    expect(within(nav).getByRole("link", { name: "Allye" })).toHaveAttribute("href", "/projects/ALY/overview");
    expect(within(nav).getByRole("link", { name: "Tasks" })).toHaveAttribute("href", "/projects/ALY/tasks");
    expect(within(nav).getByRole("link", { name: "ALY-1" })).toHaveAttribute("href", "/projects/ALY/specs/ALY-1");
    expect(within(nav).getByText("ALY-1.1")).toHaveAttribute("aria-current", "page");
  });

  it("header shows status blocked and spec and edits the title", async () => {
    withTask({
      status: "in_progress",
      blocked: true,
      blocked_by: [{ key: "ALY-1.9", status: "in_progress" }],
      spec: { id: "s1", key: "ALY-1", title: "Login", status: "cancelled" },
    });
    renderTaskScreen();
    await ready();
    expect(screen.getByText("In progress")).toBeInTheDocument();
    expect(screen.getByText(/Blocked by ALY-1\.9 \(in progress\)/)).toBeInTheDocument();
    expect(screen.getByText("Spec ALY-1 cancelled")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /ALY-1 · Login/ })).toHaveAttribute("href", "/projects/ALY/specs/ALY-1");

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit title" }));
    const input = screen.getByRole("textbox", { name: "Task title" });
    await user.clear(input);
    await user.type(input, "Renamed{Enter}");
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { title: "Renamed" }));

    // Esc with a changed title asks "Discard changes?" first.
    await user.click(screen.getByRole("button", { name: "Edit title" }));
    await user.type(screen.getByRole("textbox", { name: "Task title" }), "x{Escape}");
    expect(await screen.findByRole("alertdialog", { name: "Discard changes?" })).toBeInTheDocument();
  });

  it("transitions offer exactly the resolveTaskActions", async () => {
    withTask({ status: "in_review" });
    renderTaskScreen();
    await ready();
    expect(screen.getByRole("button", { name: "Complete" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Request changes" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Start" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel task" })).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Complete" }));
    await waitFor(() => expect(taskService.transition).toHaveBeenCalledWith("ALY-1.1", "complete"));

    // Cancel lives in the menu, behind a confirmation.
    await user.click(screen.getByRole("button", { name: "More task actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Cancel task" }));
    await user.click(await screen.findByRole("button", { name: "Cancel task", hidden: false }));
    await waitFor(() => expect(taskService.transition).toHaveBeenCalledWith("ALY-1.1", "cancel"));
  });

  it("more menu copies the link and never offers delete", async () => {
    withTask();
    renderTaskScreen();
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More task actions" }));
    expect(screen.queryByRole("menuitem", { name: /delete$/i })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Tasks aren't deleted/ })).toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("menuitem", { name: "Copy link" }));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toContain("/projects/ALY/tasks?task=ALY-1.1"));
  });

  it("J and K move through the originating list and fall back to the spec tasks", async () => {
    withTask();
    taskService.list.mockResolvedValue([
      makeTask({ id: "t1", key: "ALY-1.1", position: 0 }),
      makeTask({ id: "t2", key: "ALY-1.2", position: 1 }),
      makeTask({ id: "t3", key: "ALY-1.3", position: 2 }),
    ]);
    renderTaskScreen();
    await ready();
    await waitFor(() => expect(screen.getByRole("button", { name: "Next task (J)" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Previous task (K)" })).toBeDisabled();
    const user = userEvent.setup();
    await user.keyboard("j");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks/ALY-1.2"));
  });

  it("assignee changes optimistically and shows the auto-assign hint", async () => {
    withTask();
    renderTaskScreen();
    await ready();
    expect(screen.getAllByText("Assigned automatically to whoever starts it.").length).toBeGreaterThan(0);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /assignee/i }));
    await user.click(await screen.findByRole("option", { name: "Bento" }));
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { assignee_id: "u2" }));
  });

  it("priority changes through the select", async () => {
    withTask();
    renderTaskScreen();
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /priority/i }));
    await user.click(await screen.findByRole("option", { name: "High" }));
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { priority: "high" }));
  });

  it("refs link to anchors and are picked from the spec anchors", async () => {
    withTask();
    renderTaskScreen();
    await ready();
    expect(screen.getByRole("link", { name: "AC-01" })).toHaveAttribute("href", expect.stringContaining("/projects/ALY/specs/ALY-1"));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit refs" }));
    await user.click(await screen.findByRole("checkbox", { name: /AC-02/ }));
    await user.keyboard("{Escape}");
    // Esc with unsaved picks asks first; clicking the field again and closing by outside click saves.
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    await user.click(document.body);
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { refs: ["AC-01", "AC-02"] }));
  });

  it("files are edited one per line", async () => {
    withTask();
    renderTaskScreen();
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit files" }));
    const files = screen.getByRole("textbox", { name: "Files" });
    expect(files).toHaveAttribute("placeholder", "e.g. allye-app:src/path/to/file.ts");
    await user.type(files, "{Enter}allye-app:src/b.ts");
    await user.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() =>
      expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { files: ["allye-app:src/a.ts", "allye-app:src/b.ts"] }),
    );
  });

  it("verify shows the command with a copy button", async () => {
    withTask();
    renderTaskScreen();
    await ready();
    expect(screen.getByText("bun test")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Copy verify command" }));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe("bun test"));
  });

  const taskDock = () => screen.getByRole("toolbar", { name: "Task sections" });
  const taskCard = () => screen.getByRole("complementary", { name: "Task sidebar" });

  it("shows the Task sections dock and the Task sidebar card with Deps open and no inline sections", async () => {
    withTask({
      depends_on: [{ id: "t5", key: "ALY-1.5", title: "Prior", status: "done" }],
      blocks: [{ id: "t6", key: "ALY-1.6", title: "After", status: "todo" }],
    });
    renderTaskScreen();
    await ready();
    expect(within(taskDock()).getAllByRole("button").map((b) => b.textContent)).toEqual(["Deps2", "Activity"]);
    expect(within(taskDock()).getByRole("button", { name: "Deps 2" })).toHaveAttribute("aria-pressed", "true");
    expect(within(taskCard()).getByRole("heading", { level: 2 })).toHaveTextContent("DEPENDENCIES");
    expect(within(taskCard()).getByRole("button", { name: "Remove dependency on ALY-1.5" })).toBeInTheDocument();
    const page = screen.getByTestId("task-page");
    expect(within(page).queryByRole("region", { name: "Dependencies" })).not.toBeInTheDocument();
    expect(within(page).queryByRole("region", { name: "Comments and activity" })).not.toBeInTheDocument();
    expect(page.parentElement).toHaveClass("relative");
    expect(page.parentElement?.className).not.toMatch(/\b(?:p[rxy]?|m[rxy]?)-|gutter/);
  });

  it("unsaved notes ask before an in-app link leaves and a clean field does not", async () => {
    withTask({ notes: "old" });
    renderTaskScreen();
    await ready();
    const user = userEvent.setup();
    const link = document.createElement("a");
    link.href = "/elsewhere";
    link.textContent = "elsewhere";
    document.body.append(link);
    const clean = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    await user.type(screen.getByRole("textbox", { name: "Notes editor" }), " more");
    const dirty = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
    expect(await screen.findByRole("alertdialog", { name: "Leave this page?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Notes editor" })).toHaveValue("old more");
    link.remove();
  });

  it("programmatic task changes ask while notes are unsaved: stay on Keep editing, leave on Leave (ALY-292.1)", async () => {
    withTask({ notes: "old", blocks: [{ id: "t6", key: "ALY-1.6", title: "After", status: "todo" }] });
    taskService.list.mockResolvedValue([
      makeTask({ id: "t1", key: "ALY-1.1", position: 0 }),
      makeTask({ id: "t2", key: "ALY-1.2", position: 1 }),
    ]);
    renderTaskScreen();
    await ready();
    await waitFor(() => expect(screen.getByRole("button", { name: "Next task (J)" })).toBeEnabled());
    // A save that never settles keeps the notes unsaved after the field loses focus (blur saves at once).
    taskService.update.mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "Notes editor" }), " more");
    // The open-task action of the dependencies list (openTask): asks, Keep editing stays.
    await user.click(screen.getByRole("button", { name: "Open ALY-1.6" }));
    expect(await screen.findByRole("alertdialog", { name: "Leave this page?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks/ALY-1.1");
    expect(screen.getByRole("textbox", { name: "Notes editor" })).toHaveValue("old more");
    // The next button (goTo, replace): asks, Leave navigates.
    await user.click(screen.getByRole("button", { name: "Next task (J)" }));
    expect(await screen.findByRole("alertdialog", { name: "Leave this page?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks/ALY-1.2"));
  });

  it.each([
    ["todo", true, true],
    ["in_progress", true, true],
    ["in_review", true, true],
    ["done", true, false],
    ["cancelled", true, false],
    ["todo", false, false],
  ] as const)("notes editor for status %s with the gate %s: %s", async (status, gate, editor) => {
    withTask({ status, notes: "kept" }, gate ? "member" : "viewer");
    renderTaskScreen();
    await ready();
    expect(!!screen.queryByRole("textbox", { name: "Notes editor" })).toBe(editor);
    if (!editor) expect(screen.getByTestId("notes-view")).toHaveTextContent("kept");
  });

  it("dependencies add and remove and open the linked task", async () => {
    withTask({
      depends_on: [{ id: "t5", key: "ALY-1.5", title: "Prior", status: "done" }],
      blocks: [{ id: "t6", key: "ALY-1.6", title: "After", status: "todo" }],
    });
    taskService.list.mockResolvedValue([makeTask({ id: "t7", key: "ALY-1.7", title: "Candidate" })]);
    renderTaskScreen();
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Remove dependency on ALY-1.5" }));
    await waitFor(() => expect(taskService.removeDependency).toHaveBeenCalledWith("ALY-1.1", "ALY-1.5"));
    await user.click(screen.getByRole("button", { name: "Add dependency" }));
    await user.click(await screen.findByRole("button", { name: /ALY-1\.7/ }));
    await waitFor(() => expect(taskService.addDependency).toHaveBeenCalledWith("ALY-1.1", "ALY-1.7"));
    await user.click(screen.getByRole("button", { name: "Open ALY-1.6" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks/ALY-1.6"));
  });

  it("branch and pull request stay editable on a done task", async () => {
    withTask({ status: "done", pr_url: "https://github.com/o/r/pull/1" });
    renderTaskScreen();
    await ready();
    expect(screen.getByRole("link", { name: /pull\/1/ })).toHaveAttribute("href", "https://github.com/o/r/pull/1");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit branch" }));
    await user.type(screen.getByRole("textbox", { name: "Branch" }), "feature/x{Enter}");
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { branch_name: "feature/x" }));
    expect(screen.getByRole("button", { name: "Edit pull request url" })).toBeInTheDocument();
  });

  it("done and cancelled tasks are read-only except branch and pull request", async () => {
    withTask({ status: "cancelled", notes: "kept" });
    renderTaskScreen();
    await ready();
    expect(screen.getByRole("note")).toHaveTextContent(/read-only/);
    for (const name of ["Edit title", "Edit files", "Edit verify", "Edit refs"]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    expect(screen.queryByRole("textbox", { name: "Notes editor" })).not.toBeInTheDocument();
    expect(screen.getByTestId("notes-view")).toHaveTextContent("kept");
    expect(screen.getByRole("button", { name: "Edit branch" })).toBeInTheDocument();
  });

  it("shows attachments and the activity feed filters", async () => {
    withTask();
    storageService.listAttachments.mockResolvedValue([{ id: "a1", url: "https://x/y.png", filename: "shot.png" }]);
    renderTaskScreen();
    await ready();
    expect(await screen.findByRole("img", { name: "shot.png" })).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(screen.getByRole("toolbar", { name: "Task sections" })).getByRole("button", { name: "Activity" }));
    for (const name of ["Comments", "Changes", "All"]) expect(screen.getByRole("tab", { name })).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Changes" }));
    await waitFor(() => expect(activityEventService.getActivityEvents).toHaveBeenCalled());
  });

  it("shows the loading and not-found states", async () => {
    withTask();
    taskService.get.mockImplementation(() => new Promise(() => undefined));
    const first = renderTaskScreen();
    expect(await screen.findByRole("status", { name: "Loading task" })).toBeInTheDocument();
    first.unmount();
    taskService.get.mockResolvedValue(null);
    renderTaskScreen();
    expect(await screen.findByText("Task not found")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("link", { name: "Go to tasks" }));
    expect(await screen.findByText("Tasks list")).toBeInTheDocument();
  });

  it("shows the no-access state without projects:select", async () => {
    mockUseAuth.mockReturnValue({ permissions: [], teams: [], currentTeamId: null, team: null, user: { id: "u1" } });
    renderTaskScreen();
    expect(await screen.findByText(/access/i)).toBeInTheDocument();
    expect(taskService.get).not.toHaveBeenCalled();
  });

});

describe("task screen errors (AC-16)", () => {
  it("a rejected task load shows the mapped 404 and 403 copy with the server detail", async () => {
    signIn();
    taskService.get.mockRejectedValue(codedError(404, "TASK_NOT_FOUND", "Task ALY-1.1 was deleted"));
    const first = renderTaskScreen();
    expect(await screen.findByText(/This task no longer exists/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    first.unmount();
    taskService.get.mockRejectedValue(codedError(403, "FORBIDDEN_TEAM", "Belongs to Platform"));
    renderTaskScreen();
    expect(await screen.findByText(/belongs to another team/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("start shows TASK_BLOCKED with its blocking task links", async () => {
    withTask();
    taskService.transition.mockRejectedValue(
      codedError(409, "TASK_BLOCKED", "blocked", { blocked_by: [{ key: "ALY-1.9", title: "Prior work", status: "in_progress" }] }),
    );
    renderTaskScreen();
    await ready();
    await userEvent.setup().click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByText("This task can't start yet: it depends on unfinished tasks.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /ALY-1\.9 · Prior work \(in progress\)/ })).toBeInTheDocument();
  });

  it("start shows TASK_SPEC_NOT_STARTABLE with the spec action", async () => {
    withTask();
    taskService.transition.mockRejectedValue(codedError(409, "TASK_SPEC_NOT_STARTABLE", "spec not approved", { spec_key: "ALY-1" }));
    renderTaskScreen();
    await ready();
    await userEvent.setup().click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByText("Spec ALY-1 must be approved before its tasks can start.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open spec" })).toBeInTheDocument();
  });

  it("a read-only rejection shows the mapped message", async () => {
    withTask();
    taskService.update.mockRejectedValue(codedError(409, "TASK_READ_ONLY", "task is done"));
    renderTaskScreen();
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit title" }));
    await user.type(screen.getByRole("textbox", { name: "Task title" }), "!{Enter}");
    expect(await screen.findByText("Done and cancelled tasks are read-only.")).toBeInTheDocument();
  });

  it("invalid refs show the unknown and deprecated anchors inline", async () => {
    withTask();
    taskService.update.mockRejectedValue(codedError(422, "TASK_INVALID_REFS", "bad refs", { unknown: ["AC-99"], deprecated: ["AC-07"] }));
    renderTaskScreen();
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit refs" }));
    await user.click(await screen.findByRole("checkbox", { name: /AC-02/ }));
    await user.click(document.body);
    expect(await screen.findByText(/unknown: AC-99 · deprecated: AC-07/)).toBeInTheDocument();
  });

  it("a non-member assignee shows the mapped message", async () => {
    withTask();
    taskService.update.mockRejectedValue(codedError(422, "USER_NOT_TEAM_MEMBER", "not a member"));
    renderTaskScreen();
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /assignee/i }));
    await user.click(await screen.findByRole("option", { name: "Bento" }));
    expect(await screen.findByText("That person isn't a member of this project's team.")).toBeInTheDocument();
  });

});

describe("task drawer", () => {
  it("drawer opens the full page and keeps Esc for inline editors", async () => {
    withTask();
    renderTaskDrawer();
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("heading", { level: 1, name: "Create endpoint" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const user = userEvent.setup();
    // Esc while an inline field is editing only cancels the field; the drawer stays open.
    await user.click(within(dialog).getByRole("button", { name: "Edit files" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Files" }), "{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent("?task=ALY-1.1");
    // Esc with nothing being edited closes it.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByTestId("where")).not.toHaveTextContent("?task="));
  });

  it("drawer replaces a legacy key with the canonical one", async () => {
    withTask();
    renderTaskDrawer("/projects/ALY/specs/ALY-1?task=LEG-9");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("?task=ALY-1.1"));
  });

  it("drawer previous / next and dependency links ask while notes are unsaved (ALY-292.1)", async () => {
    withTask({ notes: "old", blocks: [{ id: "t6", key: "ALY-1.6", title: "After", status: "todo" }] });
    taskService.list.mockResolvedValue([
      makeTask({ id: "t1", key: "ALY-1.1", position: 0 }),
      makeTask({ id: "t2", key: "ALY-1.2", position: 1 }),
    ]);
    renderTaskDrawer();
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("heading", { level: 1, name: "Create endpoint" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Next task (J)" })).toBeEnabled());
    // A save that never settles keeps the notes unsaved after the field loses focus.
    taskService.update.mockReturnValue(new Promise(() => undefined));
    const user = userEvent.setup();
    await user.type(within(dialog).getByRole("textbox", { name: "Notes editor" }), " more");
    // Dependency link (openTask, push): asks, Keep editing leaves ?task= unchanged.
    await user.click(within(dialog).getByRole("button", { name: "Open ALY-1.6" }));
    expect(await screen.findByRole("alertdialog", { name: "Leave this page?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByTestId("where")).toHaveTextContent("?task=ALY-1.1");
    // Next (goTo, replace): asks, Leave changes ?task=.
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Next task (J)" }));
    expect(await screen.findByRole("alertdialog", { name: "Leave this page?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("?task=ALY-1.2"));
  });

  it("drawer is read-only without canUpdate and shows the loading and not-found states", async () => {
    withTask();
    const first = renderTaskDrawer("/projects/ALY/specs/ALY-1?task=ALY-1.1", false);
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("heading", { level: 1, name: "Create endpoint" });
    expect(within(dialog).queryByRole("button", { name: "Start" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Edit files" })).not.toBeInTheDocument();
    first.unmount();
    taskService.get.mockResolvedValue(null);
    renderTaskDrawer();
    expect(await screen.findByText("Task not found")).toBeInTheDocument();
  });
});

// ---- notes autosave (ALY-135.2) ---------------------------------------------------------------------
// The engine saves 1.5 s after the last change (at most 10 s while typing); fake timers that also follow real
// time (findBy / waitFor keep polling) jump ahead with `advance`. `serve()` is a small fake API: reads return
// the last saved task, each update stores it at a later `updated_at`, `change()` is someone else's save. The
// loaded task has the notes "old". Task-notes copies live in sessionStorage: the test setup backs both storages
// with one store, so this block gives sessionStorage its own.

describe("task notes autosave (ALY-135)", () => {
  const T0 = "2026-10-10T10:00:00.000Z";
  const TYPED = "old more";
  const sessionDescriptor = Object.getOwnPropertyDescriptor(window, "sessionStorage");

  let user: ReturnType<typeof userEvent.setup>;

  function signInWithTenant(role: MatrixRole = "member") {
    mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" }, tenant: { id: "tenant-1", name: "Allye" } });
  }

  function serve(overrides: Partial<TaskDetail> = {}) {
    signInWithTenant();
    let clock = 0;
    const tick = () => `2026-10-10T11:${String((clock += 1)).padStart(2, "0")}:00.000Z`;
    let current = makeTaskDetail({ title: "Create endpoint", files: ["allye-app:src/a.ts"], verify: "bun test", notes: "old", updated_at: T0, ...overrides });
    taskService.get.mockImplementation(async () => current);
    taskService.update.mockImplementation(async (_key: string, dto: Partial<TaskDetail>) => {
      current = { ...current, ...dto, updated_at: tick() };
      return current;
    });
    return {
      task: () => current,
      /** Someone else saved (notes, title or status): the next read returns it at a later `updated_at`. */
      change: (next: Partial<TaskDetail>) => {
        current = { ...current, ...next, updated_at: tick() };
      },
    };
  }
  type Api = ReturnType<typeof serve>;
  type Rendered = ReturnType<typeof renderTaskScreen>;

  async function advance(ms = 1600) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  async function editor() {
    await ready();
    return screen.getByRole("textbox", { name: "Notes editor" });
  }

  const notesSection = () => screen.getByRole("region", { name: "Notes" });
  const chip = () => within(notesSection()).getByRole("status");
  const notesField = () => screen.getByRole("textbox", { name: "Notes editor" });
  const editorHost = () => notesField().closest('[contenteditable="true"]') as HTMLElement;
  const networkError = () => new AxiosError("Network Error", "ERR_NETWORK");

  /** The text of the notes' device copy (`allye.draft.v1:<tenant>:<user>:<team>:t1:notes`) in `storage`, or null. */
  function storedNotes(storage: Storage = window.sessionStorage): string | null {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key?.startsWith("allye.draft.v1:") && key.endsWith(":t1:notes")) {
        return (JSON.parse(storage.getItem(key) ?? "{}") as { text?: string }).text ?? null;
      }
    }
    return null;
  }

  /** A copy written by an earlier load of this tab (another tab id), as the draft store writes it. */
  function keepCopy(text: string, base: string | null) {
    const at = Date.now() - 60_000;
    const team = encodeURIComponent(roleAuth("member").currentTeamId ?? "");
    window.sessionStorage.setItem(
      `allye.draft.v1:tenant-1:u1:${team}:t1:notes`,
      JSON.stringify({ v: 1, text, base, at, exp: at + 86_400_000, tab: "earlier-load", seq: at, kind: "task-notes", tenant: "tenant-1", user: "u1" }),
    );
  }

  function separateSessionStorage() {
    const map = new Map<string, string>();
    const stub = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, String(v)),
      removeItem: (k: string) => void map.delete(k),
      clear: () => map.clear(),
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      get length() {
        return map.size;
      },
    } as Storage;
    Object.defineProperty(window, "sessionStorage", { value: stub, configurable: true, writable: true });
  }

  const unloadHeld = () => {
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    return unload.defaultPrevented;
  };
  const tasksLink = () => within(screen.getByRole("navigation", { name: "Task location" })).getByRole("link", { name: "Tasks" });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    localStorage.clear();
    separateSessionStorage();
    resetLocalDraftsForTests();
    localStorage.setItem("access_token", "token");
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
    if (sessionDescriptor) Object.defineProperty(window, "sessionStorage", sessionDescriptor);
  });

  it("notes autosave with no Save or Discard buttons and show the counter near the limit", async () => {
    serve();
    const { client } = renderTaskScreen();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const field = await editor();
    expect(screen.queryByRole("button", { name: /save notes|discard notes/i })).not.toBeInTheDocument();
    const loads = taskService.get.mock.calls.length;
    await user.type(field, " more");
    expect(taskService.update).not.toHaveBeenCalled();
    await advance();
    await waitFor(() => expect(taskService.update).toHaveBeenCalledTimes(1));
    expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { notes: TYPED });
    // The fresh read of the same task came right before the save.
    expect(taskService.get).toHaveBeenNthCalledWith(loads + 1, "ALY-1.1");
    expect(taskService.get.mock.invocationCallOrder[loads]).toBeLessThan(taskService.update.mock.invocationCallOrder[0]);
    // The caches useUpdateTask refreshed after a notes save: tasks, specs and activity.
    for (const queryKey of [queryKeys.tasks.all, queryKeys.specs.all, queryKeys.activityEvents.all]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey });
    }
    await advance(700);
    expect(chip()).toHaveTextContent("Saved");
    expect(screen.queryByRole("button", { name: /save notes|discard notes/i })).not.toBeInTheDocument();
    // The counter appears from 80% of the limit.
    expect(screen.queryByText(/\/2000$/)).not.toBeInTheDocument();
    await user.click(field);
    await user.paste("x".repeat(1700));
    expect(await screen.findByText(`${TYPED.length + 1700}/2000`)).toBeInTheDocument();
  });

  it("keeps typing during a pending notes save and sends only the latest text once it settles", async () => {
    serve();
    renderTaskScreen();
    const field = await editor();
    const respond = taskService.update.getMockImplementation();
    let release: () => void = () => undefined;
    taskService.update.mockImplementationOnce(
      (key: string, dto: Partial<TaskDetail>) => new Promise((resolve) => (release = () => resolve(respond?.(key, dto)))),
    );
    await user.type(field, " one");
    await advance();
    await waitFor(() => expect(taskService.update).toHaveBeenCalledTimes(1));
    // While that save is pending the editor stays editable, nothing typed is lost and the guard stays on.
    expect(field).not.toHaveAttribute("readonly");
    await user.type(field, " two");
    await advance(200);
    await user.type(field, " three");
    await advance();
    expect(field).toHaveValue("old one two three");
    expect(taskService.update).toHaveBeenCalledTimes(1);
    expect(unloadHeld()).toBe(true);
    await act(async () => release());
    await advance();
    await waitFor(() => expect(taskService.update).toHaveBeenCalledTimes(2));
    expect(taskService.update).toHaveBeenNthCalledWith(1, "ALY-1.1", { notes: "old one" });
    expect(taskService.update).toHaveBeenNthCalledWith(2, "ALY-1.1", { notes: "old one two three" });
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  it("a remote change found by the fresh read sets the notes conflict state without saving", async () => {
    const api = serve();
    renderTaskScreen();
    const field = await editor();
    await user.type(field, " more");
    api.change({ notes: "Their notes" });
    await advance();
    expect(await within(notesSection()).findByRole("region", { name: "Save conflict" })).toBeInTheDocument();
    expect(chip()).toHaveTextContent("Conflict");
    expect(taskService.update).not.toHaveBeenCalled();
    // Autosave is paused: more typing and time send nothing.
    await user.type(field, " again");
    await advance(12_000);
    expect(taskService.update).not.toHaveBeenCalled();
  });

  it("a notes save that landed during a network error is recognised by the fresh read instead of a conflict", async () => {
    const api = serve();
    renderTaskScreen();
    const field = await editor();
    taskService.update.mockRejectedValueOnce(networkError());
    await user.type(field, " more");
    await advance();
    await waitFor(() => expect(chip()).toHaveTextContent("Offline, changes kept"));
    // It reached the server anyway: the fresh read already holds our text.
    api.change({ notes: TYPED });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await advance(700);
    await waitFor(() => expect(chip()).toHaveTextContent("Saved"));
    expect(taskService.update).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  async function conflicted() {
    const api = serve();
    renderTaskScreen();
    await user.type(await editor(), " mine");
    api.change({ notes: "Their notes" });
    await advance();
    return { api, panel: await screen.findByRole("region", { name: "Save conflict" }) };
  }

  it("Keep mine saves the notes on top of their version behind the confirm and returns focus to the editor", async () => {
    const { panel } = await conflicted();
    await user.click(within(panel).getByRole("button", { name: "Keep my version" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Keeping yours replaces them/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Keep mine" }));
    await advance(200);
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { notes: "old mine" }));
    expect(taskService.update).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(editorHost()).toHaveFocus());
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  it("Take theirs adopts their notes and returns focus to the editor", async () => {
    await conflicted();
    await user.click(within(screen.getByRole("region", { name: "Save conflict" })).getByRole("button", { name: "Take their version" }));
    await waitFor(() => expect(notesField()).toHaveValue("Their notes"));
    await waitFor(() => expect(editorHost()).toHaveFocus());
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
    await advance(5000);
    expect(taskService.update).not.toHaveBeenCalled();
  });

  it("notes over the limit pause autosave with the message until they fit again", async () => {
    serve();
    renderTaskScreen();
    const field = await editor();
    await user.click(field);
    await user.paste("x".repeat(2001));
    const length = "old".length + 2001;
    expect(within(notesSection()).getByRole("alert")).toHaveTextContent("Notes must be at most 2000 characters");
    expect(screen.getByText(`${length}/2000`)).toHaveClass("text-ay-red");
    await advance(12_000);
    expect(taskService.update).not.toHaveBeenCalled();
    // Still unsaved: the leave guard holds and the copy stays on the device.
    expect(unloadHeld()).toBe(true);
    expect(storedNotes()?.length).toBe(length);
    await user.clear(field);
    await user.type(field, "short");
    expect(within(notesSection()).queryByRole("alert")).not.toBeInTheDocument();
    await advance();
    await waitFor(() => expect(taskService.update).toHaveBeenLastCalledWith("ALY-1.1", { notes: "short" }));
    // Only texts within the limit were ever sent.
    expect(taskService.update.mock.calls.every(([, dto]) => (dto as { notes: string }).notes.length <= 2000)).toBe(true);
  });

  it("a rejected notes save shows the field message", async () => {
    serve();
    taskService.update.mockRejectedValue(
      codedError(422, "VALIDATION_FAILED", "invalid", { fields: [{ field: "notes", messages: ["Notes are too long for the server"] }] }),
    );
    renderTaskScreen();
    const field = await editor();
    await user.type(field, " more");
    await advance();
    expect(await within(notesSection()).findByRole("alert")).toHaveTextContent("Notes are too long for the server");
    expect(chip()).toHaveTextContent("Could not save your changes.");
    // One surface: the message under the field, no toast; the text stays editable.
    expect(screen.getAllByText(/Notes are too long for the server/)).toHaveLength(1);
    expect(field).toHaveValue(TYPED);
    expect(field).not.toHaveAttribute("readonly");
  });

  it("Esc in the notes no longer cancels: the text stays and autosaves", async () => {
    serve();
    renderTaskScreen();
    const field = await editor();
    await user.type(field, " more{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(field).toHaveValue(TYPED);
    await advance();
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { notes: TYPED }));
  });

  it("keeps the unsaved notes in sessionStorage only and clears the copy once saved", async () => {
    serve();
    renderTaskScreen();
    const field = await editor();
    await user.type(field, " more");
    expect(storedNotes(window.sessionStorage)).toBe(TYPED);
    expect(storedNotes(window.localStorage)).toBeNull();
    await advance();
    await waitFor(() => expect(taskService.update).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(storedNotes()).toBeNull());
  });

  it("offers a notes copy kept on this device when the task opens and restores it", async () => {
    serve();
    keepCopy("old typed before the reload", T0);
    renderTaskScreen();
    const field = await editor();
    const banner = within(notesSection()).getByRole("group", { name: "Unsaved copy" });
    expect(banner).toHaveTextContent(/Unsaved changes from .+ were found on this device\./);
    // Never applied on its own.
    expect(field).toHaveValue("old");
    await advance(3000);
    expect(taskService.update).not.toHaveBeenCalled();
    await user.click(within(banner).getByRole("button", { name: "Restore unsaved copy" }));
    await waitFor(() => expect(notesField()).toHaveValue("old typed before the reload"));
    await waitFor(() => expect(editorHost()).toHaveFocus());
    expect(screen.queryByRole("group", { name: "Unsaved copy" })).not.toBeInTheDocument();
    await advance();
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { notes: "old typed before the reload" }));
  });

  it("discards a kept notes copy, and drops one equal to the saved notes without asking", async () => {
    serve();
    keepCopy("stale copy", "2026-10-09T10:00:00.000Z");
    const first = renderTaskScreen();
    await editor();
    const banner = within(notesSection()).getByRole("group", { name: "Unsaved copy" });
    expect(banner).toHaveAttribute("data-draft-variant", "older-base");
    await user.click(within(banner).getByRole("button", { name: "Discard unsaved copy" }));
    expect(screen.queryByRole("group", { name: "Unsaved copy" })).not.toBeInTheDocument();
    expect(storedNotes()).toBeNull();
    expect(notesField()).toHaveValue("old");
    first.unmount();

    keepCopy("old", T0);
    renderTaskScreen();
    await editor();
    expect(screen.queryByRole("group", { name: "Unsaved copy" })).not.toBeInTheDocument();
    expect(storedNotes()).toBeNull();
    await advance(3000);
    expect(taskService.update).not.toHaveBeenCalled();
  });

  const READ_ONLY_CASES: [string, (view: Rendered, api: Api) => Promise<void>, number][] = [
    [
      "a save returns 403",
      async () => {
        taskService.update.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:update"));
        await advance();
      },
      1,
    ],
    [
      "a save returns TASK_READ_ONLY",
      async () => {
        taskService.update.mockRejectedValue(codedError(409, "TASK_READ_ONLY", "ALY-1.1 is done"));
        await advance();
      },
      1,
    ],
    [
      "the fresh read finds the task done",
      async (_view, api) => {
        api.change({ status: "done" });
        await advance();
      },
      0,
    ],
    ["the task is done", async ({ client }, api) => act(() => void client.setQueryData(queryKeys.tasks.detail("ALY-1.1"), { ...api.task(), status: "done" })), 0],
    ["the task is cancelled", async ({ client }, api) => act(() => void client.setQueryData(queryKeys.tasks.detail("ALY-1.1"), { ...api.task(), status: "cancelled" })), 0],
    ["the project is archived", async ({ client }) => act(() => void client.setQueryData(queryKeys.projects.detail("ALY"), makeProject({ status: "archived" }))), 0],
    [
      "the role loses projects:update",
      async ({ client }) => {
        signInWithTenant("viewer");
        // A refetch with new data re-renders the screen, which reads the gate again.
        act(() => void client.setQueryData(queryKeys.projects.detail("ALY"), makeProject({ updated_at: "2026-10-11T00:00:00.000Z" })));
      },
      0,
    ],
  ];

  it.each(READ_ONLY_CASES)("turns the notes read-only when %s, sends nothing more and keeps the text and the device copy", async (_label, change, sends) => {
    const api = serve();
    const view = renderTaskScreen();
    const field = await editor();
    await user.type(field, " more");
    expect(storedNotes()).toBe(TYPED);
    await change(view, api);
    await waitFor(() => expect(notesField()).toHaveAttribute("readonly"));
    const kept = notesField();
    expect(kept).toHaveValue(TYPED);
    // Plain, selectable text (nothing hides it from selection or assistive tech).
    expect(kept.closest('[aria-hidden="true"], [inert]')).toBeNull();
    expect(getComputedStyle(kept).userSelect).not.toBe("none");
    expect(chip()).toHaveTextContent("You no longer have access");
    await user.type(kept, " again");
    await advance(15_000);
    expect(taskService.update).toHaveBeenCalledTimes(sends);
    expect(notesField()).toHaveValue(TYPED);
    expect(storedNotes()).toBe(TYPED);
  });

  it("a task reopened while the page is open saves the notes typed before it closed", async () => {
    const api = serve();
    const { client } = renderTaskScreen();
    await user.type(await editor(), " more");
    act(() => void client.setQueryData(queryKeys.tasks.detail("ALY-1.1"), { ...api.task(), status: "done" }));
    await waitFor(() => expect(notesField()).toHaveAttribute("readonly"));
    act(() => void client.setQueryData(queryKeys.tasks.detail("ALY-1.1"), { ...api.task(), status: "in_progress" }));
    await waitFor(() => expect(notesField()).not.toHaveAttribute("readonly"));
    expect(notesField()).toHaveValue(TYPED);
    await advance();
    await waitFor(() => expect(taskService.update).toHaveBeenCalledWith("ALY-1.1", { notes: TYPED }));
    expect(taskService.update).toHaveBeenCalledTimes(1);
  });

  // [state, chip text, arrange (after the editor loaded), wait for the save]
  const UNSAVED: [string, string, (api: Api) => void, boolean][] = [
    ["dirty", "", () => taskService.update.mockReturnValue(new Promise(() => undefined)), false],
    ["saving", "Saving…", () => taskService.update.mockReturnValue(new Promise(() => undefined)), true],
    ["failed", "Could not save your changes.", () => taskService.update.mockRejectedValue(codedError(500, "INTERNAL_ERROR", "Boom")), true],
    // 422: failed, not retryable.
    ["invalid", "Could not save your changes.", () => taskService.update.mockRejectedValue(codedError(422, "VALIDATION_FAILED", "Too long")), true],
    // 429: failed, retried after a backoff.
    ["rate-limited", "Could not save your changes.", () => taskService.update.mockRejectedValue(codedError(429, "RATE_LIMITED", "Slow down")), true],
    // 403 and 404: terminal, the field turns read-only with the text unsaved.
    ["lost-access", "You no longer have access", () => taskService.update.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:update")), true],
    ["deleted", "This item was deleted", () => taskService.update.mockRejectedValue(codedError(404, "TASK_NOT_FOUND", "No task ALY-1.1")), true],
    ["offline", "Offline, changes kept", () => taskService.update.mockRejectedValue(networkError()), true],
    ["conflict", "Conflict", (api) => api.change({ notes: "Their notes" }), true],
    [
      "not-kept",
      "Not kept on this device",
      () => {
        localStorage.removeItem("access_token");
        taskService.update.mockReturnValue(new Promise(() => undefined));
      },
      false,
    ],
  ];

  it.each(UNSAVED)("keeps the leave guard on while the notes are %s", async (_state, text, arrange, waitForSave) => {
    const api = serve();
    renderTaskScreen();
    const field = await editor();
    arrange(api);
    await user.type(field, " more");
    if (waitForSave) await advance();
    await waitFor(() => expect(chip().textContent).toBe(text));

    // Same-origin link click.
    await user.click(tasksLink());
    let dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Leave this page?")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks/ALY-1.1");

    // Reload or tab close.
    expect(unloadHeld()).toBe(true);

    // Back / Forward.
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks/ALY-1.1");
  });

  it("releases the leave guard once the notes are saved", async () => {
    serve();
    renderTaskScreen();
    await user.type(await editor(), " more");
    await advance(2300);
    await waitFor(() => expect(chip()).toHaveTextContent("Saved"));
    expect(unloadHeld()).toBe(false);
    await user.click(tasksLink());
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/projects\/ALY\/tasks$/));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("logs carry only the entity type, id, state, status and code, never the notes", async () => {
    const MINE = " SECRET-NOTE-7f3";
    const THEIRS = "THEIRS-NOTE-9c1";
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    // A failure that carries the request body, as a real axios error does.
    const withBody = (error: AxiosError, text: string) => {
      if (error.config) error.config.data = JSON.stringify({ notes: text });
      return error;
    };
    try {
      const api = serve();
      renderTaskScreen();
      const field = await editor();
      taskService.update.mockRejectedValueOnce(withBody(codedError(500, "INTERNAL_ERROR", "Boom"), `old${MINE}`));
      await user.type(field, MINE);
      await advance();
      await waitFor(() => expect(chip()).toHaveTextContent("Could not save your changes."));
      // The retry finds their text: conflict.
      api.change({ notes: THEIRS });
      await advance(2500);
      const panel = await screen.findByRole("region", { name: "Save conflict" });
      await user.click(within(panel).getByRole("button", { name: "Take their version" }));
      await waitFor(() => expect(notesField()).toHaveValue(THEIRS));
      // Then the save is refused (403).
      taskService.update.mockRejectedValue(withBody(codedError(403, "MISSING_PERMISSION", "Missing projects:update"), `${THEIRS}${MINE}`));
      await user.type(notesField(), MINE);
      await advance();
      await waitFor(() => expect(chip()).toHaveTextContent("You no longer have access"));

      const calls = spies.flatMap((spy) => spy.mock.calls);
      const printed = calls.map((args) => inspect(args, { depth: 20 })).join("\n");
      expect(printed).not.toContain("SECRET-NOTE");
      expect(printed).not.toContain("THEIRS-NOTE");
      const entries = calls.flatMap((args) => args.filter((arg): arg is Record<string, unknown> => typeof arg === "object" && arg !== null && "entityType" in arg));
      expect(entries.map((entry) => entry.state)).toEqual(expect.arrayContaining(["failed", "conflict", "lost-access"]));
      for (const entry of entries) {
        expect(Object.keys(entry).every((key) => ["entityType", "entityId", "state", "status", "code"].includes(key))).toBe(true);
        expect(entry).toMatchObject({ entityType: "task", entityId: "t1" });
      }
      expect(entries.find((entry) => entry.state === "failed")).toMatchObject({ status: 500, code: "INTERNAL_ERROR" });
      expect(entries.find((entry) => entry.state === "lost-access")).toMatchObject({ status: 403, code: "MISSING_PERMISSION" });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

});

// ---- the real notes editor (ALY-135.2) ----------------------------------------------------------------------
// The real MarkdownField on the real lazy TipTap editor (controlled, read-only capable): a status change mid-edit
// turns it read-only with the typed text still in it (AC-06). jsdom has no layout: ProseMirror measures ranges.

describe("task notes on the real editor (ALY-135)", () => {
  const ranges = { getClientRects: Range.prototype.getClientRects, getBoundingClientRect: Range.prototype.getBoundingClientRect };

  beforeEach(() => {
    realNotes.on = true;
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => new DOMRect();
  });

  afterEach(() => {
    realNotes.on = false;
    Range.prototype.getClientRects = ranges.getClientRects;
    Range.prototype.getBoundingClientRect = ranges.getBoundingClientRect;
  });

  it("the real notes editor turns read-only on a status change mid-edit and keeps the typed text", async () => {
    startRunningClock();
    onTestFinished(() => void vi.useRealTimers());
    const task = withTask({ notes: "old" });
    const { client } = renderTaskScreen();
    await ready();
    const dom = await screen.findByRole("textbox", { name: "Notes" }, { timeout: 5000 });
    await waitFor(() => expect((dom as unknown as { editor?: TiptapEditor }).editor?.isInitialized).toBe(true));
    const editor = (dom as unknown as { editor: TiptapEditor }).editor;
    act(() => void editor.view.dispatch(editor.state.tr.insertText(" more", editor.state.doc.content.size - 1)));
    // The change reaches the engine after the editor's 300 ms coalescing: unsaved from then on.
    await waitFor(() => expect(document.querySelector("[data-task-notes-dirty]")).not.toBeNull());
    act(() => void client.setQueryData(queryKeys.tasks.detail("ALY-1.1"), { ...task, status: "done" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Notes" })).toHaveAttribute("contenteditable", "false"));
    expect(screen.getByRole("textbox", { name: "Notes" })).toHaveTextContent("old more");
    expect(within(screen.getByRole("region", { name: "Notes" })).getByRole("status")).toHaveTextContent("You no longer have access");
    // Past the 1.5 s pause: nothing was sent.
    await passTime(1800);
    expect(taskService.update).not.toHaveBeenCalled();
  });
});
