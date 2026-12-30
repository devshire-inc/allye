import { Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps, type Viewport } from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { cn } from "@v2/ui/cn";

import { attempt } from "../../shared/caller";
import { toneVar } from "../tones";
import type {
  FlowGraphData,
  FlowGraphEdge,
  FlowGraphNode,
  GraphEngineHandle,
  GraphEngineSurfaceProps,
  GraphZoomOptions,
} from "../types";
import { ZOOM_MAX, ZOOM_MIN, fitZoom } from "../zoom";

// The xyflow engine chunk of GraphViewport (ALY-70.5, AC-07, BR-05, D-04, NFR-01): the task DAG. Loaded ONLY
// through `import("./adapters/xyflow")` in ../adapter.ts (xyflowAdapter): no other module imports it statically
// and no barrel re-exports it, so @xyflow/react stays out of the initial JS (check:bundle LAZY_V2_MODULES).
// - Layout: the caller's (FlowGraphData: top-left positions and sizes); one node type renders the caller's
//   `renderNode` inside a node-sized box, with invisible left target / right source handles so arrows run left
//   to right as in P-Tasks (bezier curves). Edges: tone stroke and closed arrow (`var(--ay-*)`), animated dashes
//   for a pending dependency; edges to unknown nodes are dropped.
// - No double handling: every xyflow interaction is off (pan, zoom, scroll, pinch, double click, drag,
//   connect, select, focus, its keyboard shortcuts); GraphViewport owns them. xyflow's viewport is controlled by
//   this surface, so the handle (fit / zoomTo / center / panBy) sets it exactly. Animated changes (buttons, keys,
//   fit, center) transition the viewport transform with the sheet motion token, as the prototype's world;
//   wheel, pinch and pan are instant.
// - Initial view: fit on the first render with nodes and a sized surface, and again when the node set changes; the zoom is reported to the
//   viewport (onZoomChange), as every fit is.
// - Defensive input: nodes with a non-finite position or size (or a negative size) and repeated
//   ids are dropped (the first wins), as are edges without two drawn nodes and repeated edge ids; then at most
//   MAX_NODES nodes and MAX_EDGES edges are drawn and the cut is reported through `onTruncate` (callers cap
//   their own data; this only keeps a runaway input from freezing the page).
// Normalized (D-06): edge widths 1.2 / 1.4 kept; the prototype's spec lanes are the caller's nodes; base.css only
// (no xyflow theme: colours come from the tokens).

/** Unique marker of this chunk (check:bundle LAZY_V2_MODULES, NFR-01): read by ../adapter.ts at load. */
export const XYFLOW_CHUNK_MARKER = "__ALLYE_V2_GRAPH_XYFLOW_CHUNK__";
/** Most nodes drawn (defensive cap; callers cap their data). */
export const MAX_NODES = 2000;
/** Most edges drawn (defensive cap). */
export const MAX_EDGES = 5000;

type AnyFlowNode = FlowGraphNode<unknown>;
type RenderNode = (node: AnyFlowNode) => ReactNode;
type V2FlowNode = Node<{ node: AnyFlowNode }, "v2">;

const RenderNodeContext = createContext<RenderNode>(() => null);

/** The one node type: the caller's content; a throwing `renderNode` renders nothing. */
function V2Node({ data }: NodeProps<V2FlowNode>) {
  const render = useContext(RenderNodeContext);
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} className="invisible" />
      {attempt(() => render(data.node), null)}
      <Handle type="source" position={Position.Right} isConnectable={false} className="invisible" />
    </>
  );
}

const NODE_TYPES = { v2: V2Node };
/** The viewport transform's transition while an animated change runs (prototype `.world` transition). */
const ANIMATED = "[&_.react-flow__viewport]:transition-transform [&_.react-flow__viewport]:duration-ay-sheet [&_.react-flow__viewport]:ease-ay";
const TRANSPARENT = { backgroundColor: "transparent" } as const;
const HIDE_ATTRIBUTION = { hideAttribution: true } as const;

