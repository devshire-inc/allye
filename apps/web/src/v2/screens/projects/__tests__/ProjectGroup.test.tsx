import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth, type MatrixRole } from "@v2/access/testing";
import { AxiosError } from "axios";

import { Logger } from "@/services/logger.service";
import { RouteErrorBoundary } from "@v2/shell/RouteErrorBoundary";
import { ConfirmProvider, Toaster, toast } from "@v2/ui";

import type { ReactNode } from "react";

import { queryKeys } from "@/lib/query-keys";
import { makeProject as makeFixtureProject, makeProjectSummary as makeFixtureSummary } from "@/test/fixtures/projects";
import { useProjectStatusChange } from "../group/use-archive-project";
import { closeCreateFlow } from "../create/create-flow";
import { ProjectGroup } from "../ProjectGroup";
import { codedError, makeApp, makeOverview, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Project group (ALY-72.3: AC-02, AC-12, AC-16).

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
const mockGet = vi.fn();
const mockOverview = vi.fn();
const mockArchive = vi.fn();
const mockUnarchive = vi.fn();
const mockTaskGraph = vi.fn();
const mockList = vi.fn();
vi.mock("@/services/project.service", () => ({
  projectService: {
    get: (...args: unknown[]) => mockGet(...args),
    overview: (...args: unknown[]) => mockOverview(...args),
    archive: (...args: unknown[]) => mockArchive(...args),
    unarchive: (...args: unknown[]) => mockUnarchive(...args),
    taskGraph: (...args: unknown[]) => mockTaskGraph(...args),
    list: (...args: unknown[]) => mockList(...args),
  },
}));
vi.mock("@/services/task.service", () => ({ taskService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/services/epic.service", () => ({ epicService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [] }) }));
vi.mock("@xyflow/react", () => ({
  ReactFlow: () => <div data-testid="react-flow" />,
  Handle: () => null,
  Position: { Left: "left", Right: "right" },
  MarkerType: { ArrowClosed: "arrowclosed" },
}));
vi.mock("@/services/spec.service", () => ({ specService: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("../task/TaskDrawer", () => ({
  TaskDrawer: ({ taskKey, onClose }: { taskKey: string; onClose: () => void }) => (
    <div data-testid="task-drawer">
      {taskKey}
      <button type="button" onClick={onClose}>
        Close drawer
      </button>
    </div>
  ),
}));

function signIn(role: MatrixRole = "member") {
  mockUseAuth.mockReturnValue({ ...roleAuth(role), user: { id: "u1" } });
}

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

function renderGroup(path = "/projects/ALY") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Toaster />
          <Routes>
            <Route path="/projects" element={<div>Projects list</div>} />
            <Route path="/projects/:projectKey/*" element={<ProjectGroup />} />
          </Routes>
          <Where />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  signIn();
  mockGet.mockResolvedValue(makeProject());
  mockOverview.mockResolvedValue(makeOverview());
});

afterEach(() => {
  cleanup();
  closeCreateFlow();
  restoreViewport();
});

describe("ProjectGroup", () => {
  it("redirects the index to overview and shows the header", async () => {
    renderGroup("/projects/ALY");
    expect(await screen.findByRole("heading", { level: 1, name: /Allye/ })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/overview"));
    expect(mockGet).toHaveBeenCalledWith("ALY");
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("data-state", "active");
  });

  it("shows name, key, status and team in the header", async () => {
    renderGroup("/projects/ALY/overview");
    const header = await screen.findByRole("banner");
    expect(within(header).getByRole("heading", { level: 1 })).toHaveTextContent("Allye");
    expect(within(header).getAllByText("ALY")).toHaveLength(2); // pill KEY + key badge
    expect(within(header).getByText("ALY", { selector: "span.text-ay-2xl" })).toBeInTheDocument();
    expect(within(header).getByText("Active")).toBeInTheDocument();
    expect(within(header).getByText("Development")).toBeInTheDocument();
  });

  it("shows the projects › KEY pill on desktop and the back button on the phone", async () => {
    renderGroup("/projects/ALY/overview");
    const header = await screen.findByRole("banner");
    const pill = within(header).getByRole("link", { name: /^projects\s*›\s*ALY$/ });
    expect(pill).toHaveAttribute("href", "/projects");
    expect(within(pill).getByText("ALY")).toHaveClass("text-ay-a");
    expect(within(header).queryByRole("link", { name: "Back to projects" })).not.toBeInTheDocument();
    cleanup();
    setViewport(false);
    renderGroup("/projects/ALY/overview");
    const mobile = await screen.findByRole("banner");
    expect(within(mobile).getByRole("link", { name: "Back to projects" })).toHaveAttribute("href", "/projects");
    expect(within(mobile).queryByRole("link", { name: /^projects\s*›/ })).not.toBeInTheDocument();
  });

  it("offers the project knowledge base space", async () => {
    renderGroup("/projects/ALY/overview");
    const link = await screen.findByRole("link", { name: /knowledge base of Allye/i });
    expect(link).toHaveAttribute("href", "/kb?space=ALY");
  });

  it("shows only non-archived apps as chips that open settings", async () => {
    const apps = [
      makeApp({ id: "a1", name: "app-1" }),
      makeApp({ id: "a2", name: "app-2" }),
      makeApp({ id: "a3", name: "app-3" }),
      makeApp({ id: "a4", name: "app-4" }),
      makeApp({ id: "a5", name: "app-5" }),
      makeApp({ id: "a6", name: "app-old", archived_at: "2026-01-01" }),
    ];
    mockGet.mockResolvedValue(makeProject({ apps }));
    renderGroup("/projects/ALY/overview");
    const group = await screen.findByRole("group", { name: "Apps" });
    expect(within(group).getByText("app-4")).toBeInTheDocument();
    expect(within(group).queryByText("app-5")).toBeNull();
    expect(within(group).queryByText("app-old")).toBeNull();
    expect(within(group).getByText("+1")).toBeInTheDocument();
    expect(within(group).getByText("app-1").closest("a")).toHaveAttribute("href", "/projects/ALY/settings");
  });

  it("offers Archive without Delete to writers", async () => {
    const user = userEvent.setup();
    mockArchive.mockResolvedValue(makeProject({ status: "archived" }));
    renderGroup("/projects/ALY/overview");
    await user.click(await screen.findByRole("button", { name: "Project actions" }));
    expect(await screen.findByRole("menuitem", { name: "Archive" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /delete/i })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Archive" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(mockArchive).toHaveBeenCalledWith("ALY"));
  });

  it("switches tabs through routes", async () => {
    const user = userEvent.setup();
    renderGroup("/projects/ALY/overview");
    await user.click(await screen.findByRole("tab", { name: "Specs" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/specs"));
    await user.click(screen.getByRole("tab", { name: "Tasks" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks"));
    await user.click(screen.getByRole("tab", { name: "Settings" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/settings"));
    expect(await screen.findByTestId("project-settings")).toBeInTheDocument();
  });

  it("opens the task drawer from ?task= and closes it", async () => {
    const user = userEvent.setup();
    renderGroup("/projects/ALY/tasks?task=ALY-1.2&view=list");
    const drawer = await screen.findByTestId("task-drawer");
    expect(drawer).toHaveTextContent("ALY-1.2");
    await user.click(within(drawer).getByRole("button", { name: "Close drawer" }));
    await waitFor(() => expect(screen.queryByTestId("task-drawer")).toBeNull());
    // Unrelated params survive.
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks?view=list");
  });

  it("shows a loading state while the project loads", () => {
    mockGet.mockReturnValue(new Promise(() => undefined));
    renderGroup("/projects/ALY/overview");
    expect(screen.getByRole("status", { name: "Loading project" })).toBeInTheDocument();
  });

  it("shows not found with a link back", async () => {
    mockGet.mockResolvedValue(null);
    renderGroup("/projects/NOPE/overview");
    expect(await screen.findByText("Project not found")).toBeInTheDocument();
    expect(screen.getByText('No project with key "NOPE" is available.')).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to projects" })).toHaveAttribute("href", "/projects");
  });

  it("shows the no-access state without projects:select", async () => {
    mockUseAuth.mockReturnValue({ ...roleAuth("viewer"), permissions: [], user: { id: "u1" } });
    renderGroup("/projects/ALY/overview");
    expect(await screen.findByText("You don't have access to Projects.")).toBeInTheDocument();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("a rejected project load shows the mapped 404 and 403 copy with the server detail", async () => {
    mockGet.mockRejectedValue(codedError(404, "PROJECT_NOT_FOUND", "Project ALY was not found"));
    renderGroup("/projects/ALY/overview");
    const missing = await screen.findByRole("alert");
    expect(missing).toHaveTextContent("This project no longer exists, or you don't have access to it.");
    expect(missing).toHaveTextContent("Project ALY was not found");
    expect(screen.getByRole("link", { name: "Back to projects" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    cleanup();

    mockGet.mockRejectedValue(codedError(403, "FORBIDDEN_TEAM", "Project belongs to team Design"));
    renderGroup("/projects/ALY/overview");
    const forbidden = await screen.findByRole("alert");
    expect(forbidden).toHaveTextContent("This belongs to another team.");
    expect(forbidden).toHaveTextContent("Project belongs to team Design");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("a rejected archive toasts the mapped server message", async () => {
    const user = userEvent.setup();
    mockArchive.mockRejectedValue(codedError(404, "PROJECT_NOT_FOUND", "Project ALY was not found"));
    renderGroup("/projects/ALY/overview");
    await user.click(await screen.findByRole("button", { name: "Project actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Archive" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Archive" }));
    expect(await screen.findByText("This project no longer exists, or you don't have access to it.")).toBeInTheDocument();
  });

  it("shows the project's own team in the header and never the active team", async () => {
    mockUseAuth.mockReturnValue({
      ...roleAuth("projects:manage"),
      teams: [
        { id: "team-own", name: "Own team", role: "member" },
        { id: "team-core", name: "Core", role: "member" },
      ],
      currentTeamId: "team-own",
      team: { id: "team-own", name: "Own team" },
      user: { id: "u1" },
    });
    mockGet.mockResolvedValue(makeProject({ team: { id: "team-core", name: "Core" } }));
    renderGroup("/projects/ALY/overview");
    const header = await screen.findByRole("banner");
    expect(within(header).getByText("Core")).toBeInTheDocument();
    expect(within(header).queryByText("Own team")).toBeNull();
  });

  it("uses the mobile layout below md with the same actions", async () => {
    setViewport(false);
    mockGet.mockResolvedValue(makeProject({ apps: [makeApp({ id: "a1" }), makeApp({ id: "a2", name: "api" })] }));
    renderGroup("/projects/ALY/overview");
    const header = await screen.findByRole("banner");
    expect(header).toHaveAttribute("data-layout", "mobile");
    expect(within(header).getByRole("link", { name: "Back to projects" })).toHaveAttribute("href", "/projects");
    expect(within(header).getByRole("link", { name: /knowledge base of Allye/i })).toBeInTheDocument();
    expect(within(header).getByRole("button", { name: "Project actions" })).toBeInTheDocument();
    expect(within(header).getByRole("link", { name: "2 apps — open Settings" })).toBeInTheDocument();
    for (const name of ["Overview", "Specs", "Tasks", "Settings"]) {
      expect(within(header).getByRole("tab", { name })).toBeInTheDocument();
    }
  });

  it("phone header is compact and its tabs and apps chip reach the 40 tap-target token (ALY-178)", async () => {
    setViewport(false);
    mockGet.mockResolvedValue(makeProject({ apps: [makeApp({ id: "a1" }), makeApp({ id: "a2", name: "api" })] }));
    renderGroup("/projects/ALY/overview");
    const header = await screen.findByRole("banner");
    for (const name of ["Overview", "Specs", "Tasks", "Settings"]) {
      expect(within(header).getByRole("tab", { name })).toHaveClass("min-h-ay-40");
    }
    expect(within(header).getByRole("link", { name: "2 apps — open Settings" })).toHaveClass("min-h-ay-40");
    expect(header).toHaveClass("gap-ay-8");
    expect(header.querySelector(".text-ay-2xl")).not.toBeNull();
    expect(header.querySelector(".text-ay-3xl")).toBeNull();
    expect(header.querySelector(".h-ay-tile-mobile")).not.toBeNull();
    expect(header.querySelector(".h-ay-tile")).toBeNull();
    expect(within(header).getByText("Development")).toBeInTheDocument();
  });

  it("desktop header keeps its sizes: no phone tap-target classes", async () => {
    mockGet.mockResolvedValue(makeProject({ apps: [makeApp({ id: "a1" })] }));
    renderGroup("/projects/ALY/overview");
    const header = await screen.findByRole("banner");
    expect(header).toHaveClass("gap-ay-12");
    expect(within(header).getByRole("tab", { name: "Specs" })).not.toHaveClass("min-h-ay-40");
    expect(header.querySelector(".h-ay-tile")).not.toBeNull();
  });

  it("an unexpected error shows the generic message and logs once", async () => {
    const log = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    mockGet.mockRejectedValue(codedError(500, "SOMETHING_ODD", "SELECT * FROM secrets failed"));
    renderGroup("/projects/ALY/overview");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong.");
    expect(alert).not.toHaveTextContent("SELECT * FROM secrets");
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("a network failure shows the network message", async () => {
    mockGet.mockRejectedValue(new AxiosError("Network Error", "ERR_NETWORK"));
    renderGroup("/projects/ALY/overview");
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach Allye.");
  });

  it("429 and 401 show the server message", async () => {
    mockGet.mockRejectedValue(codedError(429, "RATE_LIMITED", "Slow down"));
    renderGroup("/projects/ALY/overview");
    expect(await screen.findByRole("alert")).toHaveTextContent("Slow down");
    cleanup();
    mockGet.mockRejectedValue(codedError(401, "UNAUTHORIZED", "Token expired"));
    renderGroup("/projects/ALY/overview");
    expect(await screen.findByRole("alert")).toHaveTextContent("Token expired");
  });

  it("a render error shows the route error boundary", async () => {
    const log = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    const noise = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mockOverview.mockResolvedValue(makeOverview({ specs_total: 0, epics: null as never }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/projects/ALY/overview"]}>
          <ConfirmProvider>
            <RouteErrorBoundary resetKey="/projects/ALY/overview" routeId="project">
              <Routes>
                <Route path="/projects/:projectKey/*" element={<ProjectGroup />} />
              </Routes>
            </RouteErrorBoundary>
          </ConfirmProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/Something went wrong while showing this screen/)).toBeInTheDocument();
    // ALY-78: the classic-view control is gone; the boundary keeps its Reload action only
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use classic view" })).not.toBeInTheDocument();
    log.mockRestore();
    noise.mockRestore();
  });

  describe("tasks tab graph view (QA-011)", () => {
    const graphData = {
      nodes: [{ id: "t1", key: "ALY-1.1", title: "Create endpoint", status: "todo", priority: "medium", spec_id: "s1", spec_key: "ALY-1", assignee_id: null, blocked: false }],
      edges: [],
    };

    it("?view=graph keeps the view switch, toolbar and New task, and sizes the graph frame", async () => {
      mockTaskGraph.mockResolvedValue(graphData);
      renderGroup("/projects/ALY/tasks?view=graph");
      expect(await screen.findByRole("tab", { name: "Graph" })).toHaveAttribute("aria-selected", "true");
      expect(screen.getByRole("textbox", { name: "Search tasks" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /New task/ })).toBeInTheDocument();
      const frame = await screen.findByTestId("task-graph-frame");
      expect(frame.className).toMatch(/\bh-full\b/);
      expect(frame.className).toMatch(/\bmin-h-ay-listbox-max\b/);
    });

    it("switching graph <-> list keeps ?view= in sync", async () => {
      const user = userEvent.setup();
      mockTaskGraph.mockResolvedValue(graphData);
      renderGroup("/projects/ALY/tasks?view=graph");
      await user.click(await screen.findByRole("tab", { name: "List" }));
      await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/tasks?view=list"));
      await user.click(screen.getByRole("tab", { name: "Graph" }));
      await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("view=graph"));
      expect(await screen.findByTestId("task-graph-frame")).toBeInTheDocument();
      await user.click(screen.getByRole("tab", { name: "Board" }));
      await waitFor(() => expect(screen.getByTestId("where")).not.toHaveTextContent("view="));
    });

    it("an empty project in graph view shows the empty state under the toolbar", async () => {
      mockTaskGraph.mockResolvedValue({ nodes: [], edges: [] });
      renderGroup("/projects/ALY/tasks?view=graph");
      expect(await screen.findByText("No tasks to show")).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "Graph" })).toBeInTheDocument();
    });
  });
});



describe("Archive project cache (ALY-118.5): detail and lists update without a full refetch", () => {
  let toastError: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    toastError = vi.spyOn(toast, "error").mockImplementation(() => "");
  });
  afterEach(() => toastError.mockRestore());
  function setup() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
    return { queryClient, wrapper };
  }
  const summary = (key: string, status: "active" | "archived" = "active") =>
    makeFixtureSummary({ id: `id-${key}`, key, status, team: { id: "t1", name: "T" } })
  const gate = () => {
    let resolve!: (v: unknown) => void
    let reject!: (e: unknown) => void
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  function seed(queryClient: QueryClient) {
    const active = queryKeys.projects.list({ status: "active" })
    const archived = queryKeys.projects.list({ status: "archived" })
    const all = queryKeys.projects.list({})
    queryClient.setQueryData(queryKeys.projects.detail("ALY"), makeFixtureProject({ id: "id-ALY", key: "ALY" }))
    queryClient.setQueryData(queryKeys.projects.detail("id-ALY"), makeFixtureProject({ id: "id-ALY", key: "ALY" }))
    queryClient.setQueryData(active, [summary("ALY"), summary("BRD")])
    queryClient.setQueryData(archived, [summary("OLD", "archived")])
    queryClient.setQueryData(all, [summary("ALY"), summary("BRD")])
    return { active, archived, all }
  }

  it("sets the detail (route key and id variants) from the returned project and patches the lists, no projects refetch", async () => {
    const { queryClient, wrapper } = setup()
    const keys = seed(queryClient)
    const returned = makeFixtureProject({ id: "id-ALY", key: "ALY", status: "archived", updated_at: "2026-10-17T10:00:00Z" })
    mockArchive.mockResolvedValueOnce(returned)
    const { result } = renderHook(() => useProjectStatusChange("archive"), { wrapper })
    await act(() => result.current.mutateAsync("ALY"))

    expect(queryClient.getQueryData<{ status: string; updated_at: string }>(queryKeys.projects.detail("ALY"))).toMatchObject({ status: "archived", updated_at: returned.updated_at })
    expect(queryClient.getQueryData<{ status: string }>(queryKeys.projects.detail("id-ALY"))?.status).toBe("archived")
    expect(queryClient.getQueryData<{ key: string }[]>(keys.active)?.map((p) => p.key)).toEqual(["BRD"])
    expect(queryClient.getQueryData<{ key: string; status: string }[]>(keys.archived)?.map((p) => `${p.key}:${p.status}`).sort()).toEqual(["ALY:archived", "OLD:archived"])
    expect(queryClient.getQueryData<{ key: string; status: string }[]>(keys.all)?.find((p) => p.key === "ALY")?.status).toBe("archived")
    expect(queryClient.getQueryData(queryKeys.projects.detail("ZZZ"))).toBeUndefined()
    expect(queryClient.getQueryState(queryKeys.projects.detail("ALY"))?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(keys.active)?.isInvalidated).toBe(true) // safety net: stale, never fetched now
    expect(queryClient.getQueryState(keys.active)?.fetchStatus).toBe("idle")
    expect(mockGet).not.toHaveBeenCalled()
    expect(mockList).not.toHaveBeenCalled()
  })

  it("shows the change before the server answers (optimistic)", async () => {
    const { queryClient, wrapper } = setup()
    const keys = seed(queryClient)
    const g = gate()
    mockArchive.mockReturnValueOnce(g.promise)
    const { result } = renderHook(() => useProjectStatusChange("archive"), { wrapper })
    act(() => result.current.mutate("ALY"))
    await waitFor(() => expect(queryClient.getQueryData<{ key: string }[]>(keys.active)?.map((p) => p.key)).toEqual(["BRD"]))
    expect(queryClient.getQueryData<{ status: string }>(queryKeys.projects.detail("ALY"))?.status).toBe("archived")
    await act(async () => g.resolve(makeFixtureProject({ id: "id-ALY", key: "ALY", status: "archived" })))
  })

  it("unarchive moves the project from the archived list to the active one", async () => {
    const { queryClient, wrapper } = setup()
    const keys = seed(queryClient)
    queryClient.setQueryData(keys.archived, [summary("OLD", "archived"), summary("BRD2", "archived")])
    mockUnarchive.mockResolvedValueOnce(makeFixtureProject({ id: "id-OLD", key: "OLD", status: "active", team: { id: "t1", name: "T" } }))
    const { result } = renderHook(() => useProjectStatusChange("unarchive"), { wrapper })
    await act(() => result.current.mutateAsync("OLD"))
    expect(queryClient.getQueryData<{ key: string }[]>(keys.archived)?.map((p) => p.key)).toEqual(["BRD2"])
    expect(queryClient.getQueryData<{ key: string }[]>(keys.active)?.map((p) => p.key)).toContain("OLD")
  })

  it("a rejected archive leaves every cache equal to its snapshot and toasts the error once", async () => {
    const { queryClient, wrapper } = setup()
    const keys = seed(queryClient)
    const before = Object.values(keys).map((k) => queryClient.getQueryData(k))
    const detailBefore = queryClient.getQueryData(queryKeys.projects.detail("ALY"))
    mockArchive.mockRejectedValueOnce(new Error("nope"))
    const { result } = renderHook(() => useProjectStatusChange("archive"), { wrapper })
    await act(() => result.current.mutateAsync("ALY").catch(() => undefined))
    expect(Object.values(keys).map((k) => queryClient.getQueryData(k))).toEqual(before)
    expect(queryClient.getQueryData(queryKeys.projects.detail("ALY"))).toEqual(detailBefore)
    expect(toastError).toHaveBeenCalledTimes(1)
  })

  it("rollback survives a concurrent invalidation that refetched the old state", async () => {
    const { queryClient, wrapper } = setup()
    const keys = seed(queryClient)
    const g = gate()
    mockArchive.mockReturnValueOnce(g.promise)
    const { result } = renderHook(() => ({ s: useProjectStatusChange("archive") }), { wrapper })
    act(() => result.current.s.mutate("ALY"))
    await waitFor(() => expect(queryClient.getQueryData<unknown[]>(keys.active)).toHaveLength(1))
    await act(async () => {
      queryClient.setQueryData(keys.active, [summary("ALY"), summary("BRD"), summary("NEW")])
    })
    await act(async () => g.reject(new Error("nope")))
    await waitFor(() => expect(toastError).toHaveBeenCalled())
    const list = queryClient.getQueryData<{ key: string }[]>(keys.active)?.map((p) => p.key)
    expect(list).toContain("ALY")
    expect(list).toContain("NEW")
    expect(list).toContain("BRD")
  })

  it("overlapping archives roll back only their own project", async () => {
    const { queryClient, wrapper } = setup()
    const keys = seed(queryClient)
    const a = gate()
    const b = gate()
    mockArchive.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    const { result } = renderHook(() => ({ one: useProjectStatusChange("archive"), two: useProjectStatusChange("archive") }), { wrapper })
    act(() => result.current.one.mutate("ALY"))
    act(() => result.current.two.mutate("BRD"))
    await waitFor(() => expect(queryClient.getQueryData<unknown[]>(keys.active)).toHaveLength(0))
    await act(async () => a.reject(new Error("nope")))
    await waitFor(() => expect(queryClient.getQueryData<{ key: string }[]>(keys.active)?.map((p) => p.key)).toEqual(["ALY"]))
    await act(async () => b.resolve(makeFixtureProject({ id: "id-BRD", key: "BRD", status: "archived" })))
    await waitFor(() => expect(queryClient.getQueryData<{ key: string }[]>(keys.active)?.map((p) => p.key)).toEqual(["ALY"]))
    expect(queryClient.getQueryData<{ key: string }[]>(keys.archived)?.map((p) => p.key)).toContain("BRD")
  })

  it("writes nothing once the cache was cleared (team switch) and settles by invalidation only", async () => {
    const { queryClient, wrapper } = setup()
    seed(queryClient)
    const g = gate()
    mockArchive.mockReturnValueOnce(g.promise)
    const { result } = renderHook(() => useProjectStatusChange("archive"), { wrapper })
    act(() => result.current.mutate("ALY"))
    await waitFor(() => expect(result.current.isPending).toBe(true))
    queryClient.clear()
    const invalidate = vi.spyOn(queryClient, "invalidateQueries")
    await act(async () => g.resolve(makeFixtureProject({ id: "id-ALY", key: "ALY", status: "archived" })))
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(queryClient.getQueryCache().getAll().filter((q) => q.state.data !== undefined)).toHaveLength(0)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.projects.all })
  })

  it("a late stale refetch does not overwrite the returned project", async () => {
    const { queryClient, wrapper } = setup()
    seed(queryClient)
    const stale = gate()
    mockGet.mockReturnValueOnce(stale.promise)
    const g = gate()
    mockArchive.mockReturnValueOnce(g.promise)
    const { result } = renderHook(() => useProjectStatusChange("archive"), { wrapper })
    act(() => result.current.mutate("ALY"))
    void queryClient.fetchQuery({ queryKey: queryKeys.projects.detail("ALY"), queryFn: () => mockGet("ALY"), staleTime: 0 }).catch(() => undefined)
    await act(async () => g.resolve(makeFixtureProject({ id: "id-ALY", key: "ALY", status: "archived" })))
    await act(async () => stale.resolve(makeFixtureProject({ id: "id-ALY", key: "ALY", status: "active" })))
    await new Promise((r) => setTimeout(r, 20))
    expect(queryClient.getQueryData<{ status: string }>(queryKeys.projects.detail("ALY"))?.status).toBe("archived")
  })
  it("filter branches: status+team inserts and refetches, team mismatch does not insert, q list patches/removes only, paged list is refetched not extended", async () => {
    const { queryClient, wrapper } = setup()
    const teamHit = queryKeys.projects.list({ status: "archived", team_id: "t1" })
    const teamMiss = queryKeys.projects.list({ status: "archived", team_id: "other" })
    const qList = queryKeys.projects.list({ q: "al", status: "active" })
    const qOther = queryKeys.projects.list({ q: "al", status: "archived" })
    const paged = queryKeys.projects.list({ status: "archived", limit: 1, offset: 0 })
    queryClient.setQueryData(teamHit, [summary("OLD", "archived")])
    queryClient.setQueryData(teamMiss, [summary("OLD", "archived")])
    queryClient.setQueryData(qList, [summary("ALY")])
    queryClient.setQueryData(qOther, [summary("OLD", "archived")])
    queryClient.setQueryData(paged, [summary("OLD", "archived")])
    queryClient.setQueryData(queryKeys.projects.detail("ALY"), makeFixtureProject({ id: "id-ALY", key: "ALY" }))
    mockList.mockResolvedValue([])
    const spy = vi.spyOn(queryClient, "invalidateQueries")
    mockArchive.mockResolvedValueOnce(makeFixtureProject({ id: "id-ALY", key: "ALY", status: "archived", team: { id: "t1", name: "T" } }))
    const { result } = renderHook(() => useProjectStatusChange("archive"), { wrapper })
    await act(() => result.current.mutateAsync("ALY"))

    expect(queryClient.getQueryData<{ key: string }[]>(teamHit)?.map((p) => p.key)).toEqual(["OLD", "ALY"])
    expect(queryClient.getQueryData<{ key: string }[]>(teamMiss)?.map((p) => p.key)).toEqual(["OLD"])
    expect(queryClient.getQueryData<{ key: string }[]>(qList)).toEqual([])
    expect(queryClient.getQueryData<{ key: string }[]>(qOther)?.map((p) => p.key)).toEqual(["OLD"])
    expect(queryClient.getQueryData<{ key: string }[]>(paged)?.map((p) => p.key)).toEqual(["OLD"])
    const exact = spy.mock.calls.filter(([f]) => (f as { exact?: boolean })?.exact).map(([f]) => JSON.stringify((f as { queryKey: unknown }).queryKey))
    expect(exact.sort()).toEqual([JSON.stringify(teamHit), JSON.stringify(paged)].sort())
    expect(spy).not.toHaveBeenCalledWith({ queryKey: queryKeys.projects.all })
  })

  it("a q list patches the status in place when it still matches", async () => {
    const { queryClient, wrapper } = setup()
    const qAll = queryKeys.projects.list({ q: "al" })
    queryClient.setQueryData(qAll, [summary("ALY")])
    mockArchive.mockResolvedValueOnce(makeFixtureProject({ id: "id-ALY", key: "ALY", status: "archived" }))
    const { result } = renderHook(() => useProjectStatusChange("archive"), { wrapper })
    await act(() => result.current.mutateAsync("ALY"))
    expect(queryClient.getQueryData<{ status: string }[]>(qAll)?.[0].status).toBe("archived")
  })
})
