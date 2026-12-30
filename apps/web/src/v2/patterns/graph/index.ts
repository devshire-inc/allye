// graph pattern public API (ALY-70.5, AC-07, BR-05, D-04, NFR-01). The engine modules (adapters/xyflow.tsx,
// adapters/force-graph.tsx) are never re-exported here: the adapter descriptors import them with a dynamic
// import() when a GraphViewport mounts, so @xyflow/react and react-force-graph-2d stay out of the barrel and of
// the initial JS (check:bundle LAZY_V2_MODULES). Deep imports used by the folder: @v2/ui/cn, @v2/ui/focus,
// @v2/ui/pill-tone (PILL_TONE_BG, tones.ts), @v2/tokens/scales (MD_MEDIA_QUERY, DURATIONS_MS); patterns/shared:
// caller.ts (attempt, callerText) and reload.ts (stale-chunk Reload).
export { GraphViewport } from "./GraphViewport";
export type { GraphViewportLabels, GraphViewportProps } from "./GraphViewport";
export { forceGraphAdapter, xyflowAdapter } from "./adapter";
export type {
  FlowGraphData,
  FlowGraphEdge,
  FlowGraphNode,
  ForceGraphData,
  ForceGraphGroup,
  ForceGraphHover,
  ForceGraphLink,
  ForceGraphNode,
  ForceGraphPositions,
  GraphAdapter,
  GraphEngine,
  GraphEngineHandle,
  GraphPoint,
  GraphSurfaceProps,
  GraphZoomOptions,
} from "./types";
