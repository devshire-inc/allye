import type { ComponentType, ReactNode } from "react";

import type { PillTone } from "@v2/ui";

// GraphViewport contracts (ALY-70.5, AC-07, BR-05, D-04, contract "GraphViewport"). Type-only: no engine code.
// The spec contract is `adapter: { load(): Promise<Engine>, fit(), zoomTo(k), center() }`; this slice extends it
// additively (all optional for a caller-built adapter): `zoomTo(k, options?)` takes the anchor point and the
// animation flag, and `panBy?(dx, dy)` lets the viewport own drag pan. The engine reports the zoom it picks
// itself (its initial view, fit) through `GraphSurfaceProps.onZoomChange`; the viewport never echoes its own
// requests back, so the two never fight.

/** A point in viewport pixels, from the top-left corner of the engine surface. */
export interface GraphPoint {
  x: number;
  y: number;
}

/** Options of a zoom request (extension of the spec's `zoomTo(k)`). */
export interface GraphZoomOptions {
  /** The surface pixel that stays in place (wheel and pinch: under the pointer); default the surface centre. */
  anchor?: GraphPoint;
  /** Animate the change (buttons and keys). Wheel, pinch and pan are instant. */
  animate?: boolean;
}

/** The imperative API a mounted engine surface hands to its adapter. */
export interface GraphEngineHandle {
  /** Fits the whole graph in the surface (never past 100%) and reports the zoom through `onZoomChange`. */
  fit(): void;
  /** Sets the zoom (already clamped by the viewport). */
  zoomTo(k: number, options?: GraphZoomOptions): void;
  /** Centres the graph at the current zoom. */
  center(): void;
  /** Moves the graph by a pixel delta (viewport drag pan, pinch midpoint). */
  panBy(dx: number, dy: number): void;
}

/**
 * How a mounted engine surface hands its handle to the adapter that loaded it (adapter.ts); returns the
 * disconnect, which clears the handle only if it is still this one. Internal: not in the barrel.
 */
export type GraphConnect = (handle: GraphEngineHandle) => () => void;

/** Props of an engine module's surface (adapters/*.tsx): the viewport's props plus the adapter's `connect`. */
export type GraphEngineSurfaceProps<Data> = GraphSurfaceProps<Data> & { connect: GraphConnect };

/** Props the viewport gives the engine surface. */
export interface GraphSurfaceProps<Data> {
  /** The caller's graph input, passed through on every render. */
  data: Data;
  /** The engine reports a zoom it picked itself (its initial view, fit); never the viewport's own requests. */
  onZoomChange: (k: number) => void;
}

/** What `load()` resolves to: the surface rendered inside the viewport and the chunk marker (check:bundle). */
export interface GraphEngine<Data> {
  Surface: ComponentType<GraphSurfaceProps<Data>>;
  /** Marker constant of the engine chunk, read at runtime (`data-engine-chunk`), see check:bundle NFR-01. */
  marker?: string;
}

/**
 * An engine adapter (spec contract plus the additive extension above). `xyflowAdapter()` and
 * `forceGraphAdapter()` build one around a lazy engine module; tests and the gallery pass their own.
 * The viewport reads it once, at mount: create one per viewport (useState / useMemo) and remount the viewport
 * (`key`) to switch engines.
 */
export interface GraphAdapter<Data> {
  /** Imports and returns the engine; called when the viewport mounts and on Retry, never earlier. */
  load(): Promise<GraphEngine<Data>>;
  fit(): void;
  zoomTo(k: number, options?: GraphZoomOptions): void;
  center(): void;
  /** Extension: drag pan owned by the viewport. Without it, dragging does nothing. */
  panBy?(dx: number, dy: number): void;
}

// --- xyflow (task DAG): the caller owns the layout (positions and sizes), the adapter draws it ---

/** A node of the task DAG, at its layout position (top-left corner, graph units). */
export interface FlowGraphNode<T = unknown> {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Anything `renderNode` needs. */
  data: T;
}

/** A directed edge (`source` must finish before `target`): drawn as an arrow from source to target. */
export interface FlowGraphEdge {
  id: string;
  source: string;
  target: string;
  /** Stroke and arrow colour (default neutral). */
  tone?: PillTone;
  /** Animated dashes (a dependency still pending). */
  animated?: boolean;
}

/**
 * Input of `xyflowAdapter()`. Nodes render in array order (later ones on top). Callers cap their data (what the
 * screen fetched); the adapter only drops what it cannot draw (non-finite x / y / width / height, negative sizes,
 * repeated ids: the first wins; edges to dropped or unknown nodes, repeated edge ids) and caps defensively at
 * 2000 nodes and 5000 edges (adapters/xyflow.tsx MAX_NODES, MAX_EDGES), reporting a cut through `onTruncate`.
 */
