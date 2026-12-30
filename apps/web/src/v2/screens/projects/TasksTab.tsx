// Tasks tab of the project group (ALY-72.7: AC-06, AC-12, AC-16, BR-03, BR-05, D-03,
// P-Tasks / PM-Tasks). Board and list over the same URL state as v1 (view, spec, epic, assignee, priority,
// group, q, sort, mine, done, cancelled), the same filters and toggles; the graph view renders `TaskGraph`.
// Moves go through task-transitions and `useTaskTransition` (optimistic, rollback, invalidation); clicking a
// card or row sets `?task=` (the drawer is mounted by the project group). Gating only through `useCanProject`;
// failures: the hooks toast mutations, `ErrorState` replaces a failed list.
import { useCallback, useEffect, useMemo } from "react";
import { useSearchParams } from "react-router-dom";

import { useEpics } from "@/hooks/use-epics";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useSpecsInfinite } from "@/hooks/use-specs";
import { useTasksInfinite, useUpdateTask } from "@/hooks/use-tasks";
import { useSearchMembers } from "@/hooks/use-users";
import { PRIORITIES, PRIORITY_LABELS } from "@/lib/projects/constants";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { parseSortParam, sortParam } from "@/lib/projects/sort";
import { TASK_CREATABLE_SPEC_STATUSES } from "@/lib/projects/task-transitions";
import type { ProjectPriority, SpecSummary, Task } from "@/types/projects.types";
import { useCanProject } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import type { FilterBarValue, FilterDefinition } from "@v2/patterns";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { EmptyState, ErrorState, Skeleton } from "@v2/ui";

import type { ProjectTabProps } from "./contracts";
import { useCreateFlow } from "./create/create-flow";
import { parseProjectSearch, resolveTasksGroup, serializeProjectSearch, type ProjectSearch } from "./search-params";
import { ListToolbar, type ToolbarToggle } from "./shared/ListToolbar";
import { PagedFooter } from "./shared/PagedFooter";
import { useDebouncedSearch } from "./shared/use-debounced-search";
import { TaskGraph } from "./TaskGraph";
import { NewTaskButton } from "./tasks/NewTaskButton";
import { TasksBoard } from "./tasks/TasksBoard";
import { TasksList } from "./tasks/TasksList";
import { applyClientFilters, buildTaskFilter, hasNoFilters, visibleTaskColumns } from "./tasks/tasks-model";
import { useTaskActions } from "./tasks/use-task-actions";

const ICON = 16 as const;
const SKELETON_COLUMNS = 4;
const NO_TASKS: Task[] = [];
const NO_SPECS: SpecSummary[] = [];

const VIEWS = [
  { value: "board", label: "Board" },
  { value: "list", label: "List" },
  { value: "graph", label: "Graph" },
] as const;

