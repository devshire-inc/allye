import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider, useMutation } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useUpdateTask } from "@/hooks/use-tasks";
import { resetLocalDraftsForTests } from "@/lib/local-drafts";
import { queryKeys } from "@/lib/query-keys";
import { makeEpic, makeSpec, makeSpecDetail, makeTask } from "@/test/fixtures/projects";
import type { Comment } from "@/types/comment";
import type { SpecDetail, SpecCoverage } from "@/types/projects.types";
import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider, toast, Toaster } from "@v2/ui";

import { ActivityPanel, CommentsPanel, SpecPanels } from "../panels";
import { codedError, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Spec side panels and lifecycle actions (ALY-72.6: AC-05, AC-16, BR-03). Real hooks, mocked services; the TipTap editor is replaced by
// a textarea (jsdom never loads TipTap) and the create flow is a spy.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
const openTask = vi.hoisted(() => vi.fn());
vi.mock("../create/create-flow", () => ({
  useCreateFlow: () => ({ request: null, openProject: vi.fn(), openEpic: vi.fn(), openSpec: vi.fn(), openTask, close: vi.fn() }),
}));
vi.mock("../group/MarkdownField", () => ({
  // Seeded once from `content`, as the real field is for the comment composer and the comment edit box.
  MarkdownField: ({
    content,
    onChange,
    onSave,
    placeholder,
  }: {
    content?: string;
    onChange?: (value: string) => void;
    onSave?: (value: string) => void;
    placeholder?: string;
  }) => (
    <textarea
      aria-label="Comment editor"
      defaultValue={content}
      placeholder={placeholder}
      onChange={(event) => onChange?.(event.target.value)}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "s") {
          event.preventDefault();
          onSave?.(event.currentTarget.value);
        }
      }}
    />
  ),
  MarkdownText: ({ content }: { content: string }) => <p>{content}</p>,
  InlineMarkdownField: () => null,
}));

const specService = vi.hoisted(() => ({
  coverage: vi.fn(),
  transition: vi.fn(),
  update: vi.fn(),
  list: vi.fn(),
  addDependency: vi.fn(),
  removeDependency: vi.fn(),
}));
const projectService = vi.hoisted(() => ({ get: vi.fn() }));
const taskService = vi.hoisted(() => ({ list: vi.fn(), update: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
const commentService = vi.hoisted(() => ({
  getComments: vi.fn(),
  createComment: vi.fn(),
  updateComment: vi.fn(),
  resolveComment: vi.fn(),
  unresolveComment: vi.fn(),
}));
const activityEventService = vi.hoisted(() => ({ getActivityEvents: vi.fn() }));
const storageService = vi.hoisted(() => ({ listAttachments: vi.fn(), deleteAttachment: vi.fn(), uploadImage: vi.fn() }));
const kbService = vi.hoisted(() => ({ specPages: vi.fn() }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/comment.service", () => ({ commentService }));
vi.mock("@/services/activity-event.service", () => ({ activityEventService }));
vi.mock("@/services/storage.service", () => ({ storageService }));
vi.mock("@/services/kb.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/kb.service")>()),
  kbService,
}));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

interface Options {
  role?: MatrixRole;
  spec?: Partial<SpecDetail>;
  canEdit?: boolean;
  project?: ReturnType<typeof makeProject>;
  /** Signs in with a tenant too: the comment composer keeps its draft on the device only with tenant, user and team. */
  withTenant?: boolean;
}

const TENANT = { id: "tenant-1", name: "Allye" };

function mountPanels(options: Options = {}) {
  const { role = "member", spec, canEdit = true, project = makeProject(), withTenant = false } = options;
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" }, ...(withTenant ? { tenant: TENANT } : {}) });
  projectService.get.mockResolvedValue(project);
  const detail = makeSpecDetail({ id: "s1", key: "ALY-1", project_id: "p1", status: "draft", current_version: 2, ...spec });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/projects/ALY/specs/ALY-1"]}>
        <ConfirmProvider>
          <SpecPanels projectKey="ALY" specKey="ALY-1" spec={detail} canEdit={canEdit} />
          <LocationProbe />
          <Toaster />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, spec: detail, client };
}

const toolbarNames = () =>
  within(screen.getByRole("toolbar", { name: "Spec actions" }))
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "");

const toasts = () => Array.from(document.querySelectorAll("[data-sonner-toast]"));

const COVERAGE: SpecCoverage = {
  covered: [{ anchor: "AC-01", text: "WHEN valid", task_keys: ["ALY-1.1"] }],
  uncovered: [{ anchor: "AC-02", text: "WHEN expired" }],
  tasks_without_refs: [{ id: "t9", key: "ALY-1.9", title: "Loose task" }],
  deprecated_refs: [{ task_key: "ALY-1.2", anchor: "AC-07" }],
};

function makeComment(overrides: Partial<Comment> = {}): Comment {
  return {
    id: "c1",
    entity_type: "spec",
    entity_id: "s1",
    content: "First thought",
    mentions: [],
    reactions: {},
    edited_at: null,
    created_at: "2026-09-02T10:00:00Z",
    resolved_at: null,
    resolved_by: null,
    author: { id: "u2", name: "Bento", email: "b@x" },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  specService.coverage.mockResolvedValue(COVERAGE);
  specService.list.mockResolvedValue([]);
  specService.transition.mockResolvedValue({ spec: makeSpecDetail(), transition: { action: "submit", from: "draft", to: "in_review" }, warnings: {} });
  specService.update.mockResolvedValue(makeSpecDetail());
  specService.addDependency.mockResolvedValue({ depends_on: [], consumers: [] });
  specService.removeDependency.mockResolvedValue({ depends_on: [], consumers: [] });
  taskService.list.mockResolvedValue([]);
  epicService.list.mockResolvedValue([]);
  commentService.getComments.mockResolvedValue([]);
  commentService.resolveComment.mockResolvedValue({});
  commentService.unresolveComment.mockResolvedValue({});
  activityEventService.getActivityEvents.mockResolvedValue([]);
  storageService.listAttachments.mockResolvedValue([]);
  kbService.specPages.mockResolvedValue({ spec_id: "s1", items: [], next_cursor: null });
});

afterEach(() => {
  cleanup();
  restoreViewport();
});

