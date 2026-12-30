import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { roleAuth } from "@v2/access/testing";
import { ConfirmProvider, Toaster } from "@v2/ui";

import { closeCreateFlow, getCreateFlowRequest } from "../create/create-flow";
import { ProjectGroup } from "../ProjectGroup";
import { codedError, makeOverview, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Project overview (ALY-72.3: AC-02, AC-12, AC-16).

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
const mockGet = vi.fn();
const mockOverview = vi.fn();
const mockSpecs = vi.fn();
vi.mock("@/services/project.service", () => ({
  projectService: { get: (...a: unknown[]) => mockGet(...a), overview: (...a: unknown[]) => mockOverview(...a) },
}));
vi.mock("@/services/spec.service", () => ({ specService: { list: (...a: unknown[]) => mockSpecs(...a) } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

function renderOverview(path = "/projects/ALY/overview") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Toaster />
          <Routes>
            <Route path="/projects/:projectKey/*" element={<ProjectGroup />} />
          </Routes>
          <Where />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function spec(key: string, activity: string, status = "draft") {
  return { id: key, key, title: `Title ${key}`, status, last_activity_at: activity, updated_at: activity };
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(true);
  mockUseAuth.mockReturnValue({ ...roleAuth("member"), user: { id: "u1" } });
  mockGet.mockResolvedValue(makeProject());
  mockOverview.mockResolvedValue(makeOverview());
  mockSpecs.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  closeCreateFlow();
  restoreViewport();
});

describe("ProjectOverview", () => {
  it("shows the four KPIs with their hints", async () => {
    renderOverview();
    const kpis = await screen.findByTestId("project-kpis");
    const total = within(kpis).getByLabelText("Total specs");
    expect(total).toHaveTextContent("8");
    expect(total).toHaveTextContent("excl. 2 cancelled");
    const completed = within(kpis).getByLabelText("% Completed");
    expect(completed).toHaveTextContent("38%");
    expect(completed).toHaveTextContent("3 of 8 specs done");
    const velocity = within(kpis).getByLabelText("Velocity");
    expect(velocity).toHaveTextContent("2.5");
    expect(velocity).toHaveTextContent("specs done per week");
    const avg = within(kpis).getByLabelText("Avg time per spec");
    expect(avg).toHaveTextContent("1.5d");
    expect(avg).toHaveTextContent("approved → done");
  });

  it("shows specs by status with cancelled outside the total", async () => {
    renderOverview();
    const card = await screen.findByLabelText("Specs by status", { selector: "div.flex.flex-col" });
    expect(within(card).getByTestId("spec-status-total")).toHaveTextContent("8 · 2 cancelled");
    expect(within(card).getByTestId("spec-segment-draft")).toBeInTheDocument();
    expect(within(card).queryByTestId("spec-segment-cancelled")).toBeNull();
    expect(within(card).queryByTestId("spec-segment-approved")).toBeNull();
    expect(within(card).getByRole("button", { name: /Approved\s*0/ })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: /Cancelled \(not in total\)\s*2/ })).toBeInTheDocument();
  });

  it("a legend click opens the specs list filtered by status", async () => {
    const user = userEvent.setup();
    renderOverview();
    await user.click(await screen.findByRole("button", { name: /^Done\s*3$/ }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/specs?"));
    const done = new URLSearchParams(screen.getByTestId("where").textContent!.split("?")[1]);
    expect(Object.fromEntries(done)).toEqual({ view: "list", group: "status", status: "done" });
    cleanup();

    renderOverview();
    await user.click(await screen.findByRole("button", { name: /Cancelled \(not in total\)/ }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/specs?"));
    const cancelled = new URLSearchParams(screen.getByTestId("where").textContent!.split("?")[1]);
    expect(Object.fromEntries(cancelled)).toEqual({ view: "list", group: "status", status: "cancelled", cancelled: "1" });
  });

  it("lists epics in status order with progress and links", async () => {
    mockOverview.mockResolvedValue(
      makeOverview({
        epics: [
          { id: "e2", key: "ALY-E2", title: "Planned epic", status: "planned", progress: { done: 0, total: 2, percent: 0 } },
          { id: "e1", key: "ALY-E1", title: "Shell", status: "in_progress", progress: { done: 1, total: 4, percent: 25 } },
        ],
      }),
    );
    renderOverview();
    const card = await screen.findByLabelText("Epics");
    const links = within(card).getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/projects/ALY/epics/ALY-E1", "/projects/ALY/epics/ALY-E2"]);
    expect(links[0]).toHaveTextContent("Shell");
    expect(links[0]).toHaveTextContent("1/4 · 25%");
    expect(within(card).getByRole("progressbar", { name: "ALY-E1 progress" })).toHaveAttribute("aria-valuenow", "25");
  });

  it("epic toggles persist in the URL", async () => {
    const user = userEvent.setup();
    mockOverview.mockResolvedValue(
      makeOverview({
        epics: [
          { id: "e1", key: "ALY-E1", title: "Shell", status: "in_progress", progress: { done: 1, total: 4, percent: 25 } },
          { id: "e3", key: "ALY-E3", title: "Finished epic", status: "done", progress: { done: 2, total: 2, percent: 100 } },
          { id: "e4", key: "ALY-E4", title: "Dropped epic", status: "cancelled", progress: { done: 0, total: 1, percent: 0 } },
        ],
      }),
    );
    renderOverview();
    const card = await screen.findByLabelText("Epics");
    expect(within(card).queryByText("Finished epic")).toBeNull();
    await user.click(within(card).getByRole("button", { name: "Show done (1)" }));
    expect(await within(card).findByText("Finished epic")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("epics_done=1"));
    await user.click(within(card).getByRole("button", { name: "Show cancelled (1)" }));
    expect(await within(card).findByText("Dropped epic")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("epics_cancelled=1"));
  });

  it("lists the six most recently updated specs", async () => {
    mockSpecs.mockResolvedValue(
      Array.from({ length: 8 }, (_, i) => spec(`ALY-${i + 1}`, `2026-10-0${i + 1}T10:00:00Z`)),
    );
    renderOverview();
    const list = await screen.findByRole("list", { name: "Recently updated specs" });
    const rows = within(list).getAllByRole("link");
    expect(rows).toHaveLength(6);
    expect(rows[0]).toHaveAttribute("href", "/projects/ALY/specs/ALY-8");
    expect(rows[5]).toHaveAttribute("href", "/projects/ALY/specs/ALY-3");
    expect(screen.getByRole("link", { name: "All specs" })).toHaveAttribute("href", "/projects/ALY/specs?view=list");
  });

  it("New epic opens the create flow for the project", async () => {
    const user = userEvent.setup();
    renderOverview();
    await user.click(await screen.findByRole("button", { name: "New epic" }));
    expect(getCreateFlowRequest()).toEqual({ kind: "epic", projectKey: "ALY" });
  });

  it("shows the nothing-to-show state with its actions", async () => {
    const user = userEvent.setup();
    mockOverview.mockResolvedValue(makeOverview({ specs_total: 0, specs_count: 0, specs_cancelled: 0, epics: [] }));
    renderOverview();
    expect(await screen.findByText("Nothing to show yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New epic" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Go to specs" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/ALY/specs"));
  });

  it("shows the epics empty states with their show actions", async () => {
    const user = userEvent.setup();
    mockOverview.mockResolvedValue(makeOverview({ epics: [] }));
    renderOverview();
    expect(await screen.findByText("No epics yet")).toBeInTheDocument();
    cleanup();

    mockOverview.mockResolvedValue(
      makeOverview({
        epics: [{ id: "e3", key: "ALY-E3", title: "Finished epic", status: "done", progress: { done: 2, total: 2, percent: 100 } }],
      }),
    );
    renderOverview();
    expect(await screen.findByText("All epics are done")).toBeInTheDocument();
    expect(screen.getByText("1 done hidden.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show done" }));
    expect(await screen.findByText("Finished epic")).toBeInTheDocument();
  });

  it("shows no spec activity yet", async () => {
    renderOverview();
    expect(await screen.findByText("No spec activity yet.")).toBeInTheDocument();
  });

  it("shows skeletons while the overview loads", async () => {
    mockOverview.mockReturnValue(new Promise(() => undefined));
    renderOverview();
    expect(await screen.findByRole("status", { name: "Loading overview" })).toBeInTheDocument();
  });

  it("a rejected overview shows the mapped message in an ErrorState", async () => {
    mockOverview.mockRejectedValue(codedError(403, "FORBIDDEN_TEAM", "Project belongs to team Design"));
    renderOverview();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This belongs to another team.");
    expect(alert).toHaveTextContent("Project belongs to team Design");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("a missing project (404) shows no Retry", async () => {
    mockOverview.mockRejectedValue(codedError(404, "PROJECT_NOT_FOUND", "Project ALY was not found"));
    renderOverview();
    expect(await screen.findByRole("alert")).toHaveTextContent("Project ALY was not found");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("a failing specs list shows the empty state until ALY-84", async () => {
    mockSpecs.mockRejectedValue(codedError(500, "INTERNAL", "boom"));
    renderOverview();
    expect(await screen.findByText("No spec activity yet.")).toBeInTheDocument();
    expect(screen.getByTestId("project-kpis")).toBeInTheDocument();
  });

  it("uses the mobile layout below md with the same actions", async () => {
    setViewport(false);
    renderOverview();
    const kpis = await screen.findByTestId("project-kpis");
    expect(kpis.closest("[data-layout]")).toHaveAttribute("data-layout", "mobile");
    expect(kpis).toHaveClass("grid-cols-2");
    // Epics come before the status card below md.
    const epics = screen.getByLabelText("Epics");
    const status = screen.getByLabelText("Specs by status", { selector: "div.flex.flex-col" });
    expect(epics.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("button", { name: "New epic" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "All specs" })).toBeInTheDocument();
  });
});
