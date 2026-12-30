// Specs tab of the project group (ALY-72.4: AC-03, AC-12, AC-16, BR-03, BR-05, D-03,
// P-Specs / PM-Specs). Board and list over the same URL state as v1 (view, group, epic, type, owner, app, q,
// status, priority, sort, done, cancelled), the same filters and toggles, moves through spec-actions and the
// `useSpecTransition` optimistic update, "New spec" through the create flow (inheriting the epic filter).
// Gating only through `useCanProject`; failures: the hooks toast mutations, `ErrorState` replaces a failed list.
import { useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";

import { useEpics } from "@/hooks/use-epics";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useProjectApps } from "@/hooks/use-projects";
import { useSpecsInfinite } from "@/hooks/use-specs";
import { useSearchMembers } from "@/hooks/use-users";
import { PRIORITY_LABELS, PRIORITIES, SPEC_STATUS_CONFIG, SPEC_STATUSES, SPEC_TYPE_CONFIG, SPEC_TYPES } from "@/lib/projects/constants";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { parseSortParam, sortParam } from "@/lib/projects/sort";
import type { ProjectPriority, SpecStatus, SpecSummary } from "@/types/projects.types";
import { useCanProject } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import type { FilterBarValue, FilterDefinition } from "@v2/patterns";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Button, EmptyState, ErrorState, IconButton, Skeleton } from "@v2/ui";

import { useCreateFlow } from "./create/create-flow";
import type { ProjectTabProps } from "./contracts";
import { ListToolbar, type ToolbarToggle } from "./shared/ListToolbar";
import { PagedFooter } from "./shared/PagedFooter";
import { useDebouncedSearch } from "./shared/use-debounced-search";
import {
  parseProjectSearch,
  resolveSpecsGroup,
  resolveSpecsView,
  serializeProjectSearch,
  type ProjectGroupBy,
  type ProjectSearch,
} from "./search-params";
import { SpecsBoard } from "./specs/SpecsBoard";
import { SpecsList } from "./specs/SpecsList";
import { buildSpecFilter, visibleColumns } from "./specs/specs-model";

const PLUS = 16 as const;
const SKELETON_COLUMNS = 5;
const NO_EPIC = "none";
const NO_SPECS: SpecSummary[] = [];

const VIEWS = [
  { value: "board", label: "Board" },
  { value: "list", label: "List" },
] as const;

