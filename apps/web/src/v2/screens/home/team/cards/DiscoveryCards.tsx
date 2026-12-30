import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";

import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Button } from "@v2/ui";

import { epicPath } from "@/lib/projects/routes";

import { ICON_INLINE } from "../../home-utils";
import type { LaneEpic } from "../../lanes/lane-model";
import { projectKeyOf, type TeamCardContext } from "../card-context";
import { ageLabel } from "../format";
import { CardSmall, CardTitle, CardTop, LaneCard } from "./card-parts";

// Discovery (`disc_cards` in d2.py): dashed card with EPIC tag, key, title, "0 specs" and "New spec". The card is
// not a link as a whole (a button inside a link is invalid): the key and title link to the epic, "New spec" opens
// the epic page with `?new=spec`, where the Projects area opens its composer (gated there too).

const VISIBLE = 4;

function DiscoveryCard({ epic, ctx }: { epic: LaneEpic; ctx: TeamCardContext }) {
  const navigate = useNavigate();
  const project = ctx.projects.get(epic.project_id);
  const canCreate = useCan("project.spec.create", { projectTeamId: project?.team?.id, projectStatus: project?.status });
  const to = epicPath(projectKeyOf(ctx, epic.project_id, epic.key), epic.key);
  const age = ctx.discoveryAge ? ageLabel(epic.created_at, ctx.now) : null;
  return (
    <LaneCard dashed>
      <CardTop cardKey={epic.key} tag="EPIC" />
      <Link to={to} className="no-underline hover:underline">
        <CardTitle>{epic.title}</CardTitle>
      </Link>
      <span className="flex items-center gap-ay-6">
        <CardSmall>{age ? `0 specs · created ${age}` : "0 specs"}</CardSmall>
        <span className="flex-1" />
        {canCreate ? (
          <Button
            size="sm"
            variant="secondary"
            className="h-ay-24 max-md:min-h-ay-40"
            leadingIcon={<PixelIcon name="plus" size={ICON_INLINE} />}
            aria-label={`New spec in ${epic.key}`}
            onClick={() => navigate(`${to}?new=spec`)}
          >
            New spec
          </Button>
        ) : null}
      </span>
    </LaneCard>
  );
}

export function DiscoveryCards({ rows, ctx }: { rows: readonly LaneEpic[]; ctx: TeamCardContext }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, VISIBLE);
  const more = rows.length - shown.length;
  return (
    <>
      {shown.map((epic) => (
        <DiscoveryCard key={epic.id} epic={epic} ctx={ctx} />
      ))}
      {more > 0 ? (
        <button type="button" onClick={() => setAll(true)} className="self-start px-ay-2 py-ay-4 text-left max-md:min-h-ay-40 font-mono text-ay-xs text-ay-m hover:text-ay-t">
          +{more} more epics
        </button>
      ) : null}
    </>
  );
}