export function TasksTab(props: ProjectTabProps) {
  const { project } = props;
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => parseProjectSearch(params), [params]);
  const view = state.view;
  const isGraph = view === "graph";
  const group = resolveTasksGroup(state);
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const createFlow = useCreateFlow();
  const { can } = useCanProject({ projectTeamId: project.team?.id, projectStatus: project.status });

  // Spec filter options and the specs a task can be created in: one page of the project's specs, never every page (ALY-179 BR-03).
  const specsQuery = useSpecsInfinite({ project_id: project.id, include_done: state.showDone, include_cancelled: false });
  const specs = specsQuery.data?.items ?? NO_SPECS;
  // The options are not what the user waits for: the rest of the pages fill in behind the board, one at a time.
  const { hasNextPage: moreSpecs, isFetchingNextPage: fetchingSpecs, isFetchNextPageError: specsFailed, fetchNextPage: fetchMoreSpecs } = specsQuery;
  useEffect(() => {
    if (moreSpecs && !fetchingSpecs && !specsFailed) void fetchMoreSpecs();
  }, [moreSpecs, fetchingSpecs, specsFailed, fetchMoreSpecs]);
  const { data: epics = [] } = useEpics(project.key);
  const { users: members = [] } = useSearchMembers({});

  const filter = buildTaskFilter(project.id, state);
  // First page first (ALY-179): open tasks by default, the next pages on demand ("Load more").
  const tasksQuery = useTasksInfinite(filter, { enabled: !isGraph, keepPrevious: true });
  const { isLoading, error, refetch } = tasksQuery;
  const allTasks = tasksQuery.data?.items ?? NO_TASKS;
  const isError = tasksQuery.isError && !tasksQuery.data;
  const tasks = useMemo(() => applyClientFilters(allTasks, state), [allTasks, state]);
  const columns = visibleTaskColumns(state);
  const sort = useMemo(() => parseSortParam(state.sort ?? null), [state.sort]);

  const updateTask = useUpdateTask();
  const actions = useTaskActions(project.key);

  const patchParams = useCallback(
    (patch: Partial<ProjectSearch>) => setParams((prev) => serializeProjectSearch(patch, prev), { replace: true }),
    [setParams],
  );
  const commitSearch = useCallback((q: string | undefined) => patchParams({ q }), [patchParams]);
  const [searchText, setSearchText] = useDebouncedSearch(state.q, commitSearch);

  const canCreate = can("project.task.create");
  const canUpdate = can("project.task.update");

  const openTask = useCallback(
    (task: Task) =>
      setParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set("task", task.key);
        return next;
      }),
    [setParams],
  );

  const assign = useCallback(
    (task: Task, memberId: string | undefined) => {
      const member = members.find((m) => m.id === memberId);
      updateTask.mutate({
        idOrKey: task.key,
        dto: { assignee_id: memberId ?? null },
        optimisticAssignee: member ? { id: member.id, name: member.name } : null,
        projectKey: project.key,
        specKey: task.spec.key,
      });
    },
    [members, project.key, updateTask],
  );

  // Phone boards show one column at a time: no swimlanes there, and the control is hidden.
  const showGroup = !isGraph && (desktop || view === "list");
  const definitions: FilterDefinition[] = [
    { id: "spec", label: "spec", options: specs.map((s) => ({ value: s.key, label: `${s.key} · ${s.title}` })) },
    { id: "epic", label: "epic", options: epics.map((e) => ({ value: e.key, label: `${e.key} · ${e.title}` })) },
    ...(isGraph
      ? []
      : [
          { id: "assignee", label: "assignee", options: members.map((m) => ({ value: m.id, label: m.name })) },
          { id: "priority", label: "priority", options: PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABELS[p] })) },
        ]),
    ...(showGroup
      ? [
          {
            id: "group",
            label: "group",
            options: [
              { value: "spec", label: "Spec" },
              { value: "assignee", label: "Assignee" },
            ],
          },
        ]
      : []),
  ];

  const barValue: FilterBarValue = {
    search: searchText,
    filters: Object.fromEntries(
      (
        [
          ["spec", state.spec],
          ["epic", state.epic],
          ["assignee", state.assignee],
          ["priority", state.priority],
          ["group", group === "none" ? undefined : group],
        ] as const
      ).filter(([id, value]) => value !== undefined && definitions.some((d) => d.id === id)),
    ) as Record<string, string>,
  };

  const onFilterChange = (next: FilterBarValue) => {
    setSearchText(next.search);
    const f = next.filters;
    const patch: Partial<ProjectSearch> = { spec: f.spec, epic: f.epic };
    if (!isGraph) {
      patch.assignee = f.assignee;
      patch.priority = f.priority as ProjectPriority | undefined;
      // Picking an assignee clears "My tasks" (v1 TaskFiltersBar).
      if (f.assignee && f.assignee !== state.assignee) patch.mine = false;
    }
    // The group chip only exists on definitions shown: keep the URL value when the control is hidden.
    if (showGroup) patch.group = (f.group as "spec" | "assignee" | undefined) ?? undefined;
    const merged = serializeProjectSearch(patch, params);
    if (merged.toString() !== params.toString()) setParams(merged, { replace: true });
  };

  const toggles: ToolbarToggle[] = [
    ...(isGraph
      ? []
      : [
          {
            id: "mine",
            label: "My tasks",
            pressed: state.mine,
            // "My tasks" clears the assignee filter (v1 TaskFiltersBar).
            onChange: (on: boolean) => patchParams({ mine: on, ...(on ? { assignee: undefined } : {}) }),
          },
        ]),
    { id: "done", label: PROJECTS_LABELS.showDone, pressed: state.showDone, onChange: (on) => patchParams({ showDone: on }) },
    { id: "cancelled", label: PROJECTS_LABELS.showCancelled, pressed: state.showCancelled, onChange: (on) => patchParams({ showCancelled: on }) },
  ];

  const creatable = specs.filter((s) => TASK_CREATABLE_SPEC_STATUSES.includes(s.status));
  const newTask = canCreate ? (
    <NewTaskButton
      specs={creatable}
      preferredSpecKey={state.spec}
      compact={!desktop}
      onCreate={(specKey) => createFlow.openTask({ projectKey: project.key, specKey })}
    />
  ) : null;

  const noFilters = hasNoFilters(state);
  // Done tasks are not requested by default (ALY-179 BR-02): say so, so an empty result is not a dead end.
  const emptyDescription = [
    noFilters ? "Tasks are created from an approved spec (spec page or MCP)." : null,
    state.showDone ? null : "Done tasks are hidden. Turn on Show done to include them.",
  ]
    .filter(Boolean)
    .join(" ") || undefined;
  let body;
  if (isGraph) {
    body = <TaskGraph {...props} />;
  } else if (isLoading) {
    body = (
      <div role="status" aria-label="Loading tasks" className="grid gap-ay-12 px-ay-16 md:grid-cols-4 md:px-ay-24">
        {Array.from({ length: desktop ? SKELETON_COLUMNS : 1 }).map((_, i) => (
          <Skeleton key={i} shape="block" className="h-ay-cover" />
        ))}
      </div>
    );
  } else if (isError) {
    body = (
      <div className="px-ay-16 md:px-ay-24">
        <ErrorState error={error} context={{ operation: "task.list", projectKey: project.key }} onRetry={() => void refetch()} />
      </div>
    );
  } else if (tasks.length === 0 && (view === "list" || noFilters)) {
    body = (
      <div className="px-ay-16 md:px-ay-24">
        <EmptyState
          icon={<PixelIcon name="todos" size={ICON} />}
          title={noFilters ? (state.showDone ? "No tasks yet" : "No open tasks") : "No tasks match the filters"}
          description={emptyDescription}
        />
      </div>
    );
  } else if (view === "list") {
    body = (
      <TasksList
        tasks={tasks}
        projectKey={project.key}
        group={group}
        sort={sort}
        onSortChange={(next) => patchParams({ sort: sortParam(next) })}
        canUpdate={canUpdate}
        members={members}
        onOpen={openTask}
        onAction={(task, action) => void actions.run(task, action)}
      />
    );
  } else {
    body = (
      <TasksBoard
        tasks={tasks}
        projectKey={project.key}
        columns={columns}
        group={desktop ? group : "none"}
        members={members}
        canUpdate={canUpdate}
        onOpen={openTask}
        onAction={(task, action) => void actions.run(task, action)}
        onAssign={assign}
      />
    );
  }

  return (
    <div className="flex h-full min-h-ay-0 flex-col">
      <ListToolbar
        view={view}
        views={VIEWS}
        onViewChange={(next) => patchParams({ view: next as "board" | "list" | "graph" })}
        viewLabel="Tasks view"
        filterBar={{
          filters: definitions,
          value: barValue,
          onChange: onFilterChange,
          searchLabel: "Search tasks",
          searchPlaceholder: "search tasks…",
          resultsLabel: `Show ${tasks.length} tasks`,
        }}
        toggles={toggles}
        actions={newTask}
      />
      {body}
      {isGraph ? null : (
        <PagedFooter
          noun="tasks"
          loaded={allTasks.length}
          total={tasksQuery.data?.total ?? 0}
          hasMore={tasksQuery.hasNextPage}
          fetching={tasksQuery.isFetchingNextPage}
          failed={tasksQuery.isFetchNextPageError}
          error={tasksQuery.error}
          onLoadMore={() => void tasksQuery.fetchNextPage()}
        />
      )}
    </div>
  );
}
