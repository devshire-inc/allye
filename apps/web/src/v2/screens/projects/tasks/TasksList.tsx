// Tasks list (ALY-72.7: AC-06, BR-03). Table pattern with sortable headers
// (sort in the URL and the API), spec or assignee groups with collapsible headers, the row menu of
// `resolveTaskActions` (Cancel confirms first), assign through `useUpdateTask` on the card and, for
// writers, row selection with the bulk bar through `useBulkUpdateTasks` (per-task failures are listed and
// stay selected, as v1).
import { Fragment, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { useBulkUpdateTasks } from "@/hooks/use-tasks";
import { useAppUrl } from "@/hooks/use-app-url";
import { useMediaQuery } from "@/hooks/use-media-query";
import { compareKeys } from "@/lib/projects/board";
import { TASK_STATUSES } from "@/lib/projects/constants";
import { describeProjectsError, reportUnexpectedProjectsError } from "@/lib/projects/error-messages";
import { projectPath, specPath, taskPagePath } from "@/lib/projects/routes";
import { nextSort, sortList, type ListSort, type ListSortField } from "@/lib/projects/sort";
import { blockedReason, resolveTaskActions } from "@/lib/projects/task-transitions";
import type { Task, TaskAction } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";
import { Avatar, Button, RowMenu, StatusChip, Table, toast, useConfirm, type TableColumn } from "@v2/ui";

import { ICON_SM } from "../group/icon-sizes";
import { LaneHeader } from "../shared/LaneHeader";
import { PriorityGlyph } from "../specs/spec-chips";
import type { AssigneeMember } from "./AssigneeSelect";
import { SpecCancelledBadge } from "./SpecCancelledBadge";
import { TaskBulkBar, type BulkBody } from "./TaskBulkBar";
import { TasksPhoneList } from "./TasksPhoneList";
import { taskMenuEntries } from "./task-menu";
import { taskLanes } from "./tasks-model";

export interface TasksListProps {
  tasks: Task[];
  projectKey: string;
  group: "none" | "spec" | "assignee";
  sort: ListSort | null;
  onSortChange: (sort: ListSort | null) => void;
  /** `project.task.update` and an active project: row actions, selection and the bulk bar. */
  canUpdate: boolean;
  members: readonly AssigneeMember[];
  onOpen: (task: Task) => void;
  onAction: (task: Task, action: TaskAction) => void;
}

interface BulkFailure {
  key: string;
  title: string;
  description?: string;
}

const BULK_TRANSITIONS: readonly TaskAction[] = ["start", "stop", "submit", "request-changes", "complete", "reopen", "cancel"];
const EMPTY = "—";

export function TasksList({ tasks, projectKey, group, sort, onSortChange, canUpdate, members, onOpen, onAction }: TasksListProps) {
  const navigate = useNavigate();
  const confirm = useConfirm();
  const appUrl = useAppUrl();
  const bulk = useBulkUpdateTasks();
  const desktop = useMediaQuery(MD_MEDIA_QUERY);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<BulkFailure[]>([]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // Phone bulk mode (ALY-177 BR-02): the checkboxes show only while it is on; leaving it clears the selection.
  const [selecting, setSelecting] = useState(false);

  // Selection only keeps tasks that are still listed (filters may change under it).
  useEffect(() => {
    setSelected((prev) => {
      const ids = new Set(tasks.map((t) => t.id));
      const next = new Set([...prev].filter((id) => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [tasks]);

  const ordered = useMemo(
    () =>
      sort
        ? sortList(tasks, sort, TASK_STATUSES)
        : [...tasks].sort((a, b) => compareKeys(a.spec.key, b.spec.key) || a.position - b.position || compareKeys(a.key, b.key)),
    [tasks, sort],
  );

  const groups = useMemo(() => {
    if (group === "none") return [{ id: "all", title: "", items: ordered, specKey: undefined, specStatus: undefined }];
    const position = new Map(ordered.map((t, i) => [t.id, i]));
    return taskLanes(ordered, group).map((lane) => ({ ...lane, items: [...lane.items].sort((a, b) => position.get(a.id)! - position.get(b.id)!) }));
  }, [ordered, group]);

  const selectedTasks = ordered.filter((t) => selected.has(t.id));
  const allSelected = ordered.length > 0 && selectedTasks.length === ordered.length;
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const toggleAll = (on: boolean) => setSelected(on ? new Set(ordered.map((t) => t.id)) : new Set());
  const toggleSelecting = () => {
    if (selecting) setSelected(new Set());
    setSelecting(!selecting);
  };

  const runBulk = async (body: BulkBody, label: string) => {
    const targets = selectedTasks;
    if (targets.length === 0) return;
    if ("transition" in body && body.transition === "cancel") {
      const ok = await confirm({
        title: `Cancel ${targets.length} task${targets.length === 1 ? "" : "s"}?`,
        description: "They become read-only and leave the active columns. Nothing is deleted; you can reopen them later.",
        confirmLabel: "Cancel tasks",
        cancelLabel: "Keep tasks",
        tone: "danger",
      });
      if (!ok) return;
    }
    setFailures([]);
    let result;
    try {
      result = await bulk.mutateAsync({ task_ids: targets.map((t) => t.id), ...body } as Parameters<typeof bulk.mutateAsync>[0]);
    } catch {
      return; // Request-level failure: already notified by the hook.
    }
    const byId = new Map(targets.map((t) => [t.id, t]));
    const failed: BulkFailure[] = [];
    const okIds = new Set<string>();
    result.results.forEach((r) => {
      const task = byId.get(r.id ?? r.ref) ?? targets.find((t) => t.key === r.ref);
      if (r.ok) {
        okIds.add(task?.id ?? r.id ?? r.ref);
        return;
      }
      const key = r.key ?? task?.key ?? r.ref;
      const ctx = { projectKey, entityKey: key, specKey: task?.spec.key, operation: "task.bulk-update" };
      const view = describeProjectsError(r.error, ctx);
      reportUnexpectedProjectsError(r.error, view, ctx);
      failed.push({ key, title: view.title, description: view.description });
    });
    if (okIds.size > 0) toast.success(`${label}: ${okIds.size} task${okIds.size === 1 ? "" : "s"} updated`);
    if (failed.length > 0) toast.error(`${failed.length} task${failed.length === 1 ? "" : "s"} could not be updated. See the list for details.`);
    setFailures(failed);
    // Failed tasks stay selected so the user can fix and retry.
    setSelected((prev) => new Set([...prev].filter((id) => !okIds.has(id))));
  };

  const transitions = BULK_TRANSITIONS.filter((action) =>
    selectedTasks.some((t) => resolveTaskActions(t, { canUpdate }).some((a) => a.id === action && !a.disabled)),
  );

  const copyLink = async (path: string) => {
    try {
      await navigator.clipboard.writeText(appUrl(path));
      toast.success("Link copied");
    } catch {
      toast.error("Could not copy the link", {
        description: "The browser blocked clipboard access. Allow it for this site or copy the address bar.",
      });
    }
  };

  const menuFor = (task: Task) =>
    taskMenuEntries(task, {
      canUpdate,
      onAction,
      lead: [
        { id: "open", label: "Open", icon: <PixelIcon name="arrowupright" size={ICON_SM} />, onSelect: () => onOpen(task) },
        { id: "open-page", label: "Open in full page", icon: <PixelIcon name="maximize" size={ICON_SM} />, onSelect: () => navigate(taskPagePath(projectKey, task.key)) },
        {
          id: "copy-link",
          label: "Copy link",
          icon: <PixelIcon name="link" size={ICON_SM} />,
          onSelect: () => void copyLink(projectPath(projectKey, "tasks", { task: task.key })),
        },
      ],
    });

  const sortHead = (field: ListSortField, text: string) => {
    const active = sort?.field === field ? sort : null;
    return (
      <button
        type="button"
        aria-label={`Sort by ${text}${active ? (active.desc ? ", descending" : ", ascending") : ""}`}
        onClick={() => onSortChange(nextSort(sort, field))}
        className="font-mono text-ay-xs text-ay-m hover:text-ay-t"
      >
        {text}
        {active ? (active.desc ? " ↓" : " ↑") : ""}
      </button>
    );
  };

  const columns: TableColumn<Task>[] = [
    ...(canUpdate && desktop
      ? ([
          {
            id: "select",
            header: (
              <input
                type="checkbox"
                aria-label="Select all tasks"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = selectedTasks.length > 0 && !allSelected;
                }}
                onChange={(e) => toggleAll(e.target.checked)}
              />
            ),
            width: "xs",
            cell: (t) => (
              <input
                type="checkbox"
                aria-label={`Select ${t.key}`}
                checked={selected.has(t.id)}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => toggle(t.id, e.target.checked)}
              />
            ),
          },
        ] satisfies TableColumn<Task>[])
      : []),
    { id: "key", header: sortHead("key", "key"), width: "md", cell: (t) => <span className="font-mono text-ay-xs text-ay-m">{t.key}</span> },
    {
      id: "title",
      header: sortHead("title", "title"),
      width: "fill",
      cell: (t) => (
        <RowMenu items={menuFor(t)} label={`${t.key} actions`}>
          <span className="flex min-w-ay-0 items-center gap-ay-8">
            <span className={`truncate text-ay-md${t.status === "cancelled" ? " text-ay-m line-through" : ""}`} title={t.title}>
              {t.title}
            </span>
            {t.blocked ? (
              <span title={blockedReason(t)} className="shrink-0 rounded-ay-pill bg-ay-rs px-ay-6 text-ay-2xs font-bold text-ay-red">
                blocked
              </span>
            ) : null}
            {t.spec?.status === "cancelled" ? <SpecCancelledBadge specKey={t.spec.key} /> : null}
          </span>
        </RowMenu>
      ),
    },
    {
      id: "status",
      header: sortHead("status", "status"),
      width: "md",
      cell: (t) => <StatusChip entity="task" status={t.status} appearance="text" />,
    },
    ...(desktop
      ? ([
          {
            id: "spec",
            header: "spec",
            width: "sm",
            cell: (t) => (
              <Link to={specPath(projectKey, t.spec.key)} onClick={(e) => e.stopPropagation()} className="font-mono text-ay-xs text-ay-blue hover:text-ay-a">
                {t.spec.key}
              </Link>
            ),
          },
          { id: "priority", header: sortHead("priority", "priority"), width: "sm", cell: (t) => <PriorityGlyph priority={t.priority} withLabel /> },
          {
            id: "assignee",
            header: "assignee",
            width: "lg",
            cell: (t) => (
              <span className="flex items-center gap-ay-6 text-ay-sm text-ay-t2">
                {t.assignee ? <Avatar size="sm" name={t.assignee.name} /> : null}
                {t.assignee?.name ?? EMPTY}
              </span>
            ),
          },
          {
            id: "refs",
            header: "refs",
            width: "lg",
            cell: (t) => <span className="font-mono text-ay-2xs text-ay-m">{t.refs.join(", ") || EMPTY}</span>,
          },
        ] satisfies TableColumn<Task>[])
      : []),
  ];

  const toggleGroup = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="flex min-h-ay-0 flex-1 flex-col">
      {canUpdate && selectedTasks.length > 0 ? (
        <TaskBulkBar
          count={selectedTasks.length}
          members={members}
          transitions={transitions}
          pending={bulk.isPending}
          onRun={(body, label) => void runBulk(body, label)}
          onClear={() => toggleAll(false)}
        />
      ) : null}
      {failures.length > 0 ? (
        <div role="alert" className="mx-ay-24 mt-ay-12 flex flex-col gap-ay-4 rounded-ay-12 border border-ay-red bg-ay-rs px-ay-12 py-ay-8 text-ay-sm">
          <div className="flex items-center gap-ay-8 font-semibold text-ay-red">
            {failures.length} task{failures.length === 1 ? "" : "s"} could not be updated (still selected):
            <button type="button" aria-label="Dismiss" className="ml-auto text-ay-m hover:text-ay-t" onClick={() => setFailures([])}>
              ✕
            </button>
          </div>
          <ul className="m-ay-0 flex list-none flex-col gap-ay-2 p-ay-0">
            {failures.map((f) => (
              <li key={f.key}>
                <span className="font-mono">{f.key}</span>: {f.title}
                {f.description ? <span className="text-ay-m"> {f.description}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!desktop && canUpdate ? (
        <div className="flex justify-end px-ay-16 pb-ay-8">
          <Button size="sm" variant="secondary" aria-pressed={selecting} onClick={toggleSelecting}>
            {selecting ? "Done" : "Select"}
          </Button>
        </div>
      ) : null}
      <div className="flex min-h-ay-0 flex-1 flex-col gap-ay-16 overflow-auto px-ay-16 pb-ay-24 md:px-ay-24">
        {groups.map((lane) => {
          const isCollapsed = collapsed.has(lane.id);
          return (
            <Fragment key={lane.id}>
              {lane.title ? (
                <LaneHeader
                  title={lane.title}
                  count={lane.items.length}
                  collapsed={isCollapsed}
                  muted={lane.id === "none"}
                  href={lane.specKey ? specPath(projectKey, lane.specKey) : undefined}
                  status={lane.specStatus === "cancelled" && lane.specKey ? <SpecCancelledBadge specKey={lane.specKey} /> : null}
                  onToggle={() => toggleGroup(lane.id)}
                />
              ) : null}
              {isCollapsed ? null : desktop ? (
                <Table<Task>
                  aria-label={lane.title ? `Tasks: ${lane.title}` : "Tasks"}
                  columns={columns}
                  rows={lane.items}
                  getRowKey={(task) => task.id}
                  keyboardNav
                  virtualizeAbove={100_000}
                  onRowActivate={onOpen}
                  onClick={(event) => {
                    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-v2-row]");
                    const index = row ? Number(row.dataset.v2Row) : NaN;
                    if (Number.isInteger(index) && lane.items[index]) onOpen(lane.items[index]);
                  }}
                  className="rounded-ay-12 border border-ay-b bg-ay-p"
                />
              ) : (
                <TasksPhoneList
                  tasks={lane.items}
                  label={lane.title ? `Tasks: ${lane.title}` : "Tasks"}
                  menuFor={menuFor}
                  onOpen={onOpen}
                  selecting={selecting && canUpdate}
                  selected={selected}
                  onToggle={toggle}
                />
              )}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

