import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeSpecDetail } from "@/test/fixtures/projects";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";

import { SpecScreen } from "../SpecScreen";
import { codedError, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Role matrix of the spec screen (ALY-72.5: AC-04, AC-13, BR-06). Expected controls are hand-derived from
// the gate inventory rows `spec.content.edit` (project canUpdate + active + spec editable) and `spec.update`
// (canUpdate + active): viewers see nothing editable, writers of the own team see everything on an open spec,
// an archived project or a done spec closes content edits (links stay behind spec.update on done only).

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [] }), useTeamMembers: () => ({ members: [] }) }));
vi.mock("../task/TaskDrawer", () => ({ TaskDrawer: () => null }));
vi.mock("@v2/patterns/document/editor-module", () => ({
  documentEditorExtensions: () => [],
  EDITOR_CHUNK_MARKER: "mock-chunk",
  MarkdownViewer: ({ content }: { content: string }) => <pre>{content}</pre>,
  Editor: () => null,
}));
const specService = vi.hoisted(() => ({ get: vi.fn(), anchors: vi.fn(), coverage: vi.fn(), versions: vi.fn() }));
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
vi.mock("@/services/activity-event.service", () => ({ activityEventService }));
const kbService = vi.hoisted(() => ({ specPages: vi.fn() }));
vi.mock("@/services/kb.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/kb.service")>()),
  kbService,
}));

interface Seen {
  /** The editor with its Publish version… button (viewers and closed specs get the viewer). */
  edit: boolean;
  priority: boolean;
  reviewers: boolean;
  revert: boolean;
}

async function seenAs(role: MatrixRole, spec: Parameters<typeof makeSpecDetail>[0], project = makeProject()): Promise<Seen> {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
  projectService.get.mockResolvedValue(project);
  specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", current_version: 2, ...spec }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/projects/ALY/specs/ALY-1"]}>
        <ConfirmProvider>
          <Routes>
            <Route path="/projects/:projectKey/specs/:specKey" element={<SpecScreen />} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { level: 1 });
  await userEvent.click(within(screen.getByRole("toolbar", { name: "Spec sections" })).getByRole("button", { name: /^History/ }));
  await screen.findByLabelText("Select v1");
  const seen: Seen = {
    // spec.content.edit (ALY-139): the content is the editor with its Publish version… button, never behind an Edit button.
    edit: screen.queryByRole("button", { name: "Publish version…" }) !== null,
    priority: screen.queryByRole("button", { name: /^Priority:/ }) !== null,
    reviewers: screen.queryByRole("button", { name: /^Reviewers:/ }) !== null,
    revert: screen.queryByRole("button", { name: "Revert to v1" }) !== null,
  };
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  cleanup();
  return seen;
}

async function coverAs(role: MatrixRole, spec: Parameters<typeof makeSpecDetail>[0], project = makeProject()) {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
  projectService.get.mockResolvedValue(project);
  specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", current_version: 2, ...spec }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/projects/ALY/specs/ALY-1"]}>
        <ConfirmProvider>
          <Routes>
            <Route path="/projects/:projectKey/specs/:specKey" element={<SpecScreen />} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const bar = await screen.findByRole("toolbar", { name: "Spec actions" });
  const seen = within(bar)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "");
  cleanup();
  return seen;
}

const NOBODY: Seen = { edit: false, priority: false, reviewers: false, revert: false };
const EVERYTHING: Seen = { edit: true, priority: true, reviewers: true, revert: true };

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  specService.anchors.mockResolvedValue([]);
  specService.coverage.mockResolvedValue({ covered: [], uncovered: [], tasks_without_refs: [], deprecated_refs: [] });
  specService.versions.mockResolvedValue([
    { version: 2, title: "T", change_note: null, created_by: { id: "u1", name: "Ana" }, created_at: "2026-09-02T10:00:00Z", approvals_count: 0, is_current: true },
    { version: 1, title: "T", change_note: null, created_by: { id: "u1", name: "Ana" }, created_at: "2026-09-01T10:00:00Z", approvals_count: 0, is_current: false },
  ]);
  taskService.list.mockResolvedValue([]);
  epicService.list.mockResolvedValue([]);
  commentService.getComments.mockResolvedValue([]);
  activityEventService.getActivityEvents.mockResolvedValue([]);
  kbService.specPages.mockReset();
  kbService.specPages.mockResolvedValue({ spec_id: "s1", items: [], next_cursor: null });
});

