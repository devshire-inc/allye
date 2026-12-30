import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentType } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TaskGraph as TaskGraphData, TaskGraphNode } from "@/types/projects.types";

import { TaskGraph } from "../TaskGraph";
import { codedError, makeProject, restoreViewport, setViewport } from "./project-test-utils";

// Task graph (ALY-72.8: AC-07, AC-12, AC-16, D-03). Real hook and GraphViewport,
// mocked service; the xyflow engine is replaced by a DOM stand-in (jsdom has no layout for it) that exposes the
// positioned nodes and the edges the screen hands to the adapter.

interface FlowProps {
  nodes: { id: string; type: string; position: { x: number; y: number }; data: unknown }[];
  edges: { id: string; source: string; target: string; animated?: boolean; style?: { stroke?: string } }[];
  nodeTypes: Record<string, ComponentType<{ id: string; data: unknown }>>;
}

vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: FlowProps) => (
    <div data-testid="react-flow">
      {props.nodes.map((node) => {
        const View = props.nodeTypes[node.type];
        return (
          <div key={node.id} data-testid={`flow-node-${node.id}`} data-x={node.position.x} data-y={node.position.y}>
            <View id={node.id} data={node.data} />
          </div>
        );
      })}
      {props.edges.map((edge) => (
        <i key={edge.id} data-testid={`flow-edge-${edge.id}`} data-source={edge.source} data-target={edge.target} data-animated={String(edge.animated)} data-stroke={edge.style?.stroke} />
      ))}
    </div>
  ),
  Handle: () => null,
  Position: { Left: "left", Right: "right" },
  MarkerType: { ArrowClosed: "arrowclosed" },
}));

const projectService = vi.hoisted(() => ({ taskGraph: vi.fn() }));
vi.mock("@/services/project.service", () => ({ projectService }));
vi.mock("@/lib/sse-service", () => ({ sseService: { on: vi.fn(), off: vi.fn() } }));
vi.mock("@/hooks/use-projects-realtime", () => ({ useProjectsRealtime: () => undefined }));
vi.mock("@/hooks/use-users", () => ({ useSearchMembers: () => ({ users: [{ id: "u2", name: "Bento Lima", email: "b@x" }] }) }));

function node(overrides: Partial<TaskGraphNode> & Pick<TaskGraphNode, "id" | "key">): TaskGraphNode {
  return {
    title: `Title ${overrides.key}`,
    status: "todo",
    priority: "medium",
    spec_id: "s1",
    spec_key: "ALY-1",
    assignee_id: null,
    blocked: false,
    ...overrides,
  };
}

function graph(): TaskGraphData {
  return {
    nodes: [
      node({ id: "t1", key: "ALY-1.1", title: "Create endpoint", status: "done" }),
      node({ id: "t2", key: "ALY-1.2", title: "Wire the UI", status: "todo", blocked: true, assignee_id: "u2" }),
      node({ id: "t3", key: "ALY-2.1", title: "Billing task", status: "in_progress", spec_id: "s2", spec_key: "ALY-2" }),
    ],
    edges: [
      { from: "t1", to: "t2" },
      { from: "t3", to: "t2" },
    ],
  };
}

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{`${pathname}${search}`}</output>;
}

function renderGraph(path = "/projects/ALY/tasks?view=graph") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const project = makeProject();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <TaskGraph projectKey={project.key} project={project} />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  restoreViewport();
  vi.clearAllMocks();
});

