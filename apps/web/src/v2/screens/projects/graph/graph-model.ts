// Pure model of the task graph (ALY-72.8, AC-07, D-03): the API graph laid out with `lib/projects/graph-layout`
// (layers by dependency order, one band per spec as v1 and the prototype's lanes) into the `FlowGraphData` the
// xyflow adapter draws. Spec boxes are nodes drawn first (behind), with no edge, so the pattern needs no slot.
import { GRAPH_NODE_HEIGHT, GRAPH_NODE_WIDTH, isPendingDependency, layoutGroupedTaskGraph } from "@/lib/projects/graph-layout";
import type { TaskGraph, TaskGraphFilterDto, TaskGraphNode } from "@/types/projects.types";
import type { FlowGraphEdge, FlowGraphNode } from "@v2/patterns";

import type { ProjectSearch } from "../search-params";

export type GraphNodeData =
  | { kind: "task"; task: TaskGraphNode }
  | { kind: "spec"; specKey: string; count: number };

/** The `GET /task-graph` filter of the tab (v1 ProjectTasksTab.tsx:183-188): spec and epic as written in the URL. */
export function buildGraphFilter(state: ProjectSearch): TaskGraphFilterDto {
  return {
    ...(state.spec ? { spec_id: state.spec } : {}),
    ...(state.epic ? { epic_id: state.epic } : {}),
    include_done: state.showDone,
    include_cancelled: state.showCancelled,
  };
}

/** Most tasks drawn by default (ALY-177 BR-01): a phone gets the lighter set. Above it the graph asks for a filter. */
export const GRAPH_TASK_LIMIT = { desktop: 300, phone: 60 } as const;

export interface FlowModel {
  nodes: FlowGraphNode<GraphNodeData>[];
  edges: FlowGraphEdge[];
  /** Tasks drawn. */
  taskCount: number;
  /** Tasks of the response, before the cap (equals `taskCount` when nothing was cut). */
  totalTasks: number;
}

const CLOSED: ReadonlySet<string> = new Set(["done", "cancelled"]);

/**
 * The tasks worth drawing when the graph exceeds `limit` (ALY-177 AC-02, D-01): open tasks first, then the ones with
 * a dependency edge; ties keep the API order. Edges follow the kept tasks. Cut BEFORE the layout, so the main thread
 * never lays out thousands of nodes.
 */
export function capTaskGraph(graph: TaskGraph, limit: number): TaskGraph {
  if (graph.nodes.length <= limit) return graph;
  const linked = new Set<string>();
  for (const e of graph.edges) {
    linked.add(e.from);
    linked.add(e.to);
  }
  const score = (n: TaskGraphNode) => (CLOSED.has(n.status) ? 0 : 2) + (linked.has(n.id) ? 1 : 0);
  const kept = graph.nodes
    .map((n, i) => ({ n, i, s: score(n) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, Math.max(0, limit))
    .sort((a, b) => a.i - b.i)
    .map((x) => x.n);
  const ids = new Set(kept.map((n) => n.id));
  return { ...graph, nodes: kept, edges: graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to)) };
}

export function buildFlowModel(full: TaskGraph, limit: number = GRAPH_TASK_LIMIT.desktop): FlowModel {
  const graph = capTaskGraph(full, limit);
  const { positions, groups } = layoutGroupedTaskGraph(graph.nodes, graph.edges);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const spec: FlowGraphNode<GraphNodeData>[] = groups.map((g) => ({
    id: `spec:${g.specId}`,
    x: g.x,
    y: g.y,
    width: g.width,
    height: g.height,
    data: { kind: "spec", specKey: g.specKey, count: graph.nodes.filter((n) => n.spec_id === g.specId).length },
  }));
  const tasks: FlowGraphNode<GraphNodeData>[] = graph.nodes.map((task) => {
    const pos = positions.get(task.id) ?? { x: 0, y: 0 };
    return { id: task.id, x: pos.x, y: pos.y, width: GRAPH_NODE_WIDTH, height: GRAPH_NODE_HEIGHT, data: { kind: "task", task } };
  });
  // `from` (dependency) must finish before `to`: the arrow goes from -> to, animated while the dependency is pending.
  const edges: FlowGraphEdge[] = graph.edges
    .filter((e) => byId.has(e.from) && byId.has(e.to))
    .map((e) => {
      const pending = isPendingDependency(byId.get(e.from)!.status);
      return { id: `${e.from}->${e.to}`, source: e.from, target: e.to, tone: pending ? "accent" : "neutral", animated: pending };
    });
  return { nodes: [...spec, ...tasks], edges, taskCount: tasks.length, totalTasks: full.nodes.length };
}