function toFlowNode(node: AnyFlowNode): V2FlowNode {
  return {
    id: node.id,
    type: "v2",
    position: { x: node.x, y: node.y },
    width: node.width,
    height: node.height,
    data: { node },
    draggable: false,
    connectable: false,
    selectable: false,
    focusable: false,
  };
}

function toFlowEdge(edge: FlowGraphEdge): Edge {
  const color = `var(${toneVar(edge.tone, "--ay-m")})`;
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    animated: edge.animated === true,
    style: { stroke: color, strokeWidth: edge.animated === true ? 1.4 : 1.2 },
    markerEnd: { type: MarkerType.ArrowClosed, color },
    selectable: false,
    focusable: false,
  };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A node the engine can place: a string id, a finite position and a finite, non-negative size. */
const placeable = (node: AnyFlowNode) =>
  typeof node.id === "string" && finite(node.x) && finite(node.y) && finite(node.width) && finite(node.height) && node.width >= 0 && node.height >= 0;

/** The first item per id of `items` that `keep` accepts; returns them and their count before the cap. */
function firstById<T extends { id: string }>(items: readonly T[], keep: (item: T) => boolean, cap: number) {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const item of items) {
    if (seen.has(item.id) || !keep(item)) continue;
    seen.add(item.id);
    kept.push(item);
  }
  return { shown: kept.slice(0, cap), total: kept.length };
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The box around every node, in graph units; undefined without nodes. */
function boundsOf(nodes: readonly AnyFlowNode[]): Box | undefined {
  if (nodes.length === 0) return undefined;
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const node of nodes) {
    left = Math.min(left, node.x);
    top = Math.min(top, node.y);
    right = Math.max(right, node.x + node.width);
    bottom = Math.max(bottom, node.y + node.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The viewport that puts the centre of `box` at the centre of a `width` x `height` surface at zoom `k`. */
function centred(box: Box, k: number, width: number, height: number): Viewport {
  return { x: width / 2 - (box.x + box.width / 2) * k, y: height / 2 - (box.y + box.height / 2) * k, zoom: k };
}

/** The engine's surface; ../adapter.ts binds `connect` and hands it to GraphViewport. */
export function XyflowSurface<T>({ data, onZoomChange, connect }: GraphEngineSurfaceProps<FlowGraphData<T>>) {
  const container = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<{ viewport: Viewport; animate: boolean }>({
    viewport: { x: 0, y: 0, zoom: 1 },
    animate: false,
  });
  // Read by the handle between renders (several calls in one event: reset = zoomTo then center).
  const viewport = useRef(view.viewport);
  const graph = useMemo(() => {
    const nodes = firstById(data.nodes, placeable, MAX_NODES);
    const ids = new Set(nodes.shown.map((node) => node.id));
    const edges = firstById(
      data.edges,
      (edge) => typeof edge.id === "string" && ids.has(edge.source) && ids.has(edge.target),
      MAX_EDGES,
    );
    return { nodes, edges };
  }, [data.nodes, data.edges]);
  const latest = useRef({ nodes: graph.nodes.shown as readonly AnyFlowNode[], onZoomChange, onTruncate: data.onTruncate });
  // A layout effect, declared before the initial fit below, so that fit reads this render's nodes.
  useLayoutEffect(() => {
    latest.current = { nodes: graph.nodes.shown, onZoomChange, onTruncate: data.onTruncate };
  });

  // A cut by the caps is reported once per change of the counts (through the caller seam).
  const nodesShown = graph.nodes.shown.length;
  const edgesShown = graph.edges.shown.length;
  const { total: nodesTotal } = graph.nodes;
  const { total: edgesTotal } = graph.edges;
  useEffect(() => {
    const report = latest.current.onTruncate;
    if (nodesShown < nodesTotal) attempt(() => report?.(nodesShown, nodesTotal, "nodes"), undefined);
    if (edgesShown < edgesTotal) attempt(() => report?.(edgesShown, edgesTotal, "edges"), undefined);
  }, [nodesShown, nodesTotal, edgesShown, edgesTotal]);

  const handle = useMemo(() => {
    const apply = (next: Viewport, animate: boolean) => {
      viewport.current = next;
      setView({ viewport: next, animate });
    };
    const size = () => {
      const rect = container.current?.getBoundingClientRect();
      return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
    };
    /** Fits the nodes; false when there is nothing to fit or no surface size. */
    const fitTo = (animate: boolean) => {
      const box = boundsOf(latest.current.nodes);
      const { width, height } = size();
      const k = box && fitZoom(box.width, box.height, width, height);
      if (!box || k === undefined) return false;
      apply(centred(box, k, width, height), animate);
      latest.current.onZoomChange(k);
      return true;
    };
    const engine: GraphEngineHandle & { fitTo: typeof fitTo } = {
      fitTo,
      fit: () => {
        fitTo(true);
      },
      zoomTo: (k: number, options?: GraphZoomOptions) => {
        const { width, height } = size();
        const anchor = options?.anchor ?? { x: width / 2, y: height / 2 };
        const current = viewport.current;
        // The graph point under the anchor stays under it.
        const graphX = (anchor.x - current.x) / current.zoom;
        const graphY = (anchor.y - current.y) / current.zoom;
        apply({ x: anchor.x - graphX * k, y: anchor.y - graphY * k, zoom: k }, options?.animate === true);
      },
      center: () => {
        const box = boundsOf(latest.current.nodes);
        if (!box) return;
        const { width, height } = size();
        apply(centred(box, viewport.current.zoom, width, height), true);
      },
      panBy: (dx: number, dy: number) => {
        const current = viewport.current;
        apply({ x: current.x + dx, y: current.y + dy, zoom: current.zoom }, false);
      },
    };
    return engine;
  }, []);

  useEffect(() => connect(handle), [connect, handle]);

  // Initial view: fit on the first render with nodes and a sized surface, and again whenever the set of nodes
  // changes (a filter, a cap), so a new graph is never left outside the old transform (ALY-177 AC-01).
  const fittedFor = useRef<string | null>(null);
  const nodeSignature = useMemo(() => graph.nodes.shown.map((node) => node.id).join("\u0000"), [graph]);
  useLayoutEffect(() => {
    if (graph.nodes.shown.length > 0 && fittedFor.current !== nodeSignature) {
      fittedFor.current = handle.fitTo(false) ? nodeSignature : null;
    }
  }, [graph, handle, nodeSignature]);

  const nodes = useMemo(() => graph.nodes.shown.map(toFlowNode), [graph]);
  const edges = useMemo(() => graph.edges.shown.map(toFlowEdge), [graph]);
  // The context holds any node's renderer; this one only ever receives this graph's nodes.
  const renderNode = data.renderNode as RenderNode;

  return (
    <div ref={container} className="h-full w-full">
      <RenderNodeContext.Provider value={renderNode}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          viewport={view.viewport}
          onViewportChange={(next) => {
            viewport.current = next;
            setView({ viewport: next, animate: false });
          }}
          minZoom={ZOOM_MIN}
          maxZoom={ZOOM_MAX}
          panOnDrag={false}
          panOnScroll={false}
          zoomOnScroll={false}
          zoomOnPinch={false}
          zoomOnDoubleClick={false}
          preventScrolling={false}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          deleteKeyCode={null}
          selectionKeyCode={null}
          multiSelectionKeyCode={null}
          panActivationKeyCode={null}
          zoomActivationKeyCode={null}
          proOptions={HIDE_ATTRIBUTION}
          style={TRANSPARENT}
          className={cn(view.animate && ANIMATED)}
        />
      </RenderNodeContext.Provider>
    </div>
  );
}
