import { act, render, screen } from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { xyflowAdapter } from "@v2/patterns";

import { MAX_EDGES, MAX_NODES, XyflowSurface } from "../adapters/xyflow";
import type { FlowGraphData, GraphConnect, GraphEngineHandle } from "../types";
import { installGeometry } from "./harness";

// The xyflow engine (ALY-70.5, AC-07, BR-05): @xyflow/react mocked (jsdom has no layout for it). The surface
// draws the caller's layout (positions, sizes, renderNode content, tone-coloured arrows), switches every xyflow
// interaction off (the viewport owns zoom and pan: no double handling) and keeps xyflow's viewport controlled,
// so fit / zoomTo / center / panBy are exact. Every element is 800 x 600 at the origin (installGeometry).

interface FlowProps {
  nodes: { id: string; type: string; position: { x: number; y: number }; width: number; height: number; data: unknown }[];
  edges: Record<string, unknown>[];
  nodeTypes: Record<string, ComponentType<{ id: string; data: unknown }>>;
  viewport: { x: number; y: number; zoom: number };
  className?: string;
  [prop: string]: unknown;
}

const flow = vi.hoisted(() => ({ props: [] as FlowProps[] }));

vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: FlowProps) => {
    flow.props.push(props);
    return (
      <div data-testid="react-flow" className={props.className}>
        {props.nodes.map((node) => {
          const View = props.nodeTypes[node.type];
          return (
            <div key={node.id} data-testid={`flow-node-${node.id}`}>
              <View id={node.id} data={node.data} />
            </div>
          );
        })}
      </div>
    );
  },
  Handle: ({ type }: { type: string }) => <span data-handle={type} />,
  Position: { Left: "left", Right: "right" },
  MarkerType: { ArrowClosed: "arrowclosed" },
}));

const last = () => flow.props[flow.props.length - 1];

interface Task {
  key: string;
}

const NODE_W = 196;
const NODE_H = 50;

/** Bounds (0, 0) to (1000, 400). */
const DATA: FlowGraphData<Task> = {
  nodes: [
    { id: "a", x: 0, y: 0, width: NODE_W, height: NODE_H, data: { key: "ALY-1" } },
    { id: "b", x: 804, y: 350, width: NODE_W, height: NODE_H, data: { key: "ALY-2" } },
  ],
  edges: [
    { id: "a-b", source: "a", target: "b", tone: "accent", animated: true },
    { id: "b-a", source: "b", target: "a" },
    { id: "a-ghost", source: "a", target: "ghost" },
  ],
  renderNode: (node) => <button type="button">{node.data.key}</button>,
};

let restoreGeometry: () => void = () => {};
beforeEach(() => {
  flow.props.length = 0;
  restoreGeometry = installGeometry();
});
afterEach(() => restoreGeometry());

function mount(data: FlowGraphData<Task> = DATA) {
  let handle: GraphEngineHandle | undefined;
  const disconnect = vi.fn();
  const connect: GraphConnect = vi.fn((next: GraphEngineHandle) => {
    handle = next;
    return disconnect;
  });
  const onZoomChange = vi.fn();
  const view = render(<XyflowSurface<Task> data={data} onZoomChange={onZoomChange} connect={connect} />);
  const rerender = (next: FlowGraphData<Task>) => view.rerender(<XyflowSurface<Task> data={next} onZoomChange={onZoomChange} connect={connect} />);
  return { handle: () => handle!, connect, disconnect, onZoomChange, view, rerender };
}

const run = (action: () => void) => act(() => action());
/** The controlled viewport, to float precision. */
function expectViewport(expected: { x: number; y: number; zoom: number }) {
  const { x, y, zoom } = last().viewport;
  expect(zoom).toBeCloseTo(expected.zoom, 6);
  expect(x).toBeCloseTo(expected.x, 6);
  expect(y).toBeCloseTo(expected.y, 6);
}

