import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Project } from "@/types/projects.types";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";

import { TasksTab } from "../TasksTab";
import { makeProject, pageOf, restoreViewport, setViewport } from "./project-test-utils";
import { taskFixtures, taskSpecs } from "./tasks-test-utils";

// Role matrix of the tasks tab (ALY-72.7: AC-13, BR-03). Expected controls are hand-derived from the gate
// inventory rows `project.task.create` (canCreate + active) and `project.task.update` (canUpdate + active):
// viewers see no New task, no state actions, no selection and no drag; writers of the own team see all of them,
// an archived project closes them, and another team's project needs projects:manage. Open, View spec,
// Copy link and the filters are ungated in v1 and stay visible to everyone.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [] }) }));
const taskService = vi.hoisted(() => ({ listPage: vi.fn() }));
const specService = vi.hoisted(() => ({ listPage: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/epic.service", () => ({ epicService }));

interface Seen {
  newTask: boolean;
  /** Menu items of a todo card besides Open and View spec. */
  cardActions: string[];
  /** Row selection and the assign control exist. */
  select: boolean;
  assign: boolean;
  /** The todo card can be picked up (phone "Move to" menu exists). */
  drag: boolean;
}

async function seenAs(role: MatrixRole, project: Project): Promise<Seen> {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const renderTab = (path: string) =>
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <ConfirmProvider>
            <TasksTab projectKey={project.key} project={project} />
          </ConfirmProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

  setViewport(false);
  const board = renderTab("/projects/ALY/tasks");
  await screen.findByText("Create endpoint");
  const drag = screen.queryByRole("button", { name: "ALY-1.1 move" }) !== null;
  const newTask = screen.queryByRole("button", { name: "New task" }) !== null;
  const assign = screen.queryByRole("button", { name: "Assignee of ALY-1.1" }) !== null;
  await userEvent.click(screen.getByRole("button", { name: "Actions for ALY-1.1" }));
  const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent ?? "");
  board.unmount();

  setViewport(true);
  renderTab("/projects/ALY/tasks?view=list");
  await screen.findByText("Create endpoint");
  const select = screen.queryByRole("checkbox", { name: "Select ALY-1.1" }) !== null;
  cleanup();
  return {
    newTask,
    drag,
    assign,
    select,
    cardActions: items.filter((label) => label !== "Open" && label !== "View spec ALY-1"),
  };
}

const NOBODY: Seen = { newTask: false, cardActions: [], select: false, assign: false, drag: false };
const WRITER: Seen = { newTask: true, cardActions: ["Start", "Cancel task"], select: true, assign: true, drag: true };

const OWN: Record<MatrixRole, Seen> = { viewer: NOBODY, member: WRITER, "projects:manage": WRITER, admin: WRITER };
const OTHER_TEAM: Record<MatrixRole, Seen> = { viewer: NOBODY, member: NOBODY, "projects:manage": WRITER, admin: WRITER };

beforeEach(() => {
  taskService.listPage.mockResolvedValue(pageOf(taskFixtures()));
  specService.listPage.mockResolvedValue(pageOf(taskSpecs()));
  epicService.list.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  restoreViewport();
  vi.clearAllMocks();
});

describe("tasks tab role matrix", () => {
  it.each(MATRIX_ROLES)("%s sees the actions of project.task.create and project.task.update on an own-team project", async (role) => {
    expect(await seenAs(role, makeProject())).toEqual(OWN[role]);
  });

  it.each(MATRIX_ROLES)("%s sees the actions of another team's project", async (role) => {
    expect(await seenAs(role, makeProject({ team: { id: "team-other", name: "Other" } }))).toEqual(OTHER_TEAM[role]);
  });

  it.each(MATRIX_ROLES)("%s sees no write action on an archived project", async (role) => {
    expect(await seenAs(role, makeProject({ status: "archived" }))).toEqual(NOBODY);
  });
});
