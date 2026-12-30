import { inspect } from "node:util";

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError } from "axios";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";

import { resetLocalDraftsForTests } from "@/lib/local-drafts";
import { queryKeys } from "@/lib/query-keys";
import { makeEpic, makeSpec } from "@/test/fixtures/projects";
import { passTime, startRunningClock } from "@/test/running-clock";
import type { EpicDetail } from "@/types/projects.types";
import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider, Toaster } from "@v2/ui";

import { closeCreateFlow, getCreateFlowRequest } from "../create/create-flow";
import EpicScreenDefault, { EpicScreen } from "../EpicScreen";
import { codedError, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Epic screen (ALY-72.10: AC-09, AC-12, AC-16). Real hooks, mocked services.
// Description autosave (ALY-135.1: AC-01, AC-06, AC-07, NFR-02): rows EP-29..EP-44.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("../task/TaskDrawer", () => ({
  TaskDrawer: ({ taskKey, canUpdate }: { taskKey: string; canUpdate?: boolean }) => (
    <div data-testid="task-drawer" data-can-update={String(!!canUpdate)}>
      {taskKey}
    </div>
  ),
}));
vi.mock("../group/MarkdownField", () => ({
  MarkdownField: ({ content, onChange }: { content?: string; onChange?: (value: string) => void }) => (
    <textarea aria-label="Comment editor" defaultValue={content} onChange={(e) => onChange?.(e.target.value)} />
  ),
  MarkdownText: ({ content }: { content: string }) => <p data-testid="text">{content}</p>,
}));
// jsdom never loads TipTap: the Document's editor chunk is a textarea / a plain viewer. The textarea is
// controlled, as the real editor is: a value the screen re-seeds (Take theirs) shows in it.
vi.mock("@v2/patterns/document/editor-module", () => ({
  documentEditorExtensions: () => [],
  EDITOR_CHUNK_MARKER: "mock-chunk",
  MarkdownViewer: ({ content, kb }: { content: string; kb?: object }) => (
    <div data-testid="viewer" data-kb={JSON.stringify(kb ?? null)}>
      {content}
    </div>
  ),
  Editor: ({ value: content, onChange }: { value: string; onChange?: (v: string) => void }) => (
    <div contentEditable suppressContentEditableWarning>
      <textarea aria-label="Epic description" value={content} onChange={(e) => onChange?.(e.target.value)} />
    </div>
  ),
}));

