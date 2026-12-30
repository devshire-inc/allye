import { Link } from "react-router-dom";

import { epicPath } from "@/lib/projects/routes";

import type { LaneSpec } from "../../lanes/lane-model";
import { projectKeyOf, type TeamCardContext } from "../card-context";
import { groupDrafts, type DraftGroup } from "../draft-groups";
import { CardKey, CardTag, CardTitle, CardTop, LaneCard } from "./card-parts";

// Blueprint (`draft_cards` in d2.py): one card per epic group with small squares (warn = no tasks), "n draft
// specs · m with 0 tasks"; "No epic" last with the keys joined by " · ".

function Squares({ total, warn }: { total: number; warn: number }) {
  return (
    <span aria-hidden="true" className="flex flex-wrap gap-ay-4">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={`h-ay-8 w-ay-8 rounded-ay-4 ${i < warn ? "bg-ay-warn" : "bg-ay-b2"}`} />
      ))}
    </span>
  );
}

function GroupCard({ group, ctx }: { group: DraftGroup; ctx: TeamCardContext }) {
  const n = group.specs.length;
  const counts = (
    <span className="text-ay-xs leading-snug text-ay-m">
      {n} draft spec{n > 1 ? "s" : ""} · <span className="text-ay-warn">{group.zeroTasks} with 0 tasks</span>
    </span>
  );
  if (!group.epic) {
    return (
      <LaneCard>
        <span className="flex items-center gap-ay-6">
          <CardTag>NO EPIC</CardTag>
          <CardKey>{group.specs.map((spec) => spec.key).join(" · ")}</CardKey>
        </span>
        <CardTitle muted>No epic</CardTitle>
        <Squares total={n} warn={group.zeroTasks} />
        {counts}
      </LaneCard>
    );
  }
  const first = group.specs[0]!;
  return (
    <LaneCard>
      <CardTop cardKey={group.epic.key} tag="EPIC" />
      <Link to={epicPath(projectKeyOf(ctx, first.project_id, first.key), group.epic.key)} className="no-underline hover:underline">
        <CardTitle>{group.epic.title}</CardTitle>
      </Link>
      <Squares total={n} warn={group.zeroTasks} />
      {counts}
    </LaneCard>
  );
}

export function BlueprintCards({ rows, ctx }: { rows: readonly LaneSpec[]; ctx: TeamCardContext }) {
  return (
    <>
      {groupDrafts(rows).map((group) => (
        <GroupCard key={group.id} group={group} ctx={ctx} />
      ))}
    </>
  );
}