export function SpecsTab({ project }: ProjectTabProps) {
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => parseProjectSearch(params), [params]);
  const view = resolveSpecsView(state);
  const group = resolveSpecsGroup(state);
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const createFlow = useCreateFlow();
  const { can } = useCanProject({ projectTeamId: project.team?.id, projectStatus: project.status });

  const { data: epics = [] } = useEpics(project.key);
  const { data: apps = [] } = useProjectApps(project.key);
  const { users: members = [] } = useSearchMembers({});

  const filter = buildSpecFilter(project.id, state, view);
  // First page first (ALY-179): open specs by default, the next pages on demand ("Load more").
  const specsQuery = useSpecsInfinite(filter, { keepPrevious: true });
  const { isLoading, error, refetch } = specsQuery;
  const allSpecs = specsQuery.data?.items ?? NO_SPECS;
  const isError = specsQuery.isError && !specsQuery.data;
  // Priority is filtered on the loaded pages.
  const specs = useMemo(() => (state.priority ? allSpecs.filter((s) => s.priority === state.priority) : allSpecs), [allSpecs, state.priority]);
  const columns = visibleColumns(state);
  const sort = useMemo(() => parseSortParam(state.sort ?? null), [state.sort]);

  const patchParams = useCallback(
    (patch: Partial<ProjectSearch>) => setParams((prev) => serializeProjectSearch(patch, prev), { replace: true }),
    [setParams],
  );
  const commitSearch = useCallback((q: string | undefined) => patchParams({ q }), [patchParams]);
  const [searchText, setSearchText] = useDebouncedSearch(state.q, commitSearch);

  const canCreate = can("project.spec.create");
  const canUpdate = can("project.spec.update");
  const defaultEpicKey = epics.find((e) => e.key === state.epic && e.status !== "cancelled")?.key;

  const definitions: FilterDefinition[] = [
    {
      id: "epic",
      label: "epic",
      options: [{ value: NO_EPIC, label: PROJECTS_LABELS.noEpic }, ...epics.map((e) => ({ value: e.key, label: `${e.key} · ${e.title}` }))],
    },
    { id: "type", label: "type", options: SPEC_TYPES.map((t) => ({ value: t, label: SPEC_TYPE_CONFIG[t].label })) },
    { id: "owner", label: "owner", options: [{ value: "me", label: "Me" }, ...members.map((m) => ({ value: m.id, label: m.name }))] },
    { id: "priority", label: "priority", options: PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABELS[p] })) },
    ...(apps.some((a) => !a.archived_at)
      ? [{ id: "app", label: "app", options: apps.filter((a) => !a.archived_at).map((a) => ({ value: a.id, label: a.name })) }]
      : []),
    // Swimlanes are not drawn below md (one column at a time), so the control is hidden there.
    ...(desktop || view === "list"
      ? [
          {
            id: "group",
            label: "group",
            options: [
              { value: "none", label: "No grouping" },
              { value: "epic", label: "Epic" },
              ...(view === "list" ? [{ value: "status", label: "Status" }] : []),
            ],
          },
        ]
      : []),
    // The status chip exists while the URL carries one (from the overview donut); clearing it restores the toggles.
    ...(state.status ? [{ id: "status", label: "status", options: SPEC_STATUSES.map((s) => ({ value: s, label: SPEC_STATUS_CONFIG[s].label })) }] : []),
  ];

  const barValue: FilterBarValue = {
    search: searchText,
    filters: Object.fromEntries(
      (
        [
          ["epic", state.epic],
          ["type", state.type],
          ["owner", state.owner],
          ["priority", state.priority],
          ["app", state.app],
          ["group", state.group ? group : undefined],
          ["status", state.status],
        ] as const
      ).filter(([id, value]) => value !== undefined && definitions.some((d) => d.id === id)),
    ) as Record<string, string>,
  };

  const onFilterChange = (next: FilterBarValue) => {
    setSearchText(next.search);
    const f = next.filters;
    const patch: Partial<ProjectSearch> = {
      epic: f.epic,
      type: f.type,
      owner: f.owner,
      app: f.app,
      priority: f.priority as ProjectPriority | undefined,
      status: f.status as SpecStatus | undefined,
    };
    // The group chip only exists on definitions shown: keep the URL value when the control is hidden.
    if (definitions.some((d) => d.id === "group")) patch.group = f.group as ProjectGroupBy | undefined;
    const merged = serializeProjectSearch(patch, params);
    if (merged.toString() !== params.toString()) setParams(merged, { replace: true });
  };

  const toggles: ToolbarToggle[] = [
    { id: "mine", label: "My specs", pressed: state.owner === "me", onChange: (on) => patchParams({ owner: on ? "me" : undefined }) },
    ...(state.status
      ? []
      : [
          { id: "done", label: PROJECTS_LABELS.showDone, pressed: state.showDone, onChange: (on: boolean) => patchParams({ showDone: on }) },
          { id: "cancelled", label: PROJECTS_LABELS.showCancelled, pressed: state.showCancelled, onChange: (on: boolean) => patchParams({ showCancelled: on }) },
        ]),
  ];

  const newSpec = canCreate ? (
    desktop ? (
      <Button leadingIcon={<PixelIcon name="plus" size={PLUS} />} onClick={() => createFlow.openSpec({ projectKey: project.key, epicKey: defaultEpicKey })}>
        {PROJECTS_LABELS.newSpec}
      </Button>
    ) : (
      <IconButton
        variant="primary"
        label={PROJECTS_LABELS.newSpec}
        icon={<PixelIcon name="plus" size={PLUS} />}
        onClick={() => createFlow.openSpec({ projectKey: project.key, epicKey: defaultEpicKey })}
      />
    )
  ) : null;

  let body;
  if (isLoading) {
    body = (
      <div role="status" aria-label="Loading specs" className="grid gap-ay-12 px-ay-16 md:grid-cols-5 md:px-ay-24">
        {Array.from({ length: desktop ? SKELETON_COLUMNS : 1 }).map((_, i) => (
          <Skeleton key={i} shape="block" className="h-ay-cover" />
        ))}
      </div>
    );
  } else if (isError) {
    body = (
      <div className="px-ay-16 md:px-ay-24">
        <ErrorState error={error} context={{ operation: "spec.list" }} onRetry={() => void refetch()} />
      </div>
    );
  } else if (view === "list" && specs.length === 0) {
    body = (
      <div className="px-ay-16 md:px-ay-24">
        <EmptyState
          icon={<PixelIcon name="docs" size={PLUS} />}
          title="No specs found"
          description="Adjust the filters or create a new spec."
          action={newSpec ?? undefined}
        />
      </div>
    );
  } else if (view === "list") {
    body = (
      <SpecsList
        specs={specs}
        projectKey={project.key}
        group={group}
        statuses={state.status ? [state.status] : columns}
        epics={epics}
        sort={sort}
        onSortChange={(next) => patchParams({ sort: sortParam(next) })}
        canUpdate={canUpdate}
      />
    );
  } else {
    body = (
      <SpecsBoard
        specs={specs}
        projectKey={project.key}
        columns={columns}
        swimlanes={group === "epic"}
        epics={epics}
        canUpdate={canUpdate}
      />
    );
  }

  return (
    <div className="flex h-full min-h-ay-0 flex-col">
      <ListToolbar
        view={view}
        views={VIEWS}
        onViewChange={(next) => patchParams({ view: next as "board" | "list" })}
        viewLabel="Specs view"
        filterBar={{
          filters: definitions,
          value: barValue,
          onChange: onFilterChange,
          searchLabel: "Search specs",
          searchPlaceholder: "search specs…",
          resultsLabel: `Show ${specs.length} specs`,
        }}
        toggles={toggles}
        actions={newSpec}
      />
      {body}
      <PagedFooter
        noun="specs"
        loaded={allSpecs.length}
        total={specsQuery.data?.total ?? 0}
        hasMore={specsQuery.hasNextPage}
        fetching={specsQuery.isFetchingNextPage}
        failed={specsQuery.isFetchNextPageError}
        error={specsQuery.error}
        onLoadMore={() => void specsQuery.fetchNextPage()}
      />
    </div>
  );
}