afterEach(() => {
  cleanup();
  restoreViewport();
});

describe("spec screen role matrix", () => {
  it("each role sees the controls of spec.content.edit and spec.update on an open spec", async () => {
    for (const role of MATRIX_ROLES) {
      const expected = role === "viewer" ? NOBODY : EVERYTHING;
      expect(await seenAs(role, { status: "draft" }), role).toEqual(expected);
    }
  });

  it("a done spec closes content edits and keeps reviewers (links) for writers", async () => {
    expect(await seenAs("viewer", { status: "done" })).toEqual(NOBODY);
    for (const role of ["member", "projects:manage", "admin"] as const) {
      expect(await seenAs(role, { status: "done" }), role).toEqual({ edit: false, priority: false, reviewers: true, revert: false });
    }
  });

  it("an archived project closes every edit", async () => {
    for (const role of MATRIX_ROLES) {
      expect(await seenAs(role, { status: "draft" }, makeProject({ status: "archived" })), role).toEqual(NOBODY);
    }
  });

  // The default test viewport is below 1280px, so Reopen is folded into the options menu.
  it("the cover lifecycle chips follow spec.update and the options menu follows spec.content.edit", async () => {
    for (const role of MATRIX_ROLES) {
      expect(await coverAs(role, { status: "draft" }), role).toEqual(
        role === "viewer" ? ["Copy link", "Copy for AI"] : ["Copy link", "Copy for AI", "Submit for review", "Spec options"],
      );
      expect(await coverAs(role, { status: "done" }), role).toEqual(role === "viewer" ? ["Copy link", "Copy for AI"] : ["Copy link", "Copy for AI", "Spec options"]);
      expect(await coverAs(role, { status: "draft" }, makeProject({ status: "archived" })), role).toEqual(["Copy link", "Copy for AI"]);
    }
  });

  // kb.spec-pages depends on the server capability only (BR-06): every role sees the footer section when
  // the API answers, and none when it answers 403.
  it("the KB pages footer follows the server capability for every role", async () => {
    const mount = (role: MatrixRole) => {
      mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
      projectService.get.mockResolvedValue(makeProject());
      specService.get.mockResolvedValue(makeSpecDetail({ key: "ALY-1", id: "s1", current_version: 2, status: "draft" }));
      render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}>
          <MemoryRouter initialEntries={["/projects/ALY/specs/ALY-1"]}>
            <ConfirmProvider>
              <Routes>
                <Route path="/projects/:projectKey/specs/:specKey" element={<SpecScreen />} />
              </Routes>
            </ConfirmProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
    };
    for (const role of MATRIX_ROLES) {
      mount(role);
      await screen.findByRole("heading", { level: 1 });
      expect(await screen.findByRole("region", { name: "Knowledge base pages" }), role).toBeInTheDocument();
      cleanup();
      kbService.specPages.mockRejectedValue(codedError(403, "KB_FORBIDDEN", "No KB access"));
      mount(role);
      await screen.findByRole("heading", { level: 1 });
      await waitFor(() => expect(kbService.specPages).toHaveBeenCalled());
      await waitFor(() => expect(screen.queryByRole("region", { name: "Knowledge base pages" }), role).toBeNull());
      cleanup();
      kbService.specPages.mockReset();
      kbService.specPages.mockResolvedValue({ spec_id: "s1", items: [], next_cursor: null });
    }
  });
});
