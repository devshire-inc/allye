import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError } from "axios";
import { forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pointer } from "@v2/patterns/graph/__tests__/harness";
import { renderWithProviders } from "@/test/render";
import type { GraphResponse, MemoryEdge, MemoryNode } from "@/types/graph.types";

// Lens panel (ALY-128.2; BR-01, BR-02, BR-03, BR-06, BR-07, AC-01, AC-03, AC-05, AC-06, AC-07, AC-08, D-32, D-38).
// Real lens hook over a mocked graph service, and the REAL force-graph adapter (GraphViewport + forceGraphAdapter)
// over a mocked react-force-graph-2d (jsdom has no canvas): the props the engine receives are recorded, so the
// tooltip and label path of the adapter is the one under test (AC-08), not a stand-in.
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));

interface EngineNode {
  id: string;
  label?: string;
  [key: string]: unknown;
}
interface EngineProps {
  graphData: { nodes: EngineNode[]; links: unknown[] };
  nodeLabel?: unknown;
  linkLabel?: unknown;
  onNodeClick: (node: EngineNode, event?: MouseEvent) => void;
  onNodeHover: (node: EngineNode | null) => void;
  [prop: string]: unknown;
}
const engine = vi.hoisted(() => ({ props: [] as EngineProps[] }));
vi.mock("react-force-graph-2d", () => ({
  default: forwardRef(function FakeForceGraph(props: EngineProps, ref) {
    engine.props.push(props);
    useImperativeHandle(ref, () => ({
      zoom: () => 1,
      centerAt: () => ({ x: 0, y: 0 }),
      getGraphBbox: () => null,
      screen2GraphCoords: (x: number, y: number) => ({ x, y }),
    }));
    return (
      <div data-testid="engine">
        {props.graphData.nodes.map((node) => (
          <button
            key={node.id}
            type="button"
            data-node={node.id}
            onMouseEnter={() => props.onNodeHover(node)}
            onMouseLeave={() => props.onNodeHover(null)}
          >
            {`node ${node.id}`}
          </button>
        ))}
      </div>
    );
  }),
}));

const svc = vi.hoisted(() => ({ getGraph: vi.fn(), getRelations: vi.fn() }));
vi.mock("@/services/memory-graph.service", () => ({ memoryGraphService: svc }));

import { MemoryLens, type MemoryLensProps } from "../MemoryLens";

const ROOT = "11111111-1111-4111-8111-111111111111";
const N1 = "22222222-2222-4222-8222-222222222222";
const N2 = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const HOSTILE_IMG = "<img src=x onerror=alert(1)>";
const HOSTILE_LINK = "[x](javascript:alert(1))";

function node(id: string, over: Partial<MemoryNode> = {}): MemoryNode {
  return { id, title: `Title ${id}`, tags: [], priorityScore: 0.5, createdAt: "2026-01-01T00:00:00Z", invalidatedAt: null, depth: 1, ...over };
}
function edge(id: string, sourceId: string, targetId: string, over: Partial<MemoryEdge> = {}): MemoryEdge {
  return {
    id, sourceId, targetId, relationType: "similar", strength: 0.5, createdBy: "system:embedding",
    createdAt: "2026-01-01T00:00:00Z", invalidatedAt: null, ...over,
  };
}
function graph(rootMemoryId: string, nodes: MemoryNode[], edges: MemoryEdge[] = [], totalNodes?: number): GraphResponse {
  return { rootMemoryId, nodes, edges, stats: { totalNodes: totalNodes ?? nodes.length, totalEdges: edges.length, maxDepthReached: 1 } };
}

const ROOT_GRAPH = graph(
  ROOT,
  [
    node(ROOT, { depth: 0, sector: "decisions", title: "Root memory" }),
    node(N1, { sector: "knowledge", title: "Neighbour one", priorityScore: 0.2 }),
    node(N2, { title: "Neighbour two", priorityScore: 0.9 }),
  ],
  [edge("e1", ROOT, N1, { relationType: "extends", strength: 0.8 }), edge("e2", N2, ROOT)],
);

const coded = (status: number, message: string) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, {
    status, statusText: "", headers: {}, config: {} as never, data: { error: { message: { code: "SERVER_ERROR", message } } },
  });

