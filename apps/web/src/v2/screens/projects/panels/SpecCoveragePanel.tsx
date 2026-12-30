import { Link } from "react-router-dom";

import { coverageSummary } from "@/lib/projects/anchors";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { specPath } from "@/lib/projects/routes";
import type { SpecCoverage } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button } from "@v2/ui";

import { ICON_SM } from "../group/icon-sizes";

// Coverage panel (SC-26, SC-27; D-29: informative only, never blocks): AC covered / total, covered anchors
// with their tasks, uncovered anchors with "Task for AC-nn" (refs prefilled by the create flow), tasks
// without refs and refs to deprecated anchors. Opening a task sets `?task=`.

export interface SpecCoveragePanelProps {
  projectKey: string;
  specKey: string;
  coverage?: SpecCoverage | null;
  /** `spec.task.create`. */
  canCreateTask: boolean;
  onCreateTaskFor: (anchor: string) => void;
  onOpenTask: (taskKey: string) => void;
}

const SUBTITLE = "m-ay-0 font-mono text-ay-xs uppercase text-ay-m";

export function SpecCoveragePanel({ projectKey, specKey, coverage, canCreateTask, onCreateTaskFor, onOpenTask }: SpecCoveragePanelProps) {
  const summary = coverageSummary(coverage);
  if (!coverage || !summary) return <p className="m-ay-0 text-ay-sm text-ay-m">Coverage is not available.</p>;

  const covered = (coverage.covered ?? []).filter((item) => item.anchor.startsWith("AC-"));
  const everyCovered = summary.total > 0 && coverage.uncovered.length === 0;

  return (
    <div className="flex flex-col gap-ay-12 text-ay-sm">
      {summary.total === 0 ? (
        <p className="m-ay-0 text-ay-m">
          No acceptance criteria yet. Add <span className="font-mono">[AC-01]</span> items to the spec to track which ones have a task.{" "}
          {PROJECTS_LABELS.coverageInfo}
        </p>
      ) : (
        <p className="m-ay-0 text-ay-m">
          {summary.covered}/{summary.total} acceptance criteria covered. {PROJECTS_LABELS.coverageInfo}
        </p>
      )}
      {everyCovered ? (
        <p className="m-ay-0 flex items-center gap-ay-6 rounded-ay-12 bg-ay-as px-ay-10 py-ay-8 text-ay-g">
          <PixelIcon name="shieldcheck" size={ICON_SM} />
          Every acceptance criterion has a task.
        </p>
      ) : null}
      {coverage.uncovered.length > 0 ? (
        <div className="flex flex-col gap-ay-6">
          <p className={`${SUBTITLE} text-ay-warn`}>Uncovered</p>
          <ul aria-label="Uncovered anchors" className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0">
            {coverage.uncovered.map((item) => (
              <li key={item.anchor} className="flex items-start gap-ay-8 rounded-ay-8 border border-ay-warn px-ay-8 py-ay-6">
                <Link to={specPath(projectKey, specKey, item.anchor)} className="shrink-0 font-mono font-bold text-ay-a hover:underline">
                  {item.anchor}
                </Link>
                <span className="line-clamp-2 min-w-ay-0 flex-1 text-ay-m">{item.text}</span>
                {canCreateTask ? (
                  <Button size="sm" variant="ghost" onClick={() => onCreateTaskFor(item.anchor)}>
                    {`Task for ${item.anchor}`}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {covered.length > 0 ? (
        <details className="text-ay-m">
          <summary className="cursor-pointer text-ay-sm text-ay-t2">{`Covered ${covered.length}`}</summary>
          <ul aria-label="Covered anchors" className="m-ay-0 mt-ay-6 flex list-none flex-col gap-ay-6 p-ay-0">
            {covered.map((item) => (
              <li key={item.anchor} className="flex flex-wrap items-center gap-ay-6">
                <Link to={specPath(projectKey, specKey, item.anchor)} className="font-mono font-bold text-ay-g hover:underline">
                  {item.anchor}
                </Link>
                {item.task_keys.map((key) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onOpenTask(key)}
                    className="rounded-ay-4 border-0 bg-ay-r px-ay-6 py-ay-2 font-mono text-ay-xs text-ay-t hover:text-ay-a"
                  >
                    {key}
                  </button>
                ))}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {coverage.tasks_without_refs.length > 0 ? (
        <div className="flex flex-col gap-ay-6">
          <p className={SUBTITLE}>Tasks without refs</p>
          <ul className="m-ay-0 flex list-none flex-wrap gap-ay-6 p-ay-0">
            {coverage.tasks_without_refs.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  title={task.title}
                  onClick={() => onOpenTask(task.key)}
                  className="rounded-ay-4 border-0 bg-ay-r px-ay-6 py-ay-2 font-mono text-ay-xs text-ay-t hover:text-ay-a"
                >
                  {task.key}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {coverage.deprecated_refs.length > 0 ? (
        <div className="flex flex-col gap-ay-6">
          <p className={SUBTITLE}>Refs to deprecated anchors</p>
          <ul className="m-ay-0 flex list-none flex-col gap-ay-4 p-ay-0">
            {coverage.deprecated_refs.map((ref) => (
              <li key={`${ref.task_key}-${ref.anchor}`} className="flex items-center gap-ay-6">
                <button
                  type="button"
                  onClick={() => onOpenTask(ref.task_key)}
                  className="border-0 bg-transparent p-ay-0 font-mono text-ay-xs text-ay-t hover:text-ay-a"
                >
                  {ref.task_key}
                </button>
                <span className="text-ay-m">→</span>
                <span className="font-mono text-ay-xs text-ay-m line-through">{ref.anchor}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