describe("lifecycle actions", () => {
  it("the actions bar offers exactly the resolveSpecActions of each status", async () => {
    const cases: [Partial<SpecDetail>, string[]][] = [
      [{ status: "draft" }, ["Submit for review", "Edit content", "Copy link", "Copy for AI", "More actions"]],
      [{ status: "in_review" }, ["Approve", "Back to draft", "Edit content", "Copy link", "Copy for AI", "More actions"]],
      [{ status: "approved" }, ["Edit content", "Copy link", "Copy for AI", "More actions"]],
      [{ status: "in_progress" }, ["Edit content", "Copy link", "Copy for AI", "More actions"]],
      [{ status: "done" }, ["Reopen", "Copy link", "Copy for AI"]],
      [{ status: "cancelled" }, ["Reopen", "Copy link", "Copy for AI"]],
    ];
    for (const [spec, expected] of cases) {
      mountPanels({ spec });
      await screen.findByRole("toolbar", { name: "Spec actions" });
      expect(toolbarNames(), String(spec.status)).toEqual(expected);
      cleanup();
    }
    // Approved by me: Remove approval instead of Approve (in review) and first in approved.
    const mine = { user: { id: "u1", name: "Ana" }, version: 2, is_current_version: true } as never;
    mountPanels({ spec: { status: "in_review", approvals: [mine] } });
    await screen.findByRole("toolbar", { name: "Spec actions" });
    expect(toolbarNames()).toEqual(["Remove approval", "Back to draft", "Edit content", "Copy link", "Copy for AI", "More actions"]);
    cleanup();
    // A viewer keeps only the two copy buttons.
    mountPanels({ role: "viewer", spec: { status: "draft" } });
    await screen.findByRole("toolbar", { name: "Spec actions" });
    expect(toolbarNames()).toEqual(["Copy link", "Copy for AI"]);
    cleanup();
    // Empty content: Submit stays, disabled with its reason.
    mountPanels({ spec: { status: "draft", content: "" } });
    const submit = await screen.findByRole("button", { name: "Submit for review" });
    expect(submit).toHaveAttribute("aria-disabled", "true");
    expect(submit).toHaveAttribute("title", expect.stringContaining("no content yet"));
  });

  it("Edit content opens the editor through the edit param", async () => {
    const user = userEvent.setup();
    mountPanels({ spec: { status: "draft" } });
    await user.click(await screen.findByRole("button", { name: "Edit content" }));
    expect(screen.getByTestId("location")).toHaveTextContent("?edit=1");
  });

  it("submit and back to draft send the transition at once", async () => {
    const user = userEvent.setup();
    mountPanels({ spec: { status: "draft" } });
    await user.click(await screen.findByRole("button", { name: "Submit for review" }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "submit", {}));
  });

  it("approve cancel and reopen confirm with comment or reason", async () => {
    const user = userEvent.setup();
    mountPanels({ spec: { status: "in_review" } });
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    const approve = await screen.findByRole("dialog", { name: "Approve ALY-1 v2?" });
    await user.type(within(approve).getByLabelText("Comment (optional)"), "Looks good");
    await user.click(within(approve).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "approve", { version: 2, comment: "Looks good" }));

    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Cancel spec" }));
    const cancel = await screen.findByRole("dialog", { name: "Cancel ALY-1?" });
    await user.type(within(cancel).getByLabelText("Reason (optional)"), "Superseded");
    await user.click(within(cancel).getByRole("button", { name: "Cancel spec" }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "cancel", { reason: "Superseded" }));

    cleanup();
    mountPanels({ spec: { status: "done" } });
    await user.click(await screen.findByRole("button", { name: "Reopen" }));
    const reopen = await screen.findByRole("dialog", { name: "Reopen ALY-1?" });
    expect(reopen).toHaveTextContent("moves to In progress");
    await user.click(within(reopen).getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "reopen", {}));
  });

  it("copy link copies the URL", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mountPanels({ role: "viewer" });
    await user.click(await screen.findByRole("button", { name: "Copy link" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("/projects/ALY/specs/ALY-1")));
    expect(await screen.findByText("Link copied")).toBeInTheDocument();
  });

  it("phone shows the bottom action bar and the more menu", async () => {
    setViewport(false);
    const user = userEvent.setup();
    const { container } = mountPanels({ spec: { status: "draft" } });
    const bar = await screen.findByRole("toolbar", { name: "Spec actions" });
    // Last in the panel block, with the primary action first.
    expect(container.firstElementChild?.lastElementChild).toBe(bar);
    const buttons = within(bar).getAllByRole("button");
    expect(buttons[0]).toHaveTextContent("Submit for review");
    expect(buttons[0]).toHaveClass("bg-ay-a");
    await user.click(within(bar).getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Cancel spec" })).toBeInTheDocument();
  });
});

