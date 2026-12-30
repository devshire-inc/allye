import type { TeamLanes } from "../lanes/use-team-lanes";
import { formatVelocity, type PipelineGroup, type PipelineTotals } from "./pipeline-totals";

// Lede of the D2 `lanes_` Team board (`lanes_team` in d2.py): 15px / 1.6 `@m` paragraph, totals in `@t2`,
// specs/week in mono 13 `@t`.

const DASH = "–";
const T2 = "text-ay-t2";

function Total({ group, label }: { group: PipelineGroup | null; label: string }) {
  return <span className={T2}>{`${group?.total ?? DASH} ${label}`}</span>;
}

function plural(n: string, one: string, many: string): string {
  return n === "1" ? one : many;
}

interface TeamLedeProps {
  totals: PipelineTotals;
  velocity: TeamLanes["velocity"];
}

export function TeamLede({ totals, velocity }: TeamLedeProps) {
  const { notConcluded: nc, moving: mv } = totals;
  const rate = velocity.status === "success" ? formatVelocity(velocity.perWeek, velocity.approximate) : DASH;
  const parts = (group: PipelineGroup | null, items: string[]) => (group ? ` (${items.join(" · ")})` : null);
  return (
    <p data-testid="home-lede" className="m-ay-0 text-ay-lg leading-relaxed text-ay-m">
      <Total group={nc} label="not concluded" />
      {parts(nc, [
        `${nc?.parts.discovery} ${plural(nc?.parts.discovery ?? "", "epic", "epics")} with 0 specs`,
        `${nc?.parts.blueprint} draft`,
        `${nc?.parts.review} in review`,
      ])}
      {" · "}
      <Total group={mv} label="moving" />
      {parts(mv, [`${mv?.parts.queue} approved`, `${mv?.parts.building} in progress`, `${mv?.parts.shipped} done in 7 days`])}
      {" · "}
      <span className="font-mono text-ay-md text-ay-t">{rate}</span> specs/week
    </p>
  );
}
