import { act, render } from "@testing-library/react";
import { forwardRef, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forceGraphAdapter } from "@v2/patterns";

import { FORCE_GRAPH_LABEL_MAX, ForceGraphSurface, MAX_LINKS, MAX_NODES } from "../adapters/force-graph";
import type { ForceGraphData, GraphConnect, GraphEngineHandle } from "../types";
import { installGeometry, pointer } from "./harness";

// The force-graph engine (ALY-70.5, AC-07, BR-05): react-force-graph-2d mocked (jsdom has no canvas). The surface
// hands force-graph copies of the caller's nodes (the simulation mutates them), switches the engine's own zoom,
// pan and node drag off (the viewport owns them), paints with the theme colours read from the --ay-* variables
// (a canvas cannot resolve var()) and drives zoom / centre through the engine's methods.

interface SimNode {
  id: string;
  label?: string;
  tone?: string;
  radius: number;
  x?: number;
  y?: number;
  group?: string;
  opacity?: number;
  halo?: boolean;
  hollow?: boolean;
}

interface GraphProps {
  graphData: { nodes: SimNode[]; links: { source: string; target: string; tone?: string; dashed: boolean }[] };
  width: number;
  height: number;
  nodeCanvasObject: (node: SimNode, ctx: CanvasRenderingContext2D, scale: number) => void;
  nodePointerAreaPaint: (node: SimNode, color: string, ctx: CanvasRenderingContext2D, scale: number) => void;
  linkColor: (link: { tone?: string; source?: unknown; target?: unknown }) => string;
  linkLineDash: (link: { dashed: boolean }) => number[] | null;
  onNodeClick: (node: SimNode, event?: MouseEvent) => void;
  onEngineTick: () => void;
  onEngineStop: () => void;
  onNodeHover: (node: SimNode | null) => void;
  onRenderFramePre: (ctx: CanvasRenderingContext2D, scale: number) => void;
  onRenderFramePost: (ctx: CanvasRenderingContext2D, scale: number) => void;
  warmupTicks: number;
  [prop: string]: unknown;
}