describe("Copy for AI", () => {
  afterEach(() => {
    toast.dismiss();
  });
  const clipboard = (writeText: unknown) =>
    Object.defineProperty(navigator, "clipboard", { value: writeText ? { writeText } : undefined, configurable: true });
  const button = () => screen.findByRole("button", { name: "Copy for AI" });
  const ready = async () => {
    const found = await button();
    await waitFor(() => expect(found).not.toHaveAttribute("aria-disabled"));
    return found;
  };

  /** Starts a refresh of the tasks and lets the screen see it, without waiting for the answer. */
  const refresh = (client: QueryClient) =>
    act(async () => {
      void client.refetchQueries({ queryKey: queryKeys.tasks.all });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const wrapperOf = (client: QueryClient) =>
    function Wrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    };
  const never = () => new Promise<never>(() => {});
  const UPDATING = "Tasks are still updating";

  it("copies the spec and its tasks inside the click", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    // Like the API: a done task only comes when the list asks for done tasks.
    const done = makeTask({ key: "ALY-1.1", title: "Create endpoint", status: "done" });
    taskService.list.mockImplementation(async (filters: { include_done?: boolean }) => (filters.include_done ? [done] : []));
    mountPanels({ role: "viewer" });
    const copy = await ready();

    // A plain synchronous click: the write must already have happened when it returns (Safari).
    act(() => copy.click());

    expect(writeText).toHaveBeenCalledTimes(1);
    const text = writeText.mock.calls[0][0] as string;
    expect(text).toContain("# ALY-1: Login with magic link");
    expect(text).toContain("## ALY-1.1: Create endpoint\n- Status: Done");
    expect(text).toContain("/projects/ALY/specs/ALY-1");
    expect(await screen.findByText("ALY-1 v2 copied for AI")).toBeInTheDocument();
    expect(screen.queryByText("Your unpublished draft is not included.")).toBeNull();
  });

  it("is disabled with its reason while the tasks load or the content is empty", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    for (const [spec, reason] of [
      [{}, "Tasks are still loading."],
      [{ content: "  \n" }, "There is no content to copy yet."],
    ] as const) {
      taskService.list.mockReturnValue(new Promise(() => {}));
      mountPanels({ spec });
      const copy = await button();
      expect(copy).toHaveAttribute("aria-disabled", "true");
      expect(copy).toHaveAccessibleDescription(reason);
      act(() => copy.click());
      cleanup();
    }
    expect(writeText).not.toHaveBeenCalled();
  });

  it("copies nothing when the tasks failed to load, says so and asks for them again", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    taskService.list.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "No tasks for you"));
    mountPanels();
    const copy = await ready();
    const asked = taskService.list.mock.calls.length;

    act(() => copy.click());

    expect(writeText).not.toHaveBeenCalled();
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toHaveTextContent("No tasks for you");
    await waitFor(() => expect(taskService.list.mock.calls.length).toBeGreaterThan(asked));
    expect(screen.queryByText(/copied for AI/)).toBeNull();
  });

  it("copies nothing while the tasks are refreshed, keeps the focus, and copies the new tasks afterwards", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    const { client } = mountPanels();
    const copy = await ready();
    let answer: (tasks: unknown[]) => void = () => {};
    taskService.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    copy.focus();
    await refresh(client);

    expect(copy).not.toHaveAttribute("aria-disabled");
    expect(copy).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText(UPDATING)).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(toasts()).toHaveLength(1);
    expect(screen.getByText("Nothing was copied. Try again in a moment.")).toBeInTheDocument();
    expect(writeText).not.toHaveBeenCalled();
    expect(copy).toHaveFocus();

    await act(async () => answer([makeTask({ key: "ALY-1.2", title: "New task" })]));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await user.keyboard("{Enter}");
    expect(writeText.mock.calls[0][0]).toContain("## ALY-1.2: New task");
  });

  it("copies nothing while the refresh waits for the network", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    const { client } = mountPanels();
    const copy = await ready();
    onlineManager.setOnline(false);
    try {
      await refresh(client);
      act(() => copy.click());
      expect(await screen.findByText("You seem to be offline")).toBeInTheDocument();
      expect(screen.getByText("The tasks could not be refreshed, so nothing was copied. Try again when you are back online.")).toBeInTheDocument();
      expect(writeText).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("copies nothing after a failed refresh, says so and asks for the tasks again", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    const { client } = mountPanels();
    const copy = await ready();
    taskService.list.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "No tasks for you"));
    await refresh(client);
    const asked = taskService.list.mock.calls.length;

    act(() => copy.click());

    expect(writeText).not.toHaveBeenCalled();
    expect(await screen.findByText(/No tasks for you/)).toBeInTheDocument();
    await waitFor(() => expect(taskService.list.mock.calls.length).toBeGreaterThan(asked));
    expect(screen.queryByText(/copied for AI/)).toBeNull();
  });

  it("copies nothing while a task change is being saved", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    taskService.update.mockImplementation(never);
    const { client } = mountPanels();
    const copy = await ready();
    const save = renderHook(() => useUpdateTask(), { wrapper: wrapperOf(client) });
    act(() => save.result.current.mutate({ idOrKey: "ALY-1.1", dto: { title: "Renamed" } }));
    await waitFor(() => expect(taskService.update).toHaveBeenCalled());

    act(() => copy.click());

    expect(await screen.findByText(UPDATING)).toBeInTheDocument();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("copies while a save that is not about tasks is pending", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    const { client } = mountPanels();
    const copy = await ready();
    const save = renderHook(() => useMutation({ mutationKey: ["todos", "save"], mutationFn: never }), { wrapper: wrapperOf(client) });
    act(() => save.result.current.mutate());
    await waitFor(() => expect(client.isMutating()).toBe(1));

    act(() => copy.click());

    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("says so when the content cannot be read, and leaves the clipboard alone", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    clipboard(writeText);
    // Nested so deep that the Markdown parser, which the image check runs at the click, gives up.
    mountPanels({ spec: { content: `![shot](/api/storage/0b8f6c1e-2a47-4c3b-9d10-5f6a7b8c9d0e)\n\n${">".repeat(10_000)} a` } });
    const copy = await ready();

    act(() => copy.click());

    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toHaveTextContent("Something went wrong.");
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByText(/copied for AI/)).toBeNull();
  });

  it("says the copy failed when the browser refuses or has no clipboard", async () => {
    for (const writeText of [vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError")), undefined]) {
      clipboard(writeText);
      mountPanels();
      const copy = await ready();
      act(() => copy.click());
      expect(await screen.findByText("Couldn't copy")).toBeInTheDocument();
      expect(screen.queryByText(/copied for AI/)).toBeNull();
      cleanup();
      toast.dismiss();
    }
  });
});

