import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Project } from "@/types/projects.types";
import { MATRIX_ROLES, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";

import { SpecsTab } from "../SpecsTab";
import { makeProject, pageOf, restoreViewport, setViewport } from "./project-test-utils";
import { APPS, specFixtures } from "./specs-test-utils";

// Role matrix of the specs tab (ALY-72.4: AC-13, BR-03). Expected controls are hand-derived from the gate
// inventory rows `project.spec.create` (canCreate + active) and `project.spec.update` (canUpdate + active):
// viewers see no New spec and no state actions, writers of the own team see both, an archived project
// closes both, and another team's project needs projects:manage. Open, Copy link and the filters are
// ungated in v1 and stay visible to everyone.

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [] }) }));
const specService = vi.hoisted(() => ({ listPage: vi.fn(), get: vi.fn(), transition: vi.fn() }));
const epicService = vi.hoisted(() => ({ list: vi.fn() }));
const projectService = vi.hoisted(() => ({ listApps: vi.fn() }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/project.service", () => ({ projectService }));

interface Seen {
  newSpec: boolean;
  /** Menu items of a draft row besides Open and Copy link. */
  stateActions: string[];
  /** The draft card can be picked up on the board. */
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
            <SpecsTab projectKey={project.key} project={project} />
          </ConfirmProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

  // Phone board: the "Move to" menu exists only for cards the user can move.
  setViewport(false);
  const board = renderTab("/projects/ALY/specs");
  await screen.findByText("Login with magic link");
  const drag = screen.queryByRole("button", { name: "ALY-1 move" }) !== null;
  const newSpec = screen.queryByRole("button", { name: "New spec" }) !== null;
  board.unmount();

  setViewport(true);
  renderTab("/projects/ALY/specs?view=list&group=none");
  await screen.findByText("Login with magic link");
  const { default: userEvent } = await import("@testing-library/user-event");
  await userEvent.click(screen.getByRole("button", { name: "ALY-1 actions" }));
  const items = (await screen.findAllByRole("menuitem")).map((item) => item.textContent ?? "");
  cleanup();
  return { newSpec, drag, stateActions: items.filter((label) => label !== "Open" && label !== "Copy link") };
}

const NOBODY: Seen = { newSpec: false, stateActions: [], drag: false };
const WRITER: Seen = { newSpec: true, stateActions: ["Submit for review", "Edit", "Cancel spec"], drag: true };

const OWN: Record<MatrixRole, Seen> = { viewer: NOBODY, member: WRITER, "projects:manage": WRITER, admin: WRITER };
const OTHER_TEAM: Record<MatrixRole, Seen> = { viewer: NOBODY, member: NOBODY, "projects:manage": WRITER, admin: WRITER };

beforeEach(() => {
  specService.listPage.mockResolvedValue(pageOf(specFixtures()));
  epicService.list.mockResolvedValue([]);
  projectService.listApps.mockResolvedValue(APPS);
});
afterEach(() => {
  cleanup();
  restoreViewport();
  vi.clearAllMocks();
});

describe("specs tab role matrix", () => {
  it.each(MATRIX_ROLES)("%s sees the actions of project.spec.create and project.spec.update on an own-team project", async (role) => {
    expect(await seenAs(role, makeProject())).toEqual(OWN[role]);
  });

  it.each(MATRIX_ROLES)("%s sees the actions of another team's project", async (role) => {
    expect(await seenAs(role, makeProject({ team: { id: "team-other", name: "Other" } }))).toEqual(OTHER_TEAM[role]);
  });

  it.each(MATRIX_ROLES)("%s sees no write action on an archived project", async (role) => {
    expect(await seenAs(role, makeProject({ status: "archived" }))).toEqual(NOBODY);
  });
});