const engine = vi.hoisted(() => ({
  props: [] as GraphProps[],
  /** The engine's transform: zoom and the graph point at the canvas centre. */
  k: 1,
  center: { x: 0, y: 0 },
  bbox: { x: [-100, 300], y: [-50, 150] } as { x: [number, number]; y: [number, number] } | null,
  calls: [] as unknown[][],
  /** d3 forces registered through d3Force(name, force) and the reheat count. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- d3 forces are untyped accessor chains
  forces: {} as Record<string, any>,
  reheats: 0,
  filtered: false,
}));

vi.mock("react-force-graph-2d", () => ({
  default: forwardRef(function MockForceGraph(props: GraphProps, ref) {
    engine.props.push(props);
    useImperativeHandle(ref, () => ({
      zoom(k?: number, ms?: number) {
        if (k === undefined) return engine.k;
        engine.calls.push(["zoom", k, ms]);
        engine.k = k;
        return undefined;
      },
      centerAt(x?: number, y?: number, ms?: number) {
        if (x === undefined) return { ...engine.center };
        engine.calls.push(["centerAt", x, y, ms]);
        engine.center = { x, y: y as number };
        return undefined;
      },
      // With a node filter, the box of the last graphData's positioned nodes that pass it.
      getGraphBbox: (filter?: (node: SimNode) => boolean) => {
        if (!filter) return engine.bbox;
        engine.filtered = true;
        const nodes = engine.props[engine.props.length - 1].graphData.nodes.filter((node) => node.x !== undefined && filter(node));
        if (nodes.length === 0) return { x: [Infinity, -Infinity], y: [Infinity, -Infinity] };
        const xs = nodes.map((node) => node.x as number);
        const ys = nodes.map((node) => node.y as number);
        return { x: [Math.min(...xs), Math.max(...xs)], y: [Math.min(...ys), Math.max(...ys)] };
      },
      d3Force(name: string, force?: unknown) {
        if (force === undefined) return engine.forces[name];
        if (force === null) delete engine.forces[name];
        else engine.forces[name] = force;
        return undefined;
      },
      d3ReheatSimulation() {
        engine.reheats += 1;
      },
      screen2GraphCoords: (x: number, y: number) => ({
        x: (x - props.width / 2) / engine.k + engine.center.x,
        y: (y - props.height / 2) / engine.k + engine.center.y,
      }),
    }));
    return <canvas data-testid="force-graph" />;
  }),
}));

/** d3's link force, reduced to the strength accessor the adapter sets. */
function linkForce() {
  let accessor: unknown;
  const force = { strength: (next?: unknown) => (next === undefined ? accessor : ((accessor = next), force)) };
  return force;
}

const last = () => engine.props[engine.props.length - 1];

const COLORS: Record<string, string> = {
  "--ay-a": "#4ADE80",
  "--ay-b2": "#2A4A2A",
  "--ay-t2": "#C8E6C8",
  "--ay-blue": "#60A5FA",
  "--ay-red": "#F87171",
  "--ay-warn": "#FBBF24",
  "--ay-vio": "#C084FC",
};

let restore: (() => void)[] = [];
let colors: Record<string, string> = COLORS;
beforeEach(() => {
  engine.props.length = 0;
  engine.calls.length = 0;
  engine.forces = { link: linkForce() };
  engine.reheats = 0;
  engine.filtered = false;
  engine.k = 1;
  engine.center = { x: 0, y: 0 };
  engine.bbox = { x: [-100, 300], y: [-50, 150] };
  colors = COLORS;
  const style = vi.spyOn(window, "getComputedStyle").mockImplementation(
    () => ({ getPropertyValue: (name: string) => ` ${colors[name] ?? ""} `, color: "rgb(1, 2, 3)", fontFamily: "Inter" }) as unknown as CSSStyleDeclaration,
  );
  restore = [installGeometry(), () => style.mockRestore()];
});
afterEach(() => {
  for (const undo of restore) undo();
  document.documentElement.removeAttribute("data-theme");
  vi.restoreAllMocks();
});

const DATA: ForceGraphData = {
  nodes: [
    { id: "a", label: "Auth decisions", tone: "blue", radius: 6 },
    { id: "b", label: "JWT" },
    { id: "c", tone: "red" },
  ],
  links: [
    { source: "a", target: "b", tone: "red", dashed: true },
    { source: "b", target: "c" },
    { source: "a", target: "ghost" },
  ],
};

function mount(data: ForceGraphData = DATA) {
  let handle: GraphEngineHandle | undefined;
  const disconnect = vi.fn();
  const connect: GraphConnect = vi.fn((next: GraphEngineHandle) => {
    handle = next;
    return disconnect;
  });
  const onZoomChange = vi.fn();
  const view = render(<ForceGraphSurface data={data} onZoomChange={onZoomChange} connect={connect} />);
  const rerender = (next: ForceGraphData) => view.rerender(<ForceGraphSurface data={next} onZoomChange={onZoomChange} connect={connect} />);
  return { handle: () => handle!, connect, disconnect, onZoomChange, view, rerender };
}

/** A 2D context that records what is drawn. */
function fakeContext() {
  const drawn: { fill: string[]; stroke: string[]; text: string[]; fonts: string[]; alpha: number[]; textFill: string[] } = { fill: [], stroke: [], text: [], fonts: [], alpha: [], textFill: [] };
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    font: "",
    textAlign: "",
    textBaseline: "",
    beginPath: vi.fn(),
    arc: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    setLineDash: vi.fn(),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn(() => undefined) })),
    fill: vi.fn(() => {
      drawn.fill.push(String(ctx.fillStyle));
      drawn.alpha.push(ctx.globalAlpha);
    }),
    stroke: vi.fn(() => drawn.stroke.push(String(ctx.strokeStyle))),
    fillText: vi.fn((text: string, ..._at: number[]) => {
      drawn.text.push(text);
      drawn.textFill.push(String(ctx.fillStyle));
      drawn.fonts.push(ctx.font);
    }),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, drawn };
}

const run = (action: () => void) => act(() => action());

