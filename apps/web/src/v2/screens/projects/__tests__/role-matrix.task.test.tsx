import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeTaskDetail } from "@/test/fixtures/projects";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";

import { makeApp, makeProject, restoreViewport, setViewport } from "./project-test-utils";
import { renderTaskScreen } from "./task-test-utils";

// Role matrix of the task screen (ALY-72.9: AC-08, AC-13, BR-03). Hand-derived from the gate inventory rows
// task.update (transition buttons, Cancel, dependency add / remove) and task.fields.edit (title, files,
// verify, refs, notes, priority, assignee; branch and PR stay editable on done / cancelled tasks): writers
// of the own team act on an active project; an archived project and the viewer read only.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [] }), useTeamMembers: () => ({ members: [] }) }));
vi.mock("../group/MarkdownField", () => ({
  // The autosaved notes field (ALY-135.2) is the MarkdownField labelled "Notes"; the comment composer renders nothing.
  MarkdownField: ({ label }: { label?: string }) => (label === "Notes" ? <button type="button">Notes editor</button> : <div />),
  MarkdownText: () => <div />,
}));
const taskService = vi.hoisted(() => ({ get: vi.fn(), list: vi.fn() }));
const projectService = vi.hoisted(() => ({ get: vi.fn(), listApps: vi.fn() }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/services/spec.service", () => ({ specService: { anchors: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/comment.service", () => ({ commentService: { getComments: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/activity-event.service", () => ({ activityEventService: { getActivityEvents: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/storage.service", () => ({ storageService: { listAttachments: vi.fn().mockResolvedValue([]) } }));

interface Seen {
  transition: boolean;
  title: boolean;
  files: boolean;
  notes: boolean;
  priority: boolean;
  addDependency: boolean;
  branch: boolean;
  cancel: boolean;
}

async function seenAs(
  role: MatrixRole,
  taskStatus: "todo" | "done",
  projectStatus: "active" | "archived" = "active",
): Promise<Seen> {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
  projectService.get.mockResolvedValue(makeProject({ status: projectStatus }));
  projectService.listApps.mockResolvedValue([makeApp()]);
  taskService.get.mockResolvedValue(makeTaskDetail({ status: taskStatus, title: "Create endpoint" }));
  taskService.list.mockResolvedValue([]);
  renderTaskScreen();
  await screen.findByRole("heading", { level: 1, name: "Create endpoint" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const has = (name: string, role_: "button" | "link" = "button") => screen.queryByRole(role_, { name }) !== null;
  const seen: Seen = {
    transition: has(taskStatus === "todo" ? "Start" : "Reopen"),
    title: has("Edit title"),
    files: has("Edit files"),
    notes: has("Notes editor"),
    priority: screen.queryByRole("button", { name: /priority/i }) !== null,
    addDependency: has("Add dependency"),
    branch: has("Edit branch"),
    cancel: false,
  };
  // Last: an open menu hides the rest of the page from the accessibility tree.
  await userEvent.click(screen.getByRole("button", { name: "More task actions" }));
  seen.cancel = screen.queryByRole("menuitem", { name: "Cancel task" }) !== null;
  cleanup();
  return seen;
}

const NOBODY: Seen = { transition: false, title: false, files: false, notes: false, priority: false, addDependency: false, branch: false, cancel: false };
const OPEN_WRITER: Seen = { transition: true, title: true, files: true, notes: true, priority: true, addDependency: true, branch: true, cancel: true };
const DONE_WRITER: Seen = { ...NOBODY, transition: true, addDependency: true, branch: true };
const WRITES: Record<MatrixRole, boolean> = { viewer: false, member: true, "projects:manage": true, admin: true };

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
});
afterEach(() => {
  cleanup();
  restoreViewport();
});

describe("role matrix: task screen", () => {
  it.each(MATRIX_ROLES)("open task, %s", async (role) => {
    expect(await seenAs(role, "todo")).toEqual(WRITES[role] ? OPEN_WRITER : NOBODY);
  });

  it.each(MATRIX_ROLES)("done task, %s", async (role) => {
    expect(await seenAs(role, "done")).toEqual(WRITES[role] ? DONE_WRITER : NOBODY);
  });

  it.each(MATRIX_ROLES)("archived project, %s", async (role) => {
    expect(await seenAs(role, "todo", "archived")).toEqual(NOBODY);
  });
});
