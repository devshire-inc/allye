import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLocalDraftsForTests, makeDraftMirror } from "@/lib/local-drafts";
import { makeSpecDetail, makeTask } from "@/test/fixtures/projects";
import type { SpecDetail } from "@/types/projects.types";
import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider, Toaster } from "@v2/ui";

import SpecScreenDefault, { SpecScreen } from "../SpecScreen";
import { codedError, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Spec screen (ALY-72.5: AC-04, AC-12, AC-16, BR-04, D-02). Real hooks, mocked services; jsdom never loads TipTap, so the editor module of
// the Document pattern is replaced by a viewer that renders the anchors policy and a textarea editor.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({
  useSearchMembers: () => ({ users: [{ id: "u2", name: "Bento", email: "b@x" }] }),
  useTeamMembers: () => ({ members: [{ id: "u2", name: "Bento", email: "b@x" }] }),
}));
vi.mock("../task/TaskDrawer", () => ({
  TaskDrawer: ({ taskKey, canUpdate }: { taskKey: string; canUpdate?: boolean }) => (
    <div data-testid="task-drawer" data-can-update={String(!!canUpdate)}>
      {taskKey}
    </div>
  ),
}));
vi.mock("@v2/patterns/document/editor-module", () => ({
  documentEditorExtensions: () => [],
  EDITOR_CHUNK_MARKER: "mock-chunk",
  MarkdownViewer: ({ content, anchors }: { content: string; anchors?: {
    hrefFor?: (id: string) => string;
    deprecated?: Set<string>;
    resolved?: Set<string>;
    onAnchorClick?: (id: string, el: HTMLElement) => void;
    onAnchorHover?: (id: string | null, el: HTMLElement | null) => void;
  } }) => (
    <div data-testid="viewer">
      <pre>{content}</pre>
      {[...content.matchAll(/\[([A-Z]+-\d+)\]/g)].map((m) => (
        <span key={m[1]} data-anchor={m[1]}>
          <a
            href={anchors?.hrefFor?.(m[1])}
            onClick={(e) => {
              e.preventDefault();
              anchors?.onAnchorClick?.(m[1], e.currentTarget);
            }}
          >
            {m[1]}
          </a>
          {anchors?.deprecated?.has(m[1]) ? <em>deprecated</em> : null}
          {anchors?.resolved?.has(m[1]) ? <em>resolved</em> : null}
        </span>
      ))}
    </div>
  ),
  Editor: ({ value: content, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <div contentEditable suppressContentEditableWarning>
      <textarea aria-label="Spec content" defaultValue={content} onChange={(e) => onChange?.(e.target.value)} />
    </div>
  ),
}));

const specService = vi.hoisted(() => ({
  get: vi.fn(),
  anchors: vi.fn(),
  coverage: vi.fn(),
  update: vi.fn(),
  versions: vi.fn(),
  version: vi.fn(),
  diff: vi.fn(),
  revert: vi.fn(),
  addReviewers: vi.fn(),
  removeReviewer: vi.fn(),
}));
const projectService = vi.hoisted(() => ({ get: vi.fn() }));
const taskService = vi.hoisted(() => ({ list: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
const commentService = vi.hoisted(() => ({ getComments: vi.fn() }));
const activityEventService = vi.hoisted(() => ({ getActivityEvents: vi.fn() }));
const kbService = vi.hoisted(() => ({ specPages: vi.fn() }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/comment.service", () => ({ commentService }));
vi.mock("@/services/kb.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/kb.service")>()),
  kbService,
}));
vi.mock("@/services/activity-event.service", () => ({ activityEventService }));

const CONTENT = "## Acceptance criteria\n\n- [AC-01] WHEN valid THE SYSTEM SHALL sign in.\n- [AC-02] WHEN expired THE SYSTEM SHALL fail.\n- [Q-01] (resolved) Which provider?\n";

function Where() {
  const { pathname, search, hash } = useLocation();
  return <output data-testid="where">{`${pathname}${search}${hash}`}</output>;
}

let lastClient: QueryClient;

function GoTo({ to }: { to: string }) {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(to)}>
      go {to}
    </button>
  );
}

