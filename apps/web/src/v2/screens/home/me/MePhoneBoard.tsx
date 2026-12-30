import { useMemo, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { ErrorState, Skeleton } from "@v2/ui";

import { PhoneLanes } from "../PhoneLanes";
import type { PhoneMeLanes } from "../lanes/use-phone-me-lanes";
import { useMyOpenTasksPage } from "../lanes/use-lane-queries";
import { MY_OPEN_FILTERS } from "../lanes/use-me-lanes";
import { projectKeyOf, type TeamCardContext } from "../team/card-context";
import { teamRenderLane } from "../team/TeamLaneBody";
import { OpenTasksPanel } from "./MyTasksNow";
import { TodosStrip } from "./TodosStrip";
import { unblocksIndex } from "./me-model";

// Me view of Home on phones (ALY-188.2, board "D2 lanes_ · Mobile Me", `m_head`, `mob_me`, `m_todos` in d2.py): the
// divider, the lane pills and the selected lane of MY specs (PhoneLanes, shared with Team, no "Next lane": the board draws none), the "My
// open tasks" row and the first three todos. The lane cards are the Team ones with my rows (BR-05); only the
// arrangement changes. No ownership note, MY TASKS NOW chips or epics ribbon: the board draws none.

const TODO_ROWS = 3;
const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-ay-a";
const ICON_CHEVRON = 10;

function MyOpenTasksRow({ lanes, ctx }: { lanes: PhoneMeLanes["lanes"]; ctx: TeamCardContext }) {
  const [open, setOpen] = useState(false);
  // Once asked, the page stays cached: collapsing keeps the data and never loads another page.
  const [asked, setAsked] = useState(false);
  const page = useMyOpenTasksPage(asked, MY_OPEN_FILTERS);
  const tasks = lanes.myTasks;
  const unblocks = useMemo(
    () => unblocksIndex(tasks.rows, lanes.blocked.status === "success" ? lanes.blocked.rows : []),
    [tasks.rows, lanes.blocked.status, lanes.blocked.rows],
  );
  if (tasks.status === "pending") return <Skeleton className="h-ay-40 w-full bg-ay-b2" />;
  if (tasks.status === "error") {
    return <ErrorState variant="inline" error={tasks.error} context={{ operation: "home.lane" }} onRetry={tasks.refetch} />;
  }
  return (
    <section aria-label="My open tasks" className="flex flex-col gap-ay-6">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="home-phone-open-tasks"
        onClick={() => {
          setAsked(true);
          setOpen((value) => !value);
        }}
        className={`flex min-h-ay-40 w-full items-center gap-ay-10 rounded-ay-12 border border-ay-b bg-ay-p px-ay-14 py-ay-12 text-left ${FOCUS}`}
      >
        <span className="flex-1 text-ay-sm text-ay-t2">My open tasks</span>
        <span data-testid="my-open-count" className="font-mono text-ay-xs text-ay-t">
          {tasks.total}
          {tasks.approximate ? "+" : ""}
        </span>
        <span className="text-ay-m">
          <PixelIcon name={open ? "chevrondown" : "chevronright"} size={ICON_CHEVRON} />
        </span>
      </button>
      {asked ? (
        <div id="home-phone-open-tasks" hidden={!open} className="rounded-ay-12 border border-ay-b bg-ay-p p-ay-6">
          <OpenTasksPanel page={page} unblocks={unblocks} ctx={ctx} />
        </div>
      ) : null}
    </section>
  );
}

export function MePhoneBoard({ phone, userId }: { phone: PhoneMeLanes; userId: string | undefined }) {
  const { lanes, selected, select, counts, body } = phone;
  const ctx = useMemo<TeamCardContext>(
    () => ({
      now: Date.now(),
      projects: new Map(lanes.projects.rows.map((project) => [project.id, project])),
      blocked: lanes.blocked.status === "success" ? lanes.blocked.rows : [],
      blockedTotal: lanes.blocked.status === "success" ? lanes.blocked.total : 0,
      tasksNow: lanes.myTasks.status === "success" ? lanes.myTasks.rows.filter((task) => task.status === "in_progress") : [],
      mine: lanes.myTasks.status === "success" ? lanes.myTasks.rows : [],
      userId,
      discoveryAge: true,
    }),
    [lanes, userId],
  );
  const slot = useMemo(() => teamRenderLane(ctx, { needsYou: false }), [ctx]);
  return (
    <div className="flex min-w-0 flex-col gap-ay-12">
      <PhoneLanes selected={selected} select={select} counts={counts} body={body} slot={slot} nextLane={false} />
      <MyOpenTasksRow lanes={lanes} ctx={ctx} />
      <TodosStrip todos={lanes.todos} compact maxRows={TODO_ROWS} />
    </div>
  );
}