describe("xyflow engine", () => {
  it("draws the caller's layout: renderNode content in node-sized boxes, tone-coloured arrows, no dangling edge", () => {
    mount();
    const props = last();
    expect(props.nodes.map(({ id, type, position, width, height }) => ({ id, type, position, width, height }))).toEqual([
      { id: "a", type: "v2", position: { x: 0, y: 0 }, width: NODE_W, height: NODE_H },
      { id: "b", type: "v2", position: { x: 804, y: 350 }, width: NODE_W, height: NODE_H },
    ]);
    expect(screen.getByTestId("flow-node-a")).toHaveTextContent("ALY-1");
    expect(screen.getByTestId("flow-node-b")).toHaveTextContent("ALY-2");
    // Left target and right source handles, so arrows run left to right.
    expect(screen.getByTestId("flow-node-a").querySelectorAll("[data-handle]")).toHaveLength(2);
    expect(props.edges).toEqual([
      expect.objectContaining({
        id: "a-b",
        source: "a",
        target: "b",
        animated: true,
        style: expect.objectContaining({ stroke: "var(--ay-a)" }),
        markerEnd: { type: "arrowclosed", color: "var(--ay-a)" },
      }),
      expect.objectContaining({ id: "b-a", animated: false, style: expect.objectContaining({ stroke: "var(--ay-m)" }) }),
    ]);
  });

  it("never lets a throwing or odd renderNode break the graph", () => {
    mount({ ...DATA, renderNode: (node) => (node.id === "a" ? (() => { throw new Error("boom"); })() : ("plain" as ReactNode)) });
    expect(screen.getByTestId("flow-node-a").textContent).toBe("");
    expect(screen.getByTestId("flow-node-b")).toHaveTextContent("plain");
  });

  it("switches every xyflow interaction off and keeps its viewport controlled", () => {
    mount();
    expect(last()).toMatchObject({
      panOnDrag: false,
      panOnScroll: false,
      zoomOnScroll: false,
      zoomOnPinch: false,
      zoomOnDoubleClick: false,
      preventScrolling: false,
      nodesDraggable: false,
      nodesConnectable: false,
      nodesFocusable: false,
      edgesFocusable: false,
      elementsSelectable: false,
      deleteKeyCode: null,
      selectionKeyCode: null,
      multiSelectionKeyCode: null,
      panActivationKeyCode: null,
      zoomActivationKeyCode: null,
      minZoom: 0.35,
      maxZoom: 2.5,
    });
    expect(typeof last().onViewportChange).toBe("function");
  });

  it("fits once on the first render with nodes, instantly, and reports that zoom", () => {
    const { onZoomChange, rerender } = mount();
    // (800 - 48) / 1000 = 0.752 wide, (600 - 48) / 400 = 1.38 high: the width wins.
    expectViewport({ x: 24, y: 149.6, zoom: 0.752 });
    expect(onZoomChange).toHaveBeenCalledTimes(1);
    expect(onZoomChange).toHaveBeenCalledWith(0.752);
    expect(last().className ?? "").not.toContain("transition-transform");
    rerender({ ...DATA });
    expect(onZoomChange).toHaveBeenCalledTimes(1);
  });

  it("fits again when the set of nodes changes (a filter or a cap), and not for the same set (ALY-177 AC-01)", () => {
    const { onZoomChange, rerender } = mount();
    expect(onZoomChange).toHaveBeenCalledTimes(1);
    // Bounds (0, 0) to (196, 50): fit never zooms past 100%, centred in 800 x 600.
    rerender({ ...DATA, nodes: [DATA.nodes[0]], edges: [] });
    expect(onZoomChange).toHaveBeenCalledTimes(2);
    expectViewport({ x: 302, y: 275, zoom: 1 });
    expect(last().className ?? "").not.toContain("transition-transform");
  });

  it("zoomTo keeps the anchor in place (instant) or zooms around the centre (animated), without reporting", () => {
    const { handle, onZoomChange } = mount();
    run(() => handle().zoomTo(1.504, { anchor: { x: 24, y: 149.6 } }));
    expectViewport({ x: 24, y: 149.6, zoom: 1.504 });
    expect(last().className ?? "").not.toContain("transition-transform");
    run(() => handle().zoomTo(1, { animate: true }));
    // The graph point under the centre (400, 300) was (250, 100); it stays under the centre.
    expectViewport({ x: 150, y: 200, zoom: 1 });
    expect(last().className).toContain("transition-transform");
    expect(onZoomChange).toHaveBeenCalledTimes(1);
  });

  it("panBy moves instantly; center centres at the current zoom; fit animates and reports", () => {
    const { handle, onZoomChange } = mount();
    run(() => handle().panBy(10, -5));
    expectViewport({ x: 34, y: 144.6, zoom: 0.752 });
    run(() => handle().zoomTo(0.5));
    run(() => handle().center());
    expectViewport({ x: 150, y: 200, zoom: 0.5 });
    expect(last().className).toContain("transition-transform");
    run(() => handle().fit());
    expectViewport({ x: 24, y: 149.6, zoom: 0.752 });
    expect(onZoomChange).toHaveBeenCalledTimes(2);
  });

  it("does nothing it cannot compute: no nodes", () => {
    const { handle, onZoomChange } = mount({ ...DATA, nodes: [], edges: [] });
    run(() => handle().fit());
    run(() => handle().center());
    expect(onZoomChange).not.toHaveBeenCalled();
    expectViewport({ x: 0, y: 0, zoom: 1 });
  });

  it("does nothing it cannot compute: a surface without size (hidden) does not fit", () => {
    restoreGeometry();
    const flat = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 0, 0));
    restoreGeometry = () => flat.mockRestore();
    const { handle, onZoomChange } = mount();
    run(() => handle().fit());
    expect(onZoomChange).not.toHaveBeenCalled();
    expectViewport({ x: 0, y: 0, zoom: 1 });
  });

  it("drops nodes it cannot place and duplicate ids; edges need two placed nodes and a new id", () => {
    const placed = (id: string, x: number) => ({ id, x, y: 0, width: NODE_W, height: NODE_H, data: { key: id } });
    mount({
      ...DATA,
      nodes: [
        placed("a", 0),
        { ...placed("nan", 0), x: Number.NaN },
        { ...placed("inf", 0), width: Number.POSITIVE_INFINITY },
        { ...placed("neg", 0), height: -1 },
        { ...placed("a", 500), data: { key: "duplicate" } },
        placed("b", 300),
      ],
      edges: [
        { id: "e", source: "a", target: "b" },
        { id: "e", source: "b", target: "a" },
        { id: "to-nan", source: "a", target: "nan" },
      ],
    });
    expect(last().nodes.map(({ id, position }) => [id, position.x])).toEqual([
      ["a", 0],
      ["b", 300],
    ]);
    expect(last().edges.map(({ id, source }) => [id, source])).toEqual([["e", "a"]]);
    // The bounds ignore the dropped nodes: (0, 0) to (496, 50).
    expectViewport({ x: 400 - 248 * 1, y: 300 - 25 * 1, zoom: 1 });
  });

  it("caps nodes and edges defensively and reports what it dropped through onTruncate", () => {
    const onTruncate = vi.fn();
    const nodes = Array.from({ length: MAX_NODES + 1 }, (_, i) => ({ id: `n${i}`, x: i, y: 0, width: 1, height: 1, data: { key: `n${i}` } }));
    const edges = Array.from({ length: MAX_EDGES + 1 }, (_, i) => ({ id: `e${i}`, source: `n${i % 100}`, target: `n${(i + 1) % 100}` }));
    mount({ nodes, edges, renderNode: () => null, onTruncate });
    expect(last().nodes).toHaveLength(MAX_NODES);
    expect(last().edges).toHaveLength(MAX_EDGES);
    expect(onTruncate).toHaveBeenCalledWith(MAX_NODES, MAX_NODES + 1, "nodes");
    expect(onTruncate).toHaveBeenCalledWith(MAX_EDGES, MAX_EDGES + 1, "edges");
    expect(onTruncate).toHaveBeenCalledTimes(2);
    // Within the caps: never called; a throwing onTruncate is contained.
    const quiet = vi.fn();
    mount({ ...DATA, onTruncate: quiet });
    expect(quiet).not.toHaveBeenCalled();
    expect(() =>
      mount({
        nodes,
        edges: [],
        renderNode: () => null,
        onTruncate: () => {
          throw new Error("boom");
        },
      }),
    ).not.toThrow();
  });

  it("connects its handle while mounted and disconnects on unmount", () => {
    const { connect, disconnect, view } = mount();
    expect(connect).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("is what xyflowAdapter() loads", async () => {
    const engine = await xyflowAdapter<Task>().load();
    expect(engine.marker).toBe("__ALLYE_V2_GRAPH_XYFLOW_CHUNK__");
    render(<engine.Surface data={DATA} onZoomChange={() => {}} />);
    expect(screen.getByTestId("flow-node-a")).toHaveTextContent("ALY-1");
  });
});