describe("task graph", () => {
  it("renders the DAG with one group per spec through the graph viewport", async () => {
    setViewport(true);
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph();
    expect(await screen.findByRole("button", { name: /ALY-1\.1 Create endpoint/ })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Task dependency graph" })).toBeInTheDocument();
    expect(screen.getByTestId("graph-group-ALY-1")).toHaveTextContent("ALY-1 · 2");
    expect(screen.getByTestId("graph-group-ALY-2")).toHaveTextContent("ALY-2 · 1");
    expect(screen.getByText(/3 tasks/)).toBeInTheDocument();
    // Layers follow the dependency order: dependents sit to the right of their dependencies.
    const x = (id: string) => Number(screen.getByTestId(`flow-node-${id}`).getAttribute("data-x"));
    expect(x("t2")).toBeGreaterThan(x("t1"));
  });

  it("edges point from dependency to dependent and animate pending ones", async () => {
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph();
    const done = await screen.findByTestId("flow-edge-t1->t2");
    expect(done).toHaveAttribute("data-source", "t1");
    expect(done).toHaveAttribute("data-target", "t2");
    expect(done).toHaveAttribute("data-animated", "false");
    expect(done.getAttribute("data-stroke")).toContain("--ay-m");
    const pending = screen.getByTestId("flow-edge-t3->t2");
    expect(pending).toHaveAttribute("data-animated", "true");
    expect(pending.getAttribute("data-stroke")).toContain("--ay-a");
  });

  it("nodes show status and blocked state", async () => {
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph();
    const blocked = await screen.findByRole("button", { name: "ALY-1.2 Wire the UI, Todo, blocked, Bento Lima" });
    expect(within(blocked).getByText("blocked")).toBeInTheDocument();
    expect(within(blocked).getByText("Todo")).toBeInTheDocument();
    expect(blocked.className).toContain("border-ay-red");
    const free = screen.getByRole("button", { name: "ALY-2.1 Billing task, In progress" });
    expect(within(free).queryByText("blocked")).not.toBeInTheDocument();
    expect(within(free).getByText("In progress")).toBeInTheDocument();
  });

  it("clicking a node opens the task", async () => {
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph("/projects/ALY/tasks?view=graph&spec=ALY-1");
    await userEvent.click(await screen.findByRole("button", { name: /ALY-1\.2 Wire the UI/ }));
    const where = screen.getByTestId("where").textContent ?? "";
    expect(where).toContain("task=ALY-1.2");
    expect(where).toContain("view=graph");
    expect(where).toContain("spec=ALY-1");
  });

  it("Enter on a focused node opens the task", async () => {
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph();
    const button = await screen.findByRole("button", { name: /ALY-2\.1 Billing task/ });
    button.focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByTestId("where").textContent).toContain("task=ALY-2.1");
  });

  it("shows the legend and the zoom controls", async () => {
    setViewport(true);
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph();
    await screen.findByRole("button", { name: /ALY-1\.1/ });
    const legend = screen.getByRole("list", { name: "Graph legend" });
    expect(within(legend).getByText("dependency still pending")).toBeInTheDocument();
    expect(within(legend).getByText("task is blocked")).toBeInTheDocument();
    for (const name of ["Zoom in", "Zoom out", "Fit"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
  });

  it("spec epic and toggles drive the graph request", async () => {
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph("/projects/ALY/tasks?view=graph&spec=ALY-1&epic=ALY-E1&done=0&cancelled=1");
    await screen.findByRole("button", { name: /ALY-1\.1/ });
    expect(projectService.taskGraph).toHaveBeenCalledWith("ALY", {
      spec_id: "ALY-1",
      epic_id: "ALY-E1",
      include_done: false,
      include_cancelled: true,
    });
  });

  it("graph shows the filters-ignored hint", async () => {
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph();
    await screen.findByRole("button", { name: /ALY-1\.1/ });
    const hint = screen.getByText("Graph filters").closest("span")!;
    expect(hint).toHaveAttribute("aria-label", expect.stringContaining("don't apply"));
    expect(hint).toHaveAttribute("tabindex", "0");
  });

  it("shows the empty state", async () => {
    projectService.taskGraph.mockResolvedValue({ nodes: [], edges: [] });
    renderGraph();
    expect(await screen.findByText("No tasks to show")).toBeInTheDocument();
    expect(screen.getByText("Dependencies between tasks appear here.")).toBeInTheDocument();
  });

  it("shows a loading state", async () => {
    projectService.taskGraph.mockReturnValue(new Promise(() => {}));
    renderGraph();
    expect(screen.getByRole("status", { name: "Loading graph" })).toBeInTheDocument();
  });

  it("uses the mobile viewport layout without the legend below md", async () => {
    setViewport(false);
    projectService.taskGraph.mockResolvedValue(graph());
    renderGraph();
    await screen.findByRole("button", { name: /ALY-1\.1/ });
    expect(screen.getByText(/pinch to zoom · drag to pan/)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Graph legend", hidden: true }).className).toContain("hidden");
  });

  it("a rejected graph shows the mapped message in an ErrorState", async () => {
    projectService.taskGraph.mockRejectedValue(codedError(404, "PROJECT_NOT_FOUND", "Project ALY was removed"));
    const first = renderGraph();
    expect(await screen.findByText(/This project no longer exists/)).toBeInTheDocument();
    expect(screen.getByText(/Project ALY was removed/)).toBeInTheDocument();
    first.unmount();
    projectService.taskGraph.mockRejectedValue(codedError(403, "FORBIDDEN_TEAM", "Belongs to Platform"));
    renderGraph();
    expect(await screen.findByText(/belongs to another team/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading graph" })).not.toBeInTheDocument());
  });
});

function bigGraph(total: number): TaskGraphData {
  const nodes = Array.from({ length: total }, (_, i) =>
    node({ id: `n${i}`, key: `ALY-9.${i}`, status: i % 2 === 0 ? "done" : "todo", spec_id: `s${i % 3}`, spec_key: `ALY-${i % 3}` }),
  );
  return { nodes, edges: [{ from: "n1", to: "n3" }] };
}

describe("task graph on a large project (ALY-177 AC-01, AC-02; TG-10, TG-11)", () => {
  it("caps the drawn tasks on a phone and says how to see the rest", async () => {
    setViewport(false);
    projectService.taskGraph.mockResolvedValue(bigGraph(500));
    renderGraph();
    const notice = await screen.findByTestId("task-graph-cap");
    expect(notice).toHaveTextContent("Showing 60 of 500 tasks");
    expect(notice).toHaveTextContent("Filter by spec or epic");
    const drawn = screen.getAllByTestId(/^flow-node-n/);
    expect(drawn).toHaveLength(60);
    // Open tasks rank first: with 250 open tasks available, no done task is drawn.
    expect(screen.queryByRole("button", { name: /Done$/ })).not.toBeInTheDocument();
  });

  it("draws up to the desktop limit and keeps the whole graph under it", async () => {
    setViewport(true);
    projectService.taskGraph.mockResolvedValue(bigGraph(500));
    renderGraph();
    expect(await screen.findByTestId("task-graph-cap")).toHaveTextContent("Showing 300 of 500 tasks");
    expect(screen.getAllByTestId(/^flow-node-n/)).toHaveLength(300);
    cleanup();
    projectService.taskGraph.mockResolvedValue(bigGraph(40));
    renderGraph();
    await screen.findAllByTestId(/^flow-node-n/);
    expect(screen.queryByTestId("task-graph-cap")).not.toBeInTheDocument();
    expect(screen.getAllByTestId(/^flow-node-n/)).toHaveLength(40);
  });
});
