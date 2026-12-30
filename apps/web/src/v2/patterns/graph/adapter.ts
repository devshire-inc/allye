import { createElement, type ComponentType } from "react";

import type {
  FlowGraphData,
  ForceGraphData,
  GraphAdapter,
  GraphConnect,
  GraphEngine,
  GraphEngineHandle,
  GraphEngineSurfaceProps,
  GraphSurfaceProps,
} from "./types";

// Engine adapter descriptors (ALY-70.5, AC-07, BR-05, D-04, NFR-01, contract "GraphViewport"). Lightweight: no
// engine code. Each descriptor imports its engine module (adapters/xyflow.tsx, adapters/force-graph.tsx) with a
// dynamic import() inside `load()`, which GraphViewport calls when it mounts (and on Retry), so @xyflow/react and
// react-force-graph-2d reach neither the barrel nor the initial JS (check:bundle LAZY_V2_MODULES). The loader
// reads each module's marker constant into the engine (`data-engine-chunk`), which keeps the marker in the
// engine chunk for check:bundle. One import per descriptor (shared by every load); a failed one is forgotten,
// so Retry imports again. The module's surface is bound to the descriptor's `connect`: fit / zoomTo / center /
// panBy go to the surface mounted last and do nothing before it mounts or after it unmounts.
// How screens wire each engine (presentational: the caller owns the data and the layout):
//   const [adapter] = useState(() => xyflowAdapter<Task>());   // once per viewport
//   <GraphViewport adapter={adapter} count="20 tasks"
//     data={{ nodes /* x, y, width, height from the caller's layout */, edges, renderNode: (node) => <TaskNode … /> }} />
//   const [adapter] = useState(forceGraphAdapter);
//   <GraphViewport adapter={adapter} count="40 of 200 shown"
//     data={{ nodes /* id, label, tone, radius */, links, selectedId, onNodeClick }} />

/** The engine module's surface with the descriptor's `connect` bound: the Surface the viewport renders. */
function bindSurface<Data>(
  Surface: ComponentType<GraphEngineSurfaceProps<Data>>,
  connect: GraphConnect,
): ComponentType<GraphSurfaceProps<Data>> {
  return function BoundSurface(props: GraphSurfaceProps<Data>) {
    return createElement(Surface, { ...props, connect });
  };
}

function lazyAdapter<Data>(importEngine: (connect: GraphConnect) => Promise<GraphEngine<Data>>): GraphAdapter<Data> {
  let handle: GraphEngineHandle | null = null;
  let engine: Promise<GraphEngine<Data>> | undefined;
  const connect: GraphConnect = (next) => {
    handle = next;
    return () => {
      if (handle === next) handle = null;
    };
  };
  return {
    load() {
      engine ??= importEngine(connect).catch((error: unknown) => {
        engine = undefined;
        throw error;
      });
      return engine;
    },
    fit: () => handle?.fit(),
    zoomTo: (k, options) => handle?.zoomTo(k, options),
    center: () => handle?.center(),
    panBy: (dx, dy) => handle?.panBy(dx, dy),
  };
}

/** The xyflow engine (task DAG): the caller's positioned nodes, `renderNode` content and arrows. */
export function xyflowAdapter<T = unknown>(): GraphAdapter<FlowGraphData<T>> {
  return lazyAdapter((connect) =>
    import("./adapters/xyflow").then((module) => ({
      Surface: bindSurface<FlowGraphData<T>>(module.XyflowSurface, connect),
      marker: module.XYFLOW_CHUNK_MARKER,
    })),
  );
}

/** The force-graph engine (memory graph): a canvas laid out by the engine's physics. */
export function forceGraphAdapter(): GraphAdapter<ForceGraphData> {
  return lazyAdapter((connect) =>
    import("./adapters/force-graph").then((module) => ({
      Surface: bindSurface<ForceGraphData>(module.ForceGraphSurface, connect),
      marker: module.FORCE_GRAPH_CHUNK_MARKER,
    })),
  );
}
