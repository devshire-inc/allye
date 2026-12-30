import { useMemo, useState } from "react";
import { Link } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { ErrorState, Skeleton, StatusChip } from "@v2/ui";

import { taskPagePath } from "@/lib/projects/routes";
import type { Task } from "@/types/projects.types";

import { ICON_INLINE } from "../home-utils";
import type { LaneQuery } from "../lanes/lane-types";
import { useMyOpenTasksPage } from "../lanes/use-lane-queries";
import { MY_OPEN_FILTERS } from "../lanes/use-me-lanes";
import { projectKeyOf, type TeamCardContext } from "../team/card-context";
import { currentTasks, unblocksIndex } from "./me-model";

// MY TASKS NOW (`strip` in `lanes_me`, d2.py; AC-03, AC-04, BR-03, D-03): up to three current tasks as chips and the
// link "All my open tasks (N) →" that opens ONE page of 50 on demand. N is the response `total` of the load-time
// request.

const LABEL = "font-mono text-ay-xs tracking-widest text-ay-m";
const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a";
const SKELETONS = [0, 1, 2] as const;

function Unblocks({ keys }: { keys: readonly string[] }) {
  return <span className="shrink-0 whitespace-nowrap text-ay-xs text-ay-red">unblocks {keys.join(", ")}</span>;
}

function NowChip({ task, unblocks, ctx }: { task: Task; unblocks: readonly string[]; ctx: TeamCardContext }) {
  const blocking = unblocks.length > 0;
  return (
    <Link
      to={taskPagePath(projectKeyOf(ctx, task.project_id, task.key), task.key)}
      data-task={task.key}
      className={`inline-flex h-ay-32 min-w-0 items-center gap-ay-8 rounded-ay-8 border border-ay-b2 bg-ay-p px-ay-12 no-underline transition-colors duration-ay-dim ease-ay hover:bg-ay-r motion-reduce:transition-none ${FOCUS}`}
    >
      <span className={`shrink-0 ${blocking ? "text-ay-red" : "text-ay-blue"}`}>
        <PixelIcon name={blocking ? "ban" : "play"} size={ICON_INLINE} />
      </span>
      <span className="shrink-0 font-mono text-ay-xs text-ay-t2">{task.key}</span>
      <span className="min-w-0 max-w-ay-palette-aside truncate text-ay-sm text-ay-m">
        {task.title}
        {task.status === "in_progress" ? "" : ` · ${task.status.replace("_", " ")}`}
      </span>
      {blocking ? <Unblocks keys={unblocks} /> : null}
    </Link>
  );
}

function OpenRow({ task, unblocks, ctx }: { task: Task; unblocks: readonly string[]; ctx: TeamCardContext }) {
  return (
    <li>
      <Link
        to={taskPagePath(projectKeyOf(ctx, task.project_id, task.key), task.key)}
        className={`flex min-w-0 items-center gap-ay-10 rounded-ay-8 px-ay-12 py-ay-8 no-underline transition-colors duration-ay-dim ease-ay hover:bg-ay-r motion-reduce:transition-none ${FOCUS}`}
      >
        <span className="shrink-0 font-mono text-ay-xs text-ay-t2">{task.key}</span>
        <span className="min-w-0 flex-1 truncate text-ay-sm text-ay-t">{task.title}</span>
        {unblocks.length > 0 ? <Unblocks keys={unblocks} /> : null}
        <StatusChip entity="task" status={task.status} appearance="text" />
      </Link>
    </li>
  );
}

export function OpenTasksPanel({ page, unblocks, ctx }: { page: LaneQuery<Task>; unblocks: ReadonlyMap<string, string[]>; ctx: TeamCardContext }) {
  if (page.status === "error") {
    return <ErrorState variant="inline" error={page.error} context={{ operation: "home.lane" }} onRetry={page.refetch} />;
  }
  if (page.status === "pending") {
    return (
      <div className="flex flex-col gap-ay-6" aria-busy="true">
        {SKELETONS.map((n) => (
          <Skeleton key={n} className="h-ay-32 w-full bg-ay-b2" />
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-ay-6">
      <ul className="m-ay-0 flex list-none flex-col gap-ay-2 p-ay-0" aria-label="My open tasks">
        {page.rows.map((task) => (
          <OpenRow key={task.id} task={task} unblocks={unblocks.get(task.key) ?? []} ctx={ctx} />
        ))}
      </ul>
      {page.truncated ? (
        <span className="px-ay-12 font-mono text-ay-xs text-ay-m">
          showing {page.shown} of {page.total}
        </span>
      ) : null}
    </div>
  );
}

interface MyTasksNowProps {
  tasks: LaneQuery<Task>;
  blocked: LaneQuery<Task>;
  ctx: TeamCardContext;
}

export function MyTasksNow({ tasks, blocked, ctx }: MyTasksNowProps) {
  const [open, setOpen] = useState(false);
  // Once asked, the page stays cached and mounted: collapsing keeps the data and never loads another page.
  const [asked, setAsked] = useState(false);
  const page = useMyOpenTasksPage(asked, MY_OPEN_FILTERS);
  const unblocks = useMemo(() => unblocksIndex(tasks.rows, blocked.status === "success" ? blocked.rows : []), [tasks.rows, blocked.status, blocked.rows]);
  const now = useMemo(() => currentTasks(tasks.rows, unblocks), [tasks.rows, unblocks]);

  if (tasks.status === "success" && tasks.total === 0) return null;
  const toggle = () => {
    setAsked(true);
    setOpen((value) => !value);
  };
  return (
    <section aria-label="My tasks now" className="flex flex-col gap-ay-6">
      <div className="flex flex-wrap items-center gap-ay-10">
        <span className={LABEL}>MY TASKS NOW</span>
        {tasks.status === "pending" ? <Skeleton className="h-ay-32 w-ay-listbox bg-ay-b2" /> : null}
        {tasks.status === "success" ? now.map((task) => <NowChip key={task.id} task={task} unblocks={unblocks.get(task.key) ?? []} ctx={ctx} />) : null}
        <span aria-hidden="true" className="flex-1" />
        {tasks.status === "success" ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls="home-my-open-tasks"
            onClick={toggle}
            className={`shrink-0 whitespace-nowrap font-mono text-ay-sm text-ay-a ${FOCUS}`}
          >
            All my open tasks ({tasks.total}
            {tasks.approximate ? "+" : ""}) →
          </button>
        ) : null}
      </div>
      {tasks.status === "error" ? (
        <ErrorState variant="inline" error={tasks.error} context={{ operation: "home.lane" }} onRetry={tasks.refetch} />
      ) : null}
      {asked ? (
        <div id="home-my-open-tasks" hidden={!open} className="rounded-ay-12 border border-ay-b bg-ay-p p-ay-6">
          <OpenTasksPanel page={page} unblocks={unblocks} ctx={ctx} />
        </div>
      ) : null}
    </section>
  );
}