describe("side panels", () => {
  it("side panel sections show counters from the live lists", async () => {
    taskService.list.mockResolvedValue([
      makeTask({ id: "t1", key: "ALY-1.1", status: "done" }),
      makeTask({ id: "t2", key: "ALY-1.2", status: "todo" }),
      makeTask({ id: "t3", key: "ALY-1.3", status: "cancelled" }),
    ]);
    commentService.getComments.mockResolvedValue([makeComment(), makeComment({ id: "c2", resolved_at: "2026-09-03T10:00:00Z" })]);
    mountPanels();
    for (const title of ["Epic", "Tasks", "Coverage", "Dependencies", "Comments", "Knowledge base pages"]) {
      expect(await screen.findByRole("region", { name: title })).toBeInTheDocument();
    }
    expect(await screen.findByRole("button", { name: "Tasks 2" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Coverage 1/2" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Comments 1" })).toBeInTheDocument();
  });

  it("epic field moves the spec to another epic", async () => {
    const user = userEvent.setup();
    epicService.list.mockResolvedValue([makeEpic({ id: "e1", key: "ALY-E1", title: "Auth" }), makeEpic({ id: "e2", key: "ALY-E2", title: "Billing" })]);
    mountPanels({ spec: { epic: { id: "e1", key: "ALY-E1", title: "Auth" } } as never });
    expect(await screen.findByRole("link", { name: /ALY-E1/ })).toHaveAttribute("href", expect.stringContaining("/projects/ALY/epics/ALY-E1"));
    await user.click(screen.getByRole("button", { name: "Move to epic" }));
    await user.click(await screen.findByRole("button", { name: "ALY-E2 · Billing" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", { epic_id: "e2" }));
    cleanup();
    // Read-only: the link or "No epic" and no move control.
    mountPanels({ canEdit: false });
    expect(await screen.findByText("No epic")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Move to epic" })).toBeNull();
  });

  it("tasks panel lists tasks with progress and links", async () => {
    const user = userEvent.setup();
    taskService.list.mockResolvedValue([
      makeTask({ id: "t1", key: "ALY-1.1", title: "Done one", status: "done", position: 0 }),
      makeTask({ id: "t2", key: "ALY-1.2", title: "Open one", status: "todo", position: 1 }),
      makeTask({ id: "t3", key: "ALY-1.3", title: "Dropped one", status: "cancelled", position: 2 }),
    ]);
    mountPanels();
    const list = await screen.findByRole("list", { name: "Spec tasks" });
    expect(within(list).getAllByRole("link").map((link) => link.textContent)).toEqual([
      expect.stringContaining("ALY-1.1"),
      expect.stringContaining("ALY-1.2"),
    ]);
    expect(within(list).getByRole("link", { name: /ALY-1\.2/ })).toHaveAttribute("href", expect.stringContaining("task=ALY-1.2"));
    expect(screen.getByRole("progressbar", { name: "Tasks done progress" })).toHaveAttribute("aria-valuenow", "50");
    expect(screen.getByRole("link", { name: "View on board" })).toHaveAttribute("href", expect.stringContaining("/projects/ALY/tasks?spec=ALY-1"));
    expect(screen.getByRole("link", { name: "View dependencies" })).toHaveAttribute("href", expect.stringContaining("view=graph"));
    await user.click(screen.getByRole("button", { name: "Cancelled" }));
    expect(within(list).getByRole("link", { name: /ALY-1\.3/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "New task" }));
    expect(openTask).toHaveBeenCalledWith({ projectKey: "ALY", specKey: "ALY-1" });
  });

  it("tasks panel shows the no-tasks state", async () => {
    mountPanels();
    expect(await screen.findByText("No tasks.")).toBeInTheDocument();
  });

  it("coverage panel creates a task for an uncovered anchor", async () => {
    const user = userEvent.setup();
    mountPanels();
    await user.click(await screen.findByRole("button", { name: "Task for AC-02" }));
    expect(openTask).toHaveBeenCalledWith(expect.objectContaining({ projectKey: "ALY", specKey: "ALY-1", refs: ["AC-02"] }));
    // A covering task and a task without refs open the drawer through ?task=.
    await user.click(screen.getByText("Covered 1"));
    await user.click(screen.getByRole("button", { name: "ALY-1.1" }));
    expect(screen.getByTestId("location")).toHaveTextContent("task=ALY-1.1");
    await user.click(screen.getByRole("button", { name: "ALY-1.9" }));
    expect(screen.getByTestId("location")).toHaveTextContent("task=ALY-1.9");
    expect(screen.getByText("AC-07")).toBeInTheDocument();
  });

  it("coverage panel shows its empty states", async () => {
    specService.coverage.mockResolvedValue({ covered: [], uncovered: [], tasks_without_refs: [], deprecated_refs: [] });
    mountPanels();
    expect(await screen.findByText(/No acceptance criteria yet/)).toBeInTheDocument();
    cleanup();
    specService.coverage.mockRejectedValue(codedError(500, "INTERNAL", "boom"));
    mountPanels();
    expect(await screen.findByText("Coverage is not available.")).toBeInTheDocument();
  });

  it("dependencies panel adds and removes a dependency", async () => {
    const user = userEvent.setup();
    specService.list.mockResolvedValue([makeSpec({ id: "s2", key: "ALY-2", title: "Billing" }), makeSpec({ id: "s3", key: "ALY-3", title: "Reports" })]);
    mountPanels({
      spec: {
        dependencies: {
          depends_on: [{ id: "s2", key: "ALY-2", title: "Billing", status: "in_review" }],
          consumers: [{ id: "s4", key: "ALY-4", title: "Consumer", status: "draft" }],
        },
      },
    });
    const dependsOn = await screen.findByRole("list", { name: "Depends on" });
    expect(within(dependsOn).getByText("Billing")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Consumed by" })).getByText("Consumer")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove dependency on ALY-2" }));
    await waitFor(() => expect(specService.removeDependency).toHaveBeenCalledWith("ALY-1", "ALY-2"));
    await user.click(screen.getByRole("button", { name: "Add dependency" }));
    // ALY-2 is already a dependency: only ALY-3 is offered.
    await user.click(await screen.findByRole("button", { name: /ALY-3/ }));
    await waitFor(() => expect(specService.addDependency).toHaveBeenCalledWith("ALY-1", "ALY-3"));
  });

  it("dependencies panel shows its empty states", async () => {
    const user = userEvent.setup();
    mountPanels();
    expect(await screen.findAllByText("None")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Add dependency" }));
    expect(await screen.findByText("No specs")).toBeInTheDocument();
  });
});

describe("comments and attachments", () => {
  it("comments panel filters open and resolved and resolves a thread", async () => {
    const user = userEvent.setup();
    commentService.getComments.mockResolvedValue([
      makeComment({ id: "c1", content: "Open thread" }),
      makeComment({ id: "c2", content: "Settled thread", resolved_at: "2026-09-03T10:00:00Z", resolved_by: { id: "u2", name: "Bento" } }),
    ]);
    mountPanels();
    const list = await screen.findByRole("list", { name: "Comments" });
    expect(within(list).getByText("Open thread")).toBeInTheDocument();
    expect(within(list).queryByText("Settled thread")).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Resolved 1" }));
    expect(within(screen.getByRole("list", { name: "Comments" })).getByText("Settled thread")).toBeInTheDocument();
    expect(screen.getByText(/Resolved by Bento/)).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "All 2" }));
    await user.click(within(screen.getByRole("list", { name: "Comments" })).getAllByRole("button", { name: "Resolve" })[0]);
    await waitFor(() => expect(commentService.resolveComment).toHaveBeenCalledWith("c1"));
    await user.click(screen.getByRole("button", { name: "Reopen" }));
    await waitFor(() => expect(commentService.unresolveComment).toHaveBeenCalledWith("c2"));
  });

  it("comments are composed ungated and a viewer cannot resolve", async () => {
    const user = userEvent.setup();
    commentService.createComment.mockResolvedValue(makeComment());
    commentService.getComments.mockResolvedValue([makeComment()]);
    mountPanels({ role: "viewer" });
    await screen.findByText("First thought");
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
    await user.type(screen.getByLabelText("Comment editor"), "Hello");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(commentService.createComment).toHaveBeenCalledWith({ entity_type: "spec", entity_id: "s1", content: "Hello" }),
    );
  });

  it("Cmd+S posts a comment once, clears the editor after it saved and ignores a repeat while sending", async () => {
    const user = userEvent.setup();
    let release: (value: unknown) => void = () => undefined;
    commentService.createComment.mockReturnValue(new Promise((resolve) => (release = resolve)));
    commentService.getComments.mockResolvedValue([]);
    mountPanels();
    const editor = await screen.findByLabelText("Comment editor");
    await user.type(editor, "Once");
    await user.keyboard("{Control>}s{/Control}{Control>}s{/Control}");
    await waitFor(() => expect(commentService.createComment).toHaveBeenCalledTimes(1));
    expect(editor).toHaveValue("Once");
    release(makeComment());
    await waitFor(() => expect(screen.getByLabelText("Comment editor")).toHaveValue(""));
    expect(commentService.createComment).toHaveBeenCalledTimes(1);
  });

  it("a failed comment keeps the typed text", async () => {
    const user = userEvent.setup();
    commentService.createComment.mockRejectedValue(new Error("boom"));
    commentService.getComments.mockResolvedValue([]);
    mountPanels();
    const editor = await screen.findByLabelText("Comment editor");
    await user.type(editor, "Keep me");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(commentService.createComment).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).not.toHaveAttribute("data-loading", "true"));
    expect(screen.getByLabelText("Comment editor")).toHaveValue("Keep me");
  });

  it("attachments are listed under the comments", async () => {
    storageService.listAttachments.mockResolvedValue([
      { id: "a1", url: "https://cdn.test/a.png", filename: "diagram.png", mimeType: "image/png", size: 10 },
    ]);
    mountPanels();
    const region = await screen.findByRole("region", { name: "Attachments" });
    expect(within(region).getByAltText("diagram.png")).toHaveAttribute("src", "https://cdn.test/a.png");
  });

  it("the delete confirmation says an image used in the description or a comment stops displaying", async () => {
    const user = userEvent.setup();
    storageService.listAttachments.mockResolvedValue([
      { id: "a1", url: "https://cdn.test/a.png", filename: "diagram.png", mimeType: "image/png", size: 10 },
    ]);
    mountPanels();
    await user.click(await screen.findByRole("button", { name: "Delete diagram.png" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "If the image is used in the description or a comment, it will no longer display.",
    );
  });
});

