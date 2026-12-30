import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { coverageSummary } from "@/lib/projects/anchors";
import { makeSpecDetail, makeTask } from "@/test/fixtures/projects";
import type { SpecCoverage, SpecDetail, SpecVersionSummary, Task } from "@/types/projects.types";
import { ConfirmProvider } from "@v2/ui";

import { SPEC_PANEL_IDS, type SpecPanelId } from "../spec/spec-model";
import { SpecSidebar, type SpecSidebarProps } from "../spec/SpecSidebar";

// Spec sidebar card (ALY-131.2: AC-03, AC-05..AC-10, BR-03, BR-05, D-05, D-10, D-12). Real panel bodies,
// mocked services; the TipTap comment editor is replaced by a textarea.

vi.mock("@/contexts/auth.context", () => ({ useAuth: () => ({ user: { id: "u1", name: "Ana" }, permissions: [] }) }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("../group/MarkdownField", () => ({
  MarkdownField: ({ placeholder }: { placeholder?: string }) => <textarea aria-label="Comment editor" placeholder={placeholder} />,
  MarkdownText: ({ content }: { content: string }) => <p>{content}</p>,
  InlineMarkdownField: () => null,
}));

const specService = vi.hoisted(() => ({ list: vi.fn(), versions: vi.fn(), addDependency: vi.fn(), removeDependency: vi.fn() }));
const commentService = vi.hoisted(() => ({
  getComments: vi.fn(),
  createComment: vi.fn(),
  resolveComment: vi.fn(),
  unresolveComment: vi.fn(),
}));
const storageService = vi.hoisted(() => ({ listAttachments: vi.fn(), deleteAttachment: vi.fn(), uploadImage: vi.fn() }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/comment.service", () => ({ commentService }));
vi.mock("@/services/storage.service", () => ({ storageService }));

const COVERAGE: SpecCoverage = {
  covered: [{ anchor: "AC-01", text: "WHEN valid", task_keys: ["ALY-1.1"] }],
  uncovered: [{ anchor: "AC-02", text: "WHEN expired" }],
  tasks_without_refs: [],
  deprecated_refs: [],
};

const VERSIONS: SpecVersionSummary[] = [
  { version: 2, title: "T", change_note: "Second pass", created_by: { id: "u1", name: "Ana" } as never, created_at: "2026-09-02T10:00:00Z", approvals_count: 0, is_current: true },
  { version: 1, title: "T", change_note: "First", created_by: { id: "u1", name: "Ana" } as never, created_at: "2026-09-01T10:00:00Z", approvals_count: 1, is_current: false },
];

const TASKS: Task[] = [
  makeTask({ id: "t1", key: "ALY-1.1", title: "Done one", status: "done", position: 0 }),
  makeTask({ id: "t2", key: "ALY-1.2", title: "Open one", status: "todo", position: 1 }),
  makeTask({ id: "t3", key: "ALY-1.3", title: "Dropped one", status: "cancelled", position: 2 }),
];

const handlers = {
  onSelectPanel: vi.fn(),
  onClose: vi.fn(),
  onCreateTask: vi.fn(),
  onCreateTaskFor: vi.fn(),
  onOpenTask: vi.fn(),
  onView: vi.fn(),
};

function mount(panel: SpecPanelId, overrides: Partial<SpecSidebarProps> = {}, spec: Partial<SpecDetail> = {}) {
  const detail = makeSpecDetail({ id: "s1", key: "ALY-1", project_id: "p1", status: "draft", current_version: 2, ...spec });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  const props: SpecSidebarProps = {
    projectKey: "ALY",
    specKey: "ALY-1",
    spec: detail,
    tasks: TASKS,
    coverage: COVERAGE,
    summary: coverageSummary(COVERAGE),
    events: [],
    eventsLoading: false,
    approvals: [],
    participants: [],
    openComments: 0,
    panel,
    canCreateTask: true,
    canUpdate: true,
    canEditContent: true,
    ...handlers,
    ...overrides,
  };
  const ui = (p: SpecSidebarProps) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/projects/ALY/specs/ALY-1"]}>
        <ConfirmProvider>
          <div data-part="scroll" />
          <SpecSidebar {...p} />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(ui(props));
  return { ...view, props, rerenderWith: (next: Partial<SpecSidebarProps>) => view.rerender(ui({ ...props, ...next })) };
}

beforeEach(() => {
  vi.clearAllMocks();
  specService.list.mockResolvedValue([]);
  specService.versions.mockResolvedValue(VERSIONS);
  specService.addDependency.mockResolvedValue({ depends_on: [], consumers: [] });
  specService.removeDependency.mockResolvedValue({ depends_on: [], consumers: [] });
  commentService.getComments.mockResolvedValue([]);
  storageService.listAttachments.mockResolvedValue([]);
});

afterEach(() => cleanup());

const card = () => screen.getByRole("complementary", { name: "Spec sidebar" });
const header = () => within(card()).getByRole("heading", { level: 2 });

describe("card frame", () => {
  it("renders one complementary region named Spec sidebar with an h2 header", () => {
    mount("tasks");
    expect(card().tagName).toBe("ASIDE");
    expect(header()).toHaveTextContent("TASKS · 2");
    expect(SPEC_PANEL_IDS).toHaveLength(6);
  });

  it("is a sibling of the scroller, never inside it", () => {
    const { container } = mount("tasks");
    expect(card().closest("[data-part=scroll]")).toBeNull();
    expect(container.querySelector("[data-part=scroll]")).not.toBeNull();
  });

  it("swaps the body when the panel changes", async () => {
    const { rerenderWith } = mount("tasks");
    expect(screen.getByRole("list", { name: "Spec tasks" })).toBeInTheDocument();
    rerenderWith({ panel: "deps" });
    expect(await screen.findByText("Depends on")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Spec tasks" })).toBeNull();
    expect(header()).toHaveTextContent("DEPENDENCIES");
  });
});

describe("tasks panel", () => {
  it("shows the title count, the meta and the live rows", () => {
    mount("tasks");
    expect(header()).toHaveTextContent("TASKS · 2");
    expect(header()).toHaveTextContent("1/2 done");
    const list = screen.getByRole("list", { name: "Spec tasks" });
    expect(within(list).getAllByRole("link")).toHaveLength(2);
    expect(screen.getByRole("progressbar", { name: "Tasks done progress" })).toHaveAttribute("aria-valuenow", "50");
  });

  it("opens a task through the task param link", () => {
    mount("tasks");
    expect(screen.getByRole("link", { name: /ALY-1\.2/ })).toHaveAttribute("href", expect.stringContaining("task=ALY-1.2"));
  });

  it("offers New task only with the create gate", async () => {
    const user = userEvent.setup();
    const { unmount } = mount("tasks");
    await user.click(screen.getByRole("button", { name: "New task" }));
    expect(handlers.onCreateTask).toHaveBeenCalledTimes(1);
    unmount();
    mount("tasks", { canCreateTask: false });
    expect(screen.queryByRole("button", { name: "New task" })).toBeNull();
  });

  it("reveals cancelled tasks with the toggle", async () => {
    const user = userEvent.setup();
    mount("tasks");
    await user.click(screen.getByRole("button", { name: "Cancelled" }));
    expect(screen.getByRole("link", { name: /ALY-1\.3/ })).toBeInTheDocument();
  });
});

describe("deps panel", () => {
  const deps = {
    depends_on: [{ id: "d1", key: "ALY-7", title: "Base spec", status: "approved" as const }],
    consumers: [{ id: "d2", key: "ALY-9", title: "Later spec", status: "draft" as const }],
  };

  it("shows depends on, consumed by and the coverage", async () => {
    mount("deps", {}, { dependencies: deps });
    const dependsOn = screen.getByRole("list", { name: "Depends on" });
    expect(within(dependsOn).getByText("ALY-7")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Consumed by" })).getByText("Later spec")).toBeInTheDocument();
    expect(await screen.findByText(/1\/2 acceptance criteria covered/)).toBeInTheDocument();
    expect(header()).toHaveTextContent("DEPENDENCIES");
    expect(header()).toHaveTextContent("coverage 1/2");
  });

  it("allows add and remove only with the update gate", async () => {
    const user = userEvent.setup();
    const { unmount } = mount("deps", {}, { dependencies: deps });
    expect(screen.getByRole("button", { name: "Add dependency" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove dependency on ALY-7" }));
    await waitFor(() => expect(specService.removeDependency).toHaveBeenCalled());
    unmount();
    mount("deps", { canUpdate: false }, { dependencies: deps });
    expect(screen.queryByRole("button", { name: "Add dependency" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove dependency on ALY-7" })).toBeNull();
  });

  it("creates a task for an uncovered criterion only with the create gate", async () => {
    const user = userEvent.setup();
    const { unmount } = mount("deps");
    await user.click(await screen.findByRole("button", { name: /Task for AC-02/ }));
    expect(handlers.onCreateTaskFor).toHaveBeenCalledWith("AC-02");
    unmount();
    mount("deps", { canCreateTask: false });
    await screen.findByText(/1\/2 acceptance criteria covered/);
    expect(screen.queryByRole("button", { name: /Task for AC-02/ })).toBeNull();
  });
});

describe("approvals panel", () => {
  it("shows approvals followed by a Participants section", () => {
    mount("approvals", {
      approvals: [
        { id: "a1", user: { id: "u2", name: "Bento" }, version: 2, is_current_version: true, comment: "Good", source: "web", self_approval: false, created_at: "2026-09-02T10:00:00Z" } as never,
      ],
      participants: [{ id: "u2", name: "Bento", roles: ["Approver"] }],
    });
    expect(header()).toHaveTextContent("APPROVALS · 0");
    expect(within(screen.getByRole("list", { name: "Current approvals" })).getByText("Bento")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Participants" })).toBeInTheDocument();
    const participants = screen.getByRole("list", { name: "Participants" });
    expect(within(participants).getByText("Approver")).toBeInTheDocument();
  });

  it("shows the empty states when nobody approved", () => {
    mount("approvals");
    expect(screen.getByText("No approvals on v2")).toBeInTheDocument();
    expect(screen.getByText("No participants")).toBeInTheDocument();
  });
});

describe("activity panel", () => {
  it("shows the grouped change events with the count in the title", () => {
    mount("activity", {
      events: [
        {
          id: "e1",
          entity_type: "spec",
          entity_id: "s1",
          user_id: "u1",
          event_type: "title_changed",
          batch_id: null,
          field: "title",
          old_value: "A",
          new_value: "B",
          metadata: null,
          created_at: "2026-09-02T10:00:00Z",
          user: { id: "u1", name: "Ana" },
        } as never,
      ],
    });
    expect(header()).toHaveTextContent("ACTIVITY · 1");
    expect(screen.getByText(/changed the title/)).toBeInTheDocument();
  });
});

describe("comments panel", () => {
  it("shows the composer and the open count in the title", async () => {
    mount("comments", { openComments: 3 });
    expect(header()).toHaveTextContent("COMMENTS · 3");
    expect(await screen.findByLabelText("Comment editor")).toBeInTheDocument();
  });

  it("offers Resolve only with the update gate", async () => {
    commentService.getComments.mockResolvedValue([
      {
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
      },
    ]);
    const { unmount } = mount("comments");
    expect(await screen.findByRole("button", { name: "Resolve" })).toBeInTheDocument();
    unmount();
    mount("comments", { canUpdate: false });
    await screen.findByText("First thought");
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
  });
});

describe("history panel", () => {
  it("shows the dense versions list with the version meta", async () => {
    const user = userEvent.setup();
    mount("history");
    expect(header()).toHaveTextContent("HISTORY");
    expect(header()).toHaveTextContent("v2");
    const list = await screen.findByRole("list", { name: "Versions" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "View v1" }));
    expect(handlers.onView).toHaveBeenCalledWith(1);
  });

  it("hands the sorted pair to onCompare instead of an inline diff", async () => {
    const user = userEvent.setup();
    const onCompare = vi.fn();
    mount("history", { onCompare });
    await user.click(await screen.findByRole("checkbox", { name: "Select v2" }));
    await user.click(screen.getByRole("checkbox", { name: "Select v1" }));
    await user.click(screen.getByRole("button", { name: "Compare" }));
    expect(onCompare).toHaveBeenCalledWith(1, 2);
    expect(screen.queryByRole("status", { name: "Loading diff" })).toBeNull();
  });

  it("offers Revert only with the content edit gate and never on the current version", async () => {
    const { unmount } = mount("history");
    await screen.findByRole("list", { name: "Versions" });
    expect(screen.getByRole("button", { name: "Revert to v1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revert to v2" })).toBeNull();
    unmount();
    mount("history", { canEditContent: false });
    await screen.findByRole("list", { name: "Versions" });
    expect(screen.queryByRole("button", { name: "Revert to v1" })).toBeNull();
  });
});
