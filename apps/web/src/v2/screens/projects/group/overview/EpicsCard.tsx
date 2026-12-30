// Epics progress (PO-04, PO-05, PO-07, PO-09, P-Overview "Epics"): ordered in progress, planned, done,
// cancelled; done and cancelled are behind toggles persisted in the URL; New epic opens the create flow.
import { ICON_2XS, ICON_XS, ICON_SM, ICON_LG } from "../icon-sizes";
import { useMemo } from "react";
import { Link, useSearchParams } from "react-router-dom";

import {
  applyOverviewEpicToggles,
  overviewEpicTogglesFromSearch,
  sortOverviewEpics,
  type OverviewEpicToggles,
} from "@/lib/projects/epics-order";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { epicPath } from "@/lib/projects/routes";
import type { ProjectOverview } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, Card, EmptyState, StatusChip } from "@v2/ui";

interface EpicsCardProps {
  projectKey: string;
  epics: ProjectOverview["epics"];
  /** The gated New epic control, or null. */
  onNewEpic: (() => void) | null;
  className?: string;
}

function ToggleButton({ pressed, label, count, onToggle }: { pressed: boolean; label: string; count: number; onToggle: () => void }) {
  return (
    <Button
      variant="secondary"
      size="sm"
      aria-pressed={pressed}
      className={`rounded-ay-pill ${pressed ? "border-ay-a bg-ay-as text-ay-a" : "text-ay-m"}`}
      onClick={onToggle}
    >
      {`${label} (${count})`}
    </Button>
  );
}

export function EpicsCard({ projectKey, epics, onNewEpic, className }: EpicsCardProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const toggles = overviewEpicTogglesFromSearch(searchParams);
  const setToggles = (next: OverviewEpicToggles) =>
    setSearchParams((prev) => applyOverviewEpicToggles(prev, next), { replace: true });

  const sorted = useMemo(() => sortOverviewEpics(epics), [epics]);
  const doneCount = sorted.filter((e) => e.status === "done").length;
  const cancelledCount = sorted.filter((e) => e.status === "cancelled").length;
  const visible = sorted.filter(
    (e) => (e.status !== "done" || toggles.showDone) && (e.status !== "cancelled" || toggles.showCancelled),
  );
  const hiddenDone = toggles.showDone ? 0 : doneCount;
  const hiddenCancelled = toggles.showCancelled ? 0 : cancelledCount;

  return (
    <Card padding="16" gap="12" className={className} aria-label="Epics">
      <div className="flex flex-wrap items-center gap-ay-8">
        <h2 className="m-ay-0 flex-1 text-ay-lg font-semibold text-ay-t">Epics</h2>
        {doneCount > 0 ? (
          <ToggleButton
            pressed={toggles.showDone}
            label={PROJECTS_LABELS.showDone}
            count={doneCount}
            onToggle={() => setToggles({ ...toggles, showDone: !toggles.showDone })}
          />
        ) : null}
        {cancelledCount > 0 ? (
          <ToggleButton
            pressed={toggles.showCancelled}
            label={PROJECTS_LABELS.showCancelled}
            count={cancelledCount}
            onToggle={() => setToggles({ ...toggles, showCancelled: !toggles.showCancelled })}
          />
        ) : null}
        {onNewEpic ? (
          <Button size="sm" className="rounded-ay-pill" leadingIcon={<PixelIcon name="plus" size={ICON_XS} />} onClick={onNewEpic}>
            {PROJECTS_LABELS.newEpic}
          </Button>
        ) : null}
      </div>

      {visible.length === 0 ? (
        epics.length === 0 ? (
          <EmptyState icon={<PixelIcon name="layers" size={ICON_LG} />} title="No epics yet" description="Group related specs into epics." />
        ) : (
          <EmptyState
            icon={<PixelIcon name="layers" size={ICON_LG} />}
            title={hiddenCancelled === 0 ? "All epics are done" : hiddenDone === 0 ? "All epics are cancelled" : "No active epics"}
            description={`${[hiddenDone > 0 && `${hiddenDone} done`, hiddenCancelled > 0 && `${hiddenCancelled} cancelled`]
              .filter(Boolean)
              .join(" · ")} hidden.`}
            action={
              <div className="flex gap-ay-8">
                {hiddenDone > 0 ? (
                  <Button size="sm" variant="secondary" onClick={() => setToggles({ ...toggles, showDone: true })}>
                    {PROJECTS_LABELS.showDone}
                  </Button>
                ) : null}
                {hiddenCancelled > 0 ? (
                  <Button size="sm" variant="secondary" onClick={() => setToggles({ ...toggles, showCancelled: true })}>
                    {PROJECTS_LABELS.showCancelled}
                  </Button>
                ) : null}
              </div>
            }
          />
        )
      ) : (
        <ul className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
          {visible.map((epic) => {
            const done = epic.progress?.done ?? 0;
            const total = epic.progress?.total ?? 0;
            const percent = Math.round(epic.progress?.percent ?? (total > 0 ? (done / total) * 100 : 0));
            return (
              <li key={epic.id} className={epic.status === "cancelled" ? "opacity-60" : undefined}>
                <Link
                  to={epicPath(projectKey, epic.key)}
                  className="flex flex-col gap-ay-8 rounded-ay-12 border border-ay-b bg-ay-r px-ay-14 py-ay-12 hover:border-ay-b2"
                >
                  <span className="flex items-center gap-ay-10">
                    <span className="font-mono text-ay-xs text-ay-vio">{epic.key}</span>
                    <span className="min-w-ay-0 flex-1 truncate text-ay-md font-medium text-ay-t">{epic.title}</span>
                    <StatusChip entity="epic" status={epic.status} />
                  </span>
                  <span className="flex items-center gap-ay-10">
                    <span
                      role="progressbar"
                      aria-label={`${epic.key} progress`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                      className="h-ay-4 flex-1 overflow-hidden rounded-ay-4 bg-ay-bg"
                    >
                      <span
                        className={`block h-full ${epic.status === "planned" ? "bg-ay-b2" : "bg-ay-a"}`}
                        style={{ width: `${Math.max(2, percent)}%` }}
                      />
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-right font-mono text-ay-xs text-ay-m tabular-nums">
                      {`${done}/${total} · ${percent}%`}
                    </span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
