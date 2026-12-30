import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AxiosError, type AxiosResponse } from "axios";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { teamScopeStore } from "@/lib/team-scope-store";
import type { ProjectSummary } from "@/types/projects.types";
import { roleAuth } from "@v2/access/testing";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { ConfirmProvider, Toaster } from "@v2/ui";

import { closeCreateFlow, getCreateFlowRequest } from "../create/create-flow";
import { ProjectsList } from "../ProjectsList";

// Projects list (ALY-72.2: AC-01, AC-12, AC-16, BR-02).

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
const mockList = vi.fn();
const mockArchive = vi.fn();
const mockUnarchive = vi.fn();
vi.mock("@/services/project.service", () => ({
  projectService: {
    list: (...args: unknown[]) => mockList(...args),
    archive: (...args: unknown[]) => mockArchive(...args),
    unarchive: (...args: unknown[]) => mockUnarchive(...args),
  },
}));
const mockRealtime = vi.fn();
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => mockRealtime() }));

const TEAMS = [
  { id: "t1", name: "Development", role: "member" },
  { id: "t2", name: "Design", role: "member" },
];

function project(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: "p1",
    key: "ALY",
    name: "Allye",
    description: "Shared **workspace** for teams",
    status: "active",
    team: { id: "t1", name: "Development" },
    specs_count: 4,
    specs_total: 5,
    specs_done: 2,
    specs_done_percent: 50,
    tasks_total: 10,
    tasks_done: 5,
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

const ALLYE = project();
const SHOP_SPACE = project({ id: "p2", key: "SHOP", name: "ShopApp", description: null, specs_count: 0, specs_total: 0, specs_done: 0, specs_done_percent: 0, tasks_total: 0, tasks_done: 0 });

function signIn(patch: Record<string, unknown> = {}) {
  mockUseAuth.mockReturnValue({ ...roleAuth("member"), teams: TEAMS, currentTeamId: "t1", team: TEAMS[0], user: { id: "u1" }, ...patch });
}

const originalMatchMedia = window.matchMedia;
function setViewport(desktop: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? desktop : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const PAGE_GRID = 'div.pointer-events-none[data-tone="b"]';
const pageGrid = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(PAGE_GRID)).filter((el) => el.style.backgroundSize === "22px 22px");

function codedError(status: number, code: string, message: string): AxiosError {
  const config = { url: "/api/projects", method: "get" } as never;
  const response = { status, data: { error: { statusCode: status, message: { code, message } } }, headers: {}, config, statusText: "" } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

function screenTree() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ConfirmProvider>
          <Toaster />
          <ProjectsList />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderList() {
  return render(screenTree());
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  signIn();
  mockList.mockResolvedValue([ALLYE, SHOP_SPACE]);
});

afterEach(() => {
  cleanup();
  closeCreateFlow();
  window.matchMedia = originalMatchMedia;
});

describe("ProjectsList", () => {
  it("lays the page grid behind the content on desktop and none on phones (ALY-130 AC-08, AC-10)", async () => {
    const view = renderList();
    await screen.findByText("Allye");
    const grids = pageGrid(view.container);
    expect(grids).toHaveLength(1);
    expect(grids[0]).toHaveClass("-z-10");
    expect(grids[0]?.parentElement).toHaveClass("relative", "isolate");
    view.unmount();

    setViewport(false);
    const phone = renderList();
    await screen.findByText("Allye");
    expect(pageGrid(phone.container)).toHaveLength(0);
  });

  it("renders the title, the visible count and the team eyebrow", async () => {
    renderList();
    expect(await screen.findByRole("heading", { level: 1, name: /projects/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("2 projects")).toHaveTextContent("2"));
    expect(screen.getByText("$ development / projects")).toBeInTheDocument();
  });

  it("renders a card per project with key, status, name and description", async () => {
    renderList();
    const card = await screen.findByTestId("project-card-ALY");
    expect(within(card).getByText("ALY")).toBeInTheDocument();
    expect(within(card).getByText("Active")).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Allye" })).toHaveAttribute("href", "/projects/ALY");
    expect(within(card).getByTestId("project-card-description")).toHaveTextContent("Shared workspace for teams");
    expect(within(card).getByText("Development")).toBeInTheDocument();
    expect(within(screen.getByTestId("project-card-SHOP")).getByText("No description")).toBeInTheDocument();
  });

  it("card progress counts non-cancelled specs and hides the bar when empty", async () => {
    renderList();
    const card = await screen.findByTestId("project-card-ALY");
    expect(within(card).getByText("2/4 · 50%")).toBeInTheDocument();
    expect(within(card).getByRole("progressbar", { name: "Specs progress" })).toHaveAttribute("aria-valuenow", "50");
    const empty = screen.getByTestId("project-card-SHOP");
    expect(within(empty).getByText("No specs yet")).toBeInTheDocument();
    expect(within(empty).queryByRole("progressbar")).toBeNull();
  });

  it("archives from the card menu after confirmation and never offers delete", async () => {
    const user = userEvent.setup();
    mockArchive.mockResolvedValue({ key: "ALY" });
    renderList();
    await user.click(await screen.findByRole("button", { name: "Actions for Allye" }));
    expect(screen.getByRole("menuitem", { name: "Open" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /delete/i })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Archive" }));
    expect(mockArchive).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(mockArchive).toHaveBeenCalledWith("ALY"));
  });

  it("an archived card offers Unarchive", async () => {
    const user = userEvent.setup();
    mockList.mockResolvedValue([project({ status: "archived" })]);
    mockUnarchive.mockResolvedValue({ key: "ALY" });
    renderList();
    await user.click(await screen.findByRole("button", { name: "Actions for Allye" }));
    await user.click(screen.getByRole("menuitem", { name: "Unarchive" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Unarchive" }));
    await waitFor(() => expect(mockUnarchive).toHaveBeenCalledWith("ALY"));
  });

  it("filters locally by name or key", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByTestId("project-card-ALY");
    const calls = mockList.mock.calls.length;
    await user.type(screen.getByRole("textbox", { name: "Search projects" }), "shop");
    expect(screen.queryByTestId("project-card-ALY")).toBeNull();
    expect(screen.getByTestId("project-card-SHOP")).toBeInTheDocument();
    expect(mockList.mock.calls.length).toBe(calls);
  });

  it("team filter defaults to the active team and follows it when it changes", async () => {
    const user = userEvent.setup();
    const view = renderList();
    await waitFor(() => expect(mockList).toHaveBeenCalledWith({ team_id: "t1", status: "active" }));
    await user.click(screen.getByRole("button", { name: "team: Development" }));
    await user.click(screen.getByRole("option", { name: "All teams" }));
    await waitFor(() => expect(mockList).toHaveBeenLastCalledWith({ status: "active" }));
    signIn({ currentTeamId: "t2", team: TEAMS[1] });
    view.rerender(screenTree());
    await waitFor(() => expect(mockList).toHaveBeenLastCalledWith({ team_id: "t2", status: "active" }));
  });

  it("under a ready team scope sends the selected team by default and no team for All teams (ALY-156 BR-10, AC-11)", async () => {
    // The API answers a team_id with that team's projects only, and every team's without one.
    mockList.mockImplementation(async (f: { team_id?: string }) => (f.team_id === "t1" ? [ALLYE] : [ALLYE, SHOP_SPACE]));
    teamScopeStore.setReady("t1", true);
    const user = userEvent.setup();
    renderList();
    await waitFor(() => expect(mockList).toHaveBeenCalledWith({ team_id: "t1", status: "active" }));
    await screen.findByTestId("project-card-ALY");
    expect(screen.queryByTestId("project-card-SHOP")).toBeNull();
    await user.click(screen.getByRole("button", { name: "team: Development" }));
    await user.click(screen.getByRole("option", { name: "All teams" }));
    await waitFor(() => expect(mockList).toHaveBeenLastCalledWith({ status: "active" }));
    expect(await screen.findByTestId("project-card-SHOP")).toBeInTheDocument();
  });

  it("falls back to All teams when there is no active team", async () => {
    signIn({ currentTeamId: null, team: null });
    renderList();
    await waitFor(() => expect(mockList).toHaveBeenCalledWith({ status: "active" }));
    expect(screen.getByRole("button", { name: "team: All teams" })).toBeInTheDocument();
    cleanup();
    signIn({ teams: [], currentTeamId: null, team: null });
    renderList();
    await screen.findByTestId("project-card-ALY");
    expect(screen.queryByRole("button", { name: /^team:/ })).toBeNull();
  });

  it("status filter sends the status to the API", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByTestId("project-card-ALY");
    await user.click(screen.getByRole("button", { name: "status: Active" }));
    await user.click(screen.getByRole("option", { name: "Archived" }));
    await waitFor(() => expect(mockList).toHaveBeenLastCalledWith({ team_id: "t1", status: "archived" }));
    await user.click(screen.getByRole("button", { name: "status: Archived" }));
    await user.click(screen.getByRole("option", { name: "All statuses" }));
    await waitFor(() => expect(mockList).toHaveBeenLastCalledWith({ team_id: "t1" }));
  });

  it("New project opens the composer on desktop and phone", async () => {
    const user = userEvent.setup();
    renderList();
    await user.click(await screen.findByRole("button", { name: "New project" }));
    expect(getCreateFlowRequest()).toEqual({ kind: "project" });
    cleanup();
    closeCreateFlow();
    setViewport(false);
    renderList();
    await user.click(await screen.findByRole("button", { name: "New project" }));
    expect(getCreateFlowRequest()).toEqual({ kind: "project" });
  });

  it("shows skeleton cards while loading", () => {
    mockList.mockReturnValue(new Promise(() => {}));
    renderList();
    expect(screen.getAllByTestId("project-skeleton")).toHaveLength(3);
  });

  it("shows the empty state with the create action", async () => {
    mockList.mockResolvedValue([]);
    renderList();
    expect(await screen.findByText("No projects yet")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New project" })).toHaveLength(2);
  });

  it("shows the no-match state for a search", async () => {
    const user = userEvent.setup();
    renderList();
    await screen.findByTestId("project-card-ALY");
    await user.type(screen.getByRole("textbox", { name: "Search projects" }), "zzz");
    expect(screen.getByText("No projects match your search")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "New project" })).toHaveLength(1);
  });

  it("shows the no-access state without projects:select", () => {
    signIn({ permissions: [] });
    renderList();
    expect(screen.getByText("You don't have access to Projects.")).toBeInTheDocument();
    expect(mockList).not.toHaveBeenCalled();
  });

  it("a failing projects list shows the mapped server message in an ErrorState", async () => {
    // The service rejects (fetchAllPages), so the list shows the failure instead of the empty state.
    mockList.mockRejectedValue(codedError(403, "FORBIDDEN_TEAM", "Project belongs to another team"));
    renderList();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This belongs to another team.");
    expect(screen.queryByText("No projects yet")).toBeNull();
  });

  it("a rejected archive toasts the mapped server message", async () => {
    const user = userEvent.setup();
    mockArchive.mockRejectedValue(codedError(409, "PROJECT_ARCHIVED", "Project is archived"));
    renderList();
    await user.click(await screen.findByRole("button", { name: "Actions for Allye" }));
    await user.click(screen.getByRole("menuitem", { name: "Archive" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    expect(await screen.findByText("This project is archived.")).toBeInTheDocument();
    expect(screen.getAllByText("This project is archived.")).toHaveLength(1);
  });

  it("subscribes to projects realtime", async () => {
    renderList();
    await screen.findByTestId("project-card-ALY");
    expect(mockRealtime).toHaveBeenCalled();
  });

  it("uses the mobile layout below md with the same actions", async () => {
    setViewport(false);
    renderList();
    const card = await screen.findByTestId("project-card-ALY");
    expect(screen.getByRole("tablist", { name: "Status" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "status: Active" })).toBeNull();
    expect(within(card).queryByTestId("project-card-description")).toBeNull();
    expect(screen.getByRole("button", { name: "New project" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Actions for Allye" })).toBeInTheDocument();
    expect(screen.getByText("$ development")).toBeInTheDocument();
  });
});
