import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeDraftMirror, resetLocalDraftsForTests } from "@/lib/local-drafts";
import { makeEpic, makeSpecDetail } from "@/test/fixtures/projects";
import type { SpecDetail, SpecStatus } from "@/types/projects.types";
import { useCanProject } from "@v2/access";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { MD_MEDIA_QUERY, XL_MEDIA_QUERY } from "@v2/tokens/scales";
import { ConfirmProvider, toast, Toaster } from "@v2/ui";

import { SpecScreen } from "../SpecScreen";
import { makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Cover actions of the desktop spec view (ALY-131.4: AC-12, AC-15, AC-16, BR-03, D-06, D-08, D-09). Real hooks, mocked services; the editor module is replaced like in SpecScreen.test.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({
  useSearchMembers: () => ({ users: [] }),
  useTeamMembers: () => ({ members: [] }),
}));
vi.mock("../task/TaskDrawer", () => ({ TaskDrawer: () => null }));
vi.mock("@v2/patterns/document/editor-module", () => ({
  documentEditorExtensions: () => [],
  EDITOR_CHUNK_MARKER: "mock-chunk",
  MarkdownViewer: ({ content }: { content: string }) => <pre>{content}</pre>,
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
  transition: vi.fn(),
  versions: vi.fn(),
  version: vi.fn(),
}));
const projectService = vi.hoisted(() => ({ get: vi.fn() }));
const taskService = vi.hoisted(() => ({ list: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
const commentService = vi.hoisted(() => ({ getComments: vi.fn() }));
const activityEventService = vi.hoisted(() => ({ getActivityEvents: vi.fn() }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/comment.service", () => ({ commentService }));
// The phone panels list attachments under the comments.
vi.mock("@/services/storage.service", () => ({ storageService: { listAttachments: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/activity-event.service", () => ({ activityEventService }));
vi.mock("@/services/kb.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/kb.service")>()),
  kbService: { specPages: vi.fn().mockResolvedValue({ spec_id: "s1", items: [], next_cursor: null }) },
}));

/** Desktop (md) always; `wide` is the 1280px query. */
function setCoverViewport(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? true : query === XL_MEDIA_QUERY ? wide : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function mount(role: MatrixRole, spec: Partial<SpecDetail> = {}, project = makeProject(), tenant?: { id: string }) {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1", name: "Ana" }, tenant });
  projectService.get.mockResolvedValue(project);
  specService.get.mockResolvedValue(
    makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", status: "draft", current_version: 2, content: "Body\n", title: "Cover spec", ...spec }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/projects/ALY/specs/ALY-1"]}>
        <ConfirmProvider>
          <Toaster />
          <Routes>
            <Route path="/projects/:projectKey/specs/:specKey" element={<SpecScreen />} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const cover = async () => screen.findByRole("toolbar", { name: "Spec actions" });
const names = (bar: HTMLElement) =>
  within(bar)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "");

async function openOptions() {
  await userEvent.click(within(await cover()).getByRole("button", { name: "Spec options" }));
}
// The label span only: a disabled item also holds its hidden reason text.
const menuNames = async () =>
  (await screen.findAllByRole("menuitem")).map((item) => item.querySelector("span")?.textContent?.trim() ?? "");

beforeEach(() => {
  vi.clearAllMocks();
  setCoverViewport(true);
  specService.anchors.mockResolvedValue([]);
  specService.coverage.mockResolvedValue({ covered: [], uncovered: [], tasks_without_refs: [], deprecated_refs: [] });
  specService.versions.mockResolvedValue([
    { version: 2, title: "T", change_note: null, created_by: { id: "u1", name: "Ana" }, created_at: "2026-09-02T10:00:00Z", approvals_count: 0, is_current: true },
    { version: 1, title: "T", change_note: null, created_by: { id: "u1", name: "Ana" }, created_at: "2026-09-01T10:00:00Z", approvals_count: 0, is_current: false },
  ]);
  specService.version.mockResolvedValue({ version: 1, title: "Old title", content: "old body", created_at: "2026-09-01T10:00:00Z" });
  specService.update.mockImplementation(async (_key: string, dto: { content?: string }) => makeSpecDetail({ key: "ALY-1", content: dto.content ?? "Body\n" }));
  specService.transition.mockResolvedValue(makeSpecDetail({ key: "ALY-1" }));
  taskService.list.mockResolvedValue([]);
  epicService.list.mockResolvedValue([]);
  commentService.getComments.mockResolvedValue([]);
  activityEventService.getActivityEvents.mockResolvedValue([]);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  restoreViewport();
});

describe("spec cover actions", () => {
  it("the cover offers the lifecycle chips of each status", async () => {
    const cases: [Partial<SpecDetail>, string[]][] = [
      [{ status: "draft" }, ["Copy link", "Copy for AI", "Submit for review", "Spec options"]],
      [{ status: "in_review" }, ["Copy link", "Copy for AI", "Approve", "Back to draft", "Spec options"]],
      [{ status: "approved" }, ["Copy link", "Copy for AI", "Spec options"]],
      [{ status: "in_progress" }, ["Copy link", "Copy for AI", "Spec options"]],
      [{ status: "done" }, ["Copy link", "Copy for AI", "Reopen"]],
      [{ status: "cancelled" }, ["Copy link", "Copy for AI", "Reopen"]],
    ];
    for (const [spec, expected] of cases) {
      mount("member", spec);
      expect(names(await cover()), String(spec.status)).toEqual(expected);
      cleanup();
    }
    const mine = { user: { id: "u1", name: "Ana" }, version: 2, is_current_version: true } as never;
    mount("member", { status: "in_review", approvals: [mine] });
    expect(names(await cover())).toEqual(["Copy link", "Copy for AI", "Remove approval", "Back to draft", "Spec options"]);
    cleanup();
    mount("member", { status: "draft", content: "" });
    const submit = await screen.findByRole("button", { name: "Submit for review" });
    expect(submit).toHaveAttribute("aria-disabled", "true");
    expect(submit).toHaveAttribute("title", expect.stringContaining("no content yet"));
  });

  it("every role gets the chips of its gate and a viewer keeps only Copy link", async () => {
    for (const role of MATRIX_ROLES) {
      mount(role, { status: "in_review" });
      const bar = await cover();
      expect(names(bar), role).toEqual(role === "viewer" ? ["Copy link", "Copy for AI"] : ["Copy link", "Copy for AI", "Approve", "Back to draft", "Spec options"]);
      // The content is the editor with its Save chip where the gate allows (ALY-139); never an Edit button.
      expect(screen.queryByRole("button", { name: "Publish version…" }) !== null, role).toBe(role !== "viewer");
      expect(screen.queryByRole("button", { name: "Edit" }), role).toBeNull();
      cleanup();
    }
  });

  it("Cancel stays in the options menu and opens its dialog from there", async () => {
    mount("member", { status: "in_review" });
    await openOptions();
    expect(await menuNames()).toContain("Cancel spec");
    await userEvent.click(await screen.findByRole("menuitem", { name: "Cancel spec" }));
    const dialog = await screen.findByRole("dialog", { name: "Cancel ALY-1?" });
    await userEvent.type(within(dialog).getByLabelText("Reason (optional)"), "Superseded");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel spec" }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "cancel", { reason: "Superseded" }));
  });

  it("the cover Approve chip confirms with a comment and the version", async () => {
    mount("member", { status: "in_review" });
    await userEvent.click(await screen.findByRole("button", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog", { name: "Approve ALY-1 v2?" });
    await userEvent.type(within(dialog).getByLabelText("Comment (optional)"), "Looks good");
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "approve", { version: 2, comment: "Looks good" }));
  });

  it("Copy link is a cover chip in the editable, viewing and unsaved states", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    mount("member", { status: "draft" });
    const link = within(await cover()).getByRole("button", { name: "Copy link" });
    expect(link.textContent?.trim()).toBe("");
    await userEvent.click(link);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining("/projects/ALY/specs/ALY-1")));
    expect(await screen.findByText("Link copied")).toBeInTheDocument();

    await userEvent.type(await screen.findByLabelText("Spec content"), " more");
    expect(within(await cover()).getByRole("button", { name: "Copy link" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard changes" }));

    const toolbar = screen.getByRole("toolbar", { name: "Spec sections" });
    await userEvent.click(within(toolbar).getByRole("button", { name: /^History/ }));
    await userEvent.click(await screen.findByRole("button", { name: "View v1" }));
    expect(await screen.findByText("Viewing v1")).toBeInTheDocument();
    writeText.mockClear();
    await userEvent.click(within(await cover()).getByRole("button", { name: "Copy link" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  });

  const stubClipboard = () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    return writeText;
  };
  const copyForAi = async () => {
    const copy = await screen.findByRole("button", { name: "Copy for AI" });
    await waitFor(() => expect(copy).not.toHaveAttribute("aria-disabled"));
    await userEvent.click(copy);
  };
  const DRAFT_NOTE = "Your unpublished draft is not included.";

  it("Copy for AI takes the published text while the editor holds unsaved text and says the draft is left out", async () => {
    const writeText = stubClipboard();
    mount("member", { status: "draft" });
    await userEvent.type(await screen.findByLabelText("Spec content"), " unsaved");
    await copyForAi();
    expect(writeText.mock.calls[0][0]).toContain("\nBody\n");
    expect(writeText.mock.calls[0][0]).not.toContain("unsaved");
    expect(await screen.findByText(DRAFT_NOTE)).toBeInTheDocument();
  });

  it("Copy for AI says the draft is left out when the edit gate closed on unsaved text", async () => {
    const writeText = stubClipboard();
    // No tenant, so nothing is stored on the device: only the text still on screen can tell.
    mount("member", { status: "draft" });
    await userEvent.type(await screen.findByLabelText("Spec content"), " unsaved");
    specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", project_id: "p1", status: "cancelled", current_version: 2, content: "Body\n" }));
    await openOptions();
    await userEvent.click(await screen.findByRole("menuitem", { name: "Cancel spec" }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: "Cancel ALY-1?" })).getByRole("button", { name: "Cancel spec" }));
    expect(await screen.findByText(/You can no longer edit this spec/)).toBeInTheDocument();
    await copyForAi();
    expect(writeText.mock.calls[0][0]).not.toContain("unsaved");
    expect(await screen.findByText(DRAFT_NOTE)).toBeInTheDocument();
  });

  it("a stored draft is named at v1 and on the phone, and never to a viewer", async () => {
    localStorage.clear();
    resetLocalDraftsForTests();
    localStorage.setItem("access_token", "token");
    const team = roleAuth("member").currentTeamId as string;
    const mirror = makeDraftMirror({ tenant: "t1", user: "u1", team, entity: "s1", field: "content", kind: "spec" });
    expect(mirror.write("Body, not published\n", "2")).toBe(true);

    const cases = [
      ["member", "done", true],
      ["member", "done", false],
      ["viewer", "done", true],
      ["viewer", "draft", false],
      ["member", "draft", true],
    ] as const;
    for (const [role, status, desktop] of cases) {
      const writeText = stubClipboard();
      if (!desktop) setViewport(false);
      else setCoverViewport(true);
      mount(role, { status }, makeProject(), { id: "t1" });
      if (desktop) {
        const sections = await screen.findByRole("toolbar", { name: "Spec sections" });
        await userEvent.click(within(sections).getByRole("button", { name: /^History/ }));
        await userEvent.click(await screen.findByRole("button", { name: "View v1" }));
        expect(await screen.findByText("Viewing v1")).toBeInTheDocument();
      } else {
        await userEvent.click(await screen.findByRole("tab", { name: "Tasks and panels" }));
      }
      await copyForAi();
      expect(writeText.mock.calls[0][0], role).toContain("\nBody\n");
      expect(writeText.mock.calls[0][0], role).not.toContain("not published");
      expect(await screen.findByText("ALY-1 v2 copied for AI")).toBeInTheDocument();
      expect(screen.queryByText(DRAFT_NOTE) !== null, `${role} ${status} desktop=${desktop}`).toBe(role === "member");
      cleanup();
      toast.dismiss();
    }
    localStorage.clear();
  });

  it.each([
    ["says the draft is left out", "Typed elsewhere\n", true],
    ["says nothing when it equals the published text", "Body\n\n", false],
  ])("Copy for AI, with a draft another tab stored while v1 is on screen, %s", async (_label, stored, named) => {
    localStorage.clear();
    resetLocalDraftsForTests();
    localStorage.setItem("access_token", "token");
    const writeText = stubClipboard();
    mount("member", { status: "draft" }, makeProject(), { id: "t1" });
    const sections = await screen.findByRole("toolbar", { name: "Spec sections" });
    await userEvent.click(within(sections).getByRole("button", { name: /^History/ }));
    await userEvent.click(await screen.findByRole("button", { name: "View v1" }));
    expect(await screen.findByText("Viewing v1")).toBeInTheDocument();

    const team = roleAuth("member").currentTeamId as string;
    makeDraftMirror({ tenant: "t1", user: "u1", team, entity: "s1", field: "content", kind: "spec" }).write(stored, "2");
    const key = `allye.draft.v1:t1:u1:${team}:s1:content`;
    const newValue = JSON.stringify({ ...JSON.parse(localStorage.getItem(key) as string), tab: "another-tab" });
    localStorage.setItem(key, newValue);
    act(() => void window.dispatchEvent(new StorageEvent("storage", { key, newValue })));
    await copyForAi();

    expect(writeText.mock.calls[0][0]).toContain("\nBody\n");
    expect(writeText.mock.calls[0][0]).not.toContain("Typed elsewhere");
    expect(await screen.findByText("ALY-1 v2 copied for AI")).toBeInTheDocument();
    expect(screen.queryByText(DRAFT_NOTE) !== null).toBe(named);
    toast.dismiss();
    localStorage.clear();
  });

  it("the lifecycle chips stay visible while viewing a version", async () => {
    mount("member", { status: "in_review" });
    const toolbar = await screen.findByRole("toolbar", { name: "Spec sections" });
    await userEvent.click(within(toolbar).getByRole("button", { name: /^History/ }));
    await userEvent.click(await screen.findByRole("button", { name: "View v1" }));
    expect(await screen.findByText("Viewing v1")).toBeInTheDocument();
    expect(names(await cover())).toEqual(["Copy link", "Copy for AI", "Approve", "Back to draft", "Spec options"]);
    expect(screen.getByRole("button", { name: "Back to current" })).toBeInTheDocument();
  });

  it("while text is unsaved the lifecycle actions fold into the options menu and keep their dialogs", async () => {
    mount("member", { status: "in_review" });
    expect(names(await cover())).toEqual(expect.arrayContaining(["Copy link", "Copy for AI", "Approve"]));
    await userEvent.type(await screen.findByLabelText("Spec content"), " more");
    expect(names(await cover())).toEqual(["Copy link", "Copy for AI", "Spec options"]);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    await openOptions();
    await screen.findByRole("menuitem", { name: "Move to epic: No epic" });
    const items = await menuNames();
    expect(items).toEqual(expect.arrayContaining(["Approve", "Back to draft", "Cancel spec", "Move to epic: No epic"]));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Approve" }));
    const dialog = await screen.findByRole("dialog", { name: "Approve ALY-1 v2?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(specService.transition).toHaveBeenCalledWith("ALY-1", "approve", { version: 2 }));
    expect(screen.getByLabelText("Spec content")).toBeInTheDocument();
  });

  it("below 1280px the cover keeps Copy link and the primary action and folds the rest into the menu", async () => {
    setCoverViewport(false);
    mount("member", { status: "in_review" });
    expect(names(await cover())).toEqual(["Copy link", "Copy for AI", "Approve", "Spec options"]);
    expect((await cover()).className).toContain("flex-wrap");
    await openOptions();
    const items = await menuNames();
    expect(items).toEqual(expect.arrayContaining(["Back to draft", "Cancel spec"]));
    expect(items).not.toContain("Approve");
    cleanup();

    mount("member", { status: "draft" });
    expect(names(await cover())).toEqual(["Copy link", "Copy for AI", "Submit for review", "Spec options"]);
    cleanup();

    mount("member", { status: "done" });
    expect(names(await cover())).toEqual(["Copy link", "Copy for AI", "Spec options"]);
    await openOptions();
    expect(await menuNames()).toEqual(["Reopen"]);
    cleanup();

    mount("viewer", { status: "in_review" });
    expect(names(await cover())).toEqual(["Copy link", "Copy for AI"]);
  });

  it("Move to epic in the options menu moves the spec and lists the movable epics", async () => {
    epicService.list.mockResolvedValue([
      makeEpic({ id: "e1", key: "ALY-E1", title: "Auth" }),
      makeEpic({ id: "e2", key: "ALY-E2", title: "Billing" }),
      makeEpic({ id: "e3", key: "ALY-E3", title: "Dropped", status: "cancelled" }),
    ]);
    mount("member", { status: "draft", epic: { id: "e1", key: "ALY-E1", title: "Auth" } as never });
    await openOptions();
    await screen.findByRole("menuitem", { name: "Move to epic: ALY-E2 · Billing" });
    await screen.findByRole("menuitem", { name: "Move to epic: ALY-E1 · Auth" });
    const items = await menuNames();
    expect(items).toEqual(expect.arrayContaining(["Move to epic: No epic", "Move to epic: ALY-E1 · Auth", "Move to epic: ALY-E2 · Billing"]));
    expect(items.some((item) => item.includes("Dropped"))).toBe(false);
    expect(screen.getByRole("menuitem", { name: "Move to epic: ALY-E1 · Auth" })).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(screen.getByRole("menuitem", { name: "Move to epic: ALY-E2 · Billing" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", { epic_id: "e2" }));
    expect(screen.getByRole("link", { name: "ALY-E1" })).toBeInTheDocument();
  });

  it("Move to epic makes the spec standalone with No epic", async () => {
    epicService.list.mockResolvedValue([makeEpic({ id: "e1", key: "ALY-E1", title: "Auth" })]);
    mount("member", { status: "draft", epic: { id: "e1", key: "ALY-E1", title: "Auth" } as never });
    await openOptions();
    await userEvent.click(await screen.findByRole("menuitem", { name: "Move to epic: No epic" }));
    await waitFor(() => expect(specService.update).toHaveBeenCalledWith("ALY-1", { epic_id: null }));
  });

  it("Move to epic needs spec.content.edit and loads no epics without it", async () => {
    mount("viewer", { status: "draft" });
    await cover();
    expect(screen.queryByRole("button", { name: "Spec options" })).toBeNull();
    expect(epicService.list).not.toHaveBeenCalled();
    cleanup();
    mount("member", { status: "done" });
    expect(names(await cover())).toEqual(["Copy link", "Copy for AI", "Reopen"]);
    expect(screen.queryByRole("button", { name: "Spec options" })).toBeNull();
    expect(epicService.list).not.toHaveBeenCalled();
  });

  it("the cover editor gate and the resolved edit action are equal for every role and status", async () => {
    const statuses: SpecStatus[] = ["draft", "in_review", "approved", "in_progress", "done", "cancelled"];
    for (const role of MATRIX_ROLES) {
      mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
      const client = new QueryClient();
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
      for (const projectStatus of ["active", "archived"] as const) {
        const { result } = renderHook(() => useCanProject({ projectTeamId: "team-own", projectStatus }), { wrapper });
        for (const status of statuses) {
          const spec = makeSpecDetail({ status });
          const barEdit = result.current.specActions(spec).some((action) => action.id === "edit");
          expect(result.current.can("spec.content.edit", { specStatus: status }), `${role} ${projectStatus} ${status}`).toBe(barEdit);
        }
      }
    }
  });

  it("the cover has no Edit control and no Edit content action", async () => {
    mount("member", { status: "approved" });
    await cover();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit content" })).toBeNull();
  });
});
