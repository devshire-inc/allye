import { PixelIcon } from "@v2/assets";
import { Avatar } from "@v2/ui";

import { specPath } from "@/lib/projects/routes";

import { ICON_INLINE } from "../../home-utils";
import type { LaneSpec } from "../../lanes/lane-model";
import { projectKeyOf, type TeamCardContext } from "../card-context";
import { openTaskCount } from "../format";
import { CardTitle, CardTop, LaneCard } from "./card-parts";
import { BlockedLine } from "./NeedsYou";

// Building (`build_cards` in d2.py): key and owner, title, bar done/(total - cancelled) in blue (red when blocked),
// fraction, then the blocked line or the current task line. Both come from the team-wide task pages, matched by spec id.

function Bar({ done, total, blocked }: { done: number; total: number; blocked: boolean }) {
  const percent = total === 0 ? 0 : Math.round((100 * Math.min(done, total)) / total);
  return (
    <span role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-label="Tasks done" className="block h-ay-6 w-full overflow-hidden rounded-ay-pill bg-ay-b">
      <span className={`block h-full rounded-ay-pill ${blocked ? "bg-ay-red" : "bg-ay-blue"}`} style={{ width: `${percent}%` }} />
    </span>
  );
}

export function BuildingCards({ rows, ctx }: { rows: readonly LaneSpec[]; ctx: TeamCardContext }) {
  return (
    <>
      {rows.map((spec) => {
        const total = openTaskCount(spec.task_stats);
        const done = spec.task_stats?.done ?? 0;
        const blocked = ctx.blocked.find((task) => task.spec?.id === spec.id);
        const now = blocked ? undefined : ctx.tasksNow.find((task) => task.spec?.id === spec.id);
        return (
          <LaneCard key={spec.id} to={specPath(projectKeyOf(ctx, spec.project_id, spec.key), spec.key)} tone={blocked ? "red" : "default"}>
            <CardTop cardKey={spec.key} right={<Avatar name={spec.owner?.name ?? ""} size="sm" />} />
            <CardTitle>{spec.title}</CardTitle>
            <span className="flex items-center gap-ay-8">
              <span className="min-w-0 flex-1">
                <Bar done={done} total={total} blocked={Boolean(blocked)} />
              </span>
              <span className="shrink-0 whitespace-nowrap font-mono text-ay-xs text-ay-t2">
                {done}/{total}
              </span>
            </span>
            {blocked ? <BlockedLine task={blocked} mine={ctx.mine} /> : null}
            {now ? (
              <span className="flex min-w-0 items-center gap-ay-6 text-ay-xs text-ay-m">
                <span className="shrink-0 text-ay-blue">
                  <PixelIcon name="play" size={ICON_INLINE} />
                </span>
                <span className="truncate">
                  {now.key} {now.title}
                </span>
              </span>
            ) : null}
          </LaneCard>
        );
      })}
    </>
  );
}
