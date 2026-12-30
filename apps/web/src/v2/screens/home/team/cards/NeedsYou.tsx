import { Link } from "react-router-dom";

import { PixelIcon } from "@v2/assets";

import { taskPagePath } from "@/lib/projects/routes";
import type { Task } from "@/types/projects.types";

import { ICON_INLINE } from "../../home-utils";
import { projectKeyOf, type TeamCardContext } from "../card-context";
import { blockedLine } from "../format";
import { LaneCard } from "./card-parts";

/** The blocked line of the Building card (`blk` in `build_cards`): red ban icon and text. */
export function BlockedLine({ task, mine }: { task: Pick<Task, "key" | "blocked_by">; mine?: readonly Pick<Task, "key" | "title">[] }) {
  return (
    <span className="flex items-center gap-ay-6 text-ay-xs leading-snug text-ay-red">
      <PixelIcon name="ban" size={ICON_INLINE} />
      {blockedLine(task, mine)}
    </span>
  );
}

/**
 * Needs you (AC-04, BR-05): the team's blocked tasks under the Review column, each linking to the task. The board
 * draws the blocked line only on Building cards; this list is the ALY-186 addition. A blocked task
 * whose spec is not on the Building page still shows here.
 */
export function NeedsYou({ ctx }: { ctx: TeamCardContext }) {
  if (ctx.blocked.length === 0) return null;
  return (
    <section aria-label="Needs you" className="flex min-w-0 flex-col gap-ay-8">
      <span className="font-mono text-ay-xs tracking-widest text-ay-red">NEEDS YOU · {ctx.blockedTotal}</span>
      {ctx.blocked.map((task) => (
        <LaneCard key={task.id} tone="red" to={taskPagePath(projectKeyOf(ctx, task.project_id, task.key), task.key)}>
          <BlockedLine task={task} />
        </LaneCard>
      ))}
    </section>
  );
}