const epicService = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), cancel: vi.fn(), reopen: vi.fn() }));
const projectService = vi.hoisted(() => ({ get: vi.fn() }));
const commentService = vi.hoisted(() => ({
  getComments: vi.fn(),
  createComment: vi.fn(),
  updateComment: vi.fn(),
  deleteComment: vi.fn(),
  toggleReaction: vi.fn(),
}));
const activityEventService = vi.hoisted(() => ({ getActivityEvents: vi.fn() }));
const storageService = vi.hoisted(() => ({ listAttachments: vi.fn(), deleteAttachment: vi.fn() }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/comment.service", () => ({ commentService }));
vi.mock("@/services/activity-event.service", () => ({ activityEventService }));
vi.mock("@/services/storage.service", () => ({ storageService }));

const SPECS = [
  makeSpec({ id: "s1", key: "ALY-2", title: "Active spec", status: "in_progress", priority: "high", task_stats: { total: 4, done: 1, cancelled: 0 } }),
  makeSpec({ id: "s2", key: "ALY-3", title: "Finished spec", status: "done", priority: "medium" }),
  makeSpec({ id: "s3", key: "ALY-4", title: "Dropped spec", status: "cancelled", priority: "low" }),
];

function makeDetail(overrides: Partial<EpicDetail> = {}): EpicDetail {
  return { ...makeEpic({ id: "e1", key: "ALY-E1", title: "Authentication", description: "Shared **outcome**", updated_at: "2026-10-10T10:00:00Z", created_at: "2026-10-06T10:00:00Z" }), specs: SPECS, ...overrides };
}

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

function renderEpic(path = "/projects/ALY/epics/ALY-E1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Toaster />
          <Routes>
            <Route path="/projects/:projectKey/epics/:epicKey" element={<EpicScreen />} />
            <Route path="/projects/:projectKey/specs" element={<p>Specs page</p>} />
          </Routes>
          <Where />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { client, rerender: () => view.rerender(tree()) };
}

function signIn(role: MatrixRole = "member") {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" } });
}

const heading = () => screen.findByRole("heading", { level: 1, name: /Authentication/ });

async function openMenu() {
  await userEvent.click(await screen.findByRole("button", { name: "Epic actions" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  closeCreateFlow();
  setViewport(true);
  signIn();
  projectService.get.mockResolvedValue(makeProject());
  epicService.get.mockResolvedValue(makeDetail());
  epicService.update.mockResolvedValue(makeEpic());
  epicService.cancel.mockResolvedValue({ epic: makeEpic({ status: "cancelled" }), warnings: { open_specs: [] } });
  epicService.reopen.mockResolvedValue(makeEpic());
  commentService.getComments.mockResolvedValue([]);
  activityEventService.getActivityEvents.mockResolvedValue([]);
  storageService.listAttachments.mockResolvedValue([]);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  restoreViewport();
  closeCreateFlow();
});

describe("EpicScreen", () => {
  it("exports the screen as the default for lazyScreen", () => {
    expect(EpicScreenDefault).toBe(EpicScreen);
  });

  it("redirects a legacy key to the canonical epic URL", async () => {
    renderEpic("/projects/ALY/epics/TEMA-9");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/epics/ALY-E1"));
  });

  it("breadcrumb links the specs list filtered by the epic", async () => {
    renderEpic();
    await heading();
    const nav = screen.getByRole("navigation", { name: "Epic location" });
    expect(within(nav).getByRole("link", { name: "Allye" })).toHaveAttribute("href", "/projects/ALY/overview");
    expect(within(nav).getByRole("link", { name: "Specs" })).toHaveAttribute("href", "/projects/ALY/specs?epic=ALY-E1&view=list");
    expect(within(nav).getByText("ALY-E1")).toHaveAttribute("aria-current", "page");
  });

  it("shows the calculated status with its explanation and progress", async () => {
    renderEpic();
    await heading();
    const group = screen.getByRole("group", { name: "Properties" });
    expect(within(group).getByText("In progress")).toBeInTheDocument();
    expect(within(group).getByLabelText("How the epic status is calculated")).toBeInTheDocument();
    expect(within(group).getByText("1/2 specs done")).toBeInTheDocument();
  });

  it("edits the title inline and from the menu", async () => {
    renderEpic();
    await heading();
    const input = screen.getByRole("textbox", { name: "Epic title" });
    await userEvent.clear(input);
    await userEvent.type(input, "Auth v2{Enter}");
    await waitFor(() => expect(epicService.update).toHaveBeenCalledWith("ALY-E1", { title: "Auth v2" }));

    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit title" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Epic title" })).toHaveFocus());
    await userEvent.type(screen.getByRole("textbox", { name: "Epic title" }), "xx{Escape}");
    expect(screen.getByRole("textbox", { name: "Epic title" })).toHaveValue("Authentication");
    expect(epicService.update).toHaveBeenCalledTimes(1);
  });

  it("cancels the epic from the menu warning that open specs stay", async () => {
    renderEpic();
    await heading();
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Cancel epic" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/ALY-2\) will NOT be cancelled/)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByLabelText(/Reason/), "scope cut");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel epic" }));
    await waitFor(() => expect(epicService.cancel).toHaveBeenCalledWith("ALY-E1", { reason: "scope cut" }));
  });

  it("reopens a cancelled epic", async () => {
    epicService.get.mockResolvedValue(makeDetail({ status: "cancelled" }));
    renderEpic();
    await heading();
    await userEvent.click(screen.getByRole("button", { name: "Reopen epic" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Reopen epic" }));
    await waitFor(() => expect(epicService.reopen).toHaveBeenCalledWith("ALY-E1", { reason: undefined }));
  });

  it("edits the description inline and skips unchanged saves", async () => {
    startRunningClock();
    onTestFinished(() => void vi.useRealTimers());
    renderEpic();
    await heading();
    const field = await screen.findByLabelText("Epic description");
    await userEvent.type(field, "  ");
    await passTime(450);
    expect(epicService.update).not.toHaveBeenCalled();
    await userEvent.clear(field);
    await userEvent.type(field, "New text");
    // Autosave: 1.5 s after the last change (ALY-135).
    await passTime(1600);
    expect(epicService.update).toHaveBeenCalledWith("ALY-E1", { description: "New text" });
    expect(epicService.update).toHaveBeenCalledTimes(1);
  });

  it("an editable description is the editor from the start, with no Edit button and no viewer", async () => {
    renderEpic();
    await heading();
    expect(await screen.findByLabelText("Epic description")).toBeInTheDocument();
    expect(screen.queryByTestId("viewer")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^edit/i })).not.toBeInTheDocument();
  });

  it("the Edit description menu item only moves the caret into the editor", async () => {
    renderEpic();
    await heading();
    const field = await screen.findByLabelText("Epic description");
    const host = field.closest('[contenteditable="true"]') as HTMLElement;
    expect(host).not.toBeNull();
    expect(host).not.toHaveFocus();
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit description" }));
    await waitFor(() => expect(host).toHaveFocus());
    // No mode switch: the same editor, still no Edit button or viewer, nothing sent.
    expect(screen.getByLabelText("Epic description")).toBe(field);
    expect(screen.queryByTestId("viewer")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^edit/i })).not.toBeInTheDocument();
    expect(epicService.update).not.toHaveBeenCalled();
  });

  it("a read-only description is the strict viewer with no Edit description item", async () => {
    epicService.get.mockResolvedValue(makeDetail({ status: "cancelled" }));
    renderEpic();
    await heading();
    const viewer = await screen.findByTestId("viewer");
    expect(viewer).toHaveTextContent("Shared **outcome**");
    expect(viewer).toHaveAttribute("data-kb", "{}");
    expect(screen.queryByLabelText("Epic description")).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Edit description" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^edit/i })).not.toBeInTheDocument();
  });

  it("shows the attachments of the epic", async () => {
    storageService.listAttachments.mockResolvedValue([
      { id: "a1", entityType: "epic", entityId: "e1", storagePath: "p", filename: "diagram.png", mimeType: "image/png", sizeBytes: 1, url: "https://cdn/x.png" },
    ]);
    renderEpic();
    expect(await screen.findByRole("img", { name: "diagram.png" })).toHaveAttribute("src", "https://cdn/x.png");
    expect(screen.getByText("Attachments (1)")).toBeInTheDocument();
  });

  it("lists the specs with status and task progress", async () => {
    renderEpic();
    await heading();
    const list = screen.getByRole("list", { name: "Epic specs" });
    const rows = within(list).getAllByRole("link");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("href", "/projects/ALY/specs/ALY-2");
    expect(rows[0]).toHaveTextContent("Active spec");
    expect(rows[0]).toHaveTextContent("1/4 tasks");
    expect(rows[0]).toHaveTextContent("In progress");
    expect(rows[1]).toHaveTextContent("Finished spec");
  });

  it("specs list toggles done and cancelled", async () => {
    renderEpic();
    await heading();
    const list = () => screen.getByRole("list", { name: "Epic specs" });
    expect(within(list()).queryByText("Dropped spec")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch", { name: "Show cancelled" }));
    expect(within(list()).getByText("Dropped spec")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch", { name: "Show done" }));
    expect(within(list()).queryByText("Finished spec")).not.toBeInTheDocument();
  });

  it("New spec opens the create flow with the epic prefilled", async () => {
    renderEpic();
    await heading();
    await userEvent.click(screen.getByRole("button", { name: "New spec" }));
    expect(getCreateFlowRequest()).toEqual({ kind: "spec", projectKey: "ALY", epicKey: "ALY-E1" });
  });

  it("opens the spec composer for the epic from ?new=spec and drops the param (ALY-186.2)", async () => {
    renderEpic("/projects/ALY/epics/ALY-E1?new=spec");
    await heading();
    await waitFor(() => expect(getCreateFlowRequest()).toEqual({ kind: "spec", projectKey: "ALY", epicKey: "ALY-E1" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/epics/ALY-E1"));
    expect(screen.getByTestId("where").textContent).not.toContain("new=spec");
  });

  it("ignores ?new=spec without the create gate and still drops the param (ALY-186.2)", async () => {
    signIn("viewer");
    renderEpic("/projects/ALY/epics/ALY-E1?new=spec");
    await heading();
    await waitFor(() => expect(screen.getByTestId("where").textContent).not.toContain("new=spec"));
    expect(getCreateFlowRequest()).toBeNull();
  });

  const dock = () => screen.getByRole("toolbar", { name: "Epic sections" });
  const card = () => screen.getByRole("complementary", { name: "Epic sidebar" });
  const pressTab = (name: string) => userEvent.click(within(dock()).getByRole("button", { name }));

  it("card panels show progress, details and activity", async () => {
    commentService.getComments.mockResolvedValue([
      { id: "c1", entity_type: "epic", entity_id: "e1", content: "Looks good", mentions: [], reactions: {}, edited_at: null, created_at: "2026-10-09T10:00:00Z", author: { id: "u2", name: "Bento", email: "b@x" } },
    ]);
    renderEpic();
    await heading();
    const byStatus = within(card()).getByRole("list", { name: "Specs by status" });
    expect(within(byStatus).getByText("Cancelled (not counted)")).toBeInTheDocument();
    await pressTab("Details");
    expect(within(card()).getByText("Created")).toBeInTheDocument();
    expect(within(card()).getByText("Updated")).toBeInTheDocument();
    await pressTab("Activity");
    expect(await within(card()).findByText("Looks good")).toBeInTheDocument();
  });

  it("shows the Epic sections dock and the Epic sidebar card with Progress open and no Epic context column", async () => {
    renderEpic();
    await heading();
    const tabs = within(dock()).getAllByRole("button");
    expect(tabs.map((t) => t.textContent)).toEqual(["Progress", "Details", "Activity"]);
    expect(within(dock()).getByRole("button", { name: "Progress" })).toHaveAttribute("aria-pressed", "true");
    expect(within(card()).getByRole("heading", { level: 2 })).toHaveTextContent("PROGRESS");
    expect(within(card()).getByRole("list", { name: "Specs by status" })).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Epic context" })).not.toBeInTheDocument();
  });

  it("swaps the card panel on another tab and closes the card on the pressed tab leaving the dock", async () => {
    renderEpic();
    await heading();
    await pressTab("Details");
    expect(within(card()).getByRole("heading", { level: 2 })).toHaveTextContent("DETAILS");
    expect(within(dock()).getByRole("button", { name: "Details" })).toHaveAttribute("aria-pressed", "true");
    expect(within(dock()).getByRole("button", { name: "Progress" })).toHaveAttribute("aria-pressed", "false");
    await pressTab("Details");
    expect(screen.queryByRole("complementary", { name: "Epic sidebar" })).not.toBeInTheDocument();
    expect(dock()).toBeInTheDocument();
    expect(within(dock()).getByRole("button", { name: "Details" })).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the document at the full pane width with no class reserving a gutter for the card", async () => {
    renderEpic();
    await heading();
    const page = screen.getByTestId("epic-page");
    const pane = page.querySelector('[data-part="epic-document-pane"]') as HTMLElement;
    expect(pane).toHaveClass("relative", "flex-1");
    expect(pane.className).not.toMatch(/\b(?:p[rx]?|m[re]?|pe|me)-|w-1\/3|gutter/);
    expect(card().parentElement).toHaveClass("absolute", "bottom-ay-dock-clear");
    expect(pane.contains(card())).toBe(true);
    expect(page.querySelector('[data-part="column"]')?.className ?? "").not.toMatch(/gutter/);
  });

  it("renders the task drawer next to the card, opened from the epic page", async () => {
    renderEpic("/projects/ALY/epics/ALY-E1?task=ALY-2.1");
    expect(await screen.findByTestId("task-drawer")).toBeInTheDocument();
    expect(card()).toBeInTheDocument();
    expect(dock()).toBeInTheDocument();
  });

  const OWN_COMMENT = {
    id: "c1",
    entity_type: "epic",
    entity_id: "e1",
    content: "Looks good",
    mentions: [],
    reactions: { "👍": ["u2"] },
    edited_at: null,
    created_at: "2026-10-09T10:00:00Z",
    author: { id: "u1", name: "Ana", email: "a@x" },
  };

  it("edits, deletes and reacts to an epic comment", async () => {
    commentService.getComments.mockResolvedValue([OWN_COMMENT]);
    commentService.updateComment.mockResolvedValue(OWN_COMMENT);
    commentService.deleteComment.mockResolvedValue(undefined);
    commentService.toggleReaction.mockResolvedValue(OWN_COMMENT);
    renderEpic();
    await heading();
    await userEvent.click(within(screen.getByRole("toolbar", { name: "Epic sections" })).getByRole("button", { name: "Activity" }));
    const aside = screen.getByRole("complementary", { name: "Epic sidebar" });
    await userEvent.click(await within(aside).findByRole("button", { name: "👍 1" }));
    await waitFor(() => expect(commentService.toggleReaction).toHaveBeenCalledWith("c1", "👍"));

    await userEvent.click(within(aside).getByRole("button", { name: "Comment actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Edit" }));
    const editors = await within(aside).findAllByLabelText("Comment editor");
    const editor = editors[editors.length - 1];
    await userEvent.clear(editor);
    await userEvent.type(editor, "Edited");
    await userEvent.click(within(aside).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commentService.updateComment).toHaveBeenCalledWith("c1", { content: "Edited" }));

    await userEvent.click(within(aside).getByRole("button", { name: "Comment actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(commentService.deleteComment).toHaveBeenCalledWith("c1"));
  });

  it("opens the task drawer from the epic page", async () => {
    renderEpic("/projects/ALY/epics/ALY-E1?task=ALY-2.1");
    const drawer = await screen.findByTestId("task-drawer");
    expect(drawer).toHaveTextContent("ALY-2.1");
    expect(drawer).toHaveAttribute("data-can-update", "true");
  });

  it("shows the empty specs states with the show action", async () => {
    epicService.get.mockResolvedValue(makeDetail({ specs: [] }));
    renderEpic();
    expect(await screen.findByText("No specs yet")).toBeInTheDocument();
    cleanup();
    epicService.get.mockResolvedValue(makeDetail({ specs: [SPECS[1]] }));
    renderEpic();
    await heading();
    await userEvent.click(screen.getByRole("switch", { name: "Show done" }));
    expect(screen.getByText("No active specs")).toBeInTheDocument();
    expect(screen.getByText("1 done hidden")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByText("Finished spec")).toBeInTheDocument();
  });

  it("a cancelled epic explains why specs cannot be added", async () => {
    epicService.get.mockResolvedValue(makeDetail({ status: "cancelled", specs: [] }));
    renderEpic();
    await heading();
    expect(screen.getByText("Reopen the epic to add specs.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New spec" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Epic description")).not.toBeInTheDocument();
  });

  it("shows the loading and not-found states", async () => {
    epicService.get.mockReturnValue(new Promise(() => undefined));
    renderEpic();
    expect(await screen.findByRole("status", { name: "Loading epic" })).toBeInTheDocument();
    cleanup();
    epicService.get.mockResolvedValue(null);
    renderEpic();
    expect(await screen.findByText("Epic not found")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to project" })).toHaveAttribute("href", "/projects/ALY");
  });

  it("shows the no-access state without projects:select", async () => {
    mockUseAuth.mockReturnValue({ ...roleAuth("viewer"), permissions: [], user: { id: "u1" } });
    renderEpic();
    expect(await screen.findByText("You don't have access to Projects.")).toBeInTheDocument();
    expect(epicService.get).not.toHaveBeenCalled();
  });

  it("is read-only without update", async () => {
    signIn("viewer");
    renderEpic();
    await heading();
    expect(screen.queryByRole("button", { name: "Epic actions" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: /Authentication/ })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Epic title" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New spec" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Epic description")).not.toBeInTheDocument();
    expect(screen.getByTestId("viewer")).toHaveTextContent("Shared **outcome**");
  });

  // ---- errors (AC-16): a coded API error, its message on screen --------------------------------------

  it("a rejected epic load shows the mapped 404 and 403 copy with the server detail", async () => {
    epicService.get.mockRejectedValue(codedError(404, "EPIC_NOT_FOUND", "No epic ALY-E1 in this tenant"));
    renderEpic();
    expect(await screen.findByText("This epic no longer exists, or you don't have access to it.")).toBeInTheDocument();
    expect(screen.getByText(/No epic ALY-E1 in this tenant/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    cleanup();
    epicService.get.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:select"));
    renderEpic();
    expect(await screen.findByText("You don't have permission to do this.")).toBeInTheDocument();
    expect(screen.getByText(/Missing projects:select/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  async function rejectedCancel() {
    renderEpic();
    await heading();
    await openMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Cancel epic" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel epic" }));
  }

  it("a rejected cancel shows EPIC_INVALID_TRANSITION", async () => {
    epicService.cancel.mockRejectedValue(codedError(409, "EPIC_INVALID_TRANSITION", "Epic is already cancelled"));
    await rejectedCancel();
    expect(await screen.findByText("The epic can't change to that status right now.")).toBeInTheDocument();
  });

  it("a rejected title save shows the mapped message", async () => {
    epicService.update.mockRejectedValue(codedError(422, "VALIDATION_FAILED", "invalid", { fields: [{ field: "title", messages: ["Title is too long"] }] }));
    renderEpic();
    await heading();
    const input = screen.getByRole("textbox", { name: "Epic title" });
    await userEvent.type(input, " more{Enter}");
    expect(await screen.findByText("Some fields need your attention.")).toBeInTheDocument();
  });

  it("EPIC_CANCELLED shows the mapped message", async () => {
    epicService.update.mockRejectedValue(codedError(409, "EPIC_CANCELLED", "ALY-E1 is cancelled"));
    renderEpic();
    await heading();
    await userEvent.type(screen.getByRole("textbox", { name: "Epic title" }), " more{Enter}");
    expect(await screen.findByText("That epic is cancelled.")).toBeInTheDocument();
  });

  it("failing comment and attachment lists show empty states until ALY-84", async () => {
    commentService.getComments.mockResolvedValue([]);
    storageService.listAttachments.mockResolvedValue([]);
    renderEpic();
    await heading();
    await userEvent.click(within(screen.getByRole("toolbar", { name: "Epic sections" })).getByRole("button", { name: "Activity" }));
    expect(await screen.findByText("No comments yet")).toBeInTheDocument();
    expect(screen.queryByText(/^Attachments \(/)).not.toBeInTheDocument();
  });

  it("uses the mobile layout below md with the same actions", async () => {
    setViewport(false);
    renderEpic();
    await heading();
    expect(screen.getByTestId("epic-page")).toHaveAttribute("data-layout", "mobile");
    expect(screen.queryByRole("complementary", { name: "Epic context" })).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Epic sidebar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("toolbar", { name: "Epic sections" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Epic actions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New spec" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Specs by status" })).toBeInTheDocument();
  });
});

// ---- description autosave (ALY-135.1) ---------------------------------------------------------------
// The engine saves 1.5 s after the last change; fake timers that also follow real time (findBy/waitFor
// keep polling) and jump ahead with `advance`. The loaded epic is `makeDetail()`: "Shared **outcome**" at
// 2026-10-10T10:00:00Z.

describe("EpicScreen description autosave (ALY-135)", () => {
  const T1 = "2026-10-10T10:05:00Z";
  const T2 = "2026-10-10T10:06:00Z";
  const LOADED = "Shared **outcome**";
  const TYPED = `${LOADED} more`;

  let user: ReturnType<typeof userEvent.setup>;

  function signInWithTenant(role: MatrixRole = "member") {
    mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" }, tenant: { id: "tenant-1", name: "Allye" } });
  }

  async function advance(ms = 1600) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  async function editor() {
    await heading();
    return screen.findByLabelText("Epic description");
  }

  const coverBar = () => screen.getByTestId("epic-page").querySelector('[data-part="cover-bar"]') as HTMLElement;
  const chip = () => within(coverBar()).getByRole("status");
  const editorHost = () => screen.getByLabelText("Epic description").closest('[contenteditable="true"]') as HTMLElement;

  /** The text of this epic's device copy (`allye.draft.v1:<tenant>:<user>:<team>:e1:description`), or null. */
  function storedDraft(): string | null {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith("allye.draft.v1:") && key.endsWith(":e1:description")) {
        return (JSON.parse(localStorage.getItem(key) ?? "{}") as { text?: string }).text ?? null;
      }
    }
    return null;
  }

  const networkError = () => new AxiosError("Network Error", "ERR_NETWORK");

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    localStorage.clear();
    resetLocalDraftsForTests();
    localStorage.setItem("access_token", "token");
    signInWithTenant();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
  });

  it("autosaves only the latest description after a fresh read of the epic", async () => {
    const { client } = renderEpic();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const field = await editor();
    epicService.update.mockResolvedValue(makeEpic({ description: TYPED, updated_at: T1 }));
    const loads = epicService.get.mock.calls.length;
    await user.type(field, " more");
    expect(epicService.update).not.toHaveBeenCalled();
    await advance();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledTimes(1));
    expect(epicService.update).toHaveBeenCalledWith("ALY-E1", { description: TYPED });
    // The fresh read of the same epic came right before the save.
    const reads = epicService.get.mock.invocationCallOrder.slice(loads);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads[0]).toBeLessThan(epicService.update.mock.invocationCallOrder[0]);
    expect(epicService.get).toHaveBeenNthCalledWith(loads + 1, "ALY-E1");
    // The same caches as the title save (useUpdateEpic): epics, projects and activity.
    for (const queryKey of [queryKeys.epics.all, queryKeys.projects.all, queryKeys.activityEvents.all]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey });
    }
    await advance(700);
    expect(chip()).toHaveTextContent("Saved");
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  it("leaving the description saves it without waiting for the pause", async () => {
    renderEpic();
    const field = await editor();
    epicService.update.mockResolvedValue(makeEpic({ description: TYPED, updated_at: T1 }));
    await user.type(field, " more");
    await user.click(screen.getByRole("textbox", { name: "Epic title" }));
    await advance(100);
    // Well before the 1.5 s pause.
    expect(epicService.update).toHaveBeenCalledWith("ALY-E1", { description: TYPED });
    expect(epicService.update).toHaveBeenCalledTimes(1);
  });

  it("queues only the latest description while a save is in flight", async () => {
    renderEpic();
    const field = await editor();
    let release: (epic: ReturnType<typeof makeEpic>) => void = () => undefined;
    epicService.update.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    await user.type(field, " one");
    await advance();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledTimes(1));
    await user.type(field, " two");
    await advance(200);
    await user.type(field, " three");
    await advance();
    expect(epicService.update).toHaveBeenCalledTimes(1);
    // Our own text at T1 comes back from the reads (the echo of the first save).
    epicService.get.mockResolvedValue(makeDetail({ description: `${LOADED} one`, updated_at: T1 }));
    epicService.update.mockResolvedValue(makeEpic({ description: `${LOADED} one two three`, updated_at: T2 }));
    await act(async () => release(makeEpic({ description: `${LOADED} one`, updated_at: T1 })));
    await advance();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledTimes(2));
    expect(epicService.update).toHaveBeenNthCalledWith(1, "ALY-E1", { description: `${LOADED} one` });
    expect(epicService.update).toHaveBeenNthCalledWith(2, "ALY-E1", { description: `${LOADED} one two three` });
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  it("a remote change found by the fresh read sets the conflict state without saving", async () => {
    renderEpic();
    const field = await editor();
    epicService.get.mockResolvedValue(makeDetail({ description: "Their text", updated_at: T1 }));
    await user.type(field, " more");
    await advance();
    expect(await screen.findByRole("region", { name: "Save conflict" })).toBeInTheDocument();
    expect(chip()).toHaveTextContent("Conflict");
    expect(epicService.update).not.toHaveBeenCalled();
    // Autosave is paused: more typing and time send nothing.
    await user.type(field, " again");
    await advance(12_000);
    expect(epicService.update).not.toHaveBeenCalled();
  });

  it("our own echo while dirty gives no conflict", async () => {
    renderEpic();
    const field = await editor();
    epicService.update
      .mockResolvedValueOnce(makeEpic({ description: `${LOADED} one`, updated_at: T1 }))
      .mockResolvedValueOnce(makeEpic({ description: `${LOADED} one two`, updated_at: T2 }));
    await user.type(field, " one");
    await advance();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledTimes(1));
    // The refetch after that save brings our own text back at the base the save returned.
    epicService.get.mockResolvedValue(makeDetail({ description: `${LOADED} one`, updated_at: T1 }));
    await user.type(field, " two");
    await advance();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledTimes(2));
    expect(epicService.update).toHaveBeenLastCalledWith("ALY-E1", { description: `${LOADED} one two` });
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  it("a newer updated_at with the base description is not a conflict", async () => {
    renderEpic();
    const field = await editor();
    // The title or the calculated status changed: updated_at moved, the description did not.
    epicService.get.mockResolvedValue(makeDetail({ title: "Renamed", updated_at: T1 }));
    epicService.update.mockResolvedValue(makeEpic({ description: TYPED, updated_at: T2 }));
    await user.type(field, " more");
    await advance();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledWith("ALY-E1", { description: TYPED }));
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  it("a save that landed during a network error is recognised by the fresh read instead of a conflict", async () => {
    renderEpic();
    const field = await editor();
    epicService.update.mockRejectedValueOnce(networkError());
    await user.type(field, " more");
    await advance();
    await waitFor(() => expect(chip()).toHaveTextContent("Offline, changes kept"));
    // It reached the server anyway: the fresh read already holds our text.
    epicService.get.mockResolvedValue(makeDetail({ description: TYPED, updated_at: T1 }));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await advance(700);
    await waitFor(() => expect(chip()).toHaveTextContent("Saved"));
    expect(epicService.update).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  it("text typed after a save that landed during a network error saves on top without a conflict", async () => {
    renderEpic();
    const field = await editor();
    epicService.update.mockRejectedValueOnce(networkError());
    await user.type(field, " one");
    await advance();
    await waitFor(() => expect(chip()).toHaveTextContent("Offline, changes kept"));
    epicService.get.mockResolvedValue(makeDetail({ description: `${LOADED} one`, updated_at: T1 }));
    epicService.update.mockResolvedValue(makeEpic({ description: `${LOADED} one two`, updated_at: T2 }));
    await user.type(field, " two");
    await advance();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledTimes(2));
    expect(epicService.update).toHaveBeenLastCalledWith("ALY-E1", { description: `${LOADED} one two` });
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  async function conflicted() {
    renderEpic();
    const field = await editor();
    epicService.get.mockResolvedValue(makeDetail({ description: "Their text", updated_at: T1 }));
    await user.type(field, " mine");
    await advance();
    return { field, panel: await screen.findByRole("region", { name: "Save conflict" }) };
  }

  it("Keep mine saves on top of their version behind the confirm and returns focus to the editor", async () => {
    const { panel } = await conflicted();
    epicService.update.mockResolvedValue(makeEpic({ description: `${LOADED} mine`, updated_at: T2 }));
    await user.click(within(panel).getByRole("button", { name: "Keep my version" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Keeping yours replaces them/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Keep mine" }));
    await advance(200);
    await waitFor(() => expect(epicService.update).toHaveBeenCalledWith("ALY-E1", { description: `${LOADED} mine` }));
    expect(epicService.update).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(editorHost()).toHaveFocus());
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
  });

  it("Take theirs adopts their description and returns focus to the editor", async () => {
    const { panel } = await conflicted();
    await user.click(within(panel).getByRole("button", { name: "Take their version" }));
    await waitFor(() => expect(screen.getByLabelText("Epic description")).toHaveValue("Their text"));
    await waitFor(() => expect(editorHost()).toHaveFocus());
    expect(screen.queryByRole("region", { name: "Save conflict" })).not.toBeInTheDocument();
    await advance(5000);
    expect(epicService.update).not.toHaveBeenCalled();
  });

  type Rendered = ReturnType<typeof renderEpic>;
  const GATE_CHANGES: [string, (view: Rendered) => Promise<void>, number][] = [
    ["a save returns 403", () => advance(), 1],
    [
      "the epic is cancelled",
      async ({ client }) => act(() => void client.setQueryData(queryKeys.epics.detail("ALY-E1"), makeDetail({ status: "cancelled" }))),
      0,
    ],
    [
      "the project is archived",
      async ({ client }) => act(() => void client.setQueryData(queryKeys.projects.detail("ALY"), makeProject({ status: "archived" }))),
      0,
    ],
    [
      "the role loses projects:update",
      async ({ rerender }) => {
        signInWithTenant("viewer");
        act(() => rerender());
      },
      0,
    ],
  ];

  it.each(GATE_CHANGES)("turns the description read-only when %s, sends nothing more and keeps the text and the device copy", async (_label, change, sends) => {
    epicService.update.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:update"));
    const view = renderEpic();
    const field = await editor();
    await user.type(field, " more");
    expect(storedDraft()).toBe(TYPED);
    await change(view);
    await waitFor(() => expect(screen.queryByLabelText("Epic description")).not.toBeInTheDocument());
    const viewer = await screen.findByTestId("viewer");
    expect(viewer).toHaveTextContent(TYPED);
    // Plain, selectable text (nothing hides it from selection or assistive tech).
    expect(viewer.closest('[aria-hidden="true"], [inert]')).toBeNull();
    expect(getComputedStyle(viewer).userSelect).not.toBe("none");
    expect(chip()).toHaveTextContent("You no longer have access");
    await advance(15_000);
    expect(epicService.update).toHaveBeenCalledTimes(sends);
    expect(storedDraft()).toBe(TYPED);
  });

  it("an epic reopened while the page is open saves the text typed before it closed", async () => {
    const { client } = renderEpic();
    const field = await editor();
    epicService.update.mockResolvedValue(makeEpic({ description: TYPED, updated_at: T2 }));
    await user.type(field, " more");
    act(() => void client.setQueryData(queryKeys.epics.detail("ALY-E1"), makeDetail({ status: "cancelled", updated_at: T1 })));
    expect(await screen.findByTestId("viewer")).toHaveTextContent(TYPED);
    act(() => void client.setQueryData(queryKeys.epics.detail("ALY-E1"), makeDetail({ updated_at: T1 })));
    await waitFor(() => expect(screen.getByLabelText("Epic description")).toHaveValue(TYPED));
    await advance();
    await waitFor(() => expect(epicService.update).toHaveBeenCalledWith("ALY-E1", { description: TYPED }));
    expect(epicService.update).toHaveBeenCalledTimes(1);
  });

  // [state, chip text, arrange (after the editor loaded), wait for the save]
  const UNSAVED: [string, string, () => void, boolean][] = [
    ["dirty", "", () => epicService.update.mockReturnValue(new Promise(() => undefined)), false],
    ["saving", "Saving…", () => epicService.update.mockReturnValue(new Promise(() => undefined)), true],
    ["failed", "Could not save your changes.", () => epicService.update.mockRejectedValue(codedError(500, "INTERNAL_ERROR", "Boom")), true],
    // 422: failed, not retryable.
    ["invalid", "Could not save your changes.", () => epicService.update.mockRejectedValue(codedError(422, "VALIDATION_FAILED", "Too long")), true],
    // 429: failed, retried after a backoff.
    ["rate-limited", "Could not save your changes.", () => epicService.update.mockRejectedValue(codedError(429, "RATE_LIMITED", "Slow down")), true],
    // 403 and 404: terminal, the field turns read-only with the text unsaved.
    ["lost-access", "You no longer have access", () => epicService.update.mockRejectedValue(codedError(403, "MISSING_PERMISSION", "Missing projects:update")), true],
    ["deleted", "This item was deleted", () => epicService.update.mockRejectedValue(codedError(404, "EPIC_NOT_FOUND", "No epic ALY-E1")), true],
    ["offline", "Offline, changes kept", () => epicService.update.mockRejectedValue(networkError()), true],
    ["conflict", "Conflict", () => epicService.get.mockResolvedValue(makeDetail({ description: "Their text", updated_at: T1 })), true],
    [
      "not-kept",
      "Not kept on this device",
      () => {
        localStorage.removeItem("access_token");
        epicService.update.mockReturnValue(new Promise(() => undefined));
      },
      false,
    ],
  ];

  it.each(UNSAVED)("keeps the leave guard on while the description is %s", async (_state, text, arrange, waitForSave) => {
    renderEpic();
    const field = await editor();
    arrange();
    await user.type(field, " more");
    if (waitForSave) await advance();
    await waitFor(() => expect(chip().textContent).toBe(text));

    // Same-origin link click.
    await user.click(within(screen.getByRole("navigation", { name: "Epic location" })).getByRole("link", { name: "Specs" }));
    let dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Leave this page?")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/epics/ALY-E1");

    // Reload or tab close.
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    // Back / Forward.
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/epics/ALY-E1");
  });

  it("releases the leave guard once the description is saved", async () => {
    renderEpic();
    const field = await editor();
    epicService.update.mockResolvedValue(makeEpic({ description: TYPED, updated_at: T1 }));
    await user.type(field, " more");
    await advance(2300);
    await waitFor(() => expect(chip()).toHaveTextContent("Saved"));
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
    await user.click(within(screen.getByRole("navigation", { name: "Epic location" })).getByRole("link", { name: "Specs" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/specs?epic=ALY-E1&view=list"));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("logs carry only the entity type, id, state, status and code, never the description", async () => {
    const MINE = " SECRET-DRAFT-7f3";
    const THEIRS = "THEIRS-SECRET-9c1";
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    // A failure that carries the request body, as a real axios error does.
    const withBody = (error: AxiosError, text: string) => {
      if (error.config) error.config.data = JSON.stringify({ description: text });
      return error;
    };
    try {
      renderEpic();
      const field = await editor();
      epicService.update.mockRejectedValueOnce(withBody(codedError(500, "INTERNAL_ERROR", "Boom"), `${LOADED}${MINE}`));
      await user.type(field, MINE);
      await advance();
      await waitFor(() => expect(chip()).toHaveTextContent("Could not save your changes."));
      // The retry finds their text: conflict.
      epicService.get.mockResolvedValue(makeDetail({ description: THEIRS, updated_at: T1 }));
      await advance(2500);
      const panel = await screen.findByRole("region", { name: "Save conflict" });
      await user.click(within(panel).getByRole("button", { name: "Take their version" }));
      await waitFor(() => expect(screen.getByLabelText("Epic description")).toHaveValue(THEIRS));
      // Then the save is refused (403).
      epicService.update.mockRejectedValue(withBody(codedError(403, "MISSING_PERMISSION", "Missing projects:update"), `${THEIRS}${MINE}`));
      await user.type(screen.getByLabelText("Epic description"), MINE);
      await advance();
      await waitFor(() => expect(chip()).toHaveTextContent("You no longer have access"));

      const calls = spies.flatMap((spy) => spy.mock.calls);
      const printed = calls.map((args) => inspect(args, { depth: 20 })).join("\n");
      expect(printed).not.toContain("SECRET-DRAFT");
      expect(printed).not.toContain("THEIRS-SECRET");
      const entries = calls.flatMap((args) => args.filter((arg): arg is Record<string, unknown> => typeof arg === "object" && arg !== null && "entityType" in arg));
      expect(entries.map((entry) => entry.state)).toEqual(expect.arrayContaining(["failed", "conflict", "lost-access"]));
      for (const entry of entries) {
        expect(Object.keys(entry).every((key) => ["entityType", "entityId", "state", "status", "code"].includes(key))).toBe(true);
        expect(entry).toMatchObject({ entityType: "epic", entityId: "e1" });
      }
      expect(entries.find((entry) => entry.state === "failed")).toMatchObject({ status: 500, code: "INTERNAL_ERROR" });
      expect(entries.find((entry) => entry.state === "lost-access")).toMatchObject({ status: 403, code: "MISSING_PERMISSION" });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("the save chip in the cover bar is one polite live region that announces Saved once", async () => {
    renderEpic();
    const field = await editor();
    epicService.update.mockResolvedValue(makeEpic({ description: TYPED, updated_at: T1 }));
    expect(within(coverBar()).getAllByRole("status")).toHaveLength(1);
    const region = chip();
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region.textContent).toBe("");
    const texts: string[] = [];
    const observer = new MutationObserver(() => texts.push(region.textContent ?? ""));
    observer.observe(region, { subtree: true, childList: true, characterData: true });
    await user.type(field, " more");
    await advance(2300);
    await waitFor(() => expect(region).toHaveTextContent("Saved"));
    await advance(3000);
    await waitFor(() => expect(region.textContent).toBe(""));
    observer.disconnect();
    const changes = texts.filter((text, i) => text !== texts[i - 1]);
    expect(changes.filter((text) => text === "Saved")).toHaveLength(1);
    expect(changes.at(-1)).toBe("");
  });
});
