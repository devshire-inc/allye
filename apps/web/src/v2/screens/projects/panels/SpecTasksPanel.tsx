import { useMemo, useState } from "react";
import { Link, useLocation } from "react-router-dom";

import { DEFAULT_TOGGLES, filterByToggles, specTaskProgress } from "@/lib/projects/board";
import { projectPath } from "@/lib/projects/routes";
import { blockedReason } from "@/lib/projects/task-transitions";
import type { SpecSummary, Task } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, Pill, StatusChip } from "@v2/ui";

import { ICON_SM } from "../group/icon-sizes";
import { ProgressBar } from "../list/ProgressBar";
import { serializeProjectSearch } from "../search-params";

// Tasks panel (SC-24, SC-25): progress, tasks by position with status, Done / Cancelled toggles, New task
// (a dashed row as in P-Spec), and links to the tasks board and graph. Opening a task sets `?task=`.

export interface SpecTasksPanelProps {
  projectKey: string;
  specKey: string;
  taskStats: SpecSummary["task_stats"];
  /** Every task of the spec (done and cancelled included; filtered here by the toggles). */
  tasks: Task[];
  /** `spec.task.create`. */
  canCreate: boolean;
  onCreateTask: () => void;
}

export function SpecTasksPanel({ projectKey, specKey, taskStats, tasks, canCreate, onCreateTask }: SpecTasksPanelProps) {
  const location = useLocation();
  const [toggles, setToggles] = useState(DEFAULT_TOGGLES);

  // From the (fresh) task list when available, so the panel never lags behind a task just created or moved.
  const progress = useMemo(() => {
    if (tasks.length === 0) return specTaskProgress(taskStats);
    const counted = tasks.filter((task) => task.status !== "cancelled");
    const done = counted.filter((task) => task.status === "done").length;
    return { done, total: counted.length, percent: counted.length ? Math.round((done / counted.length) * 100) : 0 };
  }, [tasks, taskStats]);
  const visible = useMemo(
    () => [...filterByToggles(tasks, toggles)].sort((a, b) => a.position - b.position || a.key.localeCompare(b.key)),
    [tasks, toggles],
  );

  const drawerLink = (key: string) => {
    const params = serializeProjectSearch({ task: key }, new URLSearchParams(location.search));
    return `${location.pathname}?${params.toString()}${location.hash}`;
  };

  return (
    <div className="flex flex-col gap-ay-8">
      <ProgressBar label="Tasks done" done={progress.done} total={progress.total} percent={progress.percent} tone="green" />
      <div className="flex flex-wrap items-center gap-ay-6">
        <Button
          size="sm"
          variant="ghost"
          aria-pressed={toggles.showDone}
          onClick={() => setToggles((prev) => ({ ...prev, showDone: !prev.showDone }))}
        >
          Done
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-pressed={toggles.showCancelled}
          onClick={() => setToggles((prev) => ({ ...prev, showCancelled: !prev.showCancelled }))}
        >
          Cancelled
        </Button>
      </div>
      {visible.length === 0 ? (
        <p className="m-ay-0 text-ay-sm text-ay-m">No tasks.</p>
      ) : (
        <ul aria-label="Spec tasks" className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0">
          {visible.map((task) => {
            const reason = task.blocked ? blockedReason(task) : undefined;
            return (
              <li key={task.id}>
                <Link
                  to={drawerLink(task.key)}
                  // The row truncates the title visually: the full text is the tooltip; the link text keeps it whole for assistive tech.
                  title={task.title}
                  className="flex items-center gap-ay-10 rounded-ay-12 border border-ay-b bg-ay-p px-ay-10 py-ay-8 text-ay-md text-ay-t hover:bg-ay-r"
                >
                  <span className="font-mono text-ay-xs text-ay-m">{task.key}</span>
                  <span className="min-w-ay-0 flex-1 truncate">{task.title}</span>
                  {task.blocked ? (
                    <Pill tone="warn" title={reason}>
                      Blocked
                    </Pill>
                  ) : null}
                  <StatusChip entity="task" status={task.status} appearance="text" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {canCreate ? (
        <Button size="sm" variant="secondary" className="border-dashed" leadingIcon={<PixelIcon name="plus" size={ICON_SM} />} onClick={onCreateTask}>
          New task
        </Button>
      ) : null}
      <div className="flex flex-wrap items-center gap-ay-6">
        <Button size="sm" variant="ghost" asChild>
          <Link to={projectPath(projectKey, "tasks", { spec: specKey })}>View on board</Link>
        </Button>
        <Button size="sm" variant="ghost" asChild>
          <Link to={projectPath(projectKey, "tasks", { view: "graph", spec: specKey })}>View dependencies</Link>
        </Button>
      </div>
    </div>
  );
}