export interface FlowGraphData<T = unknown> {
  nodes: readonly FlowGraphNode<T>[];
  edges: readonly FlowGraphEdge[];
  /** The node's content, inside a box of the node's size; interactive content (a button) handles clicks. */
  renderNode: (node: FlowGraphNode<T>) => ReactNode;
  /** Called when a cap cut the graph: `shown` of `total` usable nodes or edges are drawn (once per change). */
  onTruncate?: (shown: number, total: number, kind: "nodes" | "edges") => void;
}

// --- force-graph (memory graph): the engine's physics lays it out on a canvas ---

/** A node of the memory graph. */
export interface ForceGraphNode {
  id: string;
  /** Drawn next to the node when zoomed in, and for the selected node; cleaned as caller text, 60 characters. */
  label?: string;
  /** Fill colour (default accent). */
  tone?: PillTone;
  /** Radius in graph units (default 4). */
  radius?: number;
  /** Id of a `ForceGraphData.groups` entry: seeds the node near the group's anchor and pulls it there. */
  group?: string;
  /** Paint opacity, 0 to 1 (default 1, e.g. older memories fade); out-of-range values are clamped. */
  opacity?: number;
  /** A warm ring around the node (the "hot" marker); uses the `warn` tone. */
  halo?: boolean;
  /** Drawn as an outline in its tone instead of a filled dot. */
  hollow?: boolean;
}

/** A link between two node ids; links to unknown ids are dropped. */
export interface ForceGraphLink {
  source: string;
  target: string;
  /** Stroke colour (default the b2 border token). */
  tone?: PillTone;
  /** `true`: dashes; `'dotted'`: dots (default solid). */
  dashed?: boolean | "dotted";
}

/** A cluster of force-graph nodes (the memory graph's sector): an optional fixed anchor, a label and a halo. */
export interface ForceGraphGroup {
  id: string;
  /** Drawn as `LABEL · count` at the anchor, at a constant screen size (needs `anchor`). */
  label?: string;
  /** Colour of the label and the halo (default the neutral text tone). */
  tone?: PillTone;
  /** Fixed point (graph units) the group's nodes are pulled to and seeded near. */
  anchor?: { x: number; y: number };
  /** A soft radial halo behind each node of the group. */
  halo?: boolean;
}

/** Where the layout left each node (shape compatible with the memory graph's position cache). */
export interface ForceGraphPositions {
  get(id: string): { readonly x: number; readonly y: number } | undefined;
  /** Called on engine ticks with the drawn nodes (finite x / y only matter). */
  capture(nodes: { id: string; x?: number; y?: number }[]): void;
}

/** What `onNodeHover` reports: the hovered node and the pointer, in client pixels. */
export interface ForceGraphHover {
  id: string;
  x: number;
  y: number;
}

/**
 * Input of `forceGraphAdapter()`. Callers cap their data (the memory graph shows a slice of the memories); the
 * adapter only drops repeated ids (the first wins) and links to unknown nodes, and caps defensively at 2000 nodes
 * and 5000 links (adapters/force-graph.tsx MAX_NODES, MAX_LINKS), reporting a cut through `onTruncate`.
 */
export interface ForceGraphData {
  nodes: readonly ForceGraphNode[];
  links: readonly ForceGraphLink[];
  /** Drawn with the accent ring and its label. */
  selectedId?: string;
  /** A click on a node (never after a drag). */
  onNodeClick?: (id: string) => void;
  /** Called when a cap cut the graph: `shown` of `total` usable nodes or links are drawn (once per change). */
  onTruncate?: (shown: number, total: number, kind: "nodes" | "links") => void;
  // --- optional, additive (ALY-75.4): every default reproduces the behaviour without them ---
  /** Clusters: nodes with `group` are seeded near the anchor, pulled to it, and the group paints a halo and label. */
  groups?: readonly ForceGraphGroup[];
  /** Strength of the pull to the group anchor (default 0.06); nodes without an anchored group are pulled to (0, 0). */
  anchorPull?: number;
  /** Link strength factor for links between nodes of different groups (default 0.3); needs `groups`. */
  crossGroupLinkFactor?: number;
  /** Nodes kept at full opacity; the others and the links outside it dim (0.15 / 0.1). Null or empty: none dims. */
  highlightIds?: ReadonlySet<string> | null;
  /** Dim all but the hovered node's neighbourhood while hovering (default true). */
  dimOnHover?: boolean;
  /** The hovered node with the pointer position (client pixels), once per animation frame; null on leave. */
  onNodeHover?: (hover: ForceGraphHover | null) => void;
  /** Pans (never refits, never zooms) to the node when `seq` changes; repeat a node by bumping `seq`. */
  focus?: { id: string; seq: number } | null;
  /** Nodes left out of Fit, Reset view's centre and the initial fit (e.g. nodes parked off the ring). */
  fitExcludeIds?: ReadonlySet<string>;
  /** Layout memory: known nodes start where they were with no warm-up and a gentle settle; ticks capture. */
  positions?: ForceGraphPositions;
}
