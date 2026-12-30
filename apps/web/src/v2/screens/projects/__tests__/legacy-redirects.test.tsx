import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ROUTE_IDS, ROUTE_PATTERNS, routeIdForPathname } from "@v2/switch/route-ids";

const specService = vi.hoisted(() => ({ get: vi.fn() }));
const epicService = vi.hoisted(() => ({ get: vi.fn() }));
const taskService = vi.hoisted(() => ({ get: vi.fn() }));
const projectService = vi.hoisted(() => ({ get: vi.fn() }));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("@/services/spec.service", () => ({ specService }));
vi.mock("@/services/epic.service", () => ({ epicService }));
vi.mock("@/services/task.service", () => ({ taskService }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@v2/ui", async (importOriginal) => ({ ...(await importOriginal<typeof import("@v2/ui")>()), toast }));

const { default: LegacyRedirects } = await import("../LegacyRedirects");

function Probe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname}</div>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        {ROUTE_PATTERNS[ROUTE_IDS.legacyRedirects].map((pattern) => (
          <Route key={pattern} path={pattern} element={<LegacyRedirects />} />
        ))}
        <Route path="*" element={<Probe />} />
      </Routes>
    </MemoryRouter>,
  );
}

const notFound = () => Promise.reject(new Error("404"));
const location = () => screen.getByTestId("location").textContent;

beforeEach(() => {
  vi.clearAllMocks();
  specService.get.mockImplementation(notFound);
  epicService.get.mockImplementation(notFound);
  taskService.get.mockImplementation(notFound);
  projectService.get.mockResolvedValue({ id: "p2", key: "SHOP" });
});

describe("LegacyRedirects (BR-06)", () => {
  it("opens the spec a legacy key was migrated to in its own project", async () => {
    specService.get.mockResolvedValue({ key: "TEMA-2148", project_id: "p2" });
    renderAt("/work-items/TEMA-2177");
    await waitFor(() => expect(location()).toBe("/projects/SHOP/specs/TEMA-2148"));
    expect(projectService.get).toHaveBeenCalledWith("p2");
  });

  it("falls back to the epic and then the task", async () => {
    epicService.get.mockResolvedValue({ key: "TEMA-0198", project_id: "p2" });
    const first = renderAt("/work-items/TEMA-0198");
    await waitFor(() => expect(location()).toBe("/projects/SHOP/epics/TEMA-0198"));
    first.unmount();
    epicService.get.mockImplementation(notFound);
    taskService.get.mockResolvedValue({ key: "TEMA-12.3", project_id: "p2" });
    renderAt("/work-items/TEMA-12.3");
    await waitFor(() => expect(location()).toBe("/projects/SHOP/tasks/TEMA-12.3"));
  });

  it("work-items without a key goes to My Work", async () => {
    renderAt("/work-items");
    await waitFor(() => expect(location()).toBe("/my-work"));
    expect(specService.get).not.toHaveBeenCalled();
  });

  it("boards sprints and analytics go to the projects list", async () => {
    for (const path of ["/boards/1", "/sprints/x/y", "/analytics"]) {
      const view = renderAt(path);
      await waitFor(() => expect(location()).toBe("/projects"));
      view.unmount();
    }
  });

  it("shows the opening state while resolving", () => {
    specService.get.mockReturnValue(new Promise(() => undefined));
    epicService.get.mockReturnValue(new Promise(() => undefined));
    taskService.get.mockReturnValue(new Promise(() => undefined));
    renderAt("/work-items/TEMA-1");
    expect(screen.getByText("Opening TEMA-1…")).toBeInTheDocument();
    expect(screen.getByText("Work items moved to Projects.")).toBeInTheDocument();
  });

  it("no match toasts and goes to My Work", async () => {
    renderAt("/work-items/NOPE-1");
    await waitFor(() => expect(location()).toBe("/my-work"));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Work item NOPE-1 has no matching spec, epic or task"));
  });

  it("a failed lookup toasts the mapped reason and goes to My Work", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    specService.get.mockResolvedValue({ key: "TEMA-1", project_id: "p2" });
    projectService.get.mockRejectedValue(Object.assign(new Error("Forbidden"), { code: "PROJECT_FORBIDDEN" }));
    renderAt("/work-items/TEMA-1");
    await waitFor(() => expect(location()).toBe("/my-work"));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("its project could not be loaded"));
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("all five legacy routes share the legacyRedirects id", () => {
    for (const path of ["/work-items", "/work-items/K-1/x", "/boards/a", "/sprints/a", "/analytics/a"]) {
      expect(routeIdForPathname(path), path).toBe(ROUTE_IDS.legacyRedirects);
    }
    expect(ROUTE_PATTERNS[ROUTE_IDS.legacyRedirects]).toHaveLength(5);
  });
});
