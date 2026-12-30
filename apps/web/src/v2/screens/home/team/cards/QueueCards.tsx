import { PixelIcon } from "@v2/assets";
import { Avatar } from "@v2/ui";

import { specPath } from "@/lib/projects/routes";

import { ICON_INLINE } from "../../home-utils";
import type { LaneSpec } from "../../lanes/lane-model";
import { projectKeyOf, type TeamCardContext } from "../card-context";
import { openTaskCount } from "../format";
import { CardKey, CardSmall, CardTitle, LaneCard } from "./card-parts";

// Queue (`queue_cards` in d2.py): numbered by the order of the rows (already sorted by spec priority, then key),
// owner avatar, title, "N tasks · priority priority" or the warn "0 tasks · can't start" with a warn border.

export function QueueCards({ rows, ctx }: { rows: readonly LaneSpec[]; ctx: TeamCardContext }) {
  return (
    <>
      {rows.map((spec, index) => {
        const tasks = openTaskCount(spec.task_stats);
        return (
          <LaneCard key={spec.id} to={specPath(projectKeyOf(ctx, spec.project_id, spec.key), spec.key)} tone={tasks === 0 ? "warn" : "default"}>
            <span className="flex min-w-0 items-center gap-ay-6">
              <span className="font-mono text-ay-md font-bold text-ay-vio">#{index + 1}</span>
              <CardKey>{spec.key}</CardKey>
              <span className="flex-1" />
              <Avatar name={spec.owner?.name ?? ""} size="sm" />
            </span>
            <CardTitle>{spec.title}</CardTitle>
            {tasks === 0 ? (
              <span className="flex items-center gap-ay-6 text-ay-xs text-ay-warn">
                <PixelIcon name="warning" size={ICON_INLINE} />
                0 tasks · can&apos;t start
              </span>
            ) : (
              <CardSmall>
                {tasks} {tasks === 1 ? "task" : "tasks"} · {spec.priority} priority
              </CardSmall>
            )}
          </LaneCard>
        );
      })}
    </>
  );
}