function renderSpec(path = "/projects/ALY/specs/ALY-1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  lastClient = client;
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Toaster />
          <Routes>
            <Route path="/projects/:projectKey/specs/:specKey" element={<SpecScreen />} />
          </Routes>
          <Where />
          <GoTo to="/projects/ALY/specs/ALY-2" />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function signIn(role: MatrixRole = "member") {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" }, tenant: { id: "t1" } });
}

function withSpec(overrides: Partial<SpecDetail> = {}) {
  const spec = makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", content: CONTENT, title: "Login with magic link", ...overrides });
  specService.get.mockResolvedValue(spec);
  return spec;
}

const heading = () => screen.findByRole("heading", { name: /Login with magic link/ });
const toolbar = () => screen.getByRole("toolbar", { name: "Spec sections" });

// ALY-139: the editor is always there for an editor; no Edit button to press.
async function startEditing() {
  await heading();
  return screen.findByLabelText("Spec content");
}

/** A fresh device: no stored drafts (a test that renders the same spec twice must not meet its own draft). */
function resetDevice() {
  localStorage.clear();
  resetLocalDraftsForTests();
  localStorage.setItem("access_token", "token");
}

beforeEach(() => {
  vi.clearAllMocks();
  resetDevice();
  setViewport(true);
  signIn();
  projectService.get.mockResolvedValue(makeProject());
  specService.anchors.mockResolvedValue([
    { anchor: "AC-01", kind: "AC", text: "WHEN valid", deprecated: false, version: 1, referenced_by: ["ALY-1.1"] },
    { anchor: "AC-02", kind: "AC", text: "WHEN expired", deprecated: true, version: 1, referenced_by: [] },
  ]);
  specService.coverage.mockResolvedValue({
    covered: [{ anchor: "AC-01", text: "valid", task_keys: ["ALY-1.1"] }],
    uncovered: [{ anchor: "AC-02", text: "WHEN expired" }],
    tasks_without_refs: [],
    deprecated_refs: [],
  });
  taskService.list.mockResolvedValue([makeTask({ key: "ALY-1.1", title: "Create endpoint", status: "in_progress" })]);
  epicService.list.mockResolvedValue([]);
  commentService.getComments.mockResolvedValue([]);
  activityEventService.getActivityEvents.mockResolvedValue([]);
  specService.versions.mockResolvedValue([]);
  kbService.specPages.mockReset();
  kbService.specPages.mockResolvedValue({ spec_id: "s1", items: [], next_cursor: null });
  specService.update.mockImplementation(async (_k: string, dto: { content?: string }) => makeSpecDetail({ key: "ALY-1", content: dto.content ?? CONTENT }));
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  restoreViewport();
  delete (window as { electronAPI?: unknown }).electronAPI;
});

describe("SpecScreen", () => {

  it("redirects a legacy key to the canonical spec URL keeping the anchor", async () => {
    withSpec();
    renderSpec("/projects/ALY/specs/TEMA-5#AC-01");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/specs/ALY-1#AC-01"));
  });

  it("breadcrumb shows project, epic and spec", async () => {
    withSpec({ epic: { id: "e1", key: "ALY-E1", title: "Shell" } });
    renderSpec();
    await heading();
    const nav = screen.getByRole("navigation", { name: "Spec location" });
    expect(within(nav).getByRole("link", { name: "Allye" })).toHaveAttribute("href", "/projects/ALY/overview");
    expect(within(nav).getByRole("link", { name: "ALY-E1" })).toHaveAttribute("href", "/projects/ALY/epics/ALY-E1");
    expect(within(nav).getByText("ALY-1")).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: "Allye" })).toHaveClass("truncate", "min-w-ay-0");
    for (const chip of [within(nav).getByRole("link", { name: "ALY-E1" }), within(nav).getByText("ALY-1")]) {
      expect(chip).toHaveClass("shrink-0", "whitespace-nowrap");
      expect(chip).not.toHaveClass("truncate");
    }
  });

  it("renders the header with its properties and the coverage badge", async () => {
    withSpec({ status: "draft", priority: "high", type: "technical", tags: ["auth"], owner: { id: "u1", name: "Ana" } });
    renderSpec();
    await heading();
    const group = screen.getByRole("group", { name: "Properties" });
    expect(within(group).getByRole("button", { name: "Priority: High" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Type: Technical" })).toBeInTheDocument();
    expect(within(group).getByText("Draft")).toBeInTheDocument();
    expect(await within(group).findByText("AC 1/2")).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Owner: Ana" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Tags: #auth" })).toBeInTheDocument();
  });

  it("edits title, owner, apps, tags and reviewers when permitted", async () => {
    withSpec({ status: "draft" });
    renderSpec();
    await heading();
    await userEvent.click(screen.getByRole("button", { name: /^Owner:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Bento" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", { owner_id: "u2" }));

    await userEvent.click(screen.getByRole("button", { name: /^Apps:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "allye-app" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", { app_ids: ["a1"] }));

    await userEvent.click(screen.getByRole("button", { name: /^Tags:/ }));
    await userEvent.type(await screen.findByRole("textbox", { name: "Tags" }), "a, b");
    await userEvent.click(screen.getByRole("button", { name: "Save tags" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", { tags: ["a", "b"] }));

    await userEvent.click(screen.getByRole("button", { name: /^Reviewers:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Bento" }));
    await waitFor(() => expect(specService.addReviewers).toHaveBeenCalledWith("ALY-1", ["u2"]));

    // The title edit goes through the Save flow.
    const title = screen.getByRole("textbox", { name: "Spec title" });
    await userEvent.type(title, "!");
    await userEvent.click(await screen.findByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() =>
      expect(specService.update).toHaveBeenCalledWith("ALY-1", { base_version: 1, title: "Login with magic link!" }),
    );
  });

  it("renders the content with anchors, deprecated marks and clarification highlight", async () => {
    signIn("viewer"); // the anchors policy is the viewer's: editors read them through Preview with anchors
    withSpec();
    renderSpec();
    const viewer = await screen.findByTestId("viewer");
    await waitFor(() => expect(within(viewer).getByRole("link", { name: "AC-01" })).toHaveAttribute("href", "#AC-01"));
    expect(within(viewer).getAllByText("deprecated")).toHaveLength(1);
    expect(within(viewer).getAllByText("resolved")).toHaveLength(1);
  });

  it("an anchor card lists referencing tasks and click updates the URL", async () => {
    signIn("viewer"); // the anchors policy is the viewer's: editors read them through Preview with anchors
    withSpec();
    renderSpec();
    const link = await within(await screen.findByTestId("viewer")).findByRole("link", { name: "AC-01" });
    await userEvent.click(link);
    const card = await screen.findByLabelText("Anchor AC-01");
    expect(await within(card).findByText("Create endpoint")).toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent("#AC-01");
  });

  it("scrolls to the anchor in the hash and in the anchor param", async () => {
    signIn("viewer"); // the anchors policy is the viewer's: editors read them through Preview with anchors
    withSpec();
    renderSpec("/projects/ALY/specs/ALY-1#AC-02");
    await waitFor(() => expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalled());
    cleanup();
    vi.mocked(window.HTMLElement.prototype.scrollIntoView).mockClear();
    (window as { electronAPI?: unknown }).electronAPI = {};
    renderSpec("/projects/ALY/specs/ALY-1?anchor=AC-01");
    await waitFor(() => expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalled());
    expect(await screen.findByTestId("viewer")).toBeInTheDocument();
  });

  it("edit param only moves the caret into the editor and is cleared", async () => {
    withSpec();
    renderSpec("/projects/ALY/specs/ALY-1?edit=1");
    expect(await screen.findByLabelText("Spec content")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("where")).not.toHaveTextContent("edit=1"));
    await waitFor(() => expect(document.activeElement).toHaveAttribute("contenteditable", "true"));
    // Focus only: nothing is dirty and nothing was sent.
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    expect(specService.update).not.toHaveBeenCalled();
  });

  it("editor inserts the next anchor and marks a question resolved", async () => {
    withSpec({ content: `${CONTENT}- [Q-02] Open one?\n` });
    renderSpec();
    await startEditing();
    expect(screen.getByLabelText("Open items")).toHaveTextContent("1 open item");
    await userEvent.click(screen.getByRole("button", { name: "Insert anchor" }));
    expect(await screen.findByRole("menuitem", { name: /Insert AC-03/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitem", { name: /Mark Q-02 resolved/ }));
    await waitFor(() => expect(screen.getByLabelText("Open items")).toHaveTextContent("0 open items"));
    await userEvent.click(screen.getByRole("button", { name: "Insert anchor" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Insert AC-03/ }));
    expect(((await screen.findByLabelText("Spec content")) as HTMLTextAreaElement).value).toContain("[AC-03]");
  });

  it("editor requires a change note in progress and skips no-op saves", async () => {
    withSpec({ status: "in_progress", current_version: 4 });
    renderSpec();
    const field = await startEditing();
    // No change: Save is disabled, so nothing is ever sent.
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    await userEvent.type(field, " more");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    expect(await within(dialog).findByText("A change note is required")).toBeInTheDocument();
    expect(specService.update).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText(/Change note/), "clarify");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() =>
      expect(specService.update).toHaveBeenCalledWith("ALY-1", { base_version: 4, content: expect.stringContaining("more"), change_note: "clarify" }),
    );
  });

  it("editor warns about approval invalidation per status", async () => {
    withSpec({ status: "in_review", approvals_on_current: 2 });
    renderSpec();
    const field = await startEditing();
    await userEvent.type(field, "x");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    expect(await screen.findByText("Publishing creates a new version and invalidates 2 approvals.")).toBeInTheDocument();
    cleanup();
    resetDevice();
    withSpec({ status: "approved" });
    renderSpec();
    await userEvent.type(await startEditing(), "x");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    expect(await screen.findByText(/invalidates the approvals and moves the spec back to In review/)).toBeInTheDocument();
    cleanup();
    resetDevice();
    withSpec({ status: "in_progress" });
    renderSpec();
    await userEvent.type(await startEditing(), "x");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    expect(await screen.findByText(/Amendment: a change note is required/)).toBeInTheDocument();
  });

  const dockNames = () => within(toolbar()).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent);
  const sidebar = () => screen.queryByRole("complementary", { name: "Spec sidebar" });
  const pane = () => document.querySelector<HTMLElement>('[data-part="spec-document-pane"]');
  const PADDING = /(^|\s)(\w+:)?p[rxe]?-/;
  const eventBase = { entity_type: "spec", entity_id: "s1", user_id: "u1", field: null, old_value: "a", new_value: "b", metadata: null, user: { id: "u1", name: "Ana", email: "" } };

  it("dock shows the six sections in order with counts and Tasks pressed", async () => {
    withSpec({ approvals_on_current: 1, current_version: 3, dependencies: { depends_on: [{ id: "s9", key: "ALY-9", title: "Other", status: "done" }], consumers: [{ id: "s8", key: "ALY-8", title: "Consumer", status: "draft" }] } as never });
    activityEventService.getActivityEvents.mockResolvedValue([{ ...eventBase, id: "e1", event_type: "title_changed", batch_id: null, created_at: "2026-09-01T10:00:00Z" }]);
    renderSpec();
    await heading();
    await waitFor(() => expect(dockNames()).toEqual(["Tasks 1", "Deps 2", "Approvals 1", "Activity 1", "Comments 0", "History v3"]));
    expect(within(toolbar()).getByRole("button", { name: "Tasks 1" })).toHaveAttribute("aria-pressed", "true");
    expect(within(toolbar()).getByRole("button", { name: "Deps 2" })).toHaveAttribute("aria-pressed", "false");
  });

  it("a cancelled task is excluded from the Tasks count and a done one counts", async () => {
    withSpec();
    taskService.list.mockResolvedValue([
      makeTask({ id: "t1", key: "ALY-1.1", title: "Open one", status: "todo" }),
      makeTask({ id: "t2", key: "ALY-1.2", title: "Done one", status: "done" }),
      makeTask({ id: "t3", key: "ALY-1.3", title: "Dropped one", status: "cancelled" }),
    ]);
    renderSpec();
    await heading();
    expect(await within(toolbar()).findByRole("button", { name: "Tasks 2" })).toBeInTheDocument();
    await waitFor(() => expect(within(toolbar()).getByRole("button", { name: "Tasks 2" })).toBeInTheDocument());
  });

  it("the Spec sidebar card shows Tasks by default and swaps on a tab click", async () => {
    withSpec();
    renderSpec();
    await heading();
    const card = await screen.findByRole("complementary", { name: "Spec sidebar" });
    await waitFor(() => expect(within(card).getByRole("heading", { level: 2 })).toHaveTextContent(/^TASKS · 1/));
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^Approvals/ }));
    await waitFor(() => expect(within(screen.getByRole("complementary", { name: "Spec sidebar" })).getByRole("heading", { level: 2 })).toHaveTextContent(/^APPROVALS · 0/));
    expect(within(toolbar()).getByRole("button", { name: /^Approvals/ })).toHaveAttribute("aria-pressed", "true");
    expect(within(toolbar()).getByRole("button", { name: /^Tasks/ })).toHaveAttribute("aria-pressed", "false");
  });

  it("Escape from the document keeps the draft and asks nothing (no edit mode to cancel)", async () => {
    withSpec();
    renderSpec();
    const field = await startEditing();
    await userEvent.type(field, " more");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Spec content")).toHaveValue(`${CONTENT} more`);
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeEnabled();
  });

  it("Cmd or Ctrl+S inside the card saves", async () => {
    withSpec();
    renderSpec();
    const field = await startEditing();
    await userEvent.type(field, " more");
    const card = await screen.findByRole("complementary", { name: "Spec sidebar" });
    await waitFor(() => expect(within(card).getAllByRole("button").length).toBeGreaterThan(0));
    within(card).getAllByRole("button")[0].focus();
    await userEvent.keyboard("{Control>}s{/Control}");
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", { base_version: 1, content: expect.stringContaining("more") }));
  });

  async function openHistoryWhileEditing() {
    withSpec({ current_version: 2 });
    specService.versions.mockResolvedValue(versions);
    specService.version.mockResolvedValue({ version: 1, title: "Old title", content: "old body", created_at: "2026-09-01T10:00:00Z" });
    renderSpec();
    const field = await startEditing();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^History/ }));
    return field;
  }

  it("View while editing a dirty draft asks to discard and a decline keeps editing", async () => {
    const field = await openHistoryWhileEditing();
    await userEvent.type(field, " more");
    await userEvent.click(await screen.findByRole("button", { name: "View v1" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByLabelText("Spec content")).toBeInTheDocument();
    expect(screen.queryByText("Viewing v1")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "View v1" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("Viewing v1")).toBeInTheDocument();
    expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
  });

  const kbPage = { id: "k1", short_id: "abcdefghij", url_path: "/kb/_company/runbook-abcdefghij", space_kind: "company", title: "Runbook", updated_at: "" };

  it("the document footer lists the KB pages that mention the spec", async () => {
    kbService.specPages.mockResolvedValue({ spec_id: "s1", items: [kbPage], next_cursor: null });
    withSpec();
    renderSpec();
    await heading();
    const region = await screen.findByRole("region", { name: "Knowledge base pages" });
    expect(within(region).getByRole("link", { name: "Runbook" })).toHaveAttribute("href", expect.stringContaining("runbook-abcdefghij"));
    expect(sidebar()).not.toContainElement(region);
    expect(pane()).toContainElement(region);
  });

  it("the document footer hides the KB pages on 403 with no alert", async () => {
    kbService.specPages.mockRejectedValue(codedError(403, "KB_FORBIDDEN", "No KB access"));
    withSpec();
    renderSpec();
    await heading();
    await waitFor(() => expect(kbService.specPages).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("region", { name: "Knowledge base pages" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("approvals panel shows author, source and previous versions", async () => {
    withSpec({
      current_version: 2,
      approvals: [
        { id: "a1", user: { id: "u1", name: "Ana" }, version: 2, is_current_version: true, comment: "LGTM", source: "mcp", self_approval: true, created_at: "2026-09-01T10:00:00Z" },
        { id: "a0", user: { id: "u2", name: "Bento" }, version: 1, is_current_version: false, comment: null, source: "web", self_approval: false, created_at: "2026-08-01T10:00:00Z" },
      ],
    });
    renderSpec();
    await heading();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^Approvals/ }));
    const list = await screen.findByRole("list", { name: "Current approvals" });
    expect(within(list).getByText("Approved by author")).toBeInTheDocument();
    expect(within(list).getByText("MCP")).toBeInTheDocument();
    expect(within(list).getByText("LGTM")).toBeInTheDocument();
    expect(screen.getByText(/v1 · 1 approval · Invalidated by v2/)).toBeInTheDocument();
  });

  it("activity panel groups change events", async () => {
    withSpec();
    const base = { entity_type: "spec", entity_id: "s1", user_id: "u1", field: null, old_value: null, new_value: null, metadata: null, user: { id: "u1", name: "Ana", email: "" } };
    activityEventService.getActivityEvents.mockResolvedValue([
      { ...base, id: "1", event_type: "version_created", batch_id: "b1", created_at: "2026-09-01T10:00:00Z" },
      { ...base, id: "2", event_type: "tags_changed", batch_id: "b1", created_at: "2026-09-01T10:00:00Z" },
      { ...base, id: "3", event_type: "reviewer_added", batch_id: null, created_at: "2026-09-02T10:00:00Z" },
    ]);
    renderSpec();
    await heading();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^Activity/ }));
    expect(await screen.findByText("made 2 changes")).toBeInTheDocument();
    expect(screen.getByText("added a reviewer")).toBeInTheDocument();
  });

  it("approvals panel lists everyone involved as participants", async () => {
    withSpec({ owner: { id: "u1", name: "Ana" }, reviewers: [{ id: "u2", name: "Bento" }] });
    renderSpec();
    await heading();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^Approvals/ }));
    const list = await screen.findByRole("list", { name: "Participants" });
    expect(within(list).getByText("Ana")).toBeInTheDocument();
    expect(within(list).getByText("Reviewer")).toBeInTheDocument();
  });

  const versions = [
    { version: 2, title: "T", change_note: "second", created_by: { id: "u1", name: "Ana" }, created_at: "2026-09-02T10:00:00Z", approvals_count: 0, is_current: true },
    { version: 1, title: "T", change_note: null, created_by: { id: "u1", name: "Ana" }, created_at: "2026-09-01T10:00:00Z", approvals_count: 1, is_current: false },
  ];

  const DIFF = {
    from: 1,
    to: 2,
    title_changed: false,
    stats: { additions: 1, deletions: 1 },
    hunks: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: [{ type: "del", text: "old line" }, { type: "add", text: "new line" }] }],
  };

  async function openHistory() {
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^History/ }));
    return screen.findByLabelText("Select v1");
  }

  async function compareV1V2() {
    await userEvent.click(await openHistory());
    await userEvent.click(screen.getByLabelText("Select v2"));
    await userEvent.click(screen.getByRole("button", { name: "Compare" }));
  }

  const comparison = () => screen.queryByRole("region", { name: "Version comparison" });

  it("history compares two versions with the structured diff", async () => {
    withSpec({ current_version: 2 });
    specService.versions.mockResolvedValue(versions);
    specService.diff.mockResolvedValue(DIFF);
    renderSpec();
    await heading();
    await compareV1V2();
    expect(await screen.findByText("new line")).toBeInTheDocument();
    expect(screen.getByText("old line")).toBeInTheDocument();
    expect(specService.diff).toHaveBeenCalledWith("ALY-1", 1, 2);
    const strip = comparison()!;
    expect(within(strip).getByText("Comparing v1 → v2")).toBeInTheDocument();
    expect(sidebar()).not.toContainElement(strip);
    expect(pane()).toContainElement(strip);
    expect(within(sidebar()!).queryByText("new line")).not.toBeInTheDocument();
  });

  it("history reverts to a version with a change note", async () => {
    withSpec({ current_version: 2, status: "in_progress" });
    specService.versions.mockResolvedValue(versions);
    specService.revert.mockResolvedValue(makeSpecDetail({ key: "ALY-1", current_version: 3 }));
    renderSpec();
    await heading();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^History/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Revert to v1" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/This is an amendment/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
    await waitFor(() => expect(specService.revert).toHaveBeenCalledWith("ALY-1", 1, "Revert to v1"));
  });

  it("empty content shows Start writing", async () => {
    withSpec({ content: "" });
    renderSpec();
    expect(await screen.findByText("This spec has no content yet.")).toBeInTheDocument();
    // The editor is already there under the notice; the button only puts the caret in it.
    expect(await screen.findByLabelText("Spec content")).toBeInTheDocument();
    expect(document.activeElement).not.toHaveAttribute("contenteditable", "true");
    await userEvent.click(screen.getByRole("button", { name: "Start writing" }));
    await waitFor(() => expect(document.activeElement).toHaveAttribute("contenteditable", "true"));
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
  });

  it("shows the loading and not-found states", async () => {
    specService.get.mockReturnValue(new Promise(() => undefined));
    renderSpec();
    expect(await screen.findByRole("status", { name: "Loading spec" })).toBeInTheDocument();
    cleanup();
    specService.get.mockResolvedValue(null);
    renderSpec();
    expect(await screen.findByText("Spec not found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to specs" })).toHaveAttribute("href", "/projects/ALY/specs");
  });

  it("shows the no-access state without projects:select", async () => {
    mockUseAuth.mockReturnValue({ ...roleAuth("viewer"), permissions: [], user: { id: "u1" } });
    renderSpec();
    expect(await screen.findByText("You don't have access to Projects.")).toBeInTheDocument();
    expect(specService.get).not.toHaveBeenCalled();
  });

  it("opens the task drawer from the task param", async () => {
    withSpec();
    renderSpec("/projects/ALY/specs/ALY-1?task=ALY-1.1");
    expect(await screen.findByTestId("task-drawer")).toHaveTextContent("ALY-1.1");
  });

  it("passes the task update gate to the drawer", async () => {
    signIn("viewer");
    withSpec();
    renderSpec("/projects/ALY/specs/ALY-1?task=ALY-1.1");
    expect(await screen.findByTestId("task-drawer")).toHaveAttribute("data-can-update", "false");
    cleanup();
    signIn("member");
    renderSpec("/projects/ALY/specs/ALY-1?task=ALY-1.1");
    expect(await screen.findByTestId("task-drawer")).toHaveAttribute("data-can-update", "true");
  });

  it("is read-only without update and for done and cancelled specs", async () => {
    signIn("viewer");
    withSpec({ status: "draft" });
    renderSpec();
    await heading();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
    expect(screen.getByTestId("viewer")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Spec title" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Owner:/ })).not.toBeInTheDocument();
    cleanup();
    signIn("member");
    withSpec({ status: "done", current_version: 2 });
    specService.versions.mockResolvedValue(versions);
    renderSpec();
    await heading();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish version…" })).not.toBeInTheDocument();
    expect(screen.getByTestId("viewer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Priority:/ })).not.toBeInTheDocument();
    // Reviewers are links: still editable on a done spec (spec.update).
    expect(screen.getByRole("button", { name: /^Reviewers:/ })).toBeInTheDocument();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^History/ }));
    await screen.findByLabelText("Select v1");
    expect(screen.queryByRole("button", { name: /^Revert to/ })).not.toBeInTheDocument();
  });

  it("phone shows section pills with the same sections", async () => {
    setViewport(false);
    withSpec();
    renderSpec();
    await heading();
    const pills = screen.getByRole("tablist", { name: "Spec sections" });
    for (const label of ["Content", "Approvals", "Activity", "Participants", "History", "Tasks and panels"]) {
      expect(within(pills).getByRole("tab", { name: new RegExp(`^${label}`) })).toBeInTheDocument();
    }
    expect(screen.queryByRole("toolbar", { name: "Spec sections" })).not.toBeInTheDocument();
    expect(pills.parentElement?.parentElement).toHaveClass("overflow-x-auto", "hide-scrollbar");
  });

  // ---- errors (AC-16): a coded API error, its message on screen --------------------------------------

  it("a rejected spec load shows the mapped 404 and 403 copy with the server detail", async () => {
    specService.get.mockRejectedValue(codedError(404, "SPEC_NOT_FOUND", "No spec ALY-1 in this tenant"));
    renderSpec();
    expect(await screen.findByText(/spec/i, { selector: "p, h2, h3, div" })).toBeInTheDocument();
    expect(await screen.findByText(/No spec ALY-1 in this tenant/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    cleanup();
    specService.get.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:select"));
    renderSpec();
    expect(await screen.findByText(/Missing projects:select/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  async function failingSave(code: string, message: string, details?: unknown, status = 409) {
    withSpec({ status: "in_progress" });
    specService.update.mockRejectedValue(codedError(status, code, message, details));
    renderSpec();
    const field = await startEditing();
    await userEvent.type(field, " more");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/Change note/), "note");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    return dialog;
  }

  it("a version conflict shows the mapped message in the editor", async () => {
    const dialog = await failingSave("SPEC_VERSION_CONFLICT", "Version 3 expected");
    expect(await within(dialog).findByText("Someone else changed this spec while you were editing.")).toBeInTheDocument();
    expect(within(dialog).getByText(/Version 3 expected/)).toBeInTheDocument();
  });

  it("a missing change note shows the field message", async () => {
    const dialog = await failingSave("SPEC_CHANGE_NOTE_REQUIRED", "change_note required", undefined, 422);
    expect(await within(dialog).findByText("A change note is required while the spec is in progress.")).toBeInTheDocument();
  });

  it("duplicate anchors list the repeated ids", async () => {
    const dialog = await failingSave("SPEC_DUPLICATE_ANCHOR", "Duplicate anchors: AC-01, BR-02", { anchors: ["AC-01", "BR-02"] }, 422);
    expect(await within(dialog).findByText(/AC-01, BR-02/)).toBeInTheDocument();
  });

  it("a read-only rejection shows the mapped message", async () => {
    const dialog = await failingSave("SPEC_READ_ONLY", "spec is done");
    expect(await within(dialog).findByText("Done and cancelled specs are read-only.")).toBeInTheDocument();
  });

  it("a revert without a note shows the message in the dialog", async () => {
    withSpec({ current_version: 2, status: "in_progress" });
    specService.versions.mockResolvedValue(versions);
    specService.revert.mockRejectedValue(codedError(422, "SPEC_CHANGE_NOTE_REQUIRED", "change_note required"));
    renderSpec();
    await heading();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^History/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Revert to v1" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Revert" }));
    expect(await within(dialog).findByText("A change note is required while the spec is in progress.")).toBeInTheDocument();
  });

  it("history shows the diff and versions failure states", async () => {
    withSpec({ current_version: 2 });
    specService.versions.mockResolvedValueOnce(versions);
    specService.diff.mockRejectedValue(codedError(404, "SPEC_VERSION_NOT_FOUND", "Version 9 is gone"));
    renderSpec();
    await heading();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^History/ }));
    await userEvent.click(await screen.findByLabelText("Select v1"));
    await userEvent.click(screen.getByLabelText("Select v2"));
    await userEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect(await screen.findByText("Could not load the diff.")).toBeInTheDocument();
    expect(await screen.findByText(/Version 9 is gone/)).toBeInTheDocument();
    expect(sidebar()).not.toContainElement(screen.getByText("Could not load the diff."));
    cleanup();
    specService.versions.mockRejectedValue(codedError(500, "INTERNAL", "versions down"));
    withSpec({ current_version: 2 });
    renderSpec();
    await heading();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^History/ }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("a non-member reviewer shows the mapped message", async () => {
    withSpec();
    specService.addReviewers.mockRejectedValue(codedError(422, "USER_NOT_TEAM_MEMBER", "u2 is not in the team"));
    renderSpec();
    await heading();
    await userEvent.click(screen.getByRole("button", { name: /^Reviewers:/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Bento" }));
    expect((await screen.findAllByText(/not a member of this team|u2 is not in the team/i)).length).toBeGreaterThan(0);
  });
});

describe("SpecScreen correction round", () => {
  it("navigating to another spec while dirty shows no draft of the first one", async () => {
    specService.get.mockImplementation(async (key: string) =>
      makeSpecDetail({ key, id: key, title: key === "ALY-1" ? "First spec" : "Second spec", content: CONTENT, project_id: "p1" }),
    );
    renderSpec();
    await screen.findByRole("heading", { name: /First spec/ });
    await userEvent.type(await startEditingFirst(), " draft");
    await userEvent.click(screen.getByRole("button", { name: "go /projects/ALY/specs/ALY-2" }));
    await screen.findByRole("heading", { name: /Second spec/ });
    // The second spec opens clean in its own editor: nothing of the first draft is shown.
    expect(await screen.findByLabelText("Spec content")).toHaveValue(CONTENT);
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  async function startEditingFirst() {
    return screen.findByLabelText("Spec content");
  }

  const remoteV5 = () =>
    makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", status: "in_progress", current_version: 5, content: `${CONTENT}\nremote edit\n`, title: "Login with magic link" });

  it("a remote save during a dirty edit keeps the draft and the old base, the banner shows and the conflict surfaces", async () => {
    withSpec({ status: "in_progress", current_version: 4 });
    renderSpec();
    const field = await startEditing();
    await userEvent.type(field, " mine");
    specService.get.mockResolvedValue(remoteV5());
    await lastClient.invalidateQueries({ queryKey: ["specs", "detail"] });
    expect(await screen.findByText(/changed remotely \(now v5\)/)).toBeInTheDocument();
    expect(screen.getByLabelText("Spec content")).toHaveValue(`${CONTENT} mine`);

    specService.update.mockRejectedValue(codedError(409, "SPEC_VERSION_CONFLICT", "Version 5 expected"));
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/Change note/), "note");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", expect.objectContaining({ base_version: 4 })));
    expect(await within(dialog).findByText("Someone else changed this spec while you were editing.")).toBeInTheDocument();
  });

  it("a remote save while the draft is clean shows the new text and the next save uses the new base version", async () => {
    withSpec({ status: "in_progress", current_version: 4 });
    renderSpec();
    await startEditing();
    specService.get.mockResolvedValue(remoteV5());
    await lastClient.invalidateQueries({ queryKey: ["specs", "detail"] });
    await waitFor(() => expect(screen.getByLabelText("Spec content")).toHaveValue(`${CONTENT}\nremote edit\n`));
    expect(screen.queryByText(/changed remotely/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    await userEvent.type(screen.getByLabelText("Spec content"), " mine");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/Change note/), "note");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", expect.objectContaining({ base_version: 5, change_note: "note" })));
  });

  it("on a phone, leaving the content while dirty asks to discard first", async () => {
    setViewport(false);
    withSpec();
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    await userEvent.click(screen.getByRole("tab", { name: /^History/ }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Spec content")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /^History/ }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument());
  });

  it("navigating to another spec never shows the anchors of the first", async () => {
    signIn("viewer"); // the anchors policy is the viewer's: editors read them through Preview with anchors
    specService.get.mockImplementation(async (key: string) =>
      makeSpecDetail({ key, id: key, title: key === "ALY-1" ? "First spec" : "Second spec", content: CONTENT, project_id: "p1" }),
    );
    let resolveB: (v: unknown[]) => void = () => undefined;
    specService.anchors.mockImplementation((key: string) =>
      key === "ALY-1"
        ? Promise.resolve([{ anchor: "AC-01", kind: "AC", text: "WHEN valid", deprecated: true, version: 1, referenced_by: [] }])
        : new Promise((r) => { resolveB = r; }),
    );
    renderSpec();
    await screen.findByRole("heading", { name: /First spec/ });
    await waitFor(() => expect(within(screen.getByTestId("viewer")).getAllByText("deprecated")).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "go /projects/ALY/specs/ALY-2" }));
    await screen.findByRole("heading", { name: /Second spec/ });
    expect(within(screen.getByTestId("viewer")).queryByText("deprecated")).not.toBeInTheDocument();
    resolveB([]);
  });

  it("a malformed hash does not crash the page", async () => {
    withSpec();
    renderSpec("/projects/ALY/specs/ALY-1#%E0%A4%A");
    expect(await heading()).toBeInTheDocument();
  });
});

// ALY-139.1 (AC-01, D-03): pins the merged (ALY-131) edit flow of SpecView before it is changed.
describe("SpecScreen merged edit flow (ALY-139.1)", () => {
  it("marking a question resolved rewrites the draft text and remounts the editor on it", async () => {
    withSpec({ content: "- [Q-02] Open one?\n" });
    renderSpec();
    const before = await startEditing();
    await userEvent.type(before, "x");
    await userEvent.click(screen.getByRole("button", { name: "Insert anchor" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Mark Q-02 resolved/ }));
    await waitFor(() => expect(screen.getByLabelText("Open items")).toHaveTextContent("0 open items"));
    const after = (await screen.findByLabelText("Spec content")) as HTMLTextAreaElement;
    await waitFor(() => expect(after.value).toContain("(resolved)"));
    expect(after).not.toBe(before);
    expect(after.value).toContain("[Q-02]");
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeEnabled();
  });

  it("inserting an anchor appends the next id to the draft and remounts the editor", async () => {
    withSpec();
    renderSpec();
    const before = await startEditing();
    await userEvent.click(screen.getByRole("button", { name: "Insert anchor" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Insert AC-03/ }));
    const after = (await screen.findByLabelText("Spec content")) as HTMLTextAreaElement;
    await waitFor(() => expect(after.value).toContain("[AC-03]"));
    expect(after).not.toBe(before);
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeEnabled();
  });

  it("Preview with anchors swaps the editor for the viewer and Edit brings the draft back", async () => {
    withSpec();
    renderSpec();
    const field = await startEditing();
    await userEvent.type(field, " draft");
    const preview = screen.getByRole("button", { name: "Preview with anchors" });
    expect(preview).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(preview);
    const viewer = await screen.findByTestId("viewer");
    expect(within(viewer).getByText(/draft/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    const back = (await screen.findByLabelText("Spec content")) as HTMLTextAreaElement;
    expect(back.value).toBe(`${CONTENT} draft`);
    expect(screen.getByRole("button", { name: "Preview with anchors" })).toHaveAttribute("aria-pressed", "false");
  });

  it("outside in progress the change note is optional and the save sends base_version and content only", async () => {
    withSpec({ status: "draft", current_version: 2 });
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledTimes(1));
    expect(specService.update).toHaveBeenCalledWith("ALY-1", { base_version: 2, content: `${CONTENT} more` });
    // The saved text is the new baseline: the editor stays, clean.
    expect(await screen.findByLabelText("Spec content")).toHaveValue(`${CONTENT} more`);
    await waitFor(() => expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled());
  });

  it("Discard changes on a dirty draft asks, Keep editing keeps it and Discard drops it", async () => {
    withSpec();
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    await userEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByLabelText("Spec content")).toHaveValue(`${CONTENT} more`);
    await userEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    // The editor remounts on the saved text; nothing was sent.
    await waitFor(() => expect(screen.getByLabelText("Spec content")).toHaveValue(CONTENT));
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    expect(specService.update).not.toHaveBeenCalled();
  });

  it("a dirty draft arms the beforeunload guard and a clean one does not", async () => {
    withSpec();
    renderSpec();
    const field = await startEditing();
    const fire = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(fire()).toBe(false);
    await userEvent.type(field, " more");
    await waitFor(() => expect(fire()).toBe(true));
  });
});

// ALY-139.2 (AC-02..AC-04, BR-01..BR-04, D-01, D-02, NFR-02): the content is the editor where the gate allows.
describe("SpecScreen always-editable content (ALY-139.2)", () => {
  const ones = [
    { version: 2, title: "T", change_note: "second", created_by: { id: "u1", name: "Ana" }, created_at: "2026-09-02T10:00:00Z", approvals_count: 0, is_current: true },
    { version: 1, title: "T", change_note: null, created_by: { id: "u1", name: "Ana" }, created_at: "2026-09-01T10:00:00Z", approvals_count: 1, is_current: false },
  ];

  it("an editor sees the editor and Save with no Edit button", async () => {
    withSpec();
    renderSpec();
    expect(await screen.findByLabelText("Spec content")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("viewer")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Discard changes" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Insert anchor" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview with anchors" })).toBeInTheDocument();
  });

  it("a viewer, a done spec and a cancelled spec get the strict viewer with no Save", async () => {
    signIn("viewer");
    withSpec({ status: "draft" });
    renderSpec();
    await heading();
    expect(screen.getByTestId("viewer")).toBeInTheDocument();
    expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish version…" })).not.toBeInTheDocument();
    cleanup();
    signIn("member");
    for (const status of ["done", "cancelled"] as const) {
      withSpec({ status });
      renderSpec();
      await heading();
      expect(screen.getByTestId("viewer")).toBeInTheDocument();
      expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Publish version…" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Discard changes" })).not.toBeInTheDocument();
      cleanup();
    }
  });

  it("a shown past version renders the viewer and Back to current returns to the editor", async () => {
    withSpec({ current_version: 2 });
    specService.versions.mockResolvedValue(ones);
    specService.version.mockResolvedValue({ version: 1, title: "Old title", content: "old body", created_at: "2026-09-01T10:00:00Z" });
    renderSpec();
    await startEditing();
    await userEvent.click(within(toolbar()).getByRole("button", { name: /^History/ }));
    await userEvent.click(await screen.findByRole("button", { name: "View v1" }));
    expect(await screen.findByText("Viewing v1")).toBeInTheDocument();
    expect(within(await screen.findByTestId("viewer")).getByText("old body")).toBeInTheDocument();
    expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish version…" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back to current" }));
    expect(await screen.findByLabelText("Spec content")).toBeInTheDocument();
  });

  it("the spec turning done mid-edit makes the content read-only, keeps the text and sends nothing", async () => {
    withSpec({ status: "draft" });
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeEnabled();
    specService.get.mockResolvedValue(
      makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", status: "done", current_version: 1, content: CONTENT, title: "Login with magic link" }),
    );
    await lastClient.invalidateQueries({ queryKey: ["specs", "detail"] });
    await waitFor(() => expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument());
    // The typed text stays on screen (copyable), the save is closed.
    expect(within(await screen.findByTestId("viewer")).getByText(/more/)).toBeInTheDocument();
    expect(screen.getByText(/You can no longer edit this spec/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    await userEvent.keyboard("{Control>}s{/Control}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(specService.update).not.toHaveBeenCalled();
    // The leave guard stays armed for the unsaved text.
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
  });

  it("the change-note dialog closes when the gate closes and nothing is sent", async () => {
    withSpec({ status: "draft" });
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    await screen.findByRole("dialog");
    specService.get.mockResolvedValue(
      makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", status: "cancelled", current_version: 1, content: CONTENT, title: "Login with magic link" }),
    );
    await lastClient.invalidateQueries({ queryKey: ["specs", "detail"] });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(specService.update).not.toHaveBeenCalled();
  });

  it("a pending save makes the editor read-only and keeps the leave guard armed until it settles", async () => {
    withSpec({ status: "draft" });
    let finish: (v: SpecDetail) => void = () => undefined;
    specService.update.mockReturnValue(new Promise<SpecDetail>((resolve) => { finish = resolve; }));
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument());
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    finish(makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", content: `${CONTENT} more`, current_version: 2 }));
    expect(await screen.findByLabelText("Spec content")).toHaveValue(`${CONTENT} more`);
    await waitFor(() => expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled());
  });

  it("a link click while dirty asks first and Discard repeats the navigation", async () => {
    withSpec();
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    await userEvent.click(within(screen.getByRole("navigation", { name: "Spec location" })).getByRole("link", { name: "Specs" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/specs/ALY-1");
    await userEvent.click(within(screen.getByRole("navigation", { name: "Spec location" })).getByRole("link", { name: "Specs" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/projects\/ALY\/specs$/));
  });

  it("browser Back while dirty asks to discard", async () => {
    withSpec();
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    window.dispatchEvent(new PopStateEvent("popstate"));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Spec content")).toHaveValue(`${CONTENT} more`);
  });

  it("the title is edited in place and counts as a change", async () => {
    withSpec({ status: "draft" });
    renderSpec();
    await heading();
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    await userEvent.type(screen.getByRole("textbox", { name: "Spec title" }), "!");
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Discard changes" })).toBeEnabled();
  });
});

// ALY-140.2: a local draft instead of a save; "Publish version…" is the only act that talks to the API.
describe("SpecScreen versioned draft (ALY-140.2)", () => {
  const teamId = () => roleAuth("member").currentTeamId as string;
  const mirror = () => makeDraftMirror({ tenant: "t1", user: "u1", team: teamId(), entity: "s1", field: "content", kind: "spec" });
  const storedKey = () => {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i) ?? "";
      if (key.startsWith("allye.draft.v1:")) return key;
    }
    return null;
  };
  const storedText = () => {
    const key = storedKey();
    return key ? (JSON.parse(localStorage.getItem(key) ?? "{}") as { text?: string }).text ?? null : null;
  };
  /** A draft left by an earlier page load (another tab id), typed on `base`. */
  function plantDraft(text: string, base: string) {
    expect(mirror().write(text, base)).toBe(true);
    const key = storedKey() as string;
    const raw = JSON.parse(localStorage.getItem(key) as string) as Record<string, unknown>;
    localStorage.setItem(key, JSON.stringify({ ...raw, tab: "earlier-load", seq: 1 }));
  }

  it("typing mirrors the draft on the device, shows the markers and sends nothing, even after waiting", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      withSpec({ status: "in_progress", current_version: 4 });
      renderSpec();
      const field = await startEditing();
      expect(screen.queryByText("Not published")).not.toBeInTheDocument();
      await user.type(field, " more");
      expect(storedText()).toContain("more");
      expect(await screen.findByText("Draft saved on this device")).toBeInTheDocument();
      expect(screen.getByText("Not published")).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(specService.update).not.toHaveBeenCalled();
      expect(screen.getByText("Not published")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed device write says Not kept on this device and keeps the dirty state", async () => {
    withSpec();
    renderSpec();
    const field = await startEditing();
    localStorage.removeItem("access_token");
    await userEvent.type(field, " more");
    expect(await screen.findByText("Not kept on this device")).toBeInTheDocument();
    expect(screen.getByText("Not published")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeEnabled();
    expect(specService.update).not.toHaveBeenCalled();
  });

  it("a stored draft on open shows the labelled banner and locks the editor until decided", async () => {
    withSpec({ current_version: 2 });
    plantDraft(`${CONTENT}- [AC-09] kept on device\n`, "2");
    renderSpec();
    await heading();
    const banner = await screen.findByRole("region", { name: "Unpublished draft" });
    expect(within(banner).getByRole("button", { name: "Restore" })).toBeInTheDocument();
    expect(within(banner).getByRole("button", { name: "Discard draft" })).toBeInTheDocument();
    expect(within(banner).getByRole("button", { name: "View changes" })).toBeInTheDocument();
    expect(banner).not.toHaveTextContent("published version changed since");
    expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
    expect(screen.getByText("Not published")).toBeInTheDocument();
    await userEvent.click(within(banner).getByRole("button", { name: "Restore" }));
    const field = (await screen.findByLabelText("Spec content")) as HTMLTextAreaElement;
    expect(field.value).toContain("[AC-09]");
    expect(screen.queryByRole("region", { name: "Unpublished draft" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeEnabled();
    expect(specService.update).not.toHaveBeenCalled();
  });

  it("View changes compares the current published text with the draft", async () => {
    withSpec({ current_version: 2, content: "published text" });
    plantDraft("draft text", "2");
    renderSpec();
    await userEvent.click(await screen.findByRole("button", { name: "View changes" }));
    const compare = await screen.findByTestId("draft-compare");
    await waitFor(() => expect(compare.querySelectorAll('[data-ay-editor="viewer"]')).toHaveLength(2));
    await waitFor(() => expect(compare).toHaveTextContent("draft text"));
    expect(compare).toHaveTextContent("published text");
    expect(compare).toHaveTextContent("Published (v2)");
  });

  it("a draft typed on v3 against published v5 keeps its base, says so and surfaces SPEC_VERSION_CONFLICT on Publish", async () => {
    withSpec({ status: "in_progress", current_version: 5, content: "published five" });
    plantDraft("my draft on three", "3");
    specService.update.mockRejectedValue(codedError(409, "SPEC_VERSION_CONFLICT", "Version 5 expected"));
    renderSpec();
    const banner = await screen.findByRole("region", { name: "Unpublished draft" });
    expect(banner).toHaveTextContent("published version changed since");
    expect(banner).toHaveTextContent("v3");
    await userEvent.click(within(banner).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText(/typed on v3; the published version is now v5/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Publish version of ALY-1");
    await userEvent.type(within(dialog).getByLabelText(/Change note/), "rebase later");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() =>
      expect(specService.update).toHaveBeenCalledWith("ALY-1", { base_version: 3, content: "my draft on three", change_note: "rebase later" }, ),
    );
    expect(await within(dialog).findByText("Someone else changed this spec while you were editing.")).toBeInTheDocument();
    // The failure keeps the draft on the device.
    expect(storedText()).toBe("my draft on three");
  });

  it("Publish success clears the draft, resets the baseline and toasts", async () => {
    withSpec({ current_version: 2 });
    specService.update.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", current_version: 3, content: `${CONTENT} more` }));
    renderSpec();
    const field = await startEditing();
    await userEvent.type(field, " more");
    expect(storedText()).toContain("more");
    await userEvent.click(screen.getByRole("button", { name: "Publish version…" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledTimes(1));
    expect(specService.update.mock.calls[0]?.[1]).toMatchObject({ base_version: 2 });
    expect(await screen.findByText("ALY-1 published")).toBeInTheDocument();
    await waitFor(() => expect(storedKey()).toBeNull());
    expect(screen.queryByText("Not published")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish version…" })).toBeDisabled();
  });

  it("Discard draft removes a copy written by an earlier page load", async () => {
    withSpec();
    plantDraft("old copy", "1");
    renderSpec();
    await userEvent.click(await screen.findByRole("button", { name: "Discard draft" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(storedKey()).toBeNull());
    expect(screen.queryByRole("region", { name: "Unpublished draft" })).not.toBeInTheDocument();
    expect(await screen.findByLabelText("Spec content")).toBeInTheDocument();
  });

  it("a done spec with a stored draft shows it read-only with Discard draft and no Publish", async () => {
    withSpec({ status: "done", content: "published done" });
    plantDraft("draft on done", "1");
    renderSpec();
    const banner = await screen.findByRole("region", { name: "Unpublished draft" });
    expect(within(banner).queryByRole("button", { name: "Restore" })).not.toBeInTheDocument();
    expect(within(banner).getByRole("button", { name: "Discard draft" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Publish version…" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument();
    expect(screen.getByTestId("viewer")).toHaveTextContent("draft on done");
    expect(specService.update).not.toHaveBeenCalled();
  });

  it("the leave-guard discard removes the device entry", async () => {
    withSpec();
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    expect(storedText()).toContain("more");
    await userEvent.click(within(screen.getByRole("navigation", { name: "Spec location" })).getByRole("link", { name: "Specs" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(storedKey()).toBeNull());
  });

  it("the spec turning done mid-edit writes nothing more and keeps the stored text", async () => {
    withSpec({ status: "draft" });
    renderSpec();
    await userEvent.type(await startEditing(), " more");
    const before = storedText();
    expect(before).toContain("more");
    specService.get.mockResolvedValue(
      makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", status: "done", current_version: 1, content: CONTENT, title: "Login with magic link" }),
    );
    await lastClient.invalidateQueries({ queryKey: ["specs", "detail"] });
    await waitFor(() => expect(screen.queryByLabelText("Spec content")).not.toBeInTheDocument());
    window.dispatchEvent(new Event("pagehide"));
    expect(storedText()).toBe(before);
    expect(specService.update).not.toHaveBeenCalled();
    // Discard draft leaves nothing unsaved: no pill, no leave guard.
    await userEvent.click(await screen.findByRole("button", { name: "Discard draft" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(storedKey()).toBeNull());
    expect(screen.queryByText("Not published")).not.toBeInTheDocument();
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
  });

  it("a viewer never sees a stored draft", async () => {
    signIn("viewer");
    withSpec({ content: "published" });
    plantDraft("private draft", "1");
    renderSpec();
    await heading();
    expect(screen.queryByRole("region", { name: "Unpublished draft" })).not.toBeInTheDocument();
    expect(screen.queryByText(/private draft/)).not.toBeInTheDocument();
  });

  it("a newer server version never drops the stored draft of a closed spec", async () => {
    withSpec({ status: "done", content: "published done", current_version: 1 });
    plantDraft("draft on done", "1");
    renderSpec();
    await screen.findByRole("region", { name: "Unpublished draft" });
    specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", status: "done", current_version: 2, content: "published done v2", title: "Login with magic link" }));
    await lastClient.invalidateQueries({ queryKey: ["specs", "detail"] });
    await userEvent.click(screen.getByRole("button", { name: "View changes" }));
    await waitFor(() => expect(screen.getByTestId("draft-compare")).toHaveTextContent("Published (v2)"));
    expect(storedText()).toBe("draft on done");
    expect(screen.getByRole("region", { name: "Unpublished draft" })).toBeInTheDocument();
  });
});

