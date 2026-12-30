import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MATRIX_ROLES, MATRIX_TEAMS, roleAuth, type MatrixRole } from "@v2/access/testing";
import { ConfirmProvider } from "@v2/ui";

import { closeCreateFlow } from "../create/create-flow";
import { ProjectGroup } from "../ProjectGroup";
import { makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Role matrix of the project group (ALY-72.3: AC-02, AC-10, BR-02, BR-06): per role, the visible actions of
// the header, overview and settings equal the project.* rows of the gate inventory (hand-derived: writers =
// member, projects:manage, admin on their own team; the viewer reads only).

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
const mockGet = vi.fn();
vi.mock("@/services/project.service", async () => {
  const fixtures = await import("./project-test-utils");
  return {
    projectService: {
      get: (...a: unknown[]) => mockGet(...a),
      overview: () => Promise.resolve(fixtures.makeOverview()),
      listApps: () => Promise.resolve([fixtures.makeApp()]),
    },
  };
});
vi.mock("@/services/spec.service", () => ({ specService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("../task/TaskDrawer", () => ({
  TaskDrawer: ({ canUpdate }: { canUpdate?: boolean }) => <div data-testid="task-drawer" data-can-update={String(canUpdate)} />,
}));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@v2/patterns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@v2/patterns")>()),
  LazyEditor: () => <div />,
  LazyMarkdownViewer: () => <div />,
}));

const WRITES: Record<MatrixRole, boolean> = { viewer: false, member: true, "projects:manage": true, admin: true };

function renderTab(tab: "overview" | "settings", search = "") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/projects/ALY/${tab}${search}`]}>
        <ConfirmProvider>
          <Routes>
            <Route path="/projects/:projectKey/*" element={<ProjectGroup />} />
          </Routes>
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  mockGet.mockResolvedValue(makeProject({ team: { id: MATRIX_TEAMS.own, name: "Own team" } }));
});

afterEach(() => {
  cleanup();
  closeCreateFlow();
  restoreViewport();
});

describe("project group role matrix", () => {
  it.each(MATRIX_ROLES)("%s sees the project.* actions its gates allow", async (role) => {
    mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
    const writer = WRITES[role];

    renderTab("overview");
    await screen.findByRole("heading", { level: 1 });
    await screen.findByText("Shell");
    expect(!!screen.queryByRole("button", { name: "Project actions" })).toBe(writer);
    expect(!!screen.queryByRole("button", { name: "New epic" })).toBe(writer);
    // Ungated v1 controls stay visible for every role.
    expect(screen.getByRole("link", { name: /knowledge base of/i })).toBeInTheDocument();
    cleanup();

    renderTab("settings");
    const name = await screen.findByLabelText("Name");
    await screen.findByRole("table", { name: "Apps" });
    await waitFor(() => expect(screen.getAllByText("allye-app").length).toBeGreaterThan(0));
    expect(!name.hasAttribute("disabled")).toBe(writer);
    expect(!!screen.queryByRole("button", { name: "New app" })).toBe(writer);
    expect(!!screen.queryByRole("button", { name: "Actions for allye-app" })).toBe(writer);
    expect(!!screen.queryByTestId("project-danger-zone")).toBe(writer);
  });

  it("a member of another team reads only; projects:manage and admin write", async () => {
    mockGet.mockResolvedValue(makeProject({ team: { id: MATRIX_TEAMS.other, name: "Other team" } }));
    const outcomes: Record<string, boolean> = {};
    for (const role of ["member", "projects:manage", "admin"] as const) {
      mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
      renderTab("overview");
      await screen.findByRole("heading", { level: 1 });
      await waitFor(() => expect(screen.getByText("Shell")).toBeInTheDocument());
      outcomes[role] = !!screen.queryByRole("button", { name: "New epic" });
      cleanup();
    }
    expect(outcomes).toEqual({ member: false, "projects:manage": true, admin: true });
  });

  it("an archived project keeps Archive actions but hides New epic and the edits", async () => {
    mockGet.mockResolvedValue(makeProject({ status: "archived", team: { id: MATRIX_TEAMS.own, name: "Own team" } }));
    mockUseAuth.mockReturnValue({ ...roleAuth("member"), user: { id: "u1" } });
    renderTab("overview");
    await screen.findByText("Shell");
    expect(screen.getByRole("button", { name: "Project actions" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New epic" })).toBeNull();
    cleanup();
    renderTab("settings");
    expect(await screen.findByTestId("project-danger-zone")).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "New app" })).toBeNull();
  });

  it("the task drawer gets canUpdate = project.task.update (writer, viewer, archived)", async () => {
    const drawer = async (role: MatrixRole, status: "active" | "archived") => {
      mockGet.mockResolvedValue(makeProject({ status, team: { id: MATRIX_TEAMS.own, name: "Own team" } }));
      mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
      renderTab("overview", "?task=ALY-1.1");
      const el = await screen.findByTestId("task-drawer");
      const value = el.getAttribute("data-can-update");
      cleanup();
      return value;
    };
    expect(await drawer("member", "active")).toBe("true");
    expect(await drawer("viewer", "active")).toBe("false");
    expect(await drawer("member", "archived")).toBe("false");
  });
});