describe("KB pages panel", () => {
  it("lists the KB pages that mention the spec", async () => {
    const user = userEvent.setup();
    kbService.specPages
      .mockResolvedValueOnce({
        spec_id: "s1",
        items: [{ id: "k1", short_id: "abcdefghij", url_path: "/kb/_company/runbook-abcdefghij", space_kind: "company", title: "Runbook", updated_at: "" }],
        next_cursor: "cur",
      })
      .mockResolvedValueOnce({
        spec_id: "s1",
        items: [{ id: "k2", short_id: "jihgfedcba", url_path: "/kb/_company/guide-jihgfedcba", space_kind: "company", title: "Guide", updated_at: "" }],
        next_cursor: null,
      });
    mountPanels();
    const list = await screen.findByRole("list", { name: "Knowledge base pages that mention this spec" });
    expect(within(list).getByRole("link", { name: "Runbook" })).toHaveAttribute("href", expect.stringContaining("runbook-abcdefghij"));
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("link", { name: "Guide" })).toBeInTheDocument();
    expect(kbService.specPages).toHaveBeenLastCalledWith("s1", { limit: 25, cursor: "cur" });
  });
});

describe("failures (AC-16)", () => {
  async function rejectTransition(action: string, error: Error, spec: Partial<SpecDetail>, button: string | RegExp) {
    const user = userEvent.setup();
    specService.transition.mockRejectedValue(error);
    mountPanels({ spec });
    await user.click(await screen.findByRole("button", { name: button }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", action, expect.anything()));
    await waitFor(() => expect(toasts()).toHaveLength(1));
    return user;
  }

  it("submit shows SPEC_HAS_OPEN_ITEMS with its open item links", async () => {
    await rejectTransition(
      "submit",
      codedError(422, "SPEC_HAS_OPEN_ITEMS", "Open items", { open_items: [{ type: "question", anchor: "Q-01", line: 12 }, { type: "needs_clarification", line: 20 }] }),
      { status: "draft" },
      "Submit for review",
    );
    const toast = toasts()[0] as HTMLElement;
    expect(toast).toHaveTextContent("Resolve the open items before sending this spec for review.");
    expect(within(toast).getByRole("button", { name: "Q-01 (line 12)" })).toBeInTheDocument();
    expect(within(toast).getByRole("button", { name: "[NEEDS CLARIFICATION] (line 20)" })).toBeInTheDocument();
  });

  it("submit shows SPEC_EMPTY_CONTENT with the edit action", async () => {
    await rejectTransition("submit", codedError(422, "SPEC_EMPTY_CONTENT", "Empty"), { status: "draft" }, "Submit for review");
    const toast = toasts()[0] as HTMLElement;
    expect(toast).toHaveTextContent("This spec has no content yet. Write it before sending for review.");
    expect(within(toast).getByRole("button", { name: "Edit content" })).toBeInTheDocument();
  });

  it("approval conflicts show their mapped messages", async () => {
    const user = userEvent.setup();
    specService.transition.mockRejectedValue(codedError(409, "SPEC_ALREADY_APPROVED", "Dup"));
    mountPanels({ spec: { status: "in_review" } });
    await user.click(await screen.findByRole("button", { name: "Approve" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toHaveTextContent("You already approved this version.");
    cleanup();
    const mine = { user: { id: "u1", name: "Ana" }, version: 2, is_current_version: true } as never;
    await rejectTransition("remove-approval", codedError(404, "SPEC_APPROVAL_NOT_FOUND", "Gone"), { status: "in_review", approvals: [mine] }, "Remove approval");
    expect(toasts()[0]).toHaveTextContent("You have no approval on this version to remove.");
  });

  it("an invalid transition shows the mapped message", async () => {
    await rejectTransition("submit", codedError(409, "SPEC_INVALID_TRANSITION", "Nope"), { status: "draft" }, "Submit for review");
    expect(toasts()[0]).toHaveTextContent("This action isn't available for the spec right now.");
  });

  it("a 403 shows the required permission", async () => {
    await rejectTransition(
      "submit",
      codedError(403, "MISSING_PERMISSION", "Forbidden", { required: ["projects:update"] }),
      { status: "draft" },
      "Submit for review",
    );
    expect(toasts()[0]).toHaveTextContent("You don't have permission to do this.");
    expect(toasts()[0]).toHaveTextContent("projects:update");
  });

  it("a dependency cycle shows the mapped message", async () => {
    const user = userEvent.setup();
    specService.list.mockResolvedValue([makeSpec({ id: "s3", key: "ALY-3", title: "Reports" })]);
    specService.addDependency.mockRejectedValue(codedError(409, "DEPENDENCY_CYCLE", "Cycle"));
    mountPanels();
    await user.click(await screen.findByRole("button", { name: "Add dependency" }));
    await user.click(await screen.findByRole("button", { name: /ALY-3/ }));
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toHaveTextContent("That dependency would create a cycle.");
  });

  it("a spec that no longer accepts tasks shows the mapped message", async () => {
    // SPEC_NOT_ACCEPTING_TASKS is shown by the create composer (ALY-72.11). The panel never offers New task
    // for a spec that stopped accepting tasks: both New task and Task for AC-nn follow spec.task.create.
    mountPanels({ spec: { status: "draft" } });
    expect(await screen.findByRole("button", { name: "New task" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Task for AC-02" })).toBeInTheDocument();
    cleanup();
    mountPanels({ spec: { status: "done" } });
    await screen.findByText("No tasks.");
    expect(screen.queryByRole("button", { name: "New task" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Task for AC-02" })).toBeNull();
  });

  it("hides the KB pages panel on 403 and KB_FORBIDDEN", async () => {
    kbService.specPages.mockRejectedValue(codedError(403, "KB_FORBIDDEN", "No KB access"));
    mountPanels();
    await screen.findByText("No tasks.");
    await waitFor(() => expect(kbService.specPages).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("region", { name: "Knowledge base pages" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    kbService.specPages.mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
    mountPanels();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Knowledge base pages" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the KB pages load error with retry", async () => {
    const user = userEvent.setup();
    kbService.specPages.mockRejectedValueOnce(new Error("boom"));
    mountPanels();
    const region = await screen.findByRole("region", { name: "Knowledge base pages" });
    const alert = await within(region).findByRole("alert");
    kbService.specPages.mockResolvedValueOnce({ spec_id: "s1", items: [], next_cursor: null });
    await user.click(within(alert).getByRole("button"));
    expect(await within(region).findByText("No knowledge base page mentions this spec.")).toBeInTheDocument();
    expect(kbService.specPages).toHaveBeenCalledTimes(2);
  });

  it("failing task comment attachment and activity lists show empty states until ALY-84", async () => {
    const user = userEvent.setup();
    const boom = codedError(500, "INTERNAL", "boom");
    taskService.list.mockRejectedValue(boom);
    commentService.getComments.mockRejectedValue(boom);
    storageService.listAttachments.mockRejectedValue(boom);
    activityEventService.getActivityEvents.mockRejectedValue(boom);
    mountPanels();
    expect(await screen.findByText("No tasks.")).toBeInTheDocument();
    expect(await screen.findByText("No open comments")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Attachments" })).toBeNull();
    cleanup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <ConfirmProvider>
            <ActivityPanel entityType="task" entityId="t1" />
          </ConfirmProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("tab", { name: "All" }));
    expect(await screen.findByText("No activity yet")).toBeInTheDocument();
  });
});

describe("sending a comment (ALY-118.4: AC-04, AC-06, BR-01, BR-07)", () => {
  const KEY = queryKeys.comments.byEntity("spec", "s1");

  function deferCreate() {
    let release: (value: unknown) => void = () => undefined;
    let fail: (reason: unknown) => void = () => undefined;
    commentService.createComment.mockReturnValue(
      new Promise((resolve, reject) => {
        release = resolve;
        fail = reject;
      }),
    );
    return { release: (c: Comment) => release(c), fail: (e: unknown) => fail(e) };
  }

  async function typeAndSend(text: string) {
    const user = userEvent.setup();
    const editor = await screen.findByLabelText("Comment editor");
    await user.type(editor, text);
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(commentService.createComment).toHaveBeenCalledTimes(1));
  }

  it("shows a sending state while the request is in flight", async () => {
    deferCreate();
    mountPanels();
    await typeAndSend("Hi");
    const sending = await screen.findByRole("button", { name: "Sending..." });
    expect(sending).toHaveAttribute("aria-busy", "true");
  });

  it("appends the returned comment before the refetch resolves", async () => {
    const created = makeComment({ id: "new1", content: "Fresh words" });
    const gate = deferCreate();
    mountPanels();
    await screen.findByLabelText("Comment editor");
    commentService.getComments.mockReturnValue(new Promise(() => undefined));
    await typeAndSend("Fresh words");
    gate.release(created);
    expect(await screen.findByText("Fresh words")).toBeInTheDocument();
  });

  it("does not add the comment twice when the cache already holds its id", async () => {
    const created = makeComment({ id: "new1", content: "Only once" });
    const gate = deferCreate();
    const { client } = mountPanels();
    await screen.findByLabelText("Comment editor");
    commentService.getComments.mockReturnValue(new Promise(() => undefined));
    await typeAndSend("Only once");
    client.setQueryData(KEY, [created]);
    gate.release(created);
    await waitFor(() => expect(screen.getByLabelText("Comment editor")).toHaveValue(""));
    expect(screen.getAllByText("Only once")).toHaveLength(1);
    expect((client.getQueryData(KEY) as Comment[]).filter((c) => c.id === "new1")).toHaveLength(1);
  });

  it("does not throw or warn when the panel unmounts before the response", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gate = deferCreate();
    const { unmount } = mountPanels();
    await typeAndSend("Bye");
    unmount();
    gate.release(makeComment({ id: "late" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("keeps the text and shows the server error once when sending fails", async () => {
    const gate = deferCreate();
    mountPanels();
    await typeAndSend("Keep me");
    gate.fail(codedError(403, "FORBIDDEN", "Comments are locked"));
    await waitFor(() => expect(toasts().length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(toasts()).toHaveLength(1);
    expect(screen.getByLabelText("Comment editor")).toHaveValue("Keep me");
  });

  it("creates no cache entry when the cache was cleared mid-flight", async () => {
    const gate = deferCreate();
    const { client } = mountPanels();
    await screen.findByLabelText("Comment editor");
    commentService.getComments.mockReturnValue(new Promise(() => undefined));
    await typeAndSend("Gone");
    client.removeQueries({ queryKey: KEY });
    gate.release(makeComment({ id: "new1", content: "Gone" }));
    await waitFor(() => expect(screen.getByLabelText("Comment editor")).toHaveValue(""));
    expect(client.getQueryData(KEY)).toBeUndefined();
  });
});

// ---- comment drafts (ALY-135.5) ----------------------------------------------------------------------------
// The composer keeps a device copy per thread (`entity_type:entity_id`) in sessionStorage through the ALY-134 draft
// store (kind "comment"). The test setup backs both storages with one store, so this block gives sessionStorage its
// own; the store writes only while an access token exists.

describe("comment drafts (ALY-135.5: AC-05, BR-01, BR-04, D-02)", () => {
  const sessionDescriptor = Object.getOwnPropertyDescriptor(window, "sessionStorage");
  const team = encodeURIComponent(roleAuth("member").currentTeamId ?? "");
  const keyOf = (thread: string) => `allye.draft.v1:tenant-1:u1:${team}:${encodeURIComponent(thread)}:comment`;

  /** The text of the thread's comment draft in `storage`, or null. */
  function draftOf(thread: string, storage: Storage = window.sessionStorage): string | null {
    const raw = storage.getItem(keyOf(thread));
    return raw === null ? null : ((JSON.parse(raw) as { text?: string }).text ?? null);
  }

  const draftKeys = (storage: Storage): string[] =>
    Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((key): key is string => !!key?.startsWith("allye.draft.v1:"));

  /** A copy written by an earlier load of this tab (another tab id), as the draft store writes it. */
  function keepCopy(thread: string, text: string) {
    const at = Date.now() - 60_000;
    window.sessionStorage.setItem(
      keyOf(thread),
      JSON.stringify({ v: 1, text, base: null, at, exp: at + 86_400_000, tab: "earlier-load", seq: at, kind: "comment", tenant: "tenant-1", user: "u1" }),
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

  /** The task feed's comments panel alone; `open(id)` moves it to another thread without unmounting it. */
  function mountThread(entityId: string) {
    mockUseAuth.mockReturnValue({ ...roleAuth("member"), user: { id: "u1", name: "Ana" }, tenant: TENANT });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
    const tree = (id: string) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ConfirmProvider>
            <CommentsPanel entityType="task" entityId={id} showAttachments={false} />
          </ConfirmProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(tree(entityId));
    return { ...view, open: (id: string) => view.rerender(tree(id)) };
  }

  const composer = () => screen.getAllByLabelText("Comment editor")[0] as HTMLTextAreaElement;
  const settled = () => waitFor(() => expect(screen.getByRole("button", { name: "Send" })).not.toHaveAttribute("data-loading", "true"));

  beforeEach(() => {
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

  it("keeps the comment draft of the thread in sessionStorage only and restores it when the thread opens", async () => {
    const user = userEvent.setup();
    mountPanels({ withTenant: true });
    await user.type(await screen.findByLabelText("Comment editor"), "Half a thought");
    expect(draftOf("spec:s1")).toBe("Half a thought");
    expect(draftKeys(localStorage)).toEqual([]);
    cleanup();
    mountPanels({ withTenant: true });
    await screen.findByLabelText("Comment editor");
    await waitFor(() => expect(composer()).toHaveValue("Half a thought"));
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(commentService.createComment).not.toHaveBeenCalled();
  });

  it("posts a comment only through Send: typing, a pause, leaving the field and closing the thread never post", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    mountPanels({ withTenant: true });
    await user.type(await screen.findByLabelText("Comment editor"), "Not yet");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await user.tab();
    cleanup();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(commentService.createComment).not.toHaveBeenCalled();
    expect(draftOf("spec:s1")).toBe("Not yet");
  });

  it("keeps the comment draft when Send fails and clears it after Send", async () => {
    const user = userEvent.setup();
    commentService.createComment
      .mockRejectedValueOnce(codedError(500, "INTERNAL", "boom"))
      .mockResolvedValueOnce(makeComment({ id: "new1", content: "Ship it" }));
    keepCopy("spec:s1", "Ship it");
    mountPanels({ withTenant: true });
    await screen.findByLabelText("Comment editor");
    await waitFor(() => expect(composer()).toHaveValue("Ship it"));
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(commentService.createComment).toHaveBeenCalledTimes(1));
    await settled();
    expect(draftOf("spec:s1")).toBe("Ship it");
    expect(composer()).toHaveValue("Ship it");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(commentService.createComment).toHaveBeenCalledTimes(2));
    expect(commentService.createComment).toHaveBeenLastCalledWith({ entity_type: "spec", entity_id: "s1", content: "Ship it" });
    // The composer starts empty again (not from the restored copy) and the copy is gone.
    await waitFor(() => expect(composer()).toHaveValue(""));
    expect(draftOf("spec:s1")).toBeNull();
    cleanup();
    mountPanels({ withTenant: true });
    await screen.findByLabelText("Comment editor");
    expect(composer()).toHaveValue("");
  });

  it("does not store an empty comment draft and removes the copy once the composer is emptied", async () => {
    const user = userEvent.setup();
    mountPanels({ withTenant: true });
    const editor = await screen.findByLabelText("Comment editor");
    await user.type(editor, "   ");
    expect(draftKeys(window.sessionStorage)).toEqual([]);
    await user.type(editor, "Words");
    expect(draftOf("spec:s1")).toBe("   Words");
    await user.clear(editor);
    expect(draftKeys(window.sessionStorage)).toEqual([]);
    cleanup();
    // A copy kept by an earlier load of the tab goes too once the restored text is removed.
    keepCopy("spec:s1", "Earlier words");
    mountPanels({ withTenant: true });
    await screen.findByLabelText("Comment editor");
    await waitFor(() => expect(composer()).toHaveValue("Earlier words"));
    await user.clear(composer());
    expect(draftKeys(window.sessionStorage)).toEqual([]);
  });

  it("drops the comment draft when the thread is deleted and never logs it", async () => {
    const user = userEvent.setup();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    commentService.createComment.mockRejectedValue(codedError(404, "SPEC_NOT_FOUND", "Spec not found"));
    mountPanels({ withTenant: true });
    await user.type(await screen.findByLabelText("Comment editor"), "Secret words 4471");
    expect(draftOf("spec:s1")).toBe("Secret words 4471");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(commentService.createComment).toHaveBeenCalledTimes(1));
    await settled();
    await waitFor(() => expect(toasts()).toHaveLength(1));
    await waitFor(() => expect(draftOf("spec:s1")).toBeNull());
    // The text stays in the composer, selectable and copyable; nothing restores it later.
    expect(composer()).toHaveValue("Secret words 4471");
    const logged = consoleSpies.flatMap((spy) => spy.mock.calls).map((args) => args.map((arg) => String(arg)).join(" "));
    expect(logged.filter((line) => line.includes("Secret words"))).toEqual([]);
    consoleSpies.forEach((spy) => spy.mockRestore());
    cleanup();
    mountPanels({ withTenant: true });
    await screen.findByLabelText("Comment editor");
    expect(composer()).toHaveValue("");
  });

  /** The next Send stays in flight until the test settles it. */
  function deferSend() {
    let release: (value: Comment) => void = () => undefined;
    let fail: (reason: unknown) => void = () => undefined;
    commentService.createComment.mockReturnValueOnce(
      new Promise<Comment>((resolve, reject) => {
        release = resolve;
        fail = reject;
      }),
    );
    return { release: (c: Comment) => release(c), fail: (e: unknown) => fail(e) };
  }

  /** Types and sends `text`, closes the thread while the Send is in flight and opens it again. */
  async function sendThenReopen(user: ReturnType<typeof userEvent.setup>, text: string) {
    mountPanels({ withTenant: true });
    await user.type(await screen.findByLabelText("Comment editor"), text);
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(commentService.createComment).toHaveBeenCalledTimes(1));
    cleanup();
    mountPanels({ withTenant: true });
    await screen.findByLabelText("Comment editor");
    await waitFor(() => expect(composer()).toHaveValue(text));
  }

  it("a thread reopened while its Send is in flight shows it pending, never posts it twice and keeps the draft when it fails", async () => {
    const user = userEvent.setup();
    const gate = deferSend();
    await sendThenReopen(user, "In flight");
    const pending = screen.getByRole("button", { name: "Sending..." });
    expect(pending).toHaveAttribute("aria-busy", "true");
    await user.click(pending);
    composer().focus();
    await user.keyboard("{Control>}s{/Control}");
    expect(commentService.createComment).toHaveBeenCalledTimes(1);
    gate.fail(codedError(500, "INTERNAL", "boom"));
    await waitFor(() => expect(toasts()).toHaveLength(1));
    const send = await screen.findByRole("button", { name: "Send" });
    expect(send).not.toHaveAttribute("aria-busy");
    expect(composer()).toHaveValue("In flight");
    expect(draftOf("spec:s1")).toBe("In flight");
    // The text can be sent again from the reopened thread.
    commentService.createComment.mockResolvedValueOnce(makeComment({ id: "new2", content: "In flight" }));
    await user.click(send);
    await waitFor(() => expect(commentService.createComment).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(composer()).toHaveValue(""));
    expect(draftOf("spec:s1")).toBeNull();
  });

  it("a thread reopened while its Send is in flight clears the composer once that Send posted", async () => {
    const user = userEvent.setup();
    const gate = deferSend();
    await sendThenReopen(user, "Posted once");
    expect(screen.getByRole("button", { name: "Sending..." })).toHaveAttribute("aria-busy", "true");
    gate.release(makeComment({ id: "new1", content: "Posted once" }));
    await waitFor(() => expect(composer()).toHaveValue(""));
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument();
    expect(draftOf("spec:s1")).toBeNull();
    expect(commentService.createComment).toHaveBeenCalledTimes(1);
  });

  it("keeps comment drafts apart per thread", async () => {
    const user = userEvent.setup();
    const view = mountThread("t1");
    await user.type(await screen.findByLabelText("Comment editor"), "For one");
    view.open("t2");
    await waitFor(() => expect(composer()).toHaveValue(""));
    expect(draftOf("task:t2")).toBeNull();
    await user.type(composer(), "For two");
    view.open("t1");
    await waitFor(() => expect(composer()).toHaveValue("For one"));
    expect(draftOf("task:t1")).toBe("For one");
    expect(draftOf("task:t2")).toBe("For two");
    expect(draftKeys(window.sessionStorage)).toHaveLength(2);
  });

  it("writes no comment draft without the signed-in tenant, user and team", async () => {
    const user = userEvent.setup();
    mountPanels();
    await user.type(await screen.findByLabelText("Comment editor"), "Nowhere");
    expect(draftKeys(window.sessionStorage)).toEqual([]);
    expect(draftKeys(localStorage)).toEqual([]);
  });

  it("editing an existing comment keeps Save and Cancel and stores no draft", async () => {
    const user = userEvent.setup();
    commentService.getComments.mockResolvedValue([makeComment({ content: "Mine", author: { id: "u1", name: "Ana", email: "a@x" } })]);
    commentService.updateComment.mockResolvedValue(makeComment({ content: "Mine edited", author: { id: "u1", name: "Ana", email: "a@x" } }));
    mountPanels({ withTenant: true });
    await user.click(await screen.findByRole("button", { name: "Comment actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    await waitFor(() => expect(screen.getAllByLabelText("Comment editor")).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    const edit = screen.getAllByLabelText("Comment editor")[1] as HTMLTextAreaElement;
    expect(edit).toHaveValue("Mine");
    await user.type(edit, " edited");
    expect(draftKeys(window.sessionStorage)).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commentService.updateComment).toHaveBeenCalledWith("c1", { content: "Mine edited" }));
    expect(commentService.createComment).not.toHaveBeenCalled();
    expect(draftKeys(window.sessionStorage)).toEqual([]);
  });
});

describe("activity events only on the activity tab (ALY-118.8: AC-12, BR-05)", () => {
  function mountActivity() {
    return render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <ConfirmProvider>
            <ActivityPanel entityType="task" entityId="t1" />
          </ConfirmProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it("does not request activity events while the comments tab is active", async () => {
    mountActivity();
    await waitFor(() => expect(commentService.getComments).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(activityEventService.getActivityEvents).not.toHaveBeenCalled();
  });

  it("requests activity events right after switching to the changes tab", async () => {
    const user = userEvent.setup();
    mountActivity();
    await waitFor(() => expect(commentService.getComments).toHaveBeenCalled());
    expect(activityEventService.getActivityEvents).not.toHaveBeenCalled();
    await user.click(screen.getByRole("tab", { name: "Changes" }));
    await waitFor(() => expect(activityEventService.getActivityEvents).toHaveBeenCalledTimes(1));
    expect(activityEventService.getActivityEvents).toHaveBeenCalledWith(
      expect.objectContaining({ entity_type: "task", entity_id: "t1", filter: "changes" }),
    );
  });
});
