import { Link } from "react-router-dom";

import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Avatar, Button } from "@v2/ui";

import { specPath } from "@/lib/projects/routes";

import { ICON_INLINE } from "../../home-utils";
import type { LaneSpec } from "../../lanes/lane-model";
import { projectKeyOf, type TeamCardContext } from "../card-context";
import { ageLabel, openTaskCount } from "../format";
import { CardSmall, CardTitle, CardTop, LaneCard } from "./card-parts";

// Review (`rev_cards` in d2.py): cyan border and halo ("needs you"), key and age, title, owner, tasks, approvals
// and the primary "Open review". The highlight is for users who can act on the spec (`spec.update`, projects:update);
// everyone else sees the same card without it. Open review is a link: Home has no writes (D-05).

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function ReviewCard({ spec, ctx }: { spec: LaneSpec; ctx: TeamCardContext }) {
  const project = ctx.projects.get(spec.project_id);
  const needsYou = useCan("spec.update", { projectTeamId: project?.team?.id, projectStatus: project?.status });
  const to = specPath(projectKeyOf(ctx, spec.project_id, spec.key), spec.key);
  const tasks = openTaskCount(spec.task_stats);
  const age = ageLabel(spec.submitted_at ?? spec.updated_at, ctx.now);
  return (
    <LaneCard tone={needsYou ? "cyan" : "default"} glow={needsYou}>
      <CardTop cardKey={spec.key} right={age ? <span className="font-mono text-ay-2xs text-ay-m">updated {age}</span> : null} />
      <Link to={to} className="no-underline hover:underline">
        <CardTitle>{spec.title}</CardTitle>
      </Link>
      <span className="flex items-center gap-ay-6">
        <Avatar name={spec.owner?.name ?? ""} size="sm" />
        {ctx.userId && spec.owner?.id === ctx.userId ? <span className="font-mono text-ay-2xs font-bold text-ay-a">you</span> : null}
        <CardSmall tone={tasks === 0 ? "warn" : "muted"}>{plural(tasks, "task", "tasks")}</CardSmall>
        <CardSmall>· {plural(spec.approvals_on_current ?? 0, "approval", "approvals")}</CardSmall>
      </span>
      <Button asChild size="sm" className="h-ay-24 self-stretch max-md:min-h-ay-40">
        <Link to={to}>
          <PixelIcon name="eye" size={ICON_INLINE} />
          Open review
        </Link>
      </Button>
    </LaneCard>
  );
}

export function ReviewCards({ rows, ctx }: { rows: readonly LaneSpec[]; ctx: TeamCardContext }) {
  return (
    <>
      {rows.map((spec) => (
        <ReviewCard key={spec.id} spec={spec} ctx={ctx} />
      ))}
    </>
  );
}
