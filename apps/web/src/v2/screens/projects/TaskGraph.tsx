// Task graph of the tasks tab (ALY-72.8: AC-07, AC-12, AC-16, D-03).
// The DAG goes through GraphViewport with xyflowAdapter and the layout of lib/projects/graph-layout (graph/graph-model.ts).
// A node opens the task by setting `?task=` (the project group mounts the drawer); spec and epic filters and the
// done / cancelled toggles come from the URL like the tab. Failure: ErrorState with the mapped message (TG-09).
import { useCallback, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";

import { useTaskGraph } from "@/hooks/use-projects";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useSearchMembers } from "@/hooks/use-users";
import { PixelIcon } from "@v2/assets";
import { GraphViewport, xyflowAdapter, type FlowGraphData, type FlowGraphNode } from "@v2/patterns";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { EmptyState, ErrorState, Skeleton } from "@v2/ui";

import type { ProjectTabProps } from "./contracts";
import { GraphFiltersHint } from "./graph/GraphFiltersHint";
import { GraphLegend } from "./graph/GraphLegend";
import { buildFlowModel, buildGraphFilter, GRAPH_TASK_LIMIT, type GraphNodeData } from "./graph/graph-model";
import { SpecGroupBox } from "./graph/SpecGroupBox";
import { TaskGraphCard } from "./graph/TaskGraphCard";
import { parseProjectSearch } from "./search-params";

const ICON = 16 as const;
// h-full + a token min-height give the xyflow canvas a measurable box (QA-011: it collapsed to 0 high).
const FRAME = "relative flex h-full min-h-ay-listbox-max flex-1 px-ay-16 pb-ay-16 md:px-ay-24 md:pb-ay-20";

interface Cut {
  shown: number;
  total: number;
  kind: "nodes" | "edges";
}

export function TaskGraph(props: ProjectTabProps) {
  return (
    <div className="flex min-h-ay-0 flex-1 flex-col">
      <GraphFiltersHint />
      <GraphBody {...props} />
    </div>
  );
}

function GraphBody({ project }: ProjectTabProps) {
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => parseProjectSearch(params), [params]);
  const filter = useMemo(() => buildGraphFilter(state), [state]);
  const { data, isLoading, isError, error, refetch } = useTaskGraph(project.key, filter);
  const { users: members = [] } = useSearchMembers({});
  const [adapter] = useState(() => xyflowAdapter<GraphNodeData>());
  const [cut, setCut] = useState<Cut | null>(null);

  const openTask = useCallback(
    (key: string) =>
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set("task", key);
        return next;
      }),
    [setParams],
  );
  const onTruncate = useCallback((shown: number, total: number, kind: "nodes" | "edges") => setCut({ shown, total, kind }), []);

  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const limit = desktop ? GRAPH_TASK_LIMIT.desktop : GRAPH_TASK_LIMIT.phone;
  const model = useMemo(() => (data ? buildFlowModel(data, limit) : null), [data, limit]);
  const names = useMemo(() => new Map(members.map((m) => [m.id, m.name])), [members]);
  const flow = useMemo<FlowGraphData<GraphNodeData> | null>(
    () =>
      model && {
        nodes: model.nodes,
        edges: model.edges,
        onTruncate,
        renderNode: (node: FlowGraphNode<GraphNodeData>) =>
          node.data.kind === "spec" ? (
            <SpecGroupBox specKey={node.data.specKey} count={node.data.count} />
          ) : (
            <TaskGraphCard
              task={node.data.task}
              assigneeName={node.data.task.assignee_id ? names.get(node.data.task.assignee_id) : undefined}
              onOpen={openTask}
            />
          ),
      },
    [model, names, onTruncate, openTask],
  );

  if (isLoading) {
    return (
      <div role="status" aria-label="Loading graph" className={FRAME}>
        <Skeleton shape="block" className="size-full" />
      </div>
    );
  }
  if (isError) {
    return (
      <div className="px-ay-16 md:px-ay-24">
        <ErrorState error={error} context={{ operation: "task.graph", projectKey: project.key }} onRetry={() => void refetch()} />
      </div>
    );
  }
  if (!model || !flow || model.taskCount === 0) {
    return (
      <div className="px-ay-16 md:px-ay-24">
        <EmptyState
          icon={<PixelIcon name="api" size={ICON} />}
          title="No tasks to show"
          description="Dependencies between tasks appear here."
        />
      </div>
    );
  }
  return (
    <div className={FRAME} data-testid="task-graph-frame">
      <div className="relative min-w-ay-0 flex-1">
        <GraphViewport
          adapter={adapter}
          data={flow}
          count={`${model.taskCount} tasks`}
          labels={{ region: "Task dependency graph" }}
        />
        <GraphLegend />
        {model.totalTasks > model.taskCount ? (
          <p
            role="status"
            data-testid="task-graph-cap"
            className="absolute left-ay-12 top-ay-12 z-10 max-w-ay-listbox rounded-ay-8 border border-ay-b bg-ay-r px-ay-10 py-ay-6 text-ay-xs text-ay-m md:left-auto md:right-ay-14 md:top-ay-14"
          >
            Showing {model.taskCount} of {model.totalTasks} tasks (open and linked first). Filter by spec or epic to see the rest.
          </p>
        ) : null}
        {cut ? (
          <p
            role="status"
            className="absolute bottom-ay-14 right-ay-14 z-10 rounded-ay-8 border border-ay-b bg-ay-r px-ay-10 py-ay-6 text-ay-xs text-ay-m"
          >
            Showing {cut.shown} of {cut.total} {cut.kind}
          </p>
        ) : null}
      </div>
    </div>
  );
}
