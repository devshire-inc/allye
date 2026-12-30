// Body of a spec card on the board (ALY-72.4, P-Specs card): key, type, priority glyph, title, tags, AC
// coverage bar, owner and counters. The Board draws the frame; a click opens the spec (Board `onOpen`).
import { specTaskProgress } from "@/lib/projects/board";
import type { SpecSummary } from "@/types/projects.types";
import { PixelIcon } from "@v2/assets";
import { Avatar } from "@v2/ui";

import { PriorityGlyph, SpecTypeLabel } from "./spec-chips";

const ICON = 12 as const;
const MAX_TAGS = 2;

export function SpecCardBody({ spec }: { spec: SpecSummary }) {
  const progress = spec.stats ? { done: spec.stats.tasks_done, total: spec.stats.tasks_total } : specTaskProgress(spec.task_stats);
  const tags = spec.tags ?? [];
  const ac = spec.stats && spec.stats.ac_total > 0 ? spec.stats : null;
  const acPercent = ac ? Math.round((ac.ac_covered / ac.ac_total) * 100) : 0;
  const cancelled = spec.status === "cancelled";
  return (
    <div className="flex flex-col gap-ay-8">
      <div className="flex items-center gap-ay-6">
        <span className="font-mono text-ay-xs text-ay-m">{spec.key}</span>
        <SpecTypeLabel type={spec.type} />
        <span className="flex-1" />
        <PriorityGlyph priority={spec.priority} />
      </div>
      <span className={`text-ay-md font-medium text-ay-t${cancelled ? " line-through" : ""}`}>{spec.title}</span>
      {tags.length > 0 ? (
        <div className="flex flex-wrap gap-ay-4">
          {tags.slice(0, MAX_TAGS).map((tag) => (
            <span key={tag} className="rounded-ay-4 border border-ay-b bg-ay-p px-ay-6 font-mono text-ay-2xs text-ay-t2">
              {tag}
            </span>
          ))}
          {tags.length > MAX_TAGS ? (
            <span className="rounded-ay-4 border border-ay-b bg-ay-p px-ay-6 font-mono text-ay-2xs text-ay-t2">+{tags.length - MAX_TAGS}</span>
          ) : null}
        </div>
      ) : null}
      {ac ? (
        <div className="flex items-center gap-ay-8">
          <span aria-hidden="true" className="h-ay-4 flex-1 overflow-hidden rounded-ay-4 bg-ay-bg">
            <span
              className={`block h-ay-4 rounded-ay-4 ${ac.ac_covered === ac.ac_total ? "bg-ay-g" : "bg-ay-warn"}`}
              style={{ width: `${acPercent}%` }}
            />
          </span>
          <span title="Acceptance criteria covered / total" className="font-mono text-ay-2xs text-ay-m">
            AC {ac.ac_covered}/{ac.ac_total}
          </span>
        </div>
      ) : null}
      <div className="flex items-center gap-ay-8 font-mono text-ay-xs text-ay-m">
        <Avatar size="sm" name={spec.owner?.name ?? ""} />
        <span className="flex-1" />
        {spec.approvals_on_current > 0 ? (
          <span title="Approvals on the current version" className="flex items-center gap-ay-4 text-ay-g">
            <PixelIcon name="check" size={ICON} />
            {spec.approvals_on_current}
          </span>
        ) : null}
        <span title="Tasks done / total (excluding cancelled)" className="flex items-center gap-ay-4">
          <PixelIcon name="todos" size={ICON} />
          {progress.done}/{progress.total}
        </span>
        {spec.stats ? (
          <span title="Open comment threads" className="flex items-center gap-ay-4">
            <PixelIcon name="message" size={ICON} />
            {spec.stats.comments_open}
          </span>
        ) : null}
      </div>
    </div>
  );
}
