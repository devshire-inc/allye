// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { TaskGraph, TaskGraphNode } from "@/types/projects.types";

import { buildFlowModel, capTaskGraph, GRAPH_TASK_LIMIT } from "../graph/graph-model";

// Cap of the task graph (ALY-177 BR-01, AC-02, D-01).

function task(i: number, status: TaskGraphNode["status"]): TaskGraphNode {
  return { id: `t${i}`, key: `ALY-1.${i}`, title: `T${i}`, status, priority: "medium", spec_id: "s1", spec_key: "ALY-1", assignee_id: null, blocked: false };
}

describe("capTaskGraph", () => {
  it("returns the same graph at or under the limit", () => {
    const graph: TaskGraph = { nodes: [task(1, "todo"), task(2, "done")], edges: [{ from: "t1", to: "t2" }] };
    expect(capTaskGraph(graph, 2)).toBe(graph);
  });

  it("keeps open tasks first, then linked ones, in the API order, and drops edges to cut tasks", () => {
    const graph: TaskGraph = {
      nodes: [task(1, "done"), task(2, "todo"), task(3, "done"), task(4, "in_progress"), task(5, "todo")],
      edges: [{ from: "t3", to: "t1" }, { from: "t4", to: "t5" }],
    };
    const capped = capTaskGraph(graph, 3);
    // Open and linked (t4, t5) beat open and unlinked (t2).
    expect(capped.nodes.map((n) => n.id)).toEqual(["t2", "t4", "t5"]);
    expect(capped.edges).toEqual([{ from: "t4", to: "t5" }]);
  });
});

describe("buildFlowModel", () => {
  it("lays out only the capped tasks and reports the total", () => {
    const nodes = Array.from({ length: GRAPH_TASK_LIMIT.phone + 40 }, (_, i) => task(i, "todo"));
    const model = buildFlowModel({ nodes, edges: [] }, GRAPH_TASK_LIMIT.phone);
    expect(model.taskCount).toBe(GRAPH_TASK_LIMIT.phone);
    expect(model.totalTasks).toBe(GRAPH_TASK_LIMIT.phone + 40);
    expect(model.nodes.filter((n) => n.data.kind === "task")).toHaveLength(GRAPH_TASK_LIMIT.phone);
  });
});
