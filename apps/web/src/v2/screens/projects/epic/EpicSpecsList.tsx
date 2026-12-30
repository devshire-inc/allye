import { useState } from "react";
import { Link } from "react-router-dom";

import { DEFAULT_TOGGLES, filterByToggles, sortByPriorityThenKey, specTaskProgress } from "@/lib/projects/board";
import { SPEC_TYPE_CONFIG } from "@/lib/projects/constants";
import { PROJECTS_LABELS } from "@/lib/projects/labels";
import { specPath } from "@/lib/projects/routes";
import type { SpecSummary } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Button, EmptyState, Pill, StatusChip } from "@v2/ui";

import { ICON_LG, ICON_XS } from "../group/icon-sizes";

// Specs of the epic (ALY-72.10: EP-09, EP-10, EP-11, EP-14, EP-15). Prototype P-Epic "## Specs" block:
// done / cancelled switches, "new spec", one row link per spec. Toggles are client-side (v1 D-34).

interface EpicSpecsListProps {
  projectKey: string;
  specs: SpecSummary[];
  /** `epic.spec.create`. */
  canCreate: boolean;
  onCreateSpec: () => void;
  /** Why "New spec" is not offered (cancelled epic), shown in the empty state. */
  createHint?: string;
  mobile: boolean;
}

const SWITCH =
  "inline-flex h-ay-32 items-center rounded-ay-pill border px-ay-12 font-mono text-ay-sm transition-colors duration-ay-pop motion-reduce:transition-none";

export function EpicSpecsList({ projectKey, specs, canCreate, onCreateSpec, createHint, mobile }: EpicSpecsListProps) {
  const [toggles, setToggles] = useState(DEFAULT_TOGGLES);
  const visible = sortByPriorityThenKey(filterByToggles(specs, toggles));
  const hiddenCancelled = toggles.showCancelled ? 0 : specs.filter((s) => s.status === "cancelled").length;
  const hiddenDone = toggles.showDone ? 0 : specs.filter((s) => s.status === "done").length;

  const newSpec = canCreate ? (
    <Button size="sm" leadingIcon={<PixelIcon name="plus" size={ICON_XS} />} onClick={onCreateSpec}>
      {PROJECTS_LABELS.newSpec}
    </Button>
  ) : null;

  const toggle = (key: "showDone" | "showCancelled", label: string) => (
    <button
      type="button"
      role="switch"
      aria-checked={toggles[key]}
      aria-label={`Show ${label}`}
      onClick={() => setToggles({ ...toggles, [key]: !toggles[key] })}
      className={`${SWITCH} ${toggles[key] ? "border-ay-a bg-ay-as text-ay-t" : "border-ay-b2 bg-ay-bg text-ay-m"}`}
    >
      {label}
    </button>
  );

  return (
    <section aria-label="Specs" className="flex flex-col gap-ay-12">
      <div className="flex flex-wrap items-center gap-ay-8">
        <h2 className="m-ay-0 flex-1 font-mono text-ay-xl font-bold text-ay-t">
          <span aria-hidden="true" className="text-ay-b2">
            ##{" "}
          </span>
          Specs <span className="text-ay-md font-normal text-ay-m">{specs.length}</span>
        </h2>
        {toggle("showDone", "done")}
        {toggle("showCancelled", "cancelled")}
        {mobile ? null : newSpec}
      </div>
      {mobile ? <div className="flex">{newSpec}</div> : null}
      {visible.length === 0 ? (
        <EmptyState
          icon={<PixelIcon name="docs" size={ICON_LG} />}
          title={specs.length === 0 ? "No specs yet" : "No active specs"}
          description={
            specs.length === 0
              ? canCreate
                ? "Write the first spec of this epic."
                : (createHint ?? "Specs of this epic will show up here.")
              : `${[hiddenDone > 0 && `${hiddenDone} done`, hiddenCancelled > 0 && `${hiddenCancelled} cancelled`].filter(Boolean).join(" · ")} hidden`
          }
          action={
            specs.length > 0 && (hiddenDone > 0 || hiddenCancelled > 0) ? (
              <Button size="sm" variant="secondary" onClick={() => setToggles({ showDone: true, showCancelled: true })}>
                Show
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ul aria-label="Epic specs" className="m-ay-0 flex list-none flex-col gap-ay-8 p-ay-0">
          {visible.map((spec) => {
            const progress = specTaskProgress(spec.task_stats);
            return (
              <li key={spec.id}>
                <Link
                  to={specPath(projectKey, spec.key)}
                  className={`flex items-center gap-ay-12 rounded-ay-12 border border-ay-b bg-ay-p px-ay-14 py-ay-12 text-ay-t no-underline transition-colors duration-ay-pop hover:border-ay-b2 hover:bg-ay-r motion-reduce:transition-none ${spec.status === "cancelled" ? "opacity-60" : ""}`}
                >
                  <span className="shrink-0 font-mono text-ay-xs text-ay-m">{spec.key}</span>
                  <span className={`min-w-ay-0 flex-1 truncate text-ay-md ${spec.status === "cancelled" ? "line-through" : ""}`}>{spec.title}</span>
                  {mobile ? null : <Pill>{SPEC_TYPE_CONFIG[spec.type].label}</Pill>}
                  {!mobile && progress.total > 0 ? (
                    <span className="font-mono text-ay-xs text-ay-m">{`${progress.done}/${progress.total} tasks`}</span>
                  ) : null}
                  <StatusChip entity="spec" status={spec.status} />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
