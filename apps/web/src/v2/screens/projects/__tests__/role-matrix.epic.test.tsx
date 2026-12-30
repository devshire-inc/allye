import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeEpic } from "@/test/fixtures/projects";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";

import { EpicScreen } from "../EpicScreen";
import { makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Role matrix of the epic screen (ALY-72.10: AC-09, AC-13, BR-06). Hand-derived from the gate inventory rows
// epic.update (Cancel / Reopen), epic.title.edit, epic.description.edit and epic.spec.create: writers of the
// own team act on an open epic; a cancelled epic closes title, description and + Spec but keeps Reopen; an
// archived project closes everything; the viewer reads only. The autosave chip (ALY-135.1) follows
// epic.description.edit: it is mounted only where the description autosaves.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("../task/TaskDrawer", () => ({
  TaskDrawer: ({ canUpdate }: { canUpdate?: boolean }) => <div data-testid="task-drawer" data-can-update={String(!!canUpdate)} />,
}));
vi.mock("../group/MarkdownField", () => ({
  MarkdownField: () => <div />,
  MarkdownText: () => <div />,
}));
vi.mock("@v2/patterns/document/editor-module", () => ({
  documentEditorExtensions: () => [],
  EDITOR_CHUNK_MARKER: "mock-chunk",
  MarkdownViewer: ({ kb }: { kb?: object }) => <div data-testid="viewer" data-kb={JSON.stringify(kb ?? null)} />,
  Editor: () => <button type="button">Description editor</button>,
}));
const epicService = vi.hoisted(() => ({ get: vi.fn() }));
const projectService = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/comment.service", () => ({ commentService: { getComments: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/activity-event.service", () => ({ activityEventService: { getActivityEvents: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/storage.service", () => ({ storageService: { listAttachments: vi.fn().mockResolvedValue([]) } }));

interface Seen {
  title: boolean;
  description: boolean;
  chip: boolean;
  viewer: boolean;
  editButton: boolean;
  newSpec: boolean;
  cancel: boolean;
  reopen: boolean;
}

async function seenAs(
  role: MatrixRole,
  epicStatus: "in_progress" | "cancelled",
  projectStatus: "active" | "archived" = "active",
  search = "",
): Promise<Seen> {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
  projectService.get.mockResolvedValue(makeProject({ status: projectStatus }));
  epicService.get.mockResolvedValue({ ...makeEpic({ id: "e1", key: "ALY-E1", title: "Authentication", status: epicStatus }), specs: [] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/projects/ALY/epics/ALY-E1${search}`]}>
        <ConfirmProvider>
          <Routes>
            <Route path="/projects/:projectKey/epics/:epicKey" element={<EpicScreen />} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { level: 1 });
  // The project loads separately from the epic: wait until the gate context settled for writers.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const seen: Seen = {
    title: screen.queryByRole("textbox", { name: "Epic title" }) !== null,
    description: screen.queryByRole("button", { name: "Description editor" }) !== null,
    chip: document.querySelector('[data-part="cover-bar"] [data-save-state]') !== null,
    // The read-only body is the strict viewer (kb={{}}), never an Edit button (ALY-133 AC-06).
    viewer: screen.queryByTestId("viewer")?.getAttribute("data-kb") === "{}",
    editButton: screen.queryByRole("button", { name: /^edit/i }) !== null,
    newSpec: screen.queryByRole("button", { name: "New spec" }) !== null,
    cancel: false,
    reopen: screen.queryByRole("button", { name: "Reopen epic" }) !== null,
  };
  // Last: an open menu hides the rest of the page from the accessibility tree.
  const menu = screen.queryByRole("button", { name: "Epic actions" });
  if (menu) {
    await userEvent.click(menu);
    seen.cancel = screen.queryByRole("menuitem", { name: "Cancel epic" }) !== null;
  }
  cleanup();
  return seen;
}

const NOBODY: Seen = { title: false, description: false, chip: false, viewer: true, editButton: false, newSpec: false, cancel: false, reopen: false };
const OPEN_WRITER: Seen = { title: true, description: true, chip: true, viewer: false, editButton: false, newSpec: true, cancel: true, reopen: false };
const CANCELLED_WRITER: Seen = { title: false, description: false, chip: false, viewer: true, editButton: false, newSpec: false, cancel: false, reopen: true };
const WRITES: Record<MatrixRole, boolean> = { viewer: false, member: true, "projects:manage": true, admin: true };

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  restoreViewport();
});

describe("role matrix: epic screen", () => {
  it.each(MATRIX_ROLES)("open epic, %s", async (role) => {
    expect(await seenAs(role, "in_progress")).toEqual(WRITES[role] ? OPEN_WRITER : NOBODY);
  });

  it.each(MATRIX_ROLES)("cancelled epic, %s", async (role) => {
    expect(await seenAs(role, "cancelled")).toEqual(WRITES[role] ? CANCELLED_WRITER : NOBODY);
  });

  it.each(MATRIX_ROLES)("task drawer canUpdate follows project.task.update, %s", async (role) => {
    await seenAs(role, "in_progress", "active", "?task=ALY-1.1");
    // seenAs cleans up; render again to read the drawer flag.
    mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
    const flag = async (projectStatus: "active" | "archived") => {
      projectService.get.mockResolvedValue(makeProject({ status: projectStatus }));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
      render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={["/projects/ALY/epics/ALY-E1?task=ALY-1.1"]}>
            <ConfirmProvider>
              <Routes>
                <Route path="/projects/:projectKey/epics/:epicKey" element={<EpicScreen />} />
              </Routes>
            </ConfirmProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      const drawer = await screen.findByTestId("task-drawer");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const value = drawer.getAttribute("data-can-update");
      cleanup();
      return value;
    };
    expect(await flag("active")).toBe(String(WRITES[role]));
    expect(await flag("archived")).toBe("false");
  });

  it.each(MATRIX_ROLES)("archived project, %s", async (role) => {
    expect(await seenAs(role, "in_progress", "archived")).toEqual(NOBODY);
  });
});