describe("force-graph engine", () => {
  it("hands force-graph copies of the caller's nodes and only links between known nodes", () => {
    const { rerender } = mount();
    const { graphData, width, height } = last();
    expect({ width, height }).toEqual({ width: 800, height: 600 });
    expect(graphData.nodes.map(({ id, label, tone, radius }) => ({ id, label, tone, radius }))).toEqual([
      { id: "a", label: "Auth decisions", tone: "blue", radius: 6 },
      { id: "b", label: "JWT", tone: undefined, radius: 4 },
      { id: "c", label: undefined, tone: "red", radius: 4 },
    ]);
    expect(graphData.links).toEqual([
      { source: "a", target: "b", tone: "red", dashed: true },
      { source: "b", target: "c", tone: undefined, dashed: false },
    ]);
    // The simulation writes positions on its copies, never on the caller's objects; a new data array with the
    // same ids keeps the copies (and their positions).
    graphData.nodes[0].x = 42;
    expect(DATA.nodes[0]).not.toHaveProperty("x");
    rerender({ ...DATA, nodes: [...DATA.nodes], links: [...DATA.links] });
    expect(last().graphData.nodes[0]).toBe(graphData.nodes[0]);
    expect(last().graphData.nodes[0].x).toBe(42);
  });

  it("switches the engine's own zoom, pan and node drag off", () => {
    mount();
    expect(last()).toMatchObject({
      enableZoomInteraction: false,
      enablePanInteraction: false,
      enableNodeDrag: false,
      minZoom: 0.35,
      maxZoom: 2.5,
      backgroundColor: "transparent",
    });
  });

  it("paints with the colours of the --ay-* variables and re-reads them when the theme changes", async () => {
    const { view } = mount({ ...DATA, selectedId: "a" });
    const { ctx, drawn } = fakeContext();
    const [a, b] = last().graphData.nodes;
    last().nodeCanvasObject(b, ctx, 1);
    last().nodeCanvasObject(a, ctx, 1);
    // b: default accent fill; a: its blue tone and the accent selection ring.
    expect(drawn.fill).toEqual(["#4ADE80", "#60A5FA"]);
    expect(drawn.stroke).toEqual(["#4ADE80"]);
    expect(last().linkColor({ tone: "red" })).toBe("#F87171");
    expect(last().linkColor({})).toBe("#2A4A2A");
    expect(last().linkLineDash({ dashed: true })).toEqual([4, 3]);
    expect(last().linkLineDash({ dashed: false })).toBeNull();

    colors = { ...COLORS, "--ay-a": "#CBA6F7" };
    await act(async () => {
      document.documentElement.setAttribute("data-theme", "catppuccin");
      // jsdom delivers the MutationObserver records after the current task.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const repaint = fakeContext();
    last().nodeCanvasObject(b, repaint.ctx, 1);
    expect(repaint.drawn.fill).toEqual(["#CBA6F7"]);
    // Unmounted before afterEach resets the theme attribute (the observer is gone with it).
    view.unmount();
  });

  it("falls back to the text colour when a variable is missing", () => {
    colors = {};
    mount();
    const { ctx, drawn } = fakeContext();
    last().nodeCanvasObject(last().graphData.nodes[0], ctx, 1);
    expect(drawn.fill).toEqual(["rgb(1, 2, 3)"]);
  });

  it("labels the selected node, and every labelled node once zoomed in, at a constant screen size", () => {
    mount({ ...DATA, selectedId: "b" });
    const { ctx, drawn } = fakeContext();
    const [a, b, c] = last().graphData.nodes;
    for (const node of [a, b, c]) last().nodeCanvasObject(node, ctx, 1);
    expect(drawn.text).toEqual(["JWT"]);
    const zoomed = fakeContext();
    for (const node of [a, b, c]) last().nodeCanvasObject(node, zoomed.ctx, 2);
    expect(zoomed.drawn.text).toEqual(["Auth decisions", "JWT"]);
    expect(zoomed.drawn.fonts[0]).toBe("5.5px Inter");
  });

  it("paints the pointer area as the node's circle", () => {
    mount();
    const { ctx } = fakeContext();
    last().nodePointerAreaPaint(last().graphData.nodes[0], "#010203", ctx, 1);
    expect(ctx.fillStyle).toBe("#010203");
    expect(ctx.arc).toHaveBeenCalledWith(0, 0, 6, 0, 2 * Math.PI);
  });

  /** A press and a release on the canvas; returns the release, as force-graph hands it to onNodeClick. */
  function tap(from: { x: number; y: number }, to = from, pointerType = "mouse") {
    const canvas = document.querySelector("canvas")!;
    pointer("pointerdown", canvas, from, { pointerType });
    return pointer("pointerup", canvas, to, { pointerType });
  }

  it("reports a node click by id only for a press and release on the canvas that did not pan; a throwing onNodeClick is contained", () => {
    const onNodeClick = vi.fn();
    mount({ ...DATA, onNodeClick });
    const b = last().graphData.nodes[1];
    last().onNodeClick(b, tap({ x: 100, y: 100 }, { x: 101, y: 101 }) as unknown as MouseEvent);
    expect(onNodeClick).toHaveBeenCalledWith("b");
    onNodeClick.mockClear();
    // A release past the pan threshold (mouse 3px, touch 10px) was a pan: no click.
    last().onNodeClick(b, tap({ x: 100, y: 100 }, { x: 103, y: 100 }) as unknown as MouseEvent);
    last().onNodeClick(b, tap({ x: 100, y: 100 }, { x: 108, y: 102 }, "touch") as unknown as MouseEvent);
    expect(onNodeClick).not.toHaveBeenCalled();
    // A touch tap may wobble under 10px.
    last().onNodeClick(b, tap({ x: 100, y: 100 }, { x: 107, y: 102 }, "touch") as unknown as MouseEvent);
    expect(onNodeClick).toHaveBeenCalledTimes(1);
    onNodeClick.mockClear();
    // A release with no press on the canvas (force-graph's pressed flag is stale after a drag whose release the
    // viewport kept from it), or no event at all: no click.
    const stray = pointer("pointerup", document.querySelector("canvas")!, { x: 100, y: 100 });
    last().onNodeClick(b, stray as unknown as MouseEvent);
    last().onNodeClick(b, undefined as unknown as MouseEvent);
    expect(onNodeClick).not.toHaveBeenCalled();
    mount({
      ...DATA,
      onNodeClick: () => {
        throw new Error("boom");
      },
    });
    const release = tap({ x: 10, y: 10 });
    expect(() => last().onNodeClick(last().graphData.nodes[0], release as unknown as MouseEvent)).not.toThrow();
  });

  it("forgets a press whose release never arrives: pointercancel and window blur clear it (no click from a later release)", () => {
    const onNodeClick = vi.fn();
    mount({ ...DATA, onNodeClick });
    const b = last().graphData.nodes[1];
    const canvas = document.querySelector("canvas")!;
    pointer("pointerdown", canvas, { x: 100, y: 100 });
    pointer("pointercancel", canvas, { x: 100, y: 100 });
    last().onNodeClick(b, pointer("pointerup", canvas, { x: 100, y: 100 }) as unknown as MouseEvent);
    pointer("pointerdown", canvas, { x: 100, y: 100 });
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    last().onNodeClick(b, pointer("pointerup", canvas, { x: 100, y: 100 }) as unknown as MouseEvent);
    expect(onNodeClick).not.toHaveBeenCalled();
    // The cancel of another pointer leaves this press alone; a new press and release on the canvas still click.
    pointer("pointerdown", canvas, { x: 100, y: 100 });
    pointer("pointercancel", canvas, { x: 100, y: 100 }, { id: 2 });
    last().onNodeClick(b, pointer("pointerup", canvas, { x: 100, y: 100 }) as unknown as MouseEvent);
    expect(onNodeClick).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("an element blur does not clear the press: the window blur listener is bubble-phase", () => {
    const onNodeClick = vi.fn();
    mount({ ...DATA, onNodeClick });
    const b = last().graphData.nodes[1];
    const canvas = document.querySelector("canvas")!;
    const field = document.createElement("input");
    document.body.appendChild(field);
    pointer("pointerdown", canvas, { x: 100, y: 100 });
    // A focused element blurs during the press (its blur does not bubble; a capture listener would see it).
    act(() => {
      field.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
    });
    last().onNodeClick(b, pointer("pointerup", canvas, { x: 100, y: 100 }) as unknown as MouseEvent);
    expect(onNodeClick).toHaveBeenCalledExactlyOnceWith("b");
    field.remove();
  });

  it("cleans labels like any caller text and shortens them to 60 characters", () => {
    mount({ nodes: [{ id: "a", label: `bad\u0000label ${"x".repeat(100)}` }, { id: "b", label: 42 as unknown as string }], links: [], selectedId: "a" });
    const [a, b] = last().graphData.nodes;
    expect(a.label).toHaveLength(FORCE_GRAPH_LABEL_MAX);
    expect(a.label?.startsWith("bad label xxx")).toBe(true);
    expect(a.label?.endsWith("…")).toBe(true);
    expect(b.label).toBeUndefined();
  });

  it("caps nodes and links defensively and reports what it dropped through onTruncate", () => {
    const onTruncate = vi.fn();
    const nodes = Array.from({ length: MAX_NODES + 1 }, (_, i) => ({ id: `n${i}` }));
    const links = Array.from({ length: MAX_LINKS + 1 }, (_, i) => ({ source: `n${i % 100}`, target: `n${(i + 1) % 100}` }));
    mount({ nodes, links, onTruncate });
    expect(last().graphData.nodes).toHaveLength(MAX_NODES);
    expect(last().graphData.links).toHaveLength(MAX_LINKS);
    expect(onTruncate).toHaveBeenCalledWith(MAX_NODES, MAX_NODES + 1, "nodes");
    expect(onTruncate).toHaveBeenCalledWith(MAX_LINKS, MAX_LINKS + 1, "links");
    expect(onTruncate).toHaveBeenCalledTimes(2);
  });

  it("keeps the palette (and the paint callbacks) when a theme change leaves every colour the same", async () => {
    const { view } = mount();
    const paint = last().nodeCanvasObject;
    const links = last().linkColor;
    await act(async () => {
      document.documentElement.setAttribute("data-theme", "same-colours");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(last().nodeCanvasObject).toBe(paint);
    expect(last().linkColor).toBe(links);
    view.unmount();
  });

  it("fits once, instantly, when the layout first settles, and reports the zoom", () => {
    const { onZoomChange } = mount();
    run(() => last().onEngineTick());
    // Bbox 400 x 200 in an 800 x 600 surface: (800 - 48) / 400 = 1.88 -> capped at 100%.
    expect(engine.calls).toEqual([
      ["zoom", 1, 0],
      ["centerAt", 100, 50, 0],
    ]);
    expect(onZoomChange).toHaveBeenCalledWith(1);
    run(() => last().onEngineStop());
    expect(engine.calls).toHaveLength(2);
    expect(onZoomChange).toHaveBeenCalledTimes(1);
  });

  it("zoomTo keeps the graph point under the anchor; animated changes use the motion duration", () => {
    const { handle } = mount();
    // At zoom 1 centred on (0, 0), surface pixel (100, 100) is graph point (-300, -200).
    run(() => handle().zoomTo(2, { anchor: { x: 100, y: 100 } }));
    expect(engine.calls).toEqual([
      ["zoom", 2, 0],
      ["centerAt", -150, -100, 0],
    ]);
    engine.calls.length = 0;
    run(() => handle().zoomTo(1.5, { animate: true }));
    expect(engine.calls).toEqual([["zoom", 1.5, 300]]);
  });

  it("animates nothing under prefers-reduced-motion", () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" })) as unknown as typeof window.matchMedia;
    try {
      const { handle } = mount();
      run(() => handle().zoomTo(1.5, { animate: true }));
      expect(engine.calls).toEqual([["zoom", 1.5, 0]]);
    } finally {
      window.matchMedia = original;
    }
  });

  it("panBy moves the centre by the delta over the zoom; center and fit use the layout's box", () => {
    const { handle, onZoomChange } = mount();
    engine.k = 2;
    engine.center = { x: 10, y: 10 };
    run(() => handle().panBy(20, -40));
    expect(engine.calls).toEqual([["centerAt", 0, 30, 0]]);
    engine.calls.length = 0;
    run(() => handle().center());
    expect(engine.calls).toEqual([["centerAt", 100, 50, 300]]);
    engine.calls.length = 0;
    run(() => handle().fit());
    expect(engine.calls).toEqual([
      ["zoom", 1, 300],
      ["centerAt", 100, 50, 300],
    ]);
    expect(onZoomChange).toHaveBeenCalledWith(1);
  });

  it("does nothing without a layout box", () => {
    engine.bbox = null;
    const { handle, onZoomChange } = mount();
    run(() => last().onEngineTick());
    run(() => handle().fit());
    run(() => handle().center());
    expect(engine.calls).toEqual([]);
    expect(onZoomChange).not.toHaveBeenCalled();
  });

  it("connects its handle while mounted and disconnects on unmount", () => {
    const { connect, disconnect, view } = mount();
    expect(connect).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("is what forceGraphAdapter() loads", async () => {
    const loaded = await forceGraphAdapter().load();
    expect(loaded.marker).toBe("__ALLYE_V2_GRAPH_FORCE_GRAPH_CHUNK__");
    render(<loaded.Surface data={DATA} onZoomChange={() => {}} />);
    expect(last().graphData.nodes).toHaveLength(3);
  });

  describe("groups, highlight, hover, focus, positions (ALY-75.4)", () => {
    const GROUPS = [
      { id: "g1", label: "decisions", tone: "blue" as const, anchor: { x: 200, y: 0 }, halo: true },
      { id: "g2", label: "plans", tone: "violet" as const, anchor: { x: -200, y: 0 } },
    ];
    const GROUPED: ForceGraphData = {
      nodes: [
        { id: "a", group: "g1" },
        { id: "b", group: "g1" },
        { id: "c", group: "g2" },
        { id: "d" },
      ],
      links: [
        { source: "a", target: "b" },
        { source: "b", target: "c" },
      ],
      groups: GROUPS,
    };
    const near = (node: { x?: number; y?: number }, anchor: { x: number; y: number }) =>
      Math.hypot((node.x as number) - anchor.x, (node.y as number) - anchor.y);

    it("registers x / y forces toward the group anchors (default pull 0.06) and clears them without groups", () => {
      const { rerender } = mount(GROUPED);
      const [a, , c, d] = last().graphData.nodes;
      expect(engine.forces.x.strength()()).toBe(0.06);
      expect(engine.forces.y.strength()()).toBe(0.06);
      expect([engine.forces.x.x()(a), engine.forces.y.y()(a)]).toEqual([200, 0]);
      expect(engine.forces.x.x()(c)).toBe(-200);
      // A node without an anchored group is pulled to the origin.
      expect([engine.forces.x.x()(d), engine.forces.y.y()(d)]).toEqual([0, 0]);
      expect(engine.reheats).toBe(0);
      rerender({ ...GROUPED, anchorPull: 0.2 });
      expect(engine.forces.x.strength()()).toBe(0.2);
      expect(engine.reheats).toBe(1);
      rerender({ nodes: GROUPED.nodes, links: GROUPED.links });
      expect(engine.forces.x).toBeUndefined();
      expect(engine.forces.y).toBeUndefined();
    });

    it("sets no force and leaves the link force alone without groups (defaults unchanged)", () => {
      mount();
      expect(Object.keys(engine.forces)).toEqual(["link"]);
      expect(engine.forces.link.strength()).toBeUndefined();
    });

    it("weakens links across groups by the factor (default 0.3) on top of d3's degree-based strength", () => {
      mount(GROUPED);
      const [ab, bc] = last().graphData.links;
      const strength = engine.forces.link.strength();
      // a-b stay in g1: 1 / min(degree a = 1, degree b = 2); b-c cross: 1 / min(2, 1) * 0.3.
      expect(strength(ab)).toBe(1);
      expect(strength(bc)).toBeCloseTo(0.3);
    });

    it("seeds new nodes deterministically near their anchor, and leaves anchorless nodes to the engine", () => {
      mount(GROUPED);
      const [a, b, c, d] = last().graphData.nodes;
      expect(near(a, { x: 200, y: 0 })).toBeLessThanOrEqual(30);
      expect(near(b, { x: 200, y: 0 })).toBeLessThanOrEqual(30);
      expect(near(c, { x: -200, y: 0 })).toBeLessThanOrEqual(30);
      expect(d.x).toBeUndefined();
      // FNV-1a of the id: the same node always starts at the same place (the v1 layout's seed).
      const first = { x: a.x, y: a.y };
      engine.props.length = 0;
      mount(GROUPED);
      expect({ x: last().graphData.nodes[0].x, y: last().graphData.nodes[0].y }).toEqual(first);
    });

    it("starts known nodes where the positions cache has them, with no warm-up, and captures on ticks", () => {
      const cache = new Map([["a", { x: 5, y: 6 }], ["b", { x: 7, y: 8 }]]);
      const capture = vi.fn();
      const positions = { get: (id: string) => cache.get(id), capture };
      mount({ ...GROUPED, positions });
      const [a, b, c] = last().graphData.nodes;
      expect([a.x, a.y, b.x, b.y]).toEqual([5, 6, 7, 8]);
      expect(near(c, { x: -200, y: 0 })).toBeLessThanOrEqual(30);
      // 2 of 4 nodes cached (half): the layout is kept.
      expect(last().warmupTicks).toBe(0);
      expect(last().d3AlphaDecay).toBe(0.06);
      run(() => last().onEngineTick());
      expect(capture).toHaveBeenCalledWith(last().graphData.nodes);
    });

    it("keeps the full warm-up without a cache, or when most nodes are new", () => {
      mount(GROUPED);
      expect(last().warmupTicks).toBe(100);
      expect(last().d3AlphaDecay).toBeUndefined();
      mount({ ...GROUPED, positions: { get: (id) => (id === "a" ? { x: 1, y: 1 } : undefined), capture: vi.fn() } });
      expect(last().warmupTicks).toBe(100);
    });

    it("dims the nodes and links outside highlightIds (0.15 / 0.1) and nothing else", () => {
      mount({ ...GROUPED, highlightIds: new Set(["a", "b"]) });
      const [a, , c] = last().graphData.nodes;
      const lit = fakeContext();
      last().nodeCanvasObject(a, lit.ctx, 1);
      const dim = fakeContext();
      last().nodeCanvasObject(c, dim.ctx, 1);
      expect(lit.drawn.alpha).toEqual([1]);
      expect(dim.drawn.alpha).toEqual([0.15]);
      expect(dim.ctx.globalAlpha).toBe(1);
      const [ab, bc] = last().graphData.links;
      expect(last().linkColor(ab)).toBe("#2A4A2A");
      expect(last().linkColor(bc)).toBe("rgba(42, 74, 42, 0.1)");
      // Null and empty dim nothing.
      mount({ ...GROUPED, highlightIds: new Set() });
      const none = fakeContext();
      last().nodeCanvasObject(last().graphData.nodes[2], none.ctx, 1);
      expect(none.drawn.alpha).toEqual([1]);
    });

    it("does not rebuild graphData on highlight, hover or selection", () => {
      const { rerender } = mount(GROUPED);
      const graphData = last().graphData;
      rerender({ ...GROUPED, highlightIds: new Set(["a"]), selectedId: "b" });
      expect(last().graphData).toBe(graphData);
    });

    describe("hover", () => {
      let frames: (() => void)[] = [];
      beforeEach(() => {
        frames = [];
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(() => callback(0)));
        vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
          frames[id - 1] = () => undefined;
        });
      });
      const flush = () => act(() => frames.splice(0).forEach((frame) => frame()));
      const move = (x: number, y: number) => pointer("pointermove", document.querySelector("canvas")!, { x, y });

      it("reports the hovered node with the pointer, once per frame, and null on leave", () => {
        const onNodeHover = vi.fn();
        mount({ ...GROUPED, onNodeHover });
        const [a, b] = last().graphData.nodes;
        move(10, 20);
        run(() => last().onNodeHover(a));
        move(11, 21);
        move(12, 22);
        expect(onNodeHover).not.toHaveBeenCalled();
        flush();
        expect(onNodeHover).toHaveBeenCalledExactlyOnceWith({ id: "a", x: 12, y: 22 });
        run(() => last().onNodeHover(b));
        flush();
        expect(onNodeHover).toHaveBeenLastCalledWith({ id: "b", x: 12, y: 22 });
        run(() => last().onNodeHover(null));
        expect(onNodeHover).toHaveBeenLastCalledWith(null);
        const calls = onNodeHover.mock.calls.length;
        move(30, 30);
        flush();
        expect(onNodeHover).toHaveBeenCalledTimes(calls);
      });

      it("dims everything but the hovered node's neighbourhood; dimOnHover=false keeps the paint", () => {
        mount(GROUPED);
        const [a, b, c] = last().graphData.nodes;
        run(() => last().onNodeHover(a));
        const nodes = [a, b, c].map((node) => {
          const painted = fakeContext();
          last().nodeCanvasObject(node, painted.ctx, 1);
          return painted.drawn.alpha[0];
        });
        // a and its neighbour b stay; c is outside.
        expect(nodes).toEqual([1, 1, 0.15]);
        expect(last().linkColor(last().graphData.links[1])).toBe("rgba(42, 74, 42, 0.1)");
        run(() => last().onNodeHover(null));
        mount({ ...GROUPED, dimOnHover: false });
        run(() => last().onNodeHover(last().graphData.nodes[0]));
        const painted = fakeContext();
        last().nodeCanvasObject(last().graphData.nodes[2], painted.ctx, 1);
        expect(painted.drawn.alpha).toEqual([1]);
      });
    });

    it("pans to the focused node when seq changes, with no refit and no zoom", () => {
      const { rerender } = mount(GROUPED);
      last().graphData.nodes[0].x = 40;
      last().graphData.nodes[0].y = 50;
      rerender({ ...GROUPED, focus: { id: "a", seq: 1 } });
      expect(engine.calls).toEqual([["centerAt", 40, 50, 300]]);
      rerender({ ...GROUPED, focus: { id: "a", seq: 1 }, selectedId: "b" });
      expect(engine.calls).toHaveLength(1);
      rerender({ ...GROUPED, focus: { id: "a", seq: 2 } });
      expect(engine.calls).toHaveLength(2);
      // A node that is not drawn, or has no position yet, is ignored.
      rerender({ ...GROUPED, focus: { id: "ghost", seq: 3 } });
      rerender({ ...GROUPED, focus: { id: "d", seq: 4 } });
      expect(engine.calls).toHaveLength(2);
    });

    it("keeps a focus set before the first fit: the initial fit recentres, then the pan lands on the node", () => {
      mount({ ...GROUPED, focus: { id: "a", seq: 0 } });
      last().graphData.nodes[0].x = 40;
      last().graphData.nodes[0].y = 50;
      run(() => last().onEngineTick());
      const centres = engine.calls.filter((call) => call[0] === "centerAt");
      expect(centres[centres.length - 1]).toEqual(["centerAt", 40, 50, 0]);
      // Later ticks do not pan again.
      run(() => last().onEngineTick());
      expect(engine.calls.filter((call) => call[0] === "centerAt")).toHaveLength(centres.length);
    });

    it("leaves fitExcludeIds out of the fit box and the centre", () => {
      const { handle, onZoomChange } = mount({ ...GROUPED, fitExcludeIds: new Set(["d"]) });
      const [a, b, c, d] = last().graphData.nodes;
      Object.assign(a, { x: 0, y: 0 });
      Object.assign(b, { x: 100, y: 40 });
      Object.assign(c, { x: 50, y: 20 });
      Object.assign(d, { x: 5000, y: 5000 });
      run(() => handle().fit());
      expect(engine.filtered).toBe(true);
      expect(engine.calls).toEqual([
        ["zoom", 1, 300],
        ["centerAt", 50, 20, 300],
      ]);
      expect(onZoomChange).toHaveBeenCalledWith(1);
    });

    it("paints group labels as LABEL · count at a constant screen size and a halo behind halo groups", () => {
      mount(GROUPED);
      const post = fakeContext();
      last().onRenderFramePost(post.ctx, 2);
      expect(post.drawn.text).toEqual(["DECISIONS · 2", "PLANS · 1"]);
      expect(post.drawn.fonts[0]).toBe("600 6px Inter");
      expect(post.drawn.textFill).toEqual(["#60A5FA", "#C084FC"]);
      const pre = fakeContext();
      last().onRenderFramePre(pre.ctx, 1);
      // Only g1 has a halo: one unit gradient (cached) scaled to its two nodes.
      expect(pre.ctx.createRadialGradient).toHaveBeenCalledTimes(1);
      expect(pre.ctx.scale).toHaveBeenCalledTimes(2);
      last().onRenderFramePre(pre.ctx, 1);
      expect(pre.ctx.createRadialGradient).toHaveBeenCalledTimes(1);
    });

    it("paints no group chrome without groups, and no label for an empty group", () => {
      mount();
      const post = fakeContext();
      expect(last().onRenderFramePre).toBeUndefined();
      expect(last().onRenderFramePost).toBeUndefined();
      mount({ nodes: [{ id: "a" }], links: [], groups: [{ id: "x", label: "empty", anchor: { x: 1, y: 1 } }] });
      last().onRenderFramePost(post.ctx, 1);
      expect(post.drawn.text).toEqual([]);
    });

    it("paints opacity, the warm halo and hollow nodes", () => {
      mount({
        nodes: [
          { id: "a", opacity: 0.5, tone: "blue" },
          { id: "b", halo: true },
          { id: "c", hollow: true, tone: "blue" },
          { id: "d", opacity: 7 },
        ],
        links: [{ source: "a", target: "b", dashed: "dotted" }],
      });
      const [a, b, c, d] = last().graphData.nodes;
      const faded = fakeContext();
      last().nodeCanvasObject(a, faded.ctx, 1);
      expect(faded.drawn.alpha).toEqual([0.5]);
      expect(faded.ctx.globalAlpha).toBe(1);
      const warm = fakeContext();
      last().nodeCanvasObject(b, warm.ctx, 1);
      // The halo uses the warn tone; the node itself the default accent.
      expect(warm.drawn.fill).toEqual(["#FBBF24", "#4ADE80"]);
      const hollow = fakeContext();
      last().nodeCanvasObject(c, hollow.ctx, 1);
      expect(hollow.drawn.fill).toEqual([]);
      expect(hollow.drawn.stroke).toEqual(["#60A5FA"]);
      const clamped = fakeContext();
      last().nodeCanvasObject(d, clamped.ctx, 1);
      expect(clamped.drawn.alpha).toEqual([1]);
      expect(last().linkLineDash({ dashed: "dotted" } as never)).toEqual([1, 3]);
    });
  });
});