function show(over: Partial<MemoryLensProps> = {}) {
  const props: MemoryLensProps = { memoryId: ROOT, onSelect: vi.fn(), onClose: vi.fn(), ...over };
  const view = renderWithProviders(<MemoryLens {...props} />);
  return { ...view, props, rerender: (next: Partial<MemoryLensProps>) => view.rerender(<MemoryLens {...props} {...next} />) };
}
const last = () => engine.props[engine.props.length - 1];
const lens = () => screen.getByRole("region", { name: "Memory lens" });
const neighbours = () => within(screen.getByRole("list", { name: "Neighbours" })).getAllByRole("button");
const waitForEngine = async () => {
  await screen.findByTestId("engine");
  await waitFor(() => expect(last()).toBeTruthy());
};

beforeEach(() => {
  engine.props.length = 0;
  vi.clearAllMocks();
  localStorage.setItem("allye_current_team_id", "team-1");
  svc.getGraph.mockResolvedValue(ROOT_GRAPH);
});
afterEach(() => {
  localStorage.removeItem("allye_current_team_id");
  vi.useRealTimers();
});

describe("lens panel (AC-01, D-32, NFR-02)", () => {
  it("is a labelled region with a close control and the hint", async () => {
    const user = userEvent.setup();
    const { props } = show();
    expect(lens()).toBeInTheDocument();
    expect(within(lens()).getByText("click a node to read it · esc to close")).toBeInTheDocument();
    await user.click(within(lens()).getByRole("button", { name: "Close lens" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

});

describe("small graph (AC-03, BR-02, BR-06)", () => {
  it("draws the neighbourhood with sector tones, neutral without a sector, and the root highlighted", async () => {
    show();
    await waitForEngine();
    expect(last().graphData.nodes.map((n) => [n.id, n.tone])).toEqual([
      [ROOT, "accent"],
      [N1, "blue"],
      [N2, "neutral"],
    ]);
    // The root is the selected node: at 100% only it gets the accent ring and its label.
    const paint = last().nodeCanvasObject as (n: EngineNode, ctx: CanvasRenderingContext2D, scale: number) => void;
    const drawn = last().graphData.nodes.map((n) => {
      const ctx = {
        fillStyle: "", strokeStyle: "", lineWidth: 1, globalAlpha: 1, font: "", textAlign: "", textBaseline: "",
        beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), stroke: vi.fn(), fillText: vi.fn(),
      };
      paint(n, ctx as unknown as CanvasRenderingContext2D, 1);
      return { id: n.id, rings: ctx.stroke.mock.calls.length, labels: ctx.fillText.mock.calls.map((call) => call[0]) };
    });
    expect(drawn).toEqual([
      { id: ROOT, rings: 1, labels: ["Root memory"] },
      { id: N1, rings: 0, labels: [] },
      { id: N2, rings: 0, labels: [] },
    ]);
    expect(svc.getGraph).toHaveBeenCalledWith(ROOT, expect.objectContaining({ depth: 1, limit: 40 }), expect.anything());
  });

  it("shows the counts in the graph's info pill", async () => {
    show();
    expect(await screen.findByText(/^3 memories · 2 relations/)).toBeInTheDocument();
  });

  it("adds 'Showing first 40' when 40 nodes come back", async () => {
    const nodes = [node(ROOT, { depth: 0 }), ...Array.from({ length: 39 }, (_, i) => node(`n-${i}`))];
    svc.getGraph.mockResolvedValue(graph(ROOT, nodes));
    show();
    expect(await screen.findByText("Showing first 40")).toBeInTheDocument();
  });

  it("names the API total when it is larger than what came back", async () => {
    const nodes = [node(ROOT, { depth: 0 }), ...Array.from({ length: 39 }, (_, i) => node(`n-${i}`))];
    svc.getGraph.mockResolvedValue(graph(ROOT, nodes, [], 1117));
    show();
    expect(await screen.findByText("Showing 40 of 1,117")).toBeInTheDocument();
    expect(screen.queryByText("Showing first 40")).toBeNull();
  });

  it("says nothing about a cut below 40 nodes", async () => {
    show();
    await screen.findByText(/^3 memories/);
    expect(screen.queryByText(/^Showing/)).toBeNull();
  });

  it("a click on a node selects that memory (AC-05)", async () => {
    const { props } = show();
    await waitForEngine();
    const button = screen.getByRole("button", { name: `node ${N1}` });
    pointer("pointerdown", button, { x: 50, y: 50 });
    const release = pointer("pointerup", button, { x: 50, y: 50 });
    act(() => last().onNodeClick(last().graphData.nodes[1], release));
    expect(props.onSelect).toHaveBeenCalledWith(N1);
  });

  it("hovering a node shows its title as text, and leaving hides it (AC-05)", async () => {
    show();
    await waitForEngine();
    fireEvent.mouseEnter(screen.getByRole("button", { name: `node ${N1}` }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Neighbour one");
    fireEvent.mouseLeave(screen.getByRole("button", { name: `node ${N1}` }));
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });
});

describe("NEIGHBOURS (AC-03, AC-04, BR-02, NFR-02)", () => {
  it("lists the neighbours as the text alternative of the canvas: sector, title and relation type", async () => {
    show();
    await screen.findByRole("list", { name: "Neighbours" });
    const rows = neighbours();
    expect(rows.map((row) => row.textContent)).toEqual(["no sectorNeighbour two≈ similar", "knowledgeNeighbour one↑ extends"]);
    expect(within(rows[1]).getByText("knowledge")).toHaveClass("sr-only");
  });

  it("activating a row selects that memory", async () => {
    const user = userEvent.setup();
    const { props } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    await user.click(screen.getByRole("button", { name: /Neighbour one/ }));
    expect(props.onSelect).toHaveBeenCalledWith(N1);
  });

  it("dims the previous memory's graph while the selected one loads", async () => {
    const { rerender } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    svc.getGraph.mockReturnValue(new Promise(() => undefined));
    rerender({ memoryId: N1 });
    await waitFor(() => expect(screen.getByTestId("lens-body")).toHaveAttribute("data-stale", "true"));
    expect(screen.getByTestId("lens-body")).toHaveClass("opacity-50");
    expect(screen.getByTestId("lens-body")).toHaveAttribute("aria-busy", "true");
  });
});

describe("states (AC-06, BR-07)", () => {
  it("shows a skeleton while loading", () => {
    svc.getGraph.mockReturnValue(new Promise(() => undefined));
    show();
    expect(within(lens()).getByRole("status", { name: "Loading lens" })).toBeInTheDocument();
  });

  it("shows 'No relations yet' without neighbours", async () => {
    svc.getGraph.mockResolvedValue(graph(ROOT, [node(ROOT, { depth: 0 })]));
    show();
    expect(await within(lens()).findByText("No relations yet")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Neighbours" })).toBeNull();
  });

  it("shows the server message with a Retry that loads again", async () => {
    // A 4xx with a coded body: toUserError shows the server's message (5xx gets the generic copy by design).
    svc.getGraph.mockRejectedValue(coded(422, "Depth must be 1, 2 or 3"));
    const user = userEvent.setup();
    show();
    const alert = await within(lens()).findByRole("alert", undefined, { timeout: 4000 });
    expect(alert).toHaveTextContent("Depth must be 1, 2 or 3");
    svc.getGraph.mockResolvedValue(ROOT_GRAPH);
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "Neighbours" })).toBeInTheDocument();
  });

  it("a 404 shows 'not available' inside the lens only, without a retry", async () => {
    svc.getGraph.mockRejectedValue(coded(404, "Memory not found"));
    show();
    expect(await within(lens()).findByText(/not available/i)).toBeInTheDocument();
    expect(within(lens()).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(svc.getGraph).toHaveBeenCalledTimes(1);
  });

  it("a 408 shows the timeout message with a retry", async () => {
    const user = userEvent.setup();
    svc.getGraph.mockRejectedValue(coded(408, "Request timeout"));
    show();
    const alert = await within(lens()).findByRole("alert");
    expect(alert).toHaveTextContent("The lens timed out");
    svc.getGraph.mockResolvedValue(ROOT_GRAPH);
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "Neighbours" })).toBeInTheDocument();
  });
});

describe("untrusted titles (AC-08, BR-06)", () => {
  const hostile = () =>
    graph(
      ROOT,
      [node(ROOT, { depth: 0, title: "Root" }), node(N1, { title: HOSTILE_IMG }), node(N2, { title: HOSTILE_LINK })],
      [edge("e1", ROOT, N1), edge("e2", ROOT, N2)],
    );

  it("renders hostile titles as inert text in the NEIGHBOURS rows", async () => {
    svc.getGraph.mockResolvedValue(hostile());
    const { container } = show();
    const list = await screen.findByRole("list", { name: "Neighbours" });
    expect(within(list).getByText(HOSTILE_IMG)).toBeInTheDocument();
    expect(within(list).getByText(HOSTILE_LINK)).toBeInTheDocument();
    expect(container.querySelector("img, [onerror], a")).toBeNull();
  });

  it("renders a hostile title as inert text in the node tooltip; the adapter hands the engine no HTML label", async () => {
    svc.getGraph.mockResolvedValue(hostile());
    const { container } = show();
    await waitForEngine();
    // force-graph renders `nodeLabel` (default accessor: `name`) and `linkLabel` as HTML: neither is set, and no
    // node or link the engine receives carries a `name`, so caller text never reaches that sink.
    expect(last().nodeLabel).toBeUndefined();
    expect(last().linkLabel).toBeUndefined();
    for (const engineNode of last().graphData.nodes) expect(engineNode).not.toHaveProperty("name");
    for (const link of last().graphData.links) expect(link).not.toHaveProperty("name");
    // The canvas label is the cleaned plain text.
    expect(last().graphData.nodes.map((n) => n.label)).toEqual(["Root", HOSTILE_IMG, HOSTILE_LINK]);

    fireEvent.mouseEnter(screen.getByRole("button", { name: `node ${N1}` }));
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe(HOSTILE_IMG);
    fireEvent.mouseLeave(screen.getByRole("button", { name: `node ${N1}` }));
    fireEvent.mouseEnter(screen.getByRole("button", { name: `node ${N2}` }));
    await waitFor(() => expect(screen.getByRole("tooltip").textContent).toBe(HOSTILE_LINK));
    expect(container.querySelector("img, [onerror], a")).toBeNull();
  });
});

describe("Esc (AC-07, BR-03, D-38)", () => {
  const esc = (target: Element | Document = document.body, init: KeyboardEventInit = {}) =>
    fireEvent.keyDown(target, { key: "Escape", ...init });

  it("closes the lens from the page", async () => {
    const { props } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    esc();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("closes the lens with focus inside it (a neighbour row)", async () => {
    const { props } = show();
    const row = (await screen.findAllByRole("button", { name: /Neighbour/ }))[0];
    row.focus();
    esc(row);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an input", () => document.createElement("input")],
    ["a textarea", () => document.createElement("textarea")],
    ["a select", () => document.createElement("select")],
    [
      "a contenteditable",
      () => {
        const div = document.createElement("div");
        div.setAttribute("contenteditable", "true");
        Object.defineProperty(div, "isContentEditable", { value: true });
        return div;
      },
    ],
  ])("ignores Esc typed in %s", async (_name, make) => {
    const { props } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    const field = make();
    document.body.appendChild(field);
    esc(field);
    field.remove();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it.each(["dialog", "alertdialog", "menu", "listbox"])("leaves Esc to an open %s (it closes first)", async (role) => {
    const { props } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    const overlay = document.createElement("div");
    overlay.setAttribute("role", role);
    document.body.appendChild(overlay);
    esc();
    overlay.remove();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("leaves Esc to an open popover (Radix popper content)", async () => {
    const { props } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    const popper = document.createElement("div");
    popper.setAttribute("data-radix-popper-content-wrapper", "");
    document.body.appendChild(popper);
    esc();
    popper.remove();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("ignores an Esc a layer already handled (Radix prevents it in the capture phase)", async () => {
    const { props } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    const handled = (event: KeyboardEvent) => event.preventDefault();
    document.addEventListener("keydown", handled, { capture: true });
    esc();
    document.removeEventListener("keydown", handled, { capture: true });
    expect(props.onClose).not.toHaveBeenCalled();
    esc();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("ignores other keys and stops listening when unmounted", async () => {
    const { props, unmount } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    unmount();
    esc();
    expect(props.onClose).not.toHaveBeenCalled();
  });
});

describe("full graph slot (for ALY-128.3)", () => {
  it("offers 'Open full graph' only when the screen supplies it", async () => {
    const user = userEvent.setup();
    const onOpenFullGraph = vi.fn();
    const { rerender } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    expect(within(lens()).queryByRole("button", { name: /open full graph/i })).toBeNull();
    rerender({ onOpenFullGraph });
    await user.click(within(lens()).getByRole("button", { name: /open full graph/i }));
    expect(onOpenFullGraph).toHaveBeenCalledTimes(1);
  });
});

describe("other ids", () => {
  it("requests the newly selected memory", async () => {
    const { rerender } = show();
    await screen.findByRole("list", { name: "Neighbours" });
    svc.getGraph.mockResolvedValue(graph(OTHER, [node(OTHER, { depth: 0 }), node(N1, { title: "Neighbour one" })], [edge("e", OTHER, N1)]));
    rerender({ memoryId: OTHER });
    await waitFor(() => expect(svc.getGraph).toHaveBeenLastCalledWith(OTHER, expect.anything(), expect.anything()));
    await waitFor(() => expect(neighbours()).toHaveLength(1));
  });
});
